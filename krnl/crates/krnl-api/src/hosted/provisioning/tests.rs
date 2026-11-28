use std::path::Path;
use std::time::Duration;

use axum::body::{to_bytes, Body};
use axum::http::Method;
use krnl_store::test_support::test_dir;
use serde_json::Value;
use tower::ServiceExt;

use super::*;
use crate::remote_auth::RemoteAuth;
use crate::storage_s3::tests::{mock_s3, MockS3};
use crate::storage_s3::S3Client;
use crate::Identity;

const KEY: [u8; 32] = [5; 32];
const ID: Uuid = Uuid::from_u128(1);
const ADMIN: &str = "test-workspace-admin-token-00000";
const USER: &str = "test-workspace-member-token-0000";
const PUBLIC_HOST: &str = "solo.krnl.cloud";

fn workspace(db: &Path, s3: &MockS3, initialise: bool) -> Arc<App> {
    let store = Store::open(db, &KEY).unwrap();
    let config = s3.config(&format!("workspaces/{ID}"));
    let workspace = bind_workspace(&store, Some(&config.prefix), initialise).unwrap();
    let identity = Identity { token_identifier: "local|owner".into(), name: String::new(), email: String::new() };
    let mut app = App::new(store, identity, None);
    let tokens = json!([{ "id": "member", "token": USER, "admin": true }]);
    app.install_remote_auth(RemoteAuth::tokens(&tokens.to_string(), Some(ADMIN)).unwrap());
    app.set_allowed_hosts(vec![PUBLIC_HOST.into()]);
    app.set_provisioned_workspace(workspace);
    app.install_maintenance(KEY).unwrap();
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
    for (method, path) in [(Method::GET, IDENTITY_PATH), (Method::POST, BACKUP_PATH)] {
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
    assert_eq!(s3.log(), log);

    // The backup itself contains the pending reference. Start from a restored copy to cover
    // a restart after the marker was written but before the receipt committed.
    let restored = dir.path().join("restored.db");
    backup::restore_latest(&client, &restored, &KEY, false).unwrap();
    assert_eq!(first(workspace(&restored, &s3, false)).await, done);
    assert_eq!(s3.log().iter().filter(|line| line.starts_with("PUT ")).count(), 2);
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
