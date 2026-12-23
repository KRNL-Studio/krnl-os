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
use crate::provisioning::tests::WorkosDouble;
use crate::provisioning::{prepare, tests::Fixture, Lease, Step, Work};
use crate::tests::gateway_tests::Server;

const NOW: i64 = 4_102_444_800;

const PURCHASE: Purchase<'static> = Purchase { buyer: "user_owner", slug: "hello" };
const OTHER: Purchase<'static> = Purchase { buyer: "user_else", slug: "other" };

fn confirm(review: &str, accept_loss: bool) -> Option<Approval> {
    Some(Approval { review: review.into(), accept_loss })
}

impl Fixture {
    fn exec(&self, sql: &str) {
        self.sql(|c| Ok(c.execute_batch(sql)?))
    }
}

impl Operation<'_> {
    fn release(&self, purchase: Purchase<'_>, sha: &str) -> Result<()> {
        self.control("open", purchase, sha, None)
    }
}

fn operator(f: &Fixture) -> Operation<'_> {
    Operation { db: &f.db, operator: "tester", id: WORKSPACE, clock: || NOW, keep: None, room: VOLUME_ROOM }
}

async fn held() -> (Fixture, Server, Arc<Mutex<Objects>>) {
    let (f, server, objects, _) = held_for_plan(false).await;
    (f, server, objects)
}

async fn held_for_plan(team: bool) -> (Fixture, Server, Arc<Mutex<Objects>>, Option<WorkosDouble>) {
    let mut f = Fixture::at(Escrow::default(), false, NOW);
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
    f.exec("UPDATE accounts SET verified_email = 'owner@example.test'");
    let status = || serde_json::from_str::<Value>(&op.status().unwrap()).unwrap();
    let new = status();
    assert_eq!((&new["buyer"], &new["buyerEmail"]), (&json!("user_owner"), &json!("owner@example.test")));
    assert_eq!((&new["access"], &new["bringIn"]), (&json!("pending_checkout"), &json!(0)));
    assert!(op.hold("user_someone").is_err());
    op.hold("user_owner").unwrap();
    assert_eq!(status()["bringIn"], 1);
    op.hold("user_owner").unwrap();
    f.exec("DELETE FROM slug_reservations; UPDATE workspaces SET slug = 'hello', access_state = 'active';");
    let workos = if team { Some(WorkosDouble::start(&mut f).await) } else { None };
    f.run_to(Step::Machine).await;
    assert!(f.tick().await);
    assert_eq!(f.step(), Some(Step::Machine));
    assert!(f.route().is_none());
    (f, server, objects, workos)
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
    let source = || Source::Export { email: "alice@example.test".into(), file: file.clone(), inbox: None };
    let op = operator(&f);
    let wrong = export(&file, true);
    let error = op.stage(&f.worker, PURCHASE, source(), &wrong, None).await.unwrap_err();
    assert!(error.to_string().contains("inventory refused"));
    assert!(objects.lock().unwrap().objects.is_empty());
    assert!(f.route().is_none());
    let sha = export(&file, false);
    let review = op.stage(&f.worker, PURCHASE, source(), &sha, None).await.unwrap().unwrap();
    assert_eq!(op.stage(&f.worker, PURCHASE, source(), &sha, None).await.unwrap().unwrap(), review);
    assert!(objects.lock().unwrap().objects.is_empty());
    assert!(f.text("SELECT pinned_sha256 FROM bring_ins").is_none());
    assert_eq!(f.text("SELECT group_concat(event) FROM bring_in_audit").unwrap(), "held");
    // Simulate losing the control commit after the complete upload.
    f.exec(
        "CREATE TRIGGER fail_stage BEFORE UPDATE OF seed ON bring_ins
            BEGIN SELECT RAISE(ABORT, 'lost commit'); END;",
    );
    assert!(op.stage(&f.worker, PURCHASE, source(), &sha, confirm(&review, false)).await.is_err());
    assert!(f.text("SELECT seed FROM bring_ins").is_none());
    assert_eq!(f.text("SELECT pinned_sha256 FROM bring_ins").as_ref(), Some(&sha));
    assert!(op.stage(&f.worker, PURCHASE, source(), &wrong, confirm("unreviewed", false)).await.is_err());
    assert!(f.route().is_none());
    f.exec("DROP TRIGGER fail_stage");
    op.stage(&f.worker, PURCHASE, source(), &sha, confirm(&review, false)).await.unwrap();
    let uploaded = objects.lock().unwrap().objects.clone();
    assert!(uploaded.values().any(|v| v == b"hello"));
    assert!(op.stage(&f.worker, PURCHASE, source(), &wrong, confirm("unreviewed", false)).await.is_err());
    op.stage(&f.worker, PURCHASE, source(), &sha, confirm(&review, false)).await.unwrap();
    assert_eq!(objects.lock().unwrap().objects, uploaded);
    assert!(op.release(PURCHASE, &sha).is_err());
    assert!(f.route().is_none());
}

/// The new core restores onto a volume of a fixed size, so a copy that would fill it must stop before the upload.
#[tokio::test]
async fn a_workspace_too_large_for_its_volume_is_refused_before_anything_is_copied() {
    let (f, _server, objects) = held().await;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("source.gz");
    let sha = export(&file, false);
    let source = || Source::Export { email: "alice@example.test".into(), file: file.clone(), inbox: None };
    let review = operator(&f).stage(&f.worker, PURCHASE, source(), &sha, None).await.unwrap().unwrap();
    // Even an empty database keeps 64 MiB spare.
    let small = Operation { room: 64 << 20, ..operator(&f) };
    for approval in [None, confirm(&review, false)] {
        let error = small.stage(&f.worker, PURCHASE, source(), &sha, approval).await.unwrap_err();
        assert!(error.to_string().contains("would not fit its volume"), "{error}");
    }
    assert!(objects.lock().unwrap().objects.is_empty());
    operator(&f).stage(&f.worker, PURCHASE, source(), &sha, confirm(&review, false)).await.unwrap();
}

