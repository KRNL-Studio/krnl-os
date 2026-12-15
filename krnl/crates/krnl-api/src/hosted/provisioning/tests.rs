use std::path::{Path, PathBuf};
use std::time::Duration;

use axum::body::{to_bytes, Body};
use axum::http::Method;
use krnl_store::test_support::test_dir;
use serde_json::Value;
use tower::ServiceExt;

use super::*;
use crate::remote_auth::RemoteAuth;
use crate::snapshot;
use crate::storage_s3::tests::{mock_s3, MockS3};
use crate::storage_s3::{S3Client, S3Config};
use crate::Identity;

const KEY: [u8; 32] = [5; 32];
const ID: Uuid = Uuid::from_u128(1);
const ADMIN: &str = "test-workspace-admin-token-00000";
const USER: &str = "test-workspace-member-token-0000";
const PUBLIC_HOST: &str = "solo.krnlcloud.app";

fn workspace(db: &Path, s3: &MockS3, initialise: bool) -> Arc<App> {
    configured_workspace(db, KEY, s3.config(&format!("workspaces/{ID}")), Some(ID), initialise)
}

fn configured_workspace(db: &Path, key: [u8; 32], config: S3Config, id: Option<Uuid>, initialise: bool) -> Arc<App> {
    let store = Store::open(db, &key).unwrap();
    bind_workspace(&store, id, initialise).unwrap();
    let identity = Identity { token_identifier: "local|owner".into(), name: String::new(), email: String::new() };
    let mut app = App::new(store, identity, None);
    let tokens = json!([{ "id": "member", "token": USER, "admin": true }]);
    app.install_remote_auth(RemoteAuth::tokens(&tokens.to_string(), Some(ADMIN)).unwrap());
    app.set_allowed_hosts(vec![PUBLIC_HOST.into()]);
    app.set_provisioned_workspace(id);
    app.allow_shared_export_scratch_for_test();
    app.install_maintenance(key).unwrap();
    app.install_blob_store(config);
    let mut backups = backup::BackupConfig::new(Duration::from_secs(3600), 24).unwrap();
    backups.attempts = 1;
    app.install_backups(backups).unwrap();
    Arc::new(app)
}

async fn ask(app: Arc<App>, method: Method, host: &str, path: &str, token: Option<&str>) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(path).header(header::HOST, host);
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let reply = crate::router(app).oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
    let status = reply.status();
    let json = reply.headers().get(header::CONTENT_TYPE).is_some_and(|value| value == "application/json");
    let body = to_bytes(reply.into_body(), 4096).await.unwrap();
    (status, if json { serde_json::from_slice(&body).unwrap() } else { Value::Null })
}

async fn first(app: Arc<App>) -> (StatusCode, Value) {
    ask(app, Method::POST, HOST, BACKUP_PATH, Some(ADMIN)).await
}

#[tokio::test]
async fn the_provisioning_routes_require_the_private_host_and_workspace_admin_token() {
    let dir = test_dir("krnl-provision-auth-");
    let s3 = mock_s3();
    let app = workspace(&dir.path().join("krnl.db"), &s3, true);
    for (method, path) in [
        (Method::GET, IDENTITY_PATH),
        (Method::POST, BACKUP_PATH),
        (Method::POST, BOOTSTRAP_PATH),
        (Method::POST, EXPORT_PATH),
    ] {
        for token in [None, Some("wrong"), Some(USER), Some(app.token.as_str())] {
            assert_eq!(ask(app.clone(), method.clone(), HOST, path, token).await.0, StatusCode::UNAUTHORIZED);
        }
        assert_eq!(ask(app.clone(), method, PUBLIC_HOST, path, Some(ADMIN)).await.0, StatusCode::NOT_FOUND);
    }
    assert_eq!(
        ask(app.clone(), Method::GET, PUBLIC_HOST, "/?__path=admin/workspace-identity", Some(ADMIN)).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        ask(app, Method::GET, HOST, IDENTITY_PATH, Some(ADMIN)).await,
        (StatusCode::OK, json!({ "workspaceId": ID }))
    );
    assert!(s3.log().is_empty());
}

