use std::future::Future;
use std::path::{Path, PathBuf};
use std::task::{Context, Waker};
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
        (Method::POST, PEOPLE_PATH),
        (Method::POST, EXPORT_PATH),
        (Method::POST, SLEEP_PATH),
        (Method::POST, PREPARE_UPDATE_PATH),
        (Method::POST, UPDATE_BACKUP_PATH),
        (Method::GET, VITALS_PATH),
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
        ask(app.clone(), Method::GET, HOST, IDENTITY_PATH, Some(ADMIN)).await,
        (StatusCode::OK, json!({ "workspaceId": ID }))
    );
    // KRNL Cloud takes this answer for a core older than the route (krnl-cloud provisioning/core.rs).
    assert_eq!(ask(app, Method::POST, HOST, "/api/admin/newer", Some(ADMIN)).await.0, StatusCode::FORBIDDEN);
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
        (Method::POST, PEOPLE_PATH),
        (Method::POST, EXPORT_PATH),
        (Method::POST, SLEEP_PATH),
        (Method::POST, PREPARE_UPDATE_PATH),
        (Method::POST, UPDATE_BACKUP_PATH),
        (Method::GET, VITALS_PATH),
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
async fn a_final_backup_nobody_waited_for_is_collected_by_the_next_request() {
    let dir = test_dir("krnl-provision-final-again-");
    let s3 = mock_s3();
    let app = workspace(&dir.path().join("krnl.db"), &s3, true);
    let copies = || s3.keys().iter().filter(|key| key.ends_with(".zenc")).count();
    let ask = || ask(app.clone(), Method::POST, HOST, FINAL_BACKUP_PATH, Some(ADMIN));
    app.set_read_only(true).unwrap();

    // Three ask while the core is busy, and one of them hangs up. Only the first has a thread waiting.
    let busy = app.fence.transition.lock().unwrap();
    let mut asked: Vec<_> = (0..3).map(|_| Box::pin(ask())).collect();
    for one in &mut asked {
        assert!(one.as_mut().poll(&mut Context::from_waker(Waker::noop())).is_pending());
    }
    while app.shutdown.blocking() == 0 {
        std::thread::yield_now();
    }
    assert_eq!(app.shutdown.blocking(), 1);
    drop(asked.remove(1));
    drop(busy);
    let last = asked.pop().unwrap();
    let (first, last) = tokio::join!(asked.pop().unwrap(), last);
    assert_eq!(first.0, StatusCode::OK);
    assert_eq!((last, copies()), (first.clone(), 1));

    // A copy that is no longer there as it was made is not handed out again.
    let object = first.1["reference"].as_str().unwrap().to_owned();
    s3.state.lock().unwrap().objects.get_mut(&object).unwrap().pop();
    let second = ask().await;
    assert_eq!((second.0, copies()), (StatusCode::OK, 2));
    assert_ne!(second, first);
    s3.state.lock().unwrap().objects.remove(&format!("{}.ok", second.1["reference"].as_str().unwrap()));
    let third = ask().await;
    assert_eq!((third.0, copies()), (StatusCode::OK, 3));
    assert_ne!(third, second);

    // KRNL Cloud takes no receipt older than 15 minutes for an upgrade or a restore.
    let after = |minutes: i64| {
        let at = jiff::Timestamp::from_second(third.1["createdAt"].as_i64().unwrap() + minutes * 60).unwrap();
        backup::final_once(&app, at).unwrap().object
    };
    assert_eq!((after(13), copies()), (third.1["reference"].as_str().unwrap().to_owned(), 3));
    let object = after(14);
    assert_eq!((object == third.1["reference"].as_str().unwrap(), copies()), (false, 4));

    // Behind another fence there may be new writes, so it makes a new one.
    app.set_read_only(false).unwrap();
    app.set_read_only(true).unwrap();
    let fourth = ask().await;
    assert_eq!((fourth.0, copies()), (StatusCode::OK, 5));
    assert_ne!(fourth.1["reference"].as_str().unwrap(), object);
}