/// The private inbox that goes with `export`: one item still snoozed and one for a member who is gone.
fn inbox(export: &Path, file: &Path) -> Inbox {
    let source = flate2::read::GzDecoder::new(std::fs::File::open(export).unwrap());
    let rows = std::io::BufRead::lines(std::io::BufReader::new(source))
        .map(|line| serde_json::from_str::<Value>(&line.unwrap()).unwrap())
        .collect::<Vec<_>>();
    let id = |table: &str| rows.iter().find(|r| r["table"] == table).unwrap()["id"].clone();
    let notice = |recipient: Value| {
        json!({"id":new_id(Table::Notifications),"creationTime":5,"doc":{"workspaceId":id("workspaces"),
            "recipientId":recipient,"kind":"mention","title":"Look","snoozedUntil":1000}})
    };
    let archive = json!({"format":"krnl-os-inbox","version":1,"workspaceId":id("workspaces"),
        "members":[{"id":id("members"),"kind":"human","userId":id("users"),"email":"alice@example.test"}],
        "notices":[notice(id("members")), notice(json!(new_id(Table::Members)))]});
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    write!(gz, "{archive}").unwrap();
    let bytes = gz.finish().unwrap();
    std::fs::write(file, &bytes).unwrap();
    Inbox { file: file.into(), sha256: hex::encode(Sha256::digest(&bytes)) }
}

#[tokio::test]
async fn an_export_brings_its_private_inbox_under_the_same_review() {
    let (f, _server, objects) = held().await;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("source.gz");
    let sha = export(&file, false);
    let archive = dir.path().join("inbox.gz");
    let source = |inbox| Source::Export { email: "alice@example.test".into(), file: file.clone(), inbox };
    let Inbox { sha256: digest, .. } = inbox(&file, &archive);
    let with = |sha256: &str| source(Some(Inbox { file: archive.clone(), sha256: sha256.into() }));
    let op = operator(&f);
    let without = op.stage(&f.worker, PURCHASE, source(None), &sha, None).await.unwrap().unwrap();
    let review = op.stage(&f.worker, PURCHASE, with(&digest), &sha, None).await.unwrap().unwrap();
    assert_ne!(without, review);
    // Another archive than the one named, and an approval that never showed the inbox.
    assert!(op.stage(&f.worker, PURCHASE, with(&sha), &sha, None).await.is_err());
    assert!(op.stage(&f.worker, PURCHASE, with(&digest), &sha, confirm(&without, false)).await.is_err());
    assert!(op.stage(&f.worker, PURCHASE, source(None), &sha, confirm(&review, false)).await.is_err());
    assert!(objects.lock().unwrap().objects.is_empty());
    op.stage(&f.worker, PURCHASE, with(&digest), &sha, confirm(&review, false)).await.unwrap();
    // The export's four rows, the new sign-in, the one item that has its member, and its timer.
    let status: Value = serde_json::from_str(&op.status().unwrap()).unwrap();
    assert_eq!(status["rows"], 7);
}

#[tokio::test]
async fn an_approved_run_uses_the_kept_copy_once_and_only_as_it_was_reviewed() {
    let (f, _server, objects) = held().await;
    let dir = tempfile::tempdir().unwrap();
    let (file, kept) = (dir.path().join("source.gz"), dir.path().join("kept"));
    let sha = export(&file, false);
    let bytes = std::fs::read(&file).unwrap();
    let source = || Source::Export { email: "alice@example.test".into(), file: file.clone(), inbox: None };
    let op = Operation { keep: Some(kept.clone()), ..operator(&f) };
    // Without the source, only a kept copy can satisfy an approved run.
    let inventory = || async {
        std::fs::write(&file, &bytes).unwrap();
        let review = op.stage(&f.worker, PURCHASE, source(), &sha, None).await.unwrap().unwrap();
        std::fs::remove_file(&file).unwrap();
        assert!(kept.is_dir());
        review
    };
    let review = inventory().await;
    let note: Value = serde_json::from_slice(&std::fs::read(kept.join("kept.json")).unwrap()).unwrap();
    assert!(op.stage(&f.worker, PURCHASE, source(), &sha, confirm("another review", true)).await.is_err());
    assert!(!kept.exists(), "a refused copy is not left behind");

    // The report still matches the review here, so only the database can give the change away.
    inventory().await;
    let mut other = note.clone();
    other["seed"] = json!(Uuid::new_v4());
    std::fs::write(kept.join("kept.json"), other.to_string()).unwrap();
    assert!(op.stage(&f.worker, PURCHASE, source(), &sha, confirm(&review, false)).await.is_err());

    inventory().await;
    let keys = WorkspaceSecrets::load_escrowed(WORKSPACE, &*f.worker.keys).await.unwrap();
    let conn = krnl_store::open_encrypted_connection(&kept.join("stage.db"), keys.db_key()).unwrap();
    conn.execute("DELETE FROM members", []).unwrap();
    drop(conn);
    assert!(op.stage(&f.worker, PURCHASE, source(), &sha, confirm(&review, false)).await.is_err());
    assert!(objects.lock().unwrap().objects.is_empty());

    assert_eq!(inventory().await, review);
    op.stage(&f.worker, PURCHASE, source(), &sha, confirm(&review, false)).await.unwrap();
    assert!(!kept.exists());
    assert_eq!(f.text("SELECT source_sha256 FROM bring_ins").unwrap(), sha);
    assert!(objects.lock().unwrap().objects.values().any(|v| v == b"hello"));
}

#[test]
fn a_new_command_clears_only_what_a_killed_one_left_for_the_same_workspace() {
    let temp = tempfile::tempdir().unwrap();
    let other = Uuid::new_v4();
    let names = [
        format!("{}abc", scratch_prefix(WORKSPACE)),
        format!("{}kept", scratch_prefix(WORKSPACE)),
        format!("{}abc", scratch_prefix(other)),
        "else".into(),
    ];
    for name in &names {
        std::fs::create_dir(temp.path().join(name)).unwrap();
        std::fs::write(temp.path().join(name).join("stage.db"), b"left behind").unwrap();
    }
    let left = || names.iter().filter(|name| temp.path().join(name).exists()).cloned().collect::<Vec<_>>();
    // An approved run may use the kept copy. Any other command removes it as well.
    clear_scratch(temp.path(), WORKSPACE, true).unwrap();
    assert_eq!(left(), names[1..]);
    clear_scratch(temp.path(), WORKSPACE, false).unwrap();
    assert_eq!(left(), names[2..]);
}