#[tokio::test]
async fn no_provisioning_routes_are_registered_for_a_legacy_core() {
    let dir = test_dir("krnl-provision-legacy-");
    let s3 = mock_s3();
    let config = s3.config(&format!("workspaces/{ID}"));
    let app = configured_workspace(&dir.path().join("krnl.db"), KEY, config, None, true);
    for (method, path) in [
        (Method::GET, IDENTITY_PATH),
        (Method::POST, BACKUP_PATH),
        (Method::POST, BOOTSTRAP_PATH),
        (Method::POST, EXPORT_PATH),
    ] {
        assert_eq!(ask(app.clone(), method, HOST, path, Some(ADMIN)).await.0, StatusCode::FORBIDDEN);
    }
    assert!(s3.log().is_empty());
}

#[tokio::test]
async fn only_the_private_host_and_admin_bearer_can_change_a_provisioned_fence() {
    let dir = test_dir("krnl-provision-fence-auth-");
    let s3 = mock_s3();
    let app = workspace(&dir.path().join("krnl.db"), &s3, true);
    let set_fence = |host, path, token| {
        let app = app.clone();
        async move {
            let request = Request::post(path)
                .header(header::HOST, host)
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::from(r#"{"readOnly":true}"#))
                .unwrap();
            crate::router(app).oneshot(request).await.unwrap().status()
        }
    };
    for path in [
        FENCE_PATH,
        "/api/health/../admin/fence",
        "/api/health/%2e%2e/admin/fence",
        "/api/admin/%66ence",
        "/api/health?__path=admin%2Ffence",
    ] {
        assert_eq!(set_fence(PUBLIC_HOST, path, USER).await, StatusCode::NOT_FOUND, "{path}");
        assert!(!app.read_only());
    }
    assert_eq!(set_fence(PUBLIC_HOST, FENCE_PATH, ADMIN).await, StatusCode::NOT_FOUND);
    assert_eq!(set_fence(HOST, FENCE_PATH, USER).await, StatusCode::UNAUTHORIZED);
    assert_eq!(set_fence(HOST, FENCE_PATH, ADMIN).await, StatusCode::OK);
    assert!(app.read_only());
}

#[tokio::test]
async fn concurrent_requests_and_a_replay_after_restart_share_one_verified_backup() {
    let dir = test_dir("krnl-provision-backup-");
    let s3 = mock_s3();
    let db = dir.path().join("krnl.db");
    let app = workspace(&db, &s3, true);
    let (check, checking) = tokio::sync::oneshot::channel();
    let (resume, waiting) = std::sync::mpsc::channel();
    s3.state.lock().unwrap().before_head = Some(Box::new(move || {
        check.send(()).unwrap();
        waiting.recv().unwrap();
    }));
    let mut running = tokio::spawn(first(app.clone()));
    tokio::select! {
        check = checking => check.unwrap(),
        early = &mut running => panic!("backup stopped before verification: {:?}", early.unwrap()),
    }
    let retry = first(app.clone());
    tokio::pin!(retry);
    assert!(futures_util::poll!(retry.as_mut()).is_pending());
    resume.send(()).unwrap();
    let done = running.await.unwrap();
    assert_eq!(done.0, StatusCode::OK);
    assert_eq!(retry.await, done);

    let reference = done.1["reference"].as_str().unwrap();
    let log = s3.log();
    assert_eq!(log.iter().filter(|line| line.starts_with("PUT ")).count(), 2);
    assert_eq!(s3.keys(), [reference.to_owned(), format!("{reference}.ok")]);
    let client = S3Client::new(s3.config(&format!("workspaces/{ID}")));
    assert_eq!(done.1["createdAt"], backup::created_ms(&client, reference).unwrap() / 1000);
    assert_eq!(first(app.clone()).await, done);
    drop(app);
    assert_eq!(first(workspace(&db, &s3, false)).await, done);
    let replay = s3.log();
    let expected_get = format!("GET /{}/{reference}", s3.bucket);
    assert_eq!(replay[log.len()..].iter().filter(|request| *request == &expected_get).count(), 2);
    assert!(replay[log.len()..].iter().all(|request| !request.starts_with("PUT ")));

    // The backup itself contains the pending reference. Start from a restored copy to cover
    // a restart after the marker was written but before the receipt committed.
    let restored = dir.path().join("restored.db");
    backup::restore_latest(&client, &restored, &KEY, false).unwrap();
    assert_eq!(first(workspace(&restored, &s3, false)).await, done);
    assert_eq!(s3.log().iter().filter(|line| line.starts_with("PUT ")).count(), 2);
}

#[tokio::test]
async fn a_hosted_restore_checks_the_binding_before_installing() {
    let dir = test_dir("krnl-provision-restore-");
    let s3 = mock_s3();
    assert_eq!(first(workspace(&dir.path().join("source.db"), &s3, true)).await.0, StatusCode::OK);
    let client = S3Client::new(s3.config(&format!("workspaces/{ID}")));
    let (db, lock) = snapshot::lock_destination(&dir.path().join("restored.db")).unwrap();
    let options = backup::RestoreOptions::default();
    let err = backup::restore_locked(&client, lock, &db, &KEY, &options, true, None).err().unwrap();
    assert!(err.to_string().contains("KRNL_CLOUD_WORKSPACE_ID is missing"));
    assert!(!db.exists());

    let (_, lock) = snapshot::lock_destination(&db).unwrap();
    let err = backup::restore_locked(&client, lock, &db, &KEY, &options, true, Some(Uuid::from_u128(2))).err().unwrap();
    assert!(err.to_string().contains("workspace ID differs"));
    assert!(!db.exists());

    let (_, lock) = snapshot::lock_destination(&db).unwrap();
    let (_, store) = backup::restore_locked(&client, lock, &db, &KEY, &options, true, Some(ID)).unwrap();
    bind_workspace(&store, Some(ID), false).unwrap();
}

#[tokio::test]
async fn a_receipt_is_only_reused_for_the_same_bucket_and_prefix() {
    let dir = test_dir("krnl-provision-destination-");
    let db = dir.path().join("krnl.db");
    let original = mock_s3();
    let (status, receipt) = first(workspace(&db, &original, true)).await;
    assert_eq!(status, StatusCode::OK);

    let other_bucket = mock_s3();
    let prefix = format!("workspaces/{ID}");
    let app = configured_workspace(&db, KEY, other_bucket.config(&prefix), Some(ID), false);
    let (status, moved) = first(app).await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(moved["reference"], receipt["reference"]);
    assert!(other_bucket.object(moved["reference"].as_str().unwrap()).is_some());

    let app = configured_workspace(&db, KEY, other_bucket.config("new-prefix"), Some(ID), false);
    let (status, moved_again) = first(app).await;
    assert_eq!(status, StatusCode::OK);
    let reference = moved_again["reference"].as_str().unwrap();
    assert!(reference.starts_with("new-prefix/backups/"));
    assert!(other_bucket.object(reference).is_some());
}

#[tokio::test]
async fn snapshot_import_discards_receipts_and_a_rekeyed_copy_cannot_replay_them() {
    let dir = test_dir("krnl-provision-rekey-");
    let s3 = mock_s3();
    let db = dir.path().join("krnl.db");
    let app = workspace(&db, &s3, true);
    let (status, receipt) = first(app.clone()).await;
    assert_eq!(status, StatusCode::OK);
    let meta = "cloud_first_backup_verified";
    let pending = "cloud_first_backup_pending";
    let value: String = app
        .store
        .read(|r| Ok(r.conn().query_row("SELECT value FROM meta WHERE key = ?1", [meta], |row| row.get(0))?))
        .unwrap();
    app.store
        .write(|w| {
            w.conn().execute("INSERT INTO meta VALUES (?1, ?2)", (pending, &value))?;
            Ok(())
        })
        .unwrap();
    let bundle = dir.path().join("portable.krnl");
    snapshot::export(&db, &KEY, &bundle, snapshot::ExportOptions::default()).unwrap();
    drop(app);

    let imported = dir.path().join("imported.db");
    let other_key = [8; 32];
    snapshot::import(
        &bundle,
        &imported,
        &other_key,
        snapshot::ImportOptions { snapshot_key: Some(&KEY), ..Default::default() },
    )
    .unwrap();
    let app = configured_workspace(&imported, other_key, s3.config(&format!("workspaces/{ID}")), Some(ID), false);
    app.store
        .write(|w| {
            let conn = w.conn();
            let count: i64 =
                conn.query_row("SELECT count(*) FROM meta WHERE key IN (?1, ?2)", [meta, pending], |row| row.get(0))?;
            assert_eq!(count, 0);
            // Simulate a rekey outside snapshot import, where the old metadata was left in place.
            conn.execute("INSERT INTO meta VALUES (?1, ?3), (?2, ?3)", (meta, pending, &value))?;
            Ok(())
        })
        .unwrap();
    let (status, replaced) = first(app).await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(replaced["reference"], receipt["reference"]);
    assert!(s3.object(replaced["reference"].as_str().unwrap()).is_some());
}

#[tokio::test]
async fn a_failed_upload_or_verification_never_returns_a_receipt() {
    let dir = test_dir("krnl-provision-backup-failure-");
    for verify_failed in [false, true] {
        let s3 = mock_s3();
        let app = workspace(&dir.path().join(format!("{verify_failed}.db")), &s3, true);
        {
            let mut mock = s3.state.lock().unwrap();
            mock.fail_next = usize::from(!verify_failed);
            mock.wrong_range = verify_failed;
        }
        assert_eq!(
            first(app.clone()).await,
            (StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "backup_unavailable" }))
        );
        assert!(s3.keys().iter().all(|key| !key.ends_with(".ok")));
        s3.state.lock().unwrap().wrong_range = false;
        let done = first(app.clone()).await;
        assert_eq!(done.0, StatusCode::OK);
        assert_eq!(first(app).await, done);
    }
}