#[tokio::test]
async fn an_update_waits_behind_the_fence_only_for_the_last_changes() {
    let dir = test_dir("krnl-provision-update-");
    let s3 = mock_s3();
    let db = dir.path().join("krnl.db");
    let post = |app: &Arc<App>, path| ask(app.clone(), Method::POST, HOST, path, Some(ADMIN));
    let wholes = || s3.keys().iter().filter(|key| key.ends_with(".krnl-db.zenc")).count();
    let write = |app: &App, name: &str| {
        let sql = format!("INSERT INTO meta VALUES ('update_test_{name}', 'x')");
        app.store.write(|w| Ok(w.conn().execute_batch(&sql)?)).unwrap();
    };
    let names = |db: &Path| -> Vec<String> {
        let conn = snapshot::open_keyed(db, &KEY, snapshot::read_write()).unwrap();
        let mut read = conn.prepare("SELECT key FROM meta WHERE key LIKE 'update_test_%' ORDER BY 1").unwrap();
        let rows = read.query_map([], |row| row.get(0)).unwrap();
        rows.collect::<krnl_store::rusqlite::Result<_>>().unwrap()
    };

    // A core that sends no changes says that it cannot, and makes the whole copy it always made.
    let app = workspace(&db, &s3, true);
    let refused = post(&app, PREPARE_UPDATE_PATH).await;
    assert_eq!(refused, (StatusCode::CONFLICT, json!({ "error": "whole_backup_needed" })));
    assert_eq!(post(&app, UPDATE_BACKUP_PATH).await.0, StatusCode::SERVICE_UNAVAILABLE, "it needs the fence");
    assert_eq!(wholes(), 0);
    app.set_read_only(true).unwrap();
    let whole = post(&app, UPDATE_BACKUP_PATH).await;
    assert_eq!((whole.0, wholes()), (StatusCode::OK, 1));
    assert_eq!(post(&app, FINAL_BACKUP_PATH).await, whole);
    app.set_read_only(false).unwrap();
    drop(app);

    let app = sending_changes(&db, &s3);
    write(&app, "before");
    let prepared = post(&app, PREPARE_UPDATE_PATH).await;
    assert_eq!((prepared.0, wholes()), (StatusCode::OK, 2));
    assert!(!app.read_only(), "people still write");
    write(&app, "meanwhile");
    app.set_read_only(true).unwrap();
    assert_eq!(post(&app, PREPARE_UPDATE_PATH).await.0, StatusCode::CONFLICT, "it is too late for one now");
    let done = post(&app, UPDATE_BACKUP_PATH).await;
    assert_eq!((done.0, wholes()), (StatusCode::OK, 2));
    let reference = done.1["reference"].as_str().unwrap();
    assert!(reference.starts_with(&format!("workspaces/{ID}/changes/")), "{reference}");
    assert!(done.1["createdAt"].as_i64().unwrap() >= prepared.1["createdAt"].as_i64().unwrap());

    let client = S3Client::new(s3.config(&format!("workspaces/{ID}")));
    for (n, (object, expected)) in [
        (reference, vec!["update_test_before", "update_test_meanwhile"]),
        (prepared.1["reference"].as_str().unwrap(), vec!["update_test_before"]),
    ]
    .into_iter()
    .enumerate()
    {
        let restored = dir.path().join(format!("restored-{n}.db"));
        let options = backup::RestoreOptions { backup: Some(object.into()), ..Default::default() };
        backup::restore(&client, &restored, &KEY, &options).unwrap();
        assert_eq!(names(&restored), expected);
    }

    // Asked again behind the same fence, it makes a whole copy: the first answer may have been lost.
    let again = post(&app, UPDATE_BACKUP_PATH).await;
    assert_eq!((again.0, wholes()), (StatusCode::OK, 3));
}

/// The workspace at `db`, on a core that sends what changed between its backups.
fn sending_changes(db: &Path, s3: &MockS3) -> Arc<App> {
    let app = workspace(db, s3, false);
    let mut app = Arc::try_unwrap(app).ok().expect("nobody else has it yet");
    app.backups = Default::default();
    let mut config = backup::BackupConfig::new(Duration::from_secs(3600), 24).unwrap();
    config.attempts = 1;
    config.changes = Some(Duration::from_secs(30));
    app.install_backups(config).unwrap();
    Arc::new(app)
}