#[test]
fn the_inbox_option_takes_a_file_and_a_digest_anywhere() {
    let digest = "a".repeat(64);
    let args = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let (rest, none) = take_inbox(&args(&["user_owner", "hello"])).unwrap();
    assert_eq!((rest, none.is_none()), (args(&["user_owner", "hello"]), true));
    let (rest, inbox) = take_inbox(&args(&["user_owner", "--inbox", "/f.gz", &digest, "hello"])).unwrap();
    assert_eq!(rest, args(&["user_owner", "hello"]));
    assert_eq!(inbox.unwrap().sha256, digest);
    for bad in [&["--inbox"][..], &["--inbox", "/f.gz"], &["--inbox", "/f.gz", "short"]] {
        assert!(take_inbox(&args(bad)).is_err());
    }
}

#[cfg(unix)]
#[test]
fn scratch_and_the_staging_database_are_private_at_creation() {
    use std::os::unix::fs::PermissionsExt;
    let dir = scratch(WORKSPACE).unwrap();
    let db = dir.path().join("stage.db");
    create_private(&db).unwrap();
    assert_eq!(dir.path().metadata().unwrap().permissions().mode() & 0o777, 0o700);
    let _lock = operator_lock(&db, WORKSPACE).unwrap();
    assert!(operator_lock(&db, WORKSPACE).unwrap_err().to_string().contains("no freeze took effect"));
    let _other = operator_lock(&db, Uuid::new_v4()).unwrap();
    let _store = Store::open_for_serving(DbLock::take(&db).unwrap(), &db, &[13; 32], true).unwrap();
    for entry in std::fs::read_dir(dir.path()).unwrap() {
        assert_eq!(entry.unwrap().metadata().unwrap().permissions().mode() & 0o777, 0o600);
    }
}

#[tokio::test]
async fn suspension_cannot_strip_restore_settings_before_fenced_health() {
    let (mut f, _server, _) = held().await;
    f.sql(|conn| {
        conn.execute("UPDATE bring_ins SET pinned_sha256 = ?1, source_sha256 = ?1, seed = ?2, object = 'backup', target_slug = 'hello'",
            params!["a".repeat(64), Uuid::new_v4().to_string()])?;
        Ok(())
    });
    f.now += 61;
    f.run_to(Step::InitialHealth).await;
    f.sql(|conn| {
        let tx = conn.transaction()?;
        tx.execute("UPDATE workspaces SET access_state = 'suspended'", [])?;
        crate::lifecycle::revoke_ingress(&tx, &WORKSPACE.to_string(), 1)?;
        tx.commit()?;
        Ok(())
    });
    assert!(f.tick().await);
    assert_eq!(f.step(), Some(Step::StartInitial));
    assert_eq!(f.cloud.machine_state(), "stopped");
    assert_eq!(f.cloud.machine_env()["KRNL_BACKUP_KEY"], "backup");
    f.exec("UPDATE workspaces SET access_state = 'active'");
    f.now += 61;
    f.run_to(Step::InitialHealth).await;
    assert!(f.cloud.machine_env().get(provisioning::SEED_ENV).is_some());
    f.run_to(Step::StartRegular).await;
    assert!(f.cloud.machine_env().get(provisioning::SEED_ENV).is_none());
}

#[tokio::test]
async fn refuses_an_existing_workspace_even_if_it_has_no_route() {
    let f = Fixture::at(Escrow::default(), false, NOW);
    f.run_to(Step::Complete).await;
    f.exec("UPDATE resources SET upstream_addr = NULL");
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

fn team_source(store: &Store) -> Result<(String, String, String)> {
    use krnl_api::access::Perms;
    store.write(|w| {
        let insert = |table, value: Value| w.insert(table, value.as_object().unwrap().clone());
        let owner = insert(Table::Users, json!({"name":"Alice","tokenIdentifier":"workos|user_old"}))?;
        sign_in::bind(w, "workos|user_old", &owner, Via::Ensure)?;
        let ws = insert(Table::Workspaces, json!({"name":"Studio","createdBy":owner,"color":"blue"}))?;
        insert(Table::Members, json!({"workspaceId":ws,"userId":owner,"name":"Alice","role":"owner","kind":"human"}))?;
        let person = |name, role, perms| -> Result<String> {
            let token = format!("workos|user_{name}");
            let user = insert(Table::Users, json!({"name":name,"email":format!("{name}@example.test"),"tokenIdentifier":token}))?;
            sign_in::bind(w, &token, &user, Via::Ensure)?;
            let member = insert(Table::Members, json!({"workspaceId":ws,"userId":user,"name":name,"role":role,"kind":"human"}))?;
            insert(Table::Grants, json!({"workspaceId":ws,"memberId":member,"perms":perms}))?;
            Ok(member)
        };
        let guest = person("rae", "guest", Perms::VIEW)?;
        person("shared", "member", Perms::ALL_EDIT)?;
        let project = |name, order| insert(Table::Projects, json!({"workspaceId":ws,"name":name,"status":"active","order":order,"color":"blue","key":name,"nextIssueNumber":1}));
        Ok((guest, project("Launch", 1)?, project("Research", 2)?))
    })
}

pub(crate) fn import_team(store: &Store, buyer: &str, id: Uuid) -> (String, String, String) {
    let rows = team_source(store).unwrap();
    let origin = bind(store, "workos|user_old", buyer, id, Uuid::new_v4()).unwrap();
    assert_eq!(origin.people.len(), 2);
    store
        .read(|r| {
            for subject in ["workos|user_rae", "workos|user_shared"] {
                assert_eq!(sign_in::bound_user(r, subject)?, Binding::Unbound);
            }
            Ok(())
        })
        .unwrap();
    rows
}

#[test]
fn a_cloud_deletion_on_another_person_blocks_rebinding() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("source.db"), &[13; 32]).unwrap();
    team_source(&store).unwrap();
    store
        .write(|w| {
            let user = w.first(Table::Users, &[("name", json!("shared"))])?.unwrap();
            w.patch(
                Table::Users,
                user["_id"].as_str().unwrap(),
                json!({"deletion":{"cloud":true,"at":NOW*1000}}).as_object().unwrap().clone(),
            )?;
            Ok(())
        })
        .unwrap();
    assert!(bind(&store, "workos|user_old", PURCHASE.buyer, WORKSPACE, Uuid::new_v4()).is_err());
}

