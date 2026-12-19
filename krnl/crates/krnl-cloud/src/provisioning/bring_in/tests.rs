use std::io::Write;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use base64::{engine::general_purpose::STANDARD, Engine};
use krnl_api::backup::{self, BackupConfig, RestoreOptions};
use krnl_api::hosted::provisioning;
use krnl_api::remote_auth::{RemoteAuth, WorkosConfig};
use krnl_api::{App, Identity};
use krnl_core::new_id;
use krnl_store::sign_in::Via;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::*;
use crate::billing::queue;
use crate::billing::tests::lifecycle::{s3, Objects};
use crate::providers::tests::{Escrow, WORKSPACE};
use crate::provisioning::{prepare, tests::Fixture, Lease, Step, Work};
use crate::tests::gateway_tests::Server;

const NOW: i64 = 4_102_444_800;

fn operator(f: &Fixture) -> Operation<'_> {
    Operation { db: &f.db, operator: "tester", id: WORKSPACE, clock: || NOW }
}

async fn held() -> (Fixture, Server, Arc<Mutex<Objects>>) {
    let f = Fixture::at(Escrow::default(), false, NOW);
    let objects = Arc::new(Mutex::new(Objects::default()));
    let server = Server::start(Router::new().fallback(s3).with_state(objects.clone())).await;
    f.cloud.use_storage(format!("http://{}/", server.address).parse().unwrap());
    f.sql(|conn| {
        conn.execute("UPDATE workspaces SET slug = NULL, access_state = 'pending_checkout'", [])?;
        conn.execute(
            "INSERT INTO slug_reservations (slug,workspace_id,expires_at) SELECT 'hello', id, ?1 FROM workspaces",
            [NOW + 100],
        )?;
        Ok(())
    });
    let op = operator(&f);
    assert!(op.hold("user_someone").is_err());
    op.hold("user_owner").unwrap();
    op.hold("user_owner").unwrap();
    f.sql(|conn| {
        conn.execute_batch(
            "DELETE FROM slug_reservations; UPDATE workspaces SET slug = 'hello', access_state = 'active';",
        )?;
        Ok(())
    });
    f.run_to(Step::Machine).await;
    assert!(f.tick().await);
    assert_eq!(f.step(), Some(Step::Machine));
    assert!(f.route().is_none());
    (f, server, objects)
}

fn export(file: &Path, wrong_count: bool) -> String {
    let schema: Value = serde_json::from_str(include_str!("../../../../krnl-import/src/row_schema.json")).unwrap();
    let ws = new_id(Table::Workspaces);
    let user = new_id(Table::Users);
    let member = new_id(Table::Members);
    let attachment = new_id(Table::Storage);
    let digest = STANDARD.encode(Sha256::digest(b"hello"));
    let rows = [
        json!({"kind":"header","format":"krnl-os-workspace","version":1,"hostedMove":true,
            "schemaDigest":schema["hostedDigest"],"exportedAt":"2025-01-01T00:00:00.000Z",
            "workspace":{"id":ws,"name":"Moved"},"tables":["workspaces","members","users","_storage"]}),
        json!({"kind":"row","table":"workspaces","id":ws,"creationTime":1,"doc":{"name":"Moved","color":"blue","createdBy":user}}),
        json!({"kind":"row","table":"members","id":member,"creationTime":2,"doc":{"workspaceId":ws,"name":"Alice","userId":user,"role":"owner","kind":"human"}}),
        json!({"kind":"row","table":"users","id":user,"creationTime":3,"doc":{"name":"Alice","email":"alice@example.test"}}),
        json!({"kind":"row","table":"_storage","id":attachment,"creationTime":4,"doc":{"path":"p","store":"postgres","size":5,"sha256":digest,"workspaceId":ws}}),
        json!({"kind":"file","id":attachment,"size":5,"sha256":digest,"contentType":"text/plain"}),
        json!({"kind":"bytes","id":attachment,"at":0,"data":STANDARD.encode(b"hello")}),
        json!({"kind":"footer","rows":{"workspaces":1,"members":1,"users":if wrong_count {2} else {1},"_storage":1},
            "files":1,"bytes":5,"notReached":{},"missingFiles":[],"census":[]}),
    ];
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    for row in rows {
        writeln!(gz, "{row}").unwrap();
    }
    let bytes = gz.finish().unwrap();
    std::fs::write(file, &bytes).unwrap();
    hex::encode(Sha256::digest(&bytes))
}