/// A backup of the workspace, which runs until what this returns is called.
fn backing_up(app: &Arc<App>) -> impl FnOnce() {
    let app = app.clone();
    let (began, running) = std::sync::mpsc::channel();
    let (end, ended) = std::sync::mpsc::channel::<()>();
    let backup = std::thread::spawn(move || {
        let _running = app.backup_gc.idle().unwrap();
        began.send(()).unwrap();
        ended.recv().ok();
    });
    running.recv().unwrap();
    move || {
        drop(end);
        backup.join().unwrap();
    }
}

#[tokio::test]
async fn a_workspace_that_cannot_be_fenced_stays_writable() {
    let dir = test_dir("krnl-provision-fence-busy-");
    let s3 = mock_s3();
    let db = dir.path().join("krnl.db");
    let app = workspace(&db, &s3, true);
    let fence_file = crate::hosted::fence_path(&db);
    let set_fence = |on: bool| {
        let app = app.clone();
        async move {
            let request = Request::post(FENCE_PATH)
                .header(header::HOST, HOST)
                .header(header::AUTHORIZATION, format!("Bearer {ADMIN}"))
                .body(Body::from(json!({ "readOnly": on }).to_string()))
                .unwrap();
            let response = crate::router(app).oneshot(request).await.unwrap();
            let status = response.status();
            let body = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
            (status, serde_json::from_slice::<Value>(&body).unwrap())
        }
    };

    // Its own backup is running: it says so at once, and nothing changes.
    let end_backup = backing_up(&app);
    let (status, body) = set_fence(true).await;
    assert_eq!((status, &body["error"], &body["readOnly"]), (StatusCode::CONFLICT, &json!("busy"), &json!(false)));
    assert!(!app.read_only() && !fence_file.exists());
    end_backup();

    // Something else is reading a changed database, so the fence cannot take its lock.
    app.store
        .write(|w| {
            w.conn().execute("INSERT INTO meta VALUES ('fence_busy_test', 'new')", [])?;
            Ok(())
        })
        .unwrap();
    let reader = crate::hosted::maintenance_connection(&db, &KEY).unwrap();
    reader.execute_batch("begin").unwrap();
    reader.query_row("select count(*) from meta", [], |r| r.get::<_, i64>(0)).unwrap();
    app.store
        .write(|w| {
            w.conn().execute("UPDATE meta SET value = 'newer' WHERE key = 'fence_busy_test'", [])?;
            Ok(())
        })
        .unwrap();
    assert_eq!(set_fence(true).await.0, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(!app.read_only() && !fence_file.exists());
    drop(reader);

    assert_eq!(set_fence(true).await.0, StatusCode::OK);
    assert!(app.read_only() && fence_file.exists());
    // Asked again while it is up: nothing to do, even with a backup running.
    let end_backup = backing_up(&app);
    assert_eq!(set_fence(true).await.0, StatusCode::OK);
    end_backup();

    // An older core could be left read-only without the lock. Lifting the fence takes it first.
    *app.fence.held.lock().unwrap() = None;
    assert_eq!(set_fence(false).await.0, StatusCode::OK);
    assert!(!app.read_only() && !fence_file.exists());
}

/// Whether KRNL Cloud may put this workspace to sleep.
async fn rest(app: &Arc<App>) -> (StatusCode, Value) {
    ask(app.clone(), Method::POST, HOST, SLEEP_PATH, Some(ADMIN)).await
}

fn write(app: &App, sql: &str) {
    app.store.write(|w| Ok(w.conn().execute_batch(sql)?)).unwrap();
}

#[tokio::test]
async fn it_may_sleep_only_with_everything_in_a_verified_backup() {
    let dir = test_dir("krnl-provision-sleep-");
    let s3 = mock_s3();
    let app = workspace(&dir.path().join("krnl.db"), &s3, true);
    let first = rest(&app).await;
    assert_eq!((first.0, &first.1["wakeAt"]), (StatusCode::OK, &Value::Null));
    let marker = |reply: &Value| format!("{}.ok", reply["reference"].as_str().unwrap());
    assert!(s3.keys().contains(&marker(&first.1)));

    // Nothing changed, so there is nothing to send.
    let sent = s3.log().len();
    assert_eq!(rest(&app).await, first);
    assert_eq!(s3.log().len(), sent);

    write(&app, "INSERT INTO meta VALUES ('sleep_test', 'new')");
    s3.state.lock().unwrap().wrong_range = true;
    assert_eq!(rest(&app).await, (StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "backup_unavailable" })));
    s3.state.lock().unwrap().wrong_range = false;
    let second = rest(&app).await;
    assert_eq!(second.0, StatusCode::OK);
    assert_ne!(second.1["reference"], first.1["reference"]);
    assert!(s3.keys().contains(&marker(&second.1)));
}