#[tokio::test]
async fn staging_refuses_pending_account_changes() {
    let (f, _server, _) = held().await;
    let id = WORKSPACE.to_string();
    f.sql(|c| {
        check_target(c, &id, NOW, "machine")?;
        c.execute(
            "INSERT INTO cloud_people(id,workspace,email,role,account,expires,state,revision,deletion_at)
           SELECT 'person',id,'former@example.test','member',owner_id,0,'removing',1,?1 FROM workspaces",
            [NOW],
        )?;
        assert!(check_target(c, &id, NOW, "machine").is_err());
        c.execute("UPDATE cloud_people SET deletion_at=NULL,pending_core=1", [])?;
        assert!(check_target(c, &id, NOW, "machine").is_err());
        Ok(())
    });
}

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
        for table in ["browserSessions", "browserSessionKey", "desktopGrants"] {
            w.conn().execute_batch(&format!("CREATE TABLE {table}(old TEXT); INSERT INTO {table} VALUES ('source')"))?;
        }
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

struct Ready {
    f: Fixture,
    _server: Server,
    _dir: tempfile::TempDir,
    objects: Arc<Mutex<Objects>>,
    app: Arc<App>,
    workos: Option<WorkosDouble>,
    source: Box<dyn Fn() -> Source>,
    digest: String,
}

fn attachment(objects: &Mutex<Objects>) -> String {
    objects.lock().unwrap().objects.iter().find(|(k, v)| *k != "old/file" && *v == b"hello").unwrap().0.clone()
}

async fn ready_to_open() -> Ready {
    ready_for_plan(false).await
}

async fn ready_for_plan(team: bool) -> Ready {
    let (mut f, _server, objects, workos) = held_for_plan(team).await;
    let dir = tempfile::tempdir().unwrap();
    let target = f.worker.storage(WORKSPACE).await.unwrap();
    let mut config = target.config.clone();
    config.bucket = "source".into();
    config.prefix = "old".into();
    let path = dir.path().join("old.db");
    let old = config.clone();
    let info = tokio::task::spawn_blocking(move || standalone(&path, &S3Client::new(old))).await.unwrap();
    let source = move |byte| Source::Backup {
        owner: "user_old".into(),
        object: info.object.clone(),
        storage: Box::new(S3Client::new(config.clone())),
        key: Zeroizing::new([byte; 32]),
    };
    let sha = &info.sha256;
    let op = operator(&f);
    let review = op.stage(&f.worker, PURCHASE, source(13), sha, None).await.unwrap().unwrap();
    let before = objects.lock().unwrap().objects.clone();
    assert!(op.stage(&f.worker, PURCHASE, source(12), sha, confirm(&review, true)).await.is_err());
    assert!(op.stage(&f.worker, PURCHASE, source(13), sha, confirm(&review, false)).await.is_err());
    assert!(op.stage(&f.worker, PURCHASE, source(13), sha, confirm("different list", true)).await.is_err());
    assert_eq!(objects.lock().unwrap().objects, before);
    objects.lock().unwrap().objects.insert("old/file".into(), b"wrong".to_vec());
    assert!(op.stage(&f.worker, PURCHASE, source(13), sha, confirm(&review, true)).await.is_err());
    assert!(f.route().is_none());
    assert!(f.text("SELECT seed FROM bring_ins").is_none());
    objects.lock().unwrap().objects.insert("old/file".into(), b"hello".to_vec());
    op.stage(&f.worker, PURCHASE, source(13), sha, confirm(&review, true)).await.unwrap();
    let object = f.text("SELECT object FROM bring_ins").unwrap();
    let seed = Uuid::parse_str(&f.text("SELECT seed FROM bring_ins").unwrap()).unwrap();
    // Staging wakes the paused worker. The clock has not moved.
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
            for table in ["browserSessions", "browserSessionKey", "desktopGrants"] {
                assert!(!r.conn().table_exists(None, table)?);
            }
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
    if team {
        auth.org_id = Some("org_123".into());
        auth.admin_roles = vec!["admin".into()];
    } else {
        auth.subject = Some("user_owner".into());
    }
    app.install_remote_auth(RemoteAuth::workos(auth, Some(keys.admin_token())).unwrap());
    app.install_maintenance(key).unwrap();
    app.install_blob_store(blobs);
    app.install_backups(BackupConfig::new(Duration::from_secs(3600), 24).unwrap()).unwrap();
    let app = Arc::new(app);
    let router = Some(krnl_api::router(app.clone()));
    if team {
        WorkosDouble::attach(&mut f, router);
    } else {
        f.worker = Fixture::worker(&f.cloud, &f.escrow, false, router);
    }
    replay_to(&mut f, Step::Open).await;
    assert!(f.tick().await);
    assert!(app.read_only());
    assert!(f.route().is_none());
    assert!(f.cloud.machine_env().get(provisioning::SEED_ENV).is_none());
    assert!(operator(&f).release(PURCHASE, "wrong").is_err());
    f.exec("UPDATE resources SET provision_generation = 0");
    assert!(operator(&f).release(PURCHASE, sha).is_err());
    f.exec("UPDATE resources SET provision_generation = 1");
    let expired = Operation { clock: || NOW + 86_400, ..operator(&f) };
    assert!(expired.release(PURCHASE, sha).is_err());
    assert!(app.read_only());
    assert!(f.route().is_none());
    for purchase in [OTHER, Purchase { buyer: OTHER.buyer, ..PURCHASE }, Purchase { slug: OTHER.slug, ..PURCHASE }] {
        assert!(operator(&f).release(purchase, sha).is_err());
    }
    operator(&f).release(PURCHASE, sha).unwrap();
    operator(&f).release(PURCHASE, sha).unwrap();
    assert!(operator(&f).release(OTHER, sha).is_err());
    // So does the release: every opening test runs on this same clock.
    Ready { f, _server, _dir: dir, objects, app, workos, source: Box::new(move || source(13)), digest: sha.clone() }
}