#[tokio::test]
async fn a_final_backup_is_fresh_and_requires_the_durable_private_fence() {
    let dir = test_dir("krnl-provision-final-");
    let s3 = mock_s3();
    let db = dir.path().join("krnl.db");
    let app = workspace(&db, &s3, true);
    let first = first(app.clone()).await;
    assert_eq!(first.0, StatusCode::OK);
    assert_eq!(
        ask(app.clone(), Method::POST, HOST, FINAL_BACKUP_PATH, Some(ADMIN)).await.0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        ask(app.clone(), Method::POST, PUBLIC_HOST, FINAL_BACKUP_PATH, Some(ADMIN)).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(ask(app.clone(), Method::POST, HOST, FINAL_BACKUP_PATH, Some(USER)).await.0, StatusCode::UNAUTHORIZED);

    let set_fence = |app, token, on| async move {
        let request = Request::post(FENCE_PATH)
            .header(header::HOST, HOST)
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::from(json!({ "readOnly": on }).to_string()))
            .unwrap();
        crate::router(app).oneshot(request).await.unwrap().status()
    };
    assert_eq!(set_fence(app.clone(), USER, true).await, StatusCode::UNAUTHORIZED);
    // A row written after the first backup must survive restoration of the final backup.
    app.store
        .write(|w| {
            w.conn().execute("INSERT INTO meta VALUES ('final_backup_test', 'new')", [])?;
            Ok(())
        })
        .unwrap();
    assert_eq!(set_fence(app.clone(), ADMIN, true).await, StatusCode::OK);
    drop(app);
    let app = workspace(&db, &s3, false);
    assert!(app.read_only());
    let final_copy = ask(app.clone(), Method::POST, HOST, FINAL_BACKUP_PATH, Some(ADMIN)).await;
    assert_eq!(final_copy.0, StatusCode::OK);
    assert_ne!(final_copy.1["reference"], first.1["reference"]);
    let client = S3Client::new(s3.config(&format!("workspaces/{ID}")));
    let restored = dir.path().join("restored.db");
    let reference = final_copy.1["reference"].as_str().unwrap();
    assert!(s3.keys().contains(&format!("{reference}.ok")));
    // Remove the first copy from inventory so selection is independent of the backup clock.
    let original = first.1["reference"].as_str().unwrap();
    client.delete(&format!("{original}.ok")).unwrap();
    backup::restore_latest(&client, &restored, &KEY, false).unwrap();
    let restored = Store::open(&restored, &KEY).unwrap();
    let row = restored
        .read(|r| {
            Ok(r.conn()
                .query_row("SELECT value FROM meta WHERE key = 'final_backup_test'", [], |r| r.get::<_, String>(0))?)
        })
        .unwrap();
    assert_eq!(row, "new");
    assert_eq!(set_fence(app.clone(), ADMIN, false).await, StatusCode::OK);
    assert!(!app.read_only());
}