#[tokio::test]
async fn it_says_when_a_backup_last_held_everything_and_how_full_the_volume_is() {
    let dir = test_dir("krnl-provision-vitals-");
    let s3 = mock_s3();
    let app = workspace(&dir.path().join("krnl.db"), &s3, true);
    app.pinned_now_ms.set(1_000_000_000.0).unwrap();
    let vitals = || ask(app.clone(), Method::GET, HOST, VITALS_PATH, Some(ADMIN));
    let (status, before) = vitals().await;
    assert_eq!((status, &before["verifiedBackupAt"]), (StatusCode::OK, &Value::Null));
    assert!((0.0..=100.0).contains(&before["volumeUsedPct"].as_f64().unwrap()));
    assert!(s3.log().is_empty());
    assert_eq!(rest(&app).await.0, StatusCode::OK);
    assert_eq!(vitals().await.1["verifiedBackupAt"], 1_000_000);
}

/// The hourly look lets a copy stand while only "last seen" was saved. Nobody else may. A sleep asks one route. A
/// suspend, a removal, an upgrade and a restore over a running core ask the other behind the fence, and a workspace
/// that moves in is opened with `imported_first_backup`. The copy each gets holds that too, without any changes.
#[tokio::test]
async fn whoever_stops_or_moves_a_workspace_gets_a_copy_that_holds_even_when_someone_was_last_seen() {
    let dir = test_dir("krnl-provision-seen-");
    let s3 = mock_s3();
    let mut app = workspace(&dir.path().join("krnl.db"), &s3, true);
    // As every hosted core does.
    Arc::get_mut(&mut app).unwrap().store.stop_recording_legacy_ops().unwrap();
    app.store.watch_pages().unwrap();
    let mut config = app.backups.get().unwrap().clone();
    config.changes = Some(Duration::from_secs(30));
    let row = json!({ "agent": "codex@lab", "lastSeen": 0 }).as_object().unwrap().clone();
    let id = app.store.write(|w| w.insert(krnl_core::Table::AgentStatus, row)).unwrap();
    let hourly = || {
        let now = std::time::Instant::now();
        crate::scheduler::scheduled_backups(&app).tick(&app, &config, now).unwrap().map(|made| made.object)
    };
    for (seen, who) in [(1, "sleep"), (2, "fence"), (3, "move in")] {
        write(&app, &format!("INSERT INTO meta VALUES ('word_{seen}', 'from a person')"));
        let last = hourly().expect("a word from a person needs a copy");
        app.store.write(|w| w.note_seen(krnl_core::Table::AgentStatus, &id, &["lastSeen"], &json!(seen))).unwrap();
        assert_eq!(hourly(), None, "{who}: the hourly look lets the last copy stand");
        let object = match who {
            "sleep" => rest(&app).await.1["reference"].as_str().unwrap().to_owned(),
            "fence" => {
                app.set_read_only(true).unwrap();
                let made = ask(app.clone(), Method::POST, HOST, FINAL_BACKUP_PATH, Some(ADMIN)).await;
                made.1["reference"].as_str().unwrap().to_owned()
            }
            _ => {
                app.set_read_only(true).unwrap();
                backup::imported_first_backup(&app, None).unwrap().reference
            }
        };
        app.set_read_only(false).unwrap();
        assert_ne!(object, last, "{who}");
        let db = dir.path().join(format!("{seen}.db"));
        let options = backup::RestoreOptions { backup: Some(object.clone()), ..Default::default() };
        let restored = backup::restore(&S3Client::new(app.blobs.get().unwrap().config.clone()), &db, &KEY, &options);
        assert!(restored.unwrap().changes.is_none());
        let held: i64 = snapshot::open_keyed(&db, &KEY, snapshot::read_write())
            .unwrap()
            .query_row("SELECT doc ->> '$.lastSeen' FROM agentStatus", [], |row| row.get(0))
            .unwrap();
        assert_eq!(held, seen, "{who}");
    }
}