#[tokio::test]
async fn backup_checks_source_and_files_then_restores_fenced_until_explicit_release() {
    let mut ready = ready_to_open().await;
    let (f, app, objects) = (&mut ready.f, &ready.app, &ready.objects);
    let key = attachment(objects);
    for replacement in [None, Some(b"wrong".to_vec())] {
        {
            let mut bucket = objects.lock().unwrap();
            bucket.objects.remove(&key);
            if let Some(bytes) = replacement {
                bucket.objects.insert(key.clone(), bytes);
            }
        }
        assert!(f.tick().await);
        assert_eq!(f.step(), Some(Step::Open));
        assert!(app.read_only());
        assert!(f.route().is_none());
        f.now = f
            .sql(|conn| Ok(conn.query_row("SELECT run_after FROM jobs WHERE action = 'provision'", [], |r| r.get(0))?));
    }
    objects.lock().unwrap().objects.insert(key, b"hello".to_vec());
    replay_to(f, Step::Complete).await;
    assert!(!app.read_only());
    app.store
        .read(|r| {
            for table in ["browserSessions", "desktopGrants"] {
                assert_eq!(
                    r.conn().query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get::<_, i64>(0))?,
                    0
                );
            }
            Ok(())
        })
        .unwrap();
    assert!(f.route().is_some());
    assert_eq!(f.text("SELECT group_concat(event, ',') FROM (SELECT event FROM bring_in_audit ORDER BY id)").unwrap(),
        "held,backup_started,refused,backup_started,refused,backup_started,refused,backup_started,refused,backup_started,staged,released,opening,opened");
}

#[tokio::test]
async fn a_lost_opening_reply_still_gets_a_final_backup_and_stops_on_suspension() {
    let mut ready = ready_to_open().await;
    let (f, app) = (&mut ready.f, &ready.app);
    lose_reply(f, app).await;
    suspend_and_stop(f, app).await;
    retained_export(f, &ready.objects).await;
    let previous = f.text("SELECT last_verified_backup FROM resources").unwrap();
    renew(f);
    assert!(f.tick().await && app.read_only() && f.route().is_none());
    assert!(f.text("SELECT last_verified_backup FROM resources").is_none());
    lose_reply(f, app).await;
    assert_ne!(f.text("SELECT last_verified_backup FROM resources").unwrap(), previous);
    f.now = f.sql(|c| Ok(c.query_row("SELECT lease_until FROM jobs WHERE action = 'provision'", [], |r| r.get(0))?));
    assert!(f.tick().await && !app.read_only() && f.route().is_some());
}

/// Nobody can write while a large workspace's core makes its backup, so its receipt is collected at once.
#[tokio::test]
async fn a_backup_that_outlasts_its_request_is_asked_for_again_at_once() {
    let ready = ready_to_open().await;
    let f = &ready.f;
    let wait = |attempts: u32, error: crate::providers::Error| {
        let at = f.now;
        f.sql(|c| Ok(c.execute("UPDATE jobs SET attempts = ?1, run_after = ?2", [i64::from(attempts), at])?));
        let job = f.sql(|conn| queue::claim(conn, "test", at, true)).unwrap();
        let lease = Lease::new(f.db.clone(), &job, move || at).unwrap();
        f.sql(|conn| {
            let work = prepare(conn, &lease, "krnlcloud.test")?;
            super::super::finish(conn, &lease, &job, work, Err(error), at)
        });
        f.sql(|c| Ok(c.query_row("SELECT run_after FROM jobs WHERE action = 'provision'", [], |r| r.get::<_, i64>(0))?))
            - at
    };
    use crate::providers::Error;
    assert_eq!(wait(0, Error::Uncertain), 2);
    assert_eq!(wait(29, Error::Uncertain), 2);
    // A core that never answers, or that answers with a failure, backs off as before.
    assert_eq!(wait(30, Error::Uncertain), 3600);
    assert_eq!(wait(0, Error::Http(503)), 15);
}

async fn lose_reply(f: &mut Fixture, app: &App) {
    let at = f.now;
    let job = f.sql(|conn| queue::claim(conn, "test", at, true)).unwrap();
    let lease = Lease::new(f.db.clone(), &job, move || at).unwrap();
    let Work::Run(state) = f.sql(|conn| prepare(conn, &lease, "krnlcloud.test")) else { panic!() };
    f.worker.advance(&lease, &state).await.unwrap();
    // Lose the opening reply before finish can publish the route.
    assert!(!app.read_only());
    assert!(f.route().is_none());
    assert_eq!(f.step(), Some(Step::Open));
    let status: Value = serde_json::from_str(&operator(f).status().unwrap()).unwrap();
    assert_eq!(status["openingAttempted"], 1);
    assert_eq!(status["routed"], 0);
}

async fn suspend_and_stop(f: &mut Fixture, app: &App) {
    let at = f.now;
    let first = f.text("SELECT last_verified_backup FROM resources").unwrap();
    f.sql(|conn| {
        let tx = conn.transaction()?;
        let id = WORKSPACE.to_string();
        assert!(crate::lifecycle::managed(&tx, &id)?);
        tx.execute(
            "UPDATE workspaces SET access_state = 'suspended', billing_access_until = ?1, suspended_at = ?1",
            [at],
        )?;
        let generation = crate::lifecycle::revoke_ingress(&tx, &id, 1)?;
        queue::enqueue(&tx, "test", "suspend", &id, Some((&id, generation)), at)?;
        tx.commit()?;
        Ok(())
    });
    f.now += 91;
    for _ in 0..5 {
        if f.text("SELECT lifecycle_step FROM resources").as_deref() == Some("suspended") || !f.tick().await {
            break;
        }
        assert!(f.route().is_none());
    }
    assert_eq!(f.text("SELECT lifecycle_step FROM resources").as_deref(), Some("suspended"));
    assert!(app.read_only());
    assert_ne!(f.text("SELECT last_verified_backup FROM resources").unwrap(), first);
    assert_eq!(f.cloud.machine_state(), "stopped");
}

fn renew(f: &Fixture) {
    f.sql(|conn| {
        let tx = conn.transaction()?;
        tx.execute("UPDATE workspaces SET billing_access_until = ?1", [f.now + 3600])?;
        crate::lifecycle::request_resume(&tx, "test", &WORKSPACE.to_string(), 2, f.now)?;
        tx.commit()?;
        Ok(())
    });
}