#[tokio::test]
async fn hosted_export_checks_counts_and_only_stages_once() {
    let (f, _server, objects) = held().await;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("source.gz");
    let source = || Source::Export { email: "alice@example.test".into(), file: file.clone() };
    let op = operator(&f);
    let wrong = export(&file, true);
    assert!(op.stage(&f.worker, source(), &wrong, false).await.is_err());
    assert!(objects.lock().unwrap().objects.is_empty());
    assert!(f.route().is_none());
    let sha = export(&file, false);
    // Simulate losing the control commit after the complete upload.
    f.sql(|conn| {
        conn.execute_batch(
            "CREATE TRIGGER fail_stage BEFORE UPDATE OF seed ON bring_ins
            BEGIN SELECT RAISE(ABORT, 'lost commit'); END;",
        )?;
        Ok(())
    });
    assert!(op.stage(&f.worker, source(), &sha, false).await.is_err());
    assert!(f.text("SELECT seed FROM bring_ins").is_none());
    assert_eq!(f.text("SELECT pinned_sha256 FROM bring_ins").as_ref(), Some(&sha));
    assert!(op.stage(&f.worker, source(), &wrong, false).await.is_err());
    assert!(f.route().is_none());
    f.sql(|conn| {
        conn.execute_batch("DROP TRIGGER fail_stage")?;
        Ok(())
    });
    op.stage(&f.worker, source(), &sha, false).await.unwrap();
    let uploaded = objects.lock().unwrap().objects.clone();
    assert!(uploaded.values().any(|v| v == b"hello"));
    assert!(op.stage(&f.worker, source(), &wrong, false).await.is_err());
    op.stage(&f.worker, source(), &sha, false).await.unwrap();
    assert_eq!(objects.lock().unwrap().objects, uploaded);
    assert!(op.release(&sha).is_err());
    assert!(f.route().is_none());
}

#[tokio::test]
async fn refuses_an_existing_workspace_even_if_it_has_no_route() {
    let f = Fixture::at(Escrow::default(), false, NOW);
    f.run_to(Step::Complete).await;
    f.sql(|conn| {
        conn.execute("UPDATE resources SET upstream_addr = NULL", [])?;
        Ok(())
    });
    assert!(operator(&f).hold("user_owner").is_err());
}

const ORIGIN_ACCESS: [Table; 7] = [
    Table::RoomCodes,
    Table::Pairings,
    Table::McpClients,
    Table::McpCodes,
    Table::McpTokens,
    Table::McpGrants,
    Table::SiteConnections,
];