#[test]
fn a_fenced_workspace_still_gets_its_hourly_backup() {
    let dir = test_dir("krnl-fenced-hourly-");
    let s3 = mock_s3();
    let app = workspace(&dir.path().join("krnl.db"), &s3, true);
    let mut config = app.backups.get().unwrap().clone();
    config.changes = Some(Duration::from_secs(30));
    app.store.watch_pages().unwrap();
    let copies = || s3.keys().iter().filter(|key| key.ends_with(".ok")).count();
    let mut backups = backup::ScheduledBackups::default();
    let now = std::time::Instant::now();
    backups.tick(&app, &config, now).unwrap().unwrap();
    app.store
        .write(|w| {
            w.conn().execute("INSERT INTO meta VALUES ('before_the_fence', 'kept')", [])?;
            Ok(())
        })
        .unwrap();
    app.set_read_only(true).unwrap();

    // The fence owns the write lock. The copy has the last write before it, and one is enough.
    let copy = backups.tick(&app, &config, now + config.interval).unwrap().unwrap();
    assert!(backups.tick(&app, &config, now + config.interval * 2).unwrap().is_none());
    assert_eq!(copies(), 2);
    let restored = dir.path().join("restored.db");
    let newest =
        backup::restore_latest(&S3Client::new(app.blobs.get().unwrap().config.clone()), &restored, &KEY, false);
    assert_eq!(newest.unwrap().object, copy.object);
    let kept: String = Store::open(&restored, &KEY)
        .unwrap()
        .read(|r| {
            Ok(r.conn().query_row("SELECT value FROM meta WHERE key = 'before_the_fence'", [], |row| row.get(0))?)
        })
        .unwrap();
    assert_eq!(kept, "kept");
    assert!(app.read_only() && app.fence_consistent());

    app.set_read_only(false).unwrap();
    app.store.write(|w| Ok(w.conn().execute("DELETE FROM meta WHERE key = 'before_the_fence'", [])?)).unwrap();
    assert!(backups.tick(&app, &config, now + config.interval * 3).unwrap().is_some());
}