#[tokio::test]
async fn portable_snapshot_can_rebind_its_owner_when_device_bindings_are_stripped() {
    let dir = test_dir("krnl-portable-owner-");
    let s3 = mock_s3();
    let app = workspace(&dir.path().join("source.db"), &s3, true);
    let owner = app
        .store
        .write(|w| {
            let fields = crate::functions::fields;
            let owner =
                w.insert(Table::Users, fields(json!({"name": "Owner", "tokenIdentifier": "workos|user_owner"})))?;
            let workspace = w.insert(Table::Workspaces, fields(json!({"name": "Fixture", "createdBy": owner})))?;
            w.insert(
                Table::Members,
                fields(json!({"userId": owner, "workspaceId": workspace, "role": "owner", "kind": "human"})),
            )?;
            krnl_store::sign_in::bind(w, "workos|user_owner", &owner, krnl_store::sign_in::Via::Ensure)?;
            Ok(owner)
        })
        .unwrap();
    let export = Uuid::from_u128(100);
    let attempt = Uuid::from_u128(101);
    let unlock = [22; 32];
    let core = app.clone();
    tokio::task::spawn_blocking(move || backup::live_portable_export(&core, export, attempt, &unlock))
        .await
        .unwrap()
        .unwrap();
    let blobs = S3Client::new(s3.config(&format!("workspaces/{ID}")));
    let archive = dir.path().join("export.krnl");
    let object = backup::portable_object(&blobs, export, attempt);
    std::fs::write(&archive, s3.object(&object).unwrap()).unwrap();
    let restored = dir.path().join("destination.db");
    let options = snapshot::ImportOptions {
        snapshot_key: Some(&unlock),
        rebind: Some("auto:local".parse().unwrap()),
        ..Default::default()
    };
    let outcome = snapshot::import(&archive, &restored, &KEY, options).unwrap();
    assert_eq!(outcome.rebound.unwrap().user_id, owner);
    let sign_ins = snapshot::sign_ins(&restored, &KEY).unwrap();
    assert_eq!(sign_ins.as_array().unwrap().len(), 1);
    assert!(sign_ins[0]["tokenIdentifier"].as_str().unwrap().starts_with("local|"));
    assert_eq!(sign_ins[0]["userId"], owner);
}