async fn retained_export(f: &Fixture, objects: &Mutex<Objects>) {
    let export_id = Uuid::new_v4().to_string();
    let at = f.now;
    f.sql(|c|{
        c.execute("INSERT INTO workspace_exports(id,workspace_id,owner_id,state,created_at,expires_at) SELECT ?1,id,owner_id,'pending',?2,?3 FROM workspaces",params![&export_id,at,at+86400])?;
        queue::enqueue(c,"test","export",&export_id,Some((&WORKSPACE.to_string(),2)),at)?;
        Ok(())
    });
    assert!(queue::export_tick(&f.db, "test", &f.worker, move || at).await.unwrap());
    assert_eq!(f.text("SELECT state FROM workspace_exports").as_deref(), Some("ready"));
    assert_eq!(f.cloud.machine_state(), "stopped");
    let object = f.text("SELECT object_key FROM workspace_exports").unwrap();
    assert!(!objects.lock().unwrap().objects.get(&object).unwrap().is_empty());
}

#[tokio::test]
async fn team_review_survives_adoption_and_blocks_renewal() {
    let mut ready = ready_for_plan(true).await;
    let (f, app) = (&mut ready.f, &ready.app);
    lose_reply(f, app).await;
    ready.workos.as_ref().unwrap().remove_owner();
    f.now += 91;
    assert!(f.tick().await);
    let review = f.text("SELECT provision_review FROM resources").unwrap();
    assert!(review.contains("membership"));
    suspend_and_stop(f, app).await;
    assert_eq!(f.text("SELECT provision_review FROM resources"), Some(review));
    renew(f);
    assert!(f.text("SELECT action FROM jobs WHERE action = 'resume'").is_none());
    assert!(app.read_only() && f.route().is_none());
}

#[tokio::test]
async fn adopted_team_rechecks_membership_before_lifting_the_fence() {
    let mut ready = ready_for_plan(true).await;
    let (f, app) = (&mut ready.f, &ready.app);
    lose_reply(f, app).await;
    suspend_and_stop(f, app).await;
    ready.workos.as_ref().unwrap().remove_owner();
    renew(f);
    assert!(f.tick().await);
    assert!(f.tick().await);
    assert!(f.text("SELECT provision_review FROM resources").unwrap().contains("membership"));
    assert!(app.read_only() && f.route().is_none());
}

fn freeze(op: &Operation<'_>, sha: &str) -> i64 {
    op.control("freeze", PURCHASE, sha, None).unwrap();
    let status: Value = serde_json::from_str(&op.status().unwrap()).unwrap();
    assert_eq!(status["heldBy"], op.operator);
    status["holdId"].as_i64().unwrap()
}

#[tokio::test]
async fn an_old_thaw_cannot_release_another_operators_hold() {
    let mut r = ready_to_open().await;
    let (f, sha) = (&mut r.f, &r.digest);
    let alice = Operation { operator: "alice", ..operator(f) };
    let bob = Operation { operator: "bob", ..operator(f) };
    assert!(alice.control("freeze", OTHER, sha, None).is_err());
    let old = freeze(&alice, sha);
    assert!(bob.control("freeze", PURCHASE, sha, None).unwrap_err().to_string().contains("alice"));
    alice.control("thaw", PURCHASE, sha, Some(old)).unwrap();
    let current = freeze(&bob, sha);
    assert_ne!(old, current);
    for command in ["thaw", "retry-backup"] {
        assert!(alice.control(command, PURCHASE, sha, Some(old)).is_err());
    }
    assert!(f.tick().await && r.app.read_only() && f.route().is_none());
    bob.control("thaw", PURCHASE, sha, Some(current)).unwrap();
    f.now += 61;
    assert!(f.tick().await && f.route().is_some());
}

#[tokio::test]
async fn opening_even_with_a_lost_reply_rules_out_recovery() {
    let mut r = ready_to_open().await;
    let f = &mut r.f;
    lose_reply(f, &r.app).await;
    let before = operator(f).status().unwrap();
    let error = operator(f).control("freeze", PURCHASE, &r.digest, None).unwrap_err();
    assert!(error.to_string().contains("ordinary suspension"));
    assert_eq!(operator(f).status().unwrap(), before);
    f.now += 91;
    assert!(f.tick().await && f.route().is_some());
    let op = operator(f);
    let before = op.status().unwrap();
    assert!(op.control("freeze", PURCHASE, &r.digest, None).is_err());
    assert_eq!(op.status().unwrap(), before);
    assert!(f.route().is_some() && !r.app.read_only());
}

#[tokio::test]
async fn thaw_cannot_reopen_an_ordinary_suspension_with_a_damaged_file() {
    let mut r = ready_to_open().await;
    assert!(r.f.tick().await);
    suspend_and_stop(&mut r.f, &r.app).await;
    let key = attachment(&r.objects);
    r.objects.lock().unwrap().objects.insert(key, b"wrong".to_vec());
    assert!(operator(&r.f).control("thaw", PURCHASE, &r.digest, Some(1)).is_err());
    assert!(r.app.read_only() && r.f.route().is_none());
}

#[tokio::test]
async fn repair_cannot_recreate_an_owners_deleted_file() {
    let r = ready_to_open().await;
    assert!(r.f.tick().await);
    let id = r
        .app
        .store
        .write(|w| {
            let id = w.first(Table::Storage, &[])?.unwrap()["_id"].as_str().unwrap().to_owned();
            krnl_api::storage::delete(w, &id)?;
            Ok(id)
        })
        .unwrap();
    let key = r.f.worker.storage(WORKSPACE).await.unwrap().object_key(&id);
    assert!(r.objects.lock().unwrap().objects.remove(&key).is_some());
    let repair = Some((id, hex::encode(Sha256::digest(b"hello"))));
    assert!(operator(&r.f).check_files(&r.f.worker, PURCHASE, (r.source)(), &r.digest, 1, repair).await.is_err());
    assert!(!r.objects.lock().unwrap().objects.contains_key(&key));
}

#[tokio::test]
async fn failed_first_lift_rechecks_attachments_before_routing() {
    let mut r = ready_to_open().await;
    let f = &mut r.f;
    let file = attachment(&r.objects);
    let path = krnl_api::hosted::fence_path(r.app.store.path());
    let prior = std::fs::read(&path).unwrap();
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap(); // force the unlink following COMMIT to fail
    assert!(f.tick().await);
    assert!(r.app.read_only() && f.route().is_none());
    assert_eq!(f.step(), Some(Step::Open));
    assert!(r
        .app
        .store
        .read(|view| Ok(view.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM meta WHERE key='cloud_workspace_released')",
            [],
            |row| row.get::<_, bool>(0)
        )?))
        .unwrap());
    std::fs::remove_dir(&path).unwrap();
    std::fs::write(&path, prior).unwrap();
    r.objects.lock().unwrap().objects.remove(&file).unwrap();
    f.now = f.sql(|c| Ok(c.query_row("SELECT run_after FROM jobs WHERE action='provision'", [], |row| row.get(0))?));
    assert!(f.tick().await);

    assert!(r.app.read_only() && f.route().is_none(), "routed despite lost attachment");
}