#[tokio::test]
async fn it_stays_awake_for_work_and_says_when_the_next_is_due() {
    let dir = test_dir("krnl-provision-sleep-work-");
    let s3 = mock_s3();
    let app = workspace(&dir.path().join("krnl.db"), &s3, true);
    app.pinned_now_ms.set(1_000_000_000.0).unwrap();
    assert_eq!(ask(app.clone(), Method::GET, HOST, "/healthz", None).await.1["now"], 1_000_000);
    let busy = |reason: &str| (StatusCode::CONFLICT, json!({ "error": "busy", "reason": reason }));

    for (status, answer) in
        [("queued", StatusCode::CONFLICT), ("running", StatusCode::CONFLICT), ("done", StatusCode::OK)]
    {
        write(&app, &format!("INSERT INTO runs (id, created, doc) VALUES ('run', 1, '{{\"status\":\"{status}\"}}')"));
        assert_eq!(rest(&app).await.0, answer, "{status}");
        write(&app, "DELETE FROM runs");
    }

    let plan = |id: &str, name: &str, state: &str, at: i64| {
        let doc = json!({ "name": name, "scheduledTime": at, "state": { "kind": state } });
        write(&app, &format!("INSERT INTO _scheduled_functions (id, created, doc) VALUES ('{id}', 1, '{doc}')"));
    };
    plan("past", "issues:remind", "success", 1);
    plan("formulas", "databases:refreshTimeFormulas", "pending", 1_000_060_000);
    plan("later", "issues:remind", "pending", 1_007_200_000);
    let (status, reply) = rest(&app).await;
    assert_eq!((status, &reply["wakeAt"]), (StatusCode::OK, &json!(1_007_200)));
    plan("soon", "issues:remind", "pending", 1_000_600_000);
    assert_eq!(rest(&app).await, busy("a scheduled job is due soon"));
    write(&app, "DELETE FROM _scheduled_functions WHERE id = 'soon'");

    let work = app.shutdown.blocking_work();
    assert_eq!(rest(&app).await, busy("a job is running"));
    drop(work);
    assert_eq!(rest(&app).await.0, StatusCode::OK);
    app.set_read_only(true).unwrap();
    assert_eq!(rest(&app).await, busy("the workspace is fenced"));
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

#[test]
fn bring_in_fences_before_install_and_requires_durable_release_for_a_writable_boot() {
    let dir = test_dir("krnl-seed-guard-");
    let s3 = mock_s3();
    let source = dir.path().join("source.db");
    let app = workspace(&source, &s3, true);
    app.store
        .write(|w| {
            w.conn().execute("INSERT INTO meta VALUES (?1, ?2)", [SEED, &ID.to_string()])?;
            w.conn()
                .execute_batch("DROP TABLE desktopGrants; DROP TABLE browserSessions; DROP TABLE browserSessionKey;")?;
            crate::storage::ensure_remote_tables(w)?;
            Ok(())
        })
        .unwrap();
    drop(app);
    let client = S3Client::new(s3.config(&format!("workspaces/{ID}")));
    backup::migration_backup(&source, &KEY, &client).unwrap();
    let (db, lock) = snapshot::lock_destination(&dir.path().join("restored.db")).unwrap();
    let fence = crate::hosted::fence_path(&db);
    // If the fence cannot be installed, the database must not be installed either.
    std::fs::create_dir(&fence).unwrap();
    let restore = |lock| backup::restore_locked(&client, lock, &db, &KEY, &Default::default(), true, Some(ID));
    assert!(restore(lock).is_err());
    assert!(!db.exists());
    std::fs::remove_dir(&fence).unwrap();
    drop(restore(krnl_store::DbLock::take(&db).unwrap()).unwrap());
    assert!(fence.exists());
    std::fs::remove_file(&fence).unwrap();
    let app = workspace(&db, &s3, false);
    assert!(app.read_only());
    app.set_read_only(false).unwrap();
    drop(app);
    assert!(!workspace(&db, &s3, false).read_only());
}

#[test]
fn bring_in_can_expire_a_browser_session_after_two_fenced_starts() {
    let dir = test_dir("krnl-seed-session-");
    let s3 = mock_s3();
    let db = dir.path().join("workspace.db");
    let app = workspace(&db, &s3, true);
    app.store
        .write(|w| {
            w.conn().execute("INSERT INTO meta VALUES (?1, ?2)", [SEED, &ID.to_string()])?;
            w.conn()
                .execute_batch("DROP TABLE desktopGrants; DROP TABLE browserSessions; DROP TABLE browserSessionKey;")?;
            crate::storage::ensure_remote_tables(w)?;
            Ok(())
        })
        .unwrap();
    app.set_read_only(true).unwrap();
    drop(app);
    assert!(workspace(&db, &s3, false).read_only());
    let app = workspace(&db, &s3, false);
    app.set_read_only(false).unwrap();
    let verified = crate::remote_auth::Verified {
        identity: app.identity.clone(),
        is_admin: false,
        expires_at: Some(0),
        workspace_id: None,
    };
    let sessions = &app.remote_auth.sessions;
    for expires_at in [Some(0), None] {
        let verified = crate::remote_auth::Verified { expires_at, ..verified.clone() };
        sessions.create(&app, verified, crate::remote_auth::session::MadeFrom::Cloud, None, None).unwrap();
    }
}

#[test]
fn bring_in_first_unfence_rechecks_after_commit() {
    use sha2::{Digest, Sha256};
    let dir = test_dir("bring-in-commit-");
    let s3 = mock_s3();
    let db = dir.path().join("workspace.db");
    let app = workspace(&db, &s3, true);
    let object = format!("workspaces/{ID}/a");
    let other = format!("workspaces/{ID}/b");
    app.store
        .write(|w| {
            w.conn().execute("INSERT INTO meta VALUES (?1, ?2)", [SEED, &ID.to_string()])?;
            crate::storage::ensure_remote_tables(w)?;
            for (key, obj, bytes) in [("a", &object, b"hello"), ("b", &other, b"world")] {
                let hash = hex::encode(Sha256::digest(bytes));
                w.insert(
                    Table::Storage,
                    json!({"key":key,"size":5,"store":"postgres","sha256":hash}).as_object().unwrap().clone(),
                )?;
                w.conn().execute(
                    "INSERT INTO blobObjects (key,bucket,object,size,sha256,at) VALUES (?1,?2,?3,5,?4,1)",
                    krnl_store::rusqlite::params![key, s3.bucket, obj, hash],
                )?;
                s3.state.lock().unwrap().objects.insert(obj.clone(), bytes.to_vec());
            }
            Ok(())
        })
        .unwrap();
    app.set_read_only(true).unwrap();
    for replacement in [None, Some(b"hel".to_vec()), Some(b"world".to_vec())] {
        let mut state = s3.state.lock().unwrap();
        state.objects.remove(&object);
        if let Some(bytes) = replacement {
            state.objects.insert(object.clone(), bytes);
        }
        drop(state);
        assert!(app.set_read_only(false).is_err());
        assert!(app.read_only());
    }
    s3.state.lock().unwrap().objects.insert(object.clone(), b"hello".to_vec());
    s3.state.lock().unwrap().objects.insert(format!("workspaces/{ID}/extra"), b"extra".to_vec());
    // Lose the final verification reply. Only the same check on this
    // uninterrupted fence can collect it without making another copy.
    let initial = backup::imported_first_backup(&app, None).unwrap();
    let final_copy = backup::imported_first_backup(&app, Some(1)).unwrap();
    assert_ne!(initial.reference, final_copy.reference);
    assert_eq!(backup::imported_first_backup(&app, Some(1)).unwrap().reference, final_copy.reference);
    // Run exactly the successful transaction, then stop before clear_fence.
    {
        let held = app.fence.held.lock().unwrap();
        release_import(&app, held.as_ref().unwrap()).unwrap();
    }
    assert!(app.read_only());
    assert!(crate::hosted::fence_path(&db).exists());
    drop(app);
    s3.state.lock().unwrap().objects.remove(&object).unwrap();
    let app = workspace(&db, &s3, false);
    assert!(app.read_only());
    let outcome = app.set_read_only(false);
    assert!(backup::final_verified(&app).is_err());
    assert!(outcome.is_err() && app.read_only(), "first unfence allowed with a missing attachment");

    s3.state.lock().unwrap().objects.insert(object.clone(), b"hello".to_vec());
    app.set_read_only(false).unwrap();
    // A later customer upload need not have reached the offloader yet.
    app.store
        .write(|w| {
            w.insert(Table::Storage, json!({"key":"local","size":5,"store":"postgres"}).as_object().unwrap().clone())?;
            w.conn().execute("INSERT INTO fileChunks(id,n,bytes) VALUES ('local',0,?1)", [b"local"])?;
            Ok(())
        })
        .unwrap();
    app.set_read_only(true).unwrap();
    assert_ne!(backup::imported_first_backup(&app, Some(1)).unwrap().reference, final_copy.reference);
    app.set_read_only(false).unwrap();
    assert!(!app.read_only());
}