fn standalone(path: &Path, bucket: &S3Client) -> backup::BackupInfo {
    let store = Store::open_for_serving(DbLock::take(path).unwrap(), path, &[13; 32], true).unwrap();
    store.write(|w| {
        let insert = |table, value: Value| w.insert(table, value.as_object().unwrap().clone());
        let owner = insert(Table::Users, json!({"name":"Alice", "tokenIdentifier":"workos|user_old"}))?;
        sign_in::bind(w, "workos|user_old", &owner, Via::Ensure)?;
        let guest = insert(Table::Users, json!({"name":"Bob"}))?;
        sign_in::bind(w, "workos|user_guest", &guest, Via::Ensure)?;
        let ws = insert(Table::Workspaces, json!({"name":"Moved","createdBy":owner}))?;
        insert(Table::Members, json!({"workspaceId":ws,"userId":owner,"name":"Alice","role":"owner","kind":"human"}))?;
        insert(Table::Members, json!({"workspaceId":ws,"userId":guest,"name":"Bob","role":"guest","kind":"human"}))?;
        let device = insert(Table::ApiKeys, json!({"workspaceId":ws,"label":"mac","revoked":false,
            "tokenHash":hex::encode(Sha256::digest(b"device"))}))?;
        insert(Table::ApiKeys, json!({"workspaceId":ws,"label":"revoked","revoked":true}))?;
        for table in ORIGIN_ACCESS {
            insert(table, json!({"workspaceId":ws}))?;
        }
        let form = insert(Table::DatabaseForms, json!({"workspaceId":ws,"name":"Form"}))?;
        w.conn().execute("INSERT INTO databaseFormPublications(formId,publicationId,tokenHash) VALUES (?1, ?1, ?2)",
            params![form, hex::encode(Sha256::digest(b"publication"))])?;
        insert(Table::Members, json!({"workspaceId":ws,"name":"agent","kind":"agent","agent":{"keyId":device}}))?;
        insert(Table::Storage, json!({"workspaceId":ws,"key":"k","size":5,"store":"postgres","sha256":hex::encode(Sha256::digest(b"hello"))}))?;
        w.conn().execute_batch("CREATE TABLE blobObjects(key TEXT PRIMARY KEY, bucket TEXT, object TEXT, size INTEGER, sha256 TEXT, at INTEGER)")?;
        w.conn().execute("INSERT INTO blobObjects VALUES ('k', 'source', 'old/file', 5, ?1, 1)", [hex::encode(Sha256::digest(b"hello"))])?;
        Ok(())
    }).unwrap();
    drop(store);
    bucket.put("old/file", "hello".into()).unwrap();
    backup::migration_backup(path, &[13; 32], bucket).unwrap()
}

// Let each provider finish, then lose the worker before its checkpoint.
// Advance the pinned queue clock to reclaim the same job and replay it.
async fn replay_to(f: &mut Fixture, end: Step) {
    for _ in Step::CHECKPOINTS {
        if f.step() == Some(end) {
            return;
        }
        let at = f.now;
        let job = f.sql(|conn| queue::claim(conn, "test", at, true)).unwrap();
        let lease = Lease::new(f.db.clone(), &job, move || at).unwrap();
        let Work::Run(state) = f.sql(|conn| prepare(conn, &lease, "krnlcloud.test")) else {
            panic!("expected a runnable bring-in step");
        };
        f.worker.advance(&lease, &state).await.unwrap();
        assert!(f.route().is_none());
        f.now += 91;
        assert!(f.tick().await);
        assert_eq!(f.step(), Some(state.step.next()));
    }
    panic!("did not reach {end:?}");
}