#[tokio::test]
async fn review_binds_exact_source_owner_and_purchase() {
    let (f, _server, objects) = held().await;
    let d = tempfile::tempdir().unwrap();
    let file = d.path().join("move.gz");
    let sha = export(&file, false);
    let src = |s: &str| Source::Export { email: s.into(), file: file.clone(), inbox: None };
    let op = operator(&f);
    let report = op.stage(&f.worker, PURCHASE, src("alice@example.test"), &sha, None).await.unwrap().unwrap();
    for slug in ["HELLO", "héllo", "hello ", "hеllo", "second"] {
        assert!(op
            .stage(&f.worker, Purchase { slug, ..PURCHASE }, src("alice@example.test"), &sha, None)
            .await
            .is_err());
    }
    for buyer in ["USER_OWNER", "usér_owner"] {
        assert!(op
            .stage(&f.worker, Purchase { buyer, ..PURCHASE }, src("alice@example.test"), &sha, None)
            .await
            .is_err());
    }
    let upper = op.stage(&f.worker, PURCHASE, src("ALICE@EXAMPLE.TEST"), &sha, None).await.unwrap().unwrap();
    assert_ne!(upper, report);
    assert!(op.stage(&f.worker, PURCHASE, src("аlice@example.test"), &sha, None).await.is_err());
    assert!(op.stage(&f.worker, PURCHASE, src("ALICE@EXAMPLE.TEST"), &sha, confirm(&report, false)).await.is_err());
    let status: Value = serde_json::from_str(&op.status().unwrap()).unwrap();
    assert_eq!(status["buyer"], PURCHASE.buyer);
    assert_eq!(status["slug"], PURCHASE.slug);
    assert_eq!(status["workspace"], WORKSPACE.to_string());
    let other = Operation { id: Uuid::new_v4(), ..operator(&f) };
    let id = other.id.to_string();
    f.sql(|c| {
        c.execute("INSERT INTO accounts(id,workos_subject,created_at) VALUES('other','user_else',?1)", [NOW])?;
        c.execute(
            "INSERT INTO workspaces (id,slug,owner_id,display_name,plan,seats,region,billing_state,
                   access_state,observed_state,generation,created_at,billing_access_until)
                   SELECT ?1,'other','other','Other',plan,seats,region,billing_state,access_state,
                   observed_state,generation,created_at,billing_access_until FROM workspaces",
            [&id],
        )?;
        c.execute("INSERT INTO bring_ins(workspace_id,buyer) VALUES (?1,'user_else')", [&id])?;
        c.execute(
            "INSERT INTO resources(workspace_id,provision_generation,provision_step,r2_bucket_name)
                   VALUES (?1,1,'machine','second-bucket')",
            [&id],
        )?;
        check_target(c, &id, NOW, "machine")?;
        Ok(())
    });
    let source = || src("alice@example.test");
    for purchase in [PURCHASE, Purchase { buyer: OTHER.buyer, ..PURCHASE }, Purchase { slug: OTHER.slug, ..PURCHASE }] {
        let error = other.stage(&f.worker, purchase, source(), &sha, confirm(&report, false)).await.unwrap_err();
        assert!(error.to_string().contains("buyer and slug"));
    }
    // Even two holds by one buyer cannot exchange their approvals or slugs.
    f.exec(
        "UPDATE workspaces SET owner_id='owner_account' WHERE slug='other';
            UPDATE bring_ins SET buyer='user_owner'",
    );
    assert!(other.stage(&f.worker, PURCHASE, source(), &sha, None).await.is_err());
    f.exec(
        "UPDATE workspaces SET slug=NULL,access_state='pending_checkout' WHERE slug='hello';
            UPDATE workspaces SET slug='hello' WHERE slug='other'",
    );
    for candidate in [&op, &other] {
        assert!(candidate.stage(&f.worker, PURCHASE, source(), &sha, confirm(&report, false)).await.is_err());
    }
    assert!(objects.lock().unwrap().objects.is_empty());
    assert!(f.text("SELECT pinned_sha256 FROM bring_ins WHERE pinned_sha256 IS NOT NULL").is_none());
    f.exec(
        "UPDATE workspaces SET slug='other' WHERE slug='hello';
            UPDATE workspaces SET slug='hello', access_state='active' WHERE slug IS NULL",
    );
    op.stage(&f.worker, PURCHASE, source(), &sha, confirm(&report, false)).await.unwrap();
    f.exec(
        "UPDATE resources SET provision_step='open', last_verified_backup='b', last_verified_backup_at=1;
            UPDATE workspaces SET owner_id='other' WHERE slug='hello'",
    );
    assert!(op.release(PURCHASE, &sha).is_err());
    assert!(op.release(Purchase { buyer: "user_else", ..PURCHASE }, &sha).is_err());
}