#[tokio::test]
async fn normalised_export_aliases_return_not_found_before_the_fence_or_head_guard() {
    let dir = test_dir("krnl-export-alias-");
    let s3 = mock_s3();
    let app = workspace(&dir.path().join("krnl.db"), &s3, true);
    let request = Request::post(FENCE_PATH)
        .header(header::HOST, HOST)
        .header(header::AUTHORIZATION, format!("Bearer {ADMIN}"))
        .body(Body::from(r#"{"readOnly":true}"#))
        .unwrap();
    assert_eq!(crate::router(app.clone()).oneshot(request).await.unwrap().status(), StatusCode::OK);
    assert!(app.read_only());
    for method in [Method::POST, Method::HEAD] {
        for alias in [
            "/api/health/../admin/export",
            "/api/health/%2e%2e/admin/export",
            "/api/admin/%65xport",
            "/api/admin//export/",
            "/api/health?__path=admin%2Fexport",
        ] {
            for host in [HOST, PUBLIC_HOST] {
                assert_eq!(
                    ask(app.clone(), method.clone(), host, alias, Some(ADMIN)).await.0,
                    StatusCode::NOT_FOUND,
                    "{method} {host} {alias}"
                );
            }
        }
    }
    assert!(s3.log().is_empty());
}

#[tokio::test]
async fn live_export_checks_attachment_space_before_hydration() {
    let dir = test_dir("krnl-export-space-");
    let s3 = mock_s3();
    let db = dir.path().join("krnl.db");
    let app = workspace(&db, &s3, true);
    let above_live_capacity = snapshot::available_bytes(dir.path()).unwrap() + 1;
    let file = json!({"store": "r2", "size": above_live_capacity, "key": "large-object"});
    app.store
        .write(|w| {
            w.conn()
                .execute("INSERT INTO _storage (id, created, doc) VALUES ('too-large', 1, ?1)", [file.to_string()])?;
            Ok(())
        })
        .unwrap();
    let error = tokio::task::spawn_blocking({
        let app = app.clone();
        move || backup::live_portable_export(&app, Uuid::from_u128(102), Uuid::from_u128(103), &[22; 32])
    })
    .await
    .unwrap()
    .err()
    .unwrap();
    assert!(error.to_string().contains("bytes of scratch space"), "{error:#}");
    assert!(s3.log().is_empty());
    assert_eq!(
        std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains("portable"))
            .count(),
        0
    );
    app.store
        .write(|w| {
            w.conn().execute("DELETE FROM _storage WHERE id = 'too-large'", [])?;
            Ok(())
        })
        .unwrap();
}

async fn create_test_portable_archive(app: Arc<App>, dir: &Path, s3: &MockS3, key: [u8; 32]) -> PathBuf {
    let export = Uuid::from_u128(104);
    let attempt = Uuid::from_u128(105);
    tokio::task::spawn_blocking(move || backup::live_portable_export(&app, export, attempt, &key))
        .await
        .unwrap()
        .unwrap();
    let blobs = S3Client::new(s3.config(&format!("workspaces/{ID}")));
    let path = dir.join("export.krnl");
    std::fs::write(&path, s3.object(&backup::portable_object(&blobs, export, attempt)).unwrap()).unwrap();
    path
}

#[tokio::test]
async fn portable_archive_scrubs_both_legacy_release_shapes_and_their_history() {
    let dir = test_dir("krnl-export-release-scrub-");
    let s3 = mock_s3();
    let app = workspace(&dir.path().join("source.db"), &s3, true);
    const CREDENTIAL: &str = "v1.fixture-sealed-release-envelope";
    const TOKEN: &str = "fixture-legacy-release-token-id";
    let link = json!({"productId": "release", "origin": "https://changes.example.test",
                      "credential": CREDENTIAL, "tokenId": TOKEN});
    app.store
        .write(|w| {
            let conn = w.conn();
            for (id, shape) in [("legacy-object", link.clone()), ("legacy-array", json!([link]))] {
                conn.execute(
                    "INSERT INTO projects (id, created, doc) VALUES (?1, 1, ?2)",
                    (id, json!({"whatChanged":shape}).to_string()),
                )?;
                conn.execute(
                    "INSERT INTO ops (hlc, tbl, id, field, value) VALUES (?1, ?2, ?1, 'whatChanged', ?3)",
                    (id, Table::Projects.number(), shape.to_string()),
                )?;
                conn.execute(
                    "INSERT INTO legacy_sync_exclusions SELECT op_id FROM legacy_sync_ops WHERE id = ?1",
                    [id],
                )?;
            }
            conn.execute(
                "INSERT INTO productCredentials VALUES ('releases', 'legacy-array', 'release',
             'https://changes.example.test', ?1, ?2, 1)",
                (CREDENTIAL, TOKEN),
            )?;
            Ok(())
        })
        .unwrap();
    let key = [22; 32];
    let archive = create_test_portable_archive(app, dir.path(), &s3, key).await;
    let decoded = backup::open_portable_export(&archive, &archive, &key, 16 * 1024 * 1024).unwrap().unwrap();
    let bundle = std::fs::read(&decoded.0).unwrap();
    let manifest_bytes = u32::from_le_bytes(bundle[12..16].try_into().unwrap()) as usize;
    let raw = dir.path().join("decoded.db");
    std::fs::write(&raw, &bundle[16 + manifest_bytes..]).unwrap();
    let conn = snapshot::open_keyed(&raw, &key, krnl_store::rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    for (id, field) in [("legacy-array", "$.whatChanged[0].productId"), ("legacy-object", "$.whatChanged.productId")] {
        let product: String = conn
            .query_row("SELECT json_extract(doc, ?2) FROM projects WHERE id = ?1", (id, field), |r| r.get(0))
            .unwrap();
        assert_eq!(product, "release");
    }
    for sql in [
        "SELECT count(*) FROM projects WHERE instr(doc, ?1) OR instr(doc, ?2)",
        "SELECT count(*) FROM ops WHERE instr(value, ?1) OR instr(value, ?2)",
        "SELECT count(*) FROM sync_journal_v2 WHERE instr(CAST(op_id AS TEXT), ?1) OR instr(CAST(op_id AS TEXT), ?2)",
        "SELECT count(*) FROM legacy_sync_exclusions WHERE instr(CAST(op_id AS TEXT), hex(?1)) OR instr(CAST(op_id AS TEXT), hex(?2))",
        "SELECT count(*) FROM productCredentials WHERE credential = ?1 OR tokenId = ?2",
    ] {
        assert_eq!(conn.query_row(sql, (CREDENTIAL, TOKEN), |r| r.get::<_, i64>(0)).unwrap(), 0, "{sql}");
    }
}

#[tokio::test]
async fn portable_archive_leaves_out_the_profiles_own_dev_mode_keys() {
    let dir = test_dir("krnl-export-devmode-keys-");
    let s3 = mock_s3();
    let app = workspace(&dir.path().join("source.db"), &s3, true);
    app.store
        .write(|w| Ok(w.conn().execute("INSERT INTO meta VALUES ('devmode_keys', 'fixture-private-key-set')", [])?))
        .unwrap();
    let key = [22; 32];
    let archive = create_test_portable_archive(app, dir.path(), &s3, key).await;
    let decoded = backup::open_portable_export(&archive, &archive, &key, 16 * 1024 * 1024).unwrap().unwrap();
    let bundle = std::fs::read(&decoded.0).unwrap();
    let manifest_bytes = u32::from_le_bytes(bundle[12..16].try_into().unwrap()) as usize;
    let raw = dir.path().join("decoded.db");
    std::fs::write(&raw, &bundle[16 + manifest_bytes..]).unwrap();
    let conn = snapshot::open_keyed(&raw, &key, krnl_store::rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let kept: i64 = conn.query_row("SELECT count(*) FROM meta WHERE key = 'devmode_keys'", [], |r| r.get(0)).unwrap();
    assert_eq!(kept, 0);
}

#[tokio::test]
async fn portable_import_keeps_a_github_pull_request_visible_on_its_issue() {
    let dir = test_dir("krnl-export-github-link-");
    let s3 = mock_s3();
    let app = workspace(&dir.path().join("source.db"), &s3, true);
    let issue = app
        .store
        .write(|w| {
            let fields = crate::functions::fields;
            let owner = w.insert(Table::Users, fields(json!({"name": "Owner", "tokenIdentifier": "local|owner"})))?;
            krnl_store::sign_in::bind(w, "local|owner", &owner, krnl_store::sign_in::Via::Ensure)?;
            let workspace = w.insert(Table::Workspaces, fields(json!({"name": "Fixture", "createdBy": owner})))?;
            w.insert(
                Table::Members,
                fields(json!({"userId": owner, "workspaceId": workspace, "role": "owner", "kind": "human"})),
            )?;
            let project = w.insert(Table::Projects, fields(json!({"workspaceId": workspace, "name": "Fixture"})))?;
            let issue = w.insert(
                Table::Issues,
                fields(json!({"workspaceId": workspace, "projectId": project, "title": "Linked issue"})),
            )?;
            w.insert(
                Table::GithubLinks,
                fields(json!({
                    "issueId": issue, "projectId": project, "kind": "pull", "repo": "fixture/repo",
                    "title": "Fix fixture", "url": "https://github.com/fixture/repo/pull/5", "number": 5, "at": 1,
                    "credential": "fixture-github-credential", "tokenId": "fixture-github-token-id",
                })),
            )?;
            Ok(issue)
        })
        .unwrap();
    let unlock = [22; 32];
    let archive = create_test_portable_archive(app, dir.path(), &s3, unlock).await;
    let restored = dir.path().join("destination.db");
    snapshot::import(
        &archive,
        &restored,
        &KEY,
        snapshot::ImportOptions {
            snapshot_key: Some(&unlock),
            rebind: Some("auto:local".parse().unwrap()),
            ..Default::default()
        },
    )
    .unwrap();
    let restored = krnl_store::Store::open(&restored, &KEY).unwrap();
    let identity = Identity {
        token_identifier: format!("local|{}", restored.device()),
        name: String::new(),
        email: String::new(),
    };
    let restored = App::new(restored, identity, None);
    let Some(crate::functions::Run::Query(query)) = crate::functions::find("github:issueLinks", "query") else {
        panic!("GitHub issue links query is missing");
    };
    let links = restored.store.read(|r| {
        let credential_fields: i64 = r.conn().query_row(
            "SELECT count(*) FROM githubLinks WHERE doc -> '$.credential' IS NOT NULL OR doc -> '$.tokenId' IS NOT NULL",
            [], |r| r.get(0),
        )?;
        assert_eq!(credential_fields, 0);
        Ok(query(&Ctx::new(&restored, &restored.identity), r, json!({ "issueId": issue }))?.into_inner())
    }).unwrap();
    assert_eq!(links.as_array().unwrap().len(), 1);
    assert_eq!(links[0]["title"], "Fix fixture");
    assert_eq!(links[0]["url"], "https://github.com/fixture/repo/pull/5");
    assert_eq!(links[0]["number"], 5);
}

#[tokio::test]
async fn portable_import_rematerialises_release_metadata_from_a_scrubbed_v2_journal() {
    let dir = test_dir("krnl-export-v2-releases-");
    let s3 = mock_s3();
    let app = workspace(&dir.path().join("source.db"), &s3, true);
    let links = json!([
        {"productId": "release", "origin": "https://changes.example.test", "repo": "fixture/releases"},
        {"productId": "another", "origin": "https://changes.example.test/second"}
    ]);
    let mut legacy = links.clone();
    legacy[0]["credential"] = json!("synthetic-release-credential");
    legacy[1]["tokenId"] = json!("synthetic-release-token-id");
    let project = app
        .store
        .write(|w| {
            let fields = crate::functions::fields;
            w.enable_sync_capture_v2([3; 32])?;
            let owner = w.insert(Table::Users, fields(json!({"name": "Owner", "tokenIdentifier": "local|owner"})))?;
            krnl_store::sign_in::bind(w, "local|owner", &owner, krnl_store::sign_in::Via::Ensure)?;
            let workspace = w.insert(Table::Workspaces, fields(json!({"name": "Fixture", "createdBy": owner})))?;
            w.insert(
                Table::Members,
                fields(json!({"userId": owner, "workspaceId": workspace, "role": "owner", "kind": "human"})),
            )?;
            w.insert(
                Table::Projects,
                fields(json!({"workspaceId": workspace, "name": "Fixture", "whatChanged": legacy})),
            )
        })
        .unwrap();
    let unlock = [22; 32];
    let archive = create_test_portable_archive(app, dir.path(), &s3, unlock).await;
    let restored = dir.path().join("restored.db");
    snapshot::import(
        &archive,
        &restored,
        &KEY,
        snapshot::ImportOptions {
            snapshot_key: Some(&unlock),
            rebind: Some("auto:local".parse().unwrap()),
            ..Default::default()
        },
    )
    .unwrap();
    let store = Store::open(&restored, &KEY).unwrap();
    store
        .write(|w| {
            assert_eq!(w.get(Table::Projects, &project)?.unwrap()["whatChanged"], links);
            // Force the imported project to be rebuilt from the same eligible operations.
            w.conn().execute("delete from projects where id = ?1", [&project])?;
            assert!(w.rematerialize_if_journaled_v2(Table::Projects, &project)?);
            assert_eq!(w.get(Table::Projects, &project)?.unwrap()["whatChanged"], links);
            for sql in [
                "select doc from projects where id = ?1",
                "select group_concat(cast(op_id as text)) from sync_journal_v2 where id = ?1",
                "select group_concat(mutation) from sync_outbox_rows_v2 where id = ?1",
            ] {
                let text: String = w.conn().query_row(sql, [&project], |row| row.get(0))?;
                for secret in ["credential", "tokenId", "synthetic-release-credential", "synthetic-release-token-id"] {
                    assert!(!text.contains(secret), "{sql} retained a release credential");
                }
            }
            Ok(())
        })
        .unwrap();
}