#[tokio::test]
async fn backup_checks_source_and_files_then_restores_fenced_until_explicit_release() {
    let (mut f, _server, objects) = held().await;
    let dir = tempfile::tempdir().unwrap();
    let target = f.worker.storage(WORKSPACE).await.unwrap();
    let mut config = target.config.clone();
    config.bucket = "source".into();
    config.prefix = "old".into();
    let path = dir.path().join("old.db");
    let old = config.clone();
    let info = tokio::task::spawn_blocking(move || standalone(&path, &S3Client::new(old))).await.unwrap();
    let source = |byte| Source::Backup {
        owner: "user_old".into(),
        object: info.object.clone(),
        storage: Box::new(S3Client::new(config.clone())),
        key: Zeroizing::new([byte; 32]),
    };
    let sha = &info.sha256;
    let op = operator(&f);
    assert!(op.stage(&f.worker, source(12), sha, true).await.is_err());
    assert!(op.stage(&f.worker, source(13), sha, false).await.is_err());
    objects.lock().unwrap().objects.insert("old/file".into(), b"wrong".to_vec());
    assert!(op.stage(&f.worker, source(13), sha, true).await.is_err());
    assert!(f.route().is_none());
    assert!(f.text("SELECT seed FROM bring_ins").is_none());
    objects.lock().unwrap().objects.insert("old/file".into(), b"hello".to_vec());
    op.stage(&f.worker, source(13), sha, true).await.unwrap();
    let object = f.text("SELECT object FROM bring_ins").unwrap();
    let seed = Uuid::parse_str(&f.text("SELECT seed FROM bring_ins").unwrap()).unwrap();
    f.now += 61;
    replay_to(&mut f, Step::InitialHealth).await;
    let env = f.cloud.machine_env();
    assert_eq!(env["KRNL_BACKUP_KEY"], object);
    assert_eq!(env[provisioning::SEED_ENV], seed.to_string());
    assert!(env.get("KRNL_INIT").is_none());
    let path = dir.path().join("core.db");
    let keys = WorkspaceSecrets::load_escrowed(WORKSPACE, &*f.escrow).await.unwrap();
    let key = *keys.db_key();
    let blobs = target.config.clone();
    let store = tokio::task::spawn_blocking(move || {
        let options = RestoreOptions { backup: Some(object), ..Default::default() };
        let (_, store) =
            backup::restore_locked(&target, DbLock::take(&path).unwrap(), &path, &key, &options, true, Some(WORKSPACE))
                .unwrap();
        assert!(provisioning::fence_import(&store, Uuid::nil()).is_err());
        provisioning::fence_import(&store, seed).unwrap();
        store
    })
    .await
    .unwrap();
    let mut app =
        App::new(store, Identity { token_identifier: "local".into(), name: "".into(), email: "".into() }, None);
    app.store
        .read(|r| {
            assert_eq!(sign_in::bound_user(r, "workos|user_old")?, Binding::Unbound);
            assert_eq!(sign_in::bound_user(r, "workos|user_guest")?, Binding::Unbound);
            assert!(matches!(sign_in::bound_user(r, "workos|user_owner")?, Binding::Bound { .. }));
            let key = r.first(Table::ApiKeys, &[("label", json!("mac"))])?.unwrap();
            assert_eq!(key["tokenHash"], hex::encode(Sha256::digest(b"device")));
            let agent = r.first(Table::Members, &[("kind", json!("agent"))])?.unwrap();
            assert_eq!(agent["agent"]["keyId"], key["_id"]);
            let revoked = r.first(Table::ApiKeys, &[("label", json!("revoked"))])?.unwrap();
            assert_eq!(revoked["revoked"], true);
            for table in ORIGIN_ACCESS {
                assert!(r.first(table, &[])?.is_none());
            }
            let hash: String =
                r.conn().query_row("SELECT tokenHash FROM databaseFormPublications", [], |r| r.get(0))?;
            assert_eq!(hash, hex::encode(Sha256::digest(b"publication")));
            Ok(())
        })
        .unwrap();
    app.set_provisioned_workspace(Some(WORKSPACE));
    let mut auth = WorkosConfig::new("http://127.0.0.1:1/jwks".parse().unwrap(), "https://login.example.test");
    auth.subject = Some("user_owner".into());
    app.install_remote_auth(RemoteAuth::workos(auth, Some(keys.admin_token())).unwrap());
    app.install_maintenance(key).unwrap();
    app.install_blob_store(blobs);
    app.install_backups(BackupConfig::new(Duration::from_secs(3600), 24).unwrap()).unwrap();
    let app = Arc::new(app);
    f.worker = Fixture::worker(&f.cloud, &f.escrow, false, Some(krnl_api::router(app.clone())));
    replay_to(&mut f, Step::Open).await;
    assert!(f.tick().await);
    assert!(app.read_only());
    assert!(f.route().is_none());
    assert!(f.cloud.machine_env().get(provisioning::SEED_ENV).is_none());
    assert!(operator(&f).release("wrong").is_err());
    f.sql(|conn| {
        conn.execute("UPDATE resources SET provision_generation = 0", [])?;
        Ok(())
    });
    assert!(operator(&f).release(sha).is_err());
    f.sql(|conn| {
        conn.execute("UPDATE resources SET provision_generation = 1", [])?;
        Ok(())
    });
    let expired = Operation { clock: || NOW + 86_400, ..operator(&f) };
    assert!(expired.release(sha).is_err());
    assert!(app.read_only());
    assert!(f.route().is_none());
    operator(&f).release(sha).unwrap();
    operator(&f).release(sha).unwrap();
    f.now += 61;
    replay_to(&mut f, Step::Complete).await;
    assert!(!app.read_only());
    assert!(f.route().is_some());
    assert_eq!(f.text("SELECT group_concat(event, ',') FROM (SELECT event FROM bring_in_audit ORDER BY id)").unwrap(),
        "held,backup_started,refused,backup_started,refused,backup_started,refused,backup_started,staged,released,opened");
}