#[tokio::test]
async fn an_unopened_copy_needs_a_verified_repair_before_routing() {
    let mut r = ready_to_open().await;
    let (f, sha) = (&mut r.f, &r.digest);
    let first = f.text("SELECT last_verified_backup FROM resources").unwrap();
    let key = attachment(&r.objects);
    r.objects.lock().unwrap().objects.insert(key.clone(), b"wrong".to_vec());
    f.tick().await;
    assert_eq!(f.step(), Some(Step::Open));
    assert!(f.text("SELECT opening_addr FROM bring_ins").is_none());
    assert!(r.app.read_only() && f.route().is_none());
    let source = r.source;
    let op = operator(f);
    let hold = freeze(&op, sha);
    op.control("retry-backup", PURCHASE, sha, Some(hold)).unwrap();
    f.now += 91;
    f.tick().await;
    assert_eq!(f.step(), Some(Step::VerifyBackup));
    assert_eq!(f.text("SELECT last_verified_backup FROM resources").as_ref(), Some(&first));
    assert!(f.text("SELECT CAST(retention_deadline AS TEXT) FROM workspaces").is_none());
    assert!(r.app.read_only() && f.route().is_none());
    let op = operator(f);
    assert!(op.control("thaw", PURCHASE, sha, Some(hold)).is_err());
    let mut files = op.check_files(&f.worker, PURCHASE, source(), sha, hold, None).await.unwrap();
    assert_eq!(files.len(), 1);
    let mut item = files.pop().unwrap();
    let keys = WorkspaceSecrets::load_escrowed(WORKSPACE, &*f.escrow).await.unwrap();
    let seed = f.text("SELECT seed FROM bring_ins").unwrap().parse().unwrap();
    let addr = "[fdaa:0:1::3]:80".parse().unwrap();
    item.size += 1;
    assert!(f.worker.core.confirm_attachment(addr, keys.admin_token(), (seed, &item)).await.is_err());
    item.size -= 1;
    assert_eq!(item.object, key);
    assert_eq!(item.sha256, hex::encode(Sha256::digest(b"hello")));
    let repair = || Some((item.storage_id.clone(), item.sha256.clone()));
    assert!(op.check_files(&f.worker, PURCHASE, source(), sha, hold - 1, repair()).await.is_err());
    assert!(op
        .check_files(&f.worker, PURCHASE, source(), sha, hold, Some((item.storage_id.clone(), "wrong".into())))
        .await
        .is_err());
    assert_eq!(r.objects.lock().unwrap().objects[&key], b"wrong");
    op.check_files(&f.worker, PURCHASE, source(), sha, hold, repair()).await.unwrap();
    assert_eq!(r.objects.lock().unwrap().objects[&key], b"hello");
    assert_eq!(
        f.text("SELECT group_concat(event || ':' || result) FROM bring_in_audit WHERE result IS NOT NULL").unwrap(),
        "inspect:verified,repair:failed,repair:verified"
    );
    assert_eq!(
        f.text("SELECT storage_id || ':' || expected_sha256 FROM bring_in_audit WHERE event='repair' AND result='verified'"),
        Some(format!("{}:{}", item.storage_id, item.sha256))
    );
    f.now += 91;
    f.tick().await;
    assert_eq!(f.step(), Some(Step::Open));
    assert_ne!(f.text("SELECT last_verified_backup FROM resources").unwrap(), first);
    assert!(r.app.read_only() && f.route().is_none());
    operator(f).control("thaw", PURCHASE, sha, Some(hold)).unwrap();
    assert!(f.tick().await && f.route().is_some());
}

#[tokio::test]
async fn every_operator_command_follows_the_state_table() {
    let (f, _server, _objects) = held().await;
    let id = WORKSPACE.to_string();
    let commands = ["hold", "inventory", "stage", "open", "freeze", "inspect", "repair", "retry-backup", "thaw"];
    for (transition, allowed) in [
        ("UPDATE resources SET provision_step='app'", "hold"),
        ("UPDATE resources SET provision_step='machine'", "inventory stage"),
        ("UPDATE bring_ins SET pinned_sha256=hex(zeroblob(32))", "inventory stage"),
        ("UPDATE bring_ins SET seed='seed',object='file',source_sha256=pinned_sha256", "stage"),
        ("UPDATE resources SET provision_step='open'", "open"),
        ("UPDATE bring_ins SET released=1", "open freeze"),
        (
            "INSERT INTO bring_in_audit(id,workspace_id,occurred_at,operator,event,generation)
          SELECT 77,id,1,'alice','freeze',2 FROM workspaces;
          UPDATE bring_ins SET operator_held=1",
            "inspect repair retry-backup thaw",
        ),
        ("UPDATE resources SET provision_step='verify_backup'", "inspect repair"),
        ("UPDATE resources SET provision_review='review'", ""),
        (
            "UPDATE resources SET provision_step='open',provision_review=NULL;
          UPDATE bring_ins SET operator_held=0, opening_addr='address'",
            "",
        ),
        ("UPDATE resources SET provision_step='complete'", ""),
        ("UPDATE bring_ins SET adopted=1", ""),
        ("UPDATE workspaces SET access_state='suspended'", ""),
        ("UPDATE workspaces SET access_state='deleting'", ""),
    ] {
        f.exec(transition);
        operator(&f).status().unwrap();
        for cmd in commands {
            let permitted = f.sql(|c| Ok(permit(c, &id, cmd, Some(77)).is_ok()));
            assert_eq!(permitted, allowed.split_whitespace().any(|s| s == cmd), "{cmd} after {transition}");
        }
    }
}

#[tokio::test]
async fn an_ordinary_team_resume_cannot_be_frozen_after_a_lost_reply() {
    let mut ready = ready_for_plan(true).await;
    let (f, app) = (&mut ready.f, &ready.app);
    assert!(f.tick().await && f.route().is_some());
    suspend_and_stop(f, app).await;
    let previous = f.text("SELECT last_verified_backup FROM resources").unwrap();
    renew(f);
    assert!(f.tick().await);
    f.exec(
        "CREATE TEMP TRIGGER lose_reply BEFORE UPDATE OF access_state ON workspaces
            WHEN NEW.access_state = 'active' BEGIN SELECT RAISE(ABORT, 'lost resume reply'); END;",
    );
    assert!(f.try_tick().await.unwrap_err().to_string().contains("lost resume reply"));
    f.exec("DROP TRIGGER lose_reply");
    assert!(!app.read_only() && f.route().is_none());
    ready.workos.as_ref().unwrap().remove_owner();
    f.now = f.sql(|c| Ok(c.query_row("SELECT lease_until FROM jobs WHERE action = 'resume'", [], |r| r.get(0))?));
    assert!(f.tick().await);
    assert!(f.text("SELECT lifecycle_review FROM resources").unwrap().contains("membership"));
    let op = operator(f);
    let before = op.status().unwrap();
    assert!(op.control("freeze", PURCHASE, &ready.digest, None).is_err());
    assert_eq!(before, op.status().unwrap());
    for _ in 0..3 {
        assert!(f.tick().await);
        assert!(app.read_only() && f.route().is_none());
    }
    assert_ne!(f.text("SELECT last_verified_backup FROM resources").unwrap(), previous);
    assert_eq!(f.cloud.machine_state(), "stopped");
    assert!(f.text("SELECT lifecycle_review FROM resources").unwrap().contains("membership"));
}
