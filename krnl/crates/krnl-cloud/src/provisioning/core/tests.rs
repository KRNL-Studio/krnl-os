use std::sync::Arc;

use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::json;
use tokio::sync::Notify;

use super::*;

const TOKEN: &str = "provisioning-test-admin";
const WORKSPACE: Uuid = Uuid::from_u128(1);
const OTHER: Uuid = Uuid::from_u128(2);

fn purchased() -> WorkspaceBootstrap {
    WorkspaceBootstrap {
        workspace_id: WORKSPACE,
        name: "Purchased Team".into(),
        owner_subject: "user_owner".into(),
        organisation: Some("org_test".into()),
        seed: None,
    }
}

async fn listen(router: Router) -> SocketAddrV6 {
    let listener = tokio::net::TcpListener::bind("[::1]:0").await.unwrap();
    let std::net::SocketAddr::V6(addr) = listener.local_addr().unwrap() else { unreachable!() };
    tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    addr
}

fn check_request(headers: &HeaderMap) {
    assert_eq!(headers[HOST], PRIVATE_HOST);
    assert_eq!(headers["authorization"], format!("Bearer {TOKEN}"));
}

#[tokio::test]
async fn reads_identity_and_backup_receipt_over_the_private_connection() {
    let address = listen(
        Router::new()
            .route(
                IDENTITY_PATH,
                get(|headers: HeaderMap| async move {
                    check_request(&headers);
                    Json(json!({ "workspaceId": WORKSPACE }))
                }),
            )
            .route(
                BOOTSTRAP_PATH,
                post(|headers: HeaderMap, Json(input): Json<Value>| async move {
                    check_request(&headers);
                    assert_eq!(
                        input,
                        json!({
                            "workspaceId": WORKSPACE, "name": "Purchased Team", "ownerSubject": "user_owner",
                            "organisation": "org_test"
                        })
                    );
                    Json(json!({ "reference": "workspaces/a/backups/first", "createdAt": 12 }))
                }),
            ),
    )
    .await;
    let core = PrivateCore::new().unwrap();
    let target = Target { address, host: "solo.krnlcloud.app" };
    assert_eq!(core.workspace_id(&target, TOKEN).await.unwrap(), WORKSPACE);
    let backup = core.bootstrap_and_backup(&target, TOKEN, purchased()).await.unwrap();
    assert_eq!(backup.reference, "workspaces/a/backups/first");
    assert_eq!(backup.created_at, 12);
}

#[tokio::test]
async fn reports_the_id_the_core_holds_even_if_it_is_a_different_workspace() {
    let address =
        listen(Router::new().route(IDENTITY_PATH, get(|| async { Json(json!({ "workspaceId": OTHER })) }))).await;
    let target = Target { address, host: "solo.krnlcloud.app" };
    let attested = PrivateCore::new().unwrap().workspace_id(&target, TOKEN).await.unwrap();
    assert_eq!(attested, OTHER);
    assert_ne!(attested, WORKSPACE);
}

#[tokio::test]
async fn definite_auth_rejections_need_operator_review() {
    use axum::http::StatusCode;

    let address = listen(
        Router::new()
            .route(IDENTITY_PATH, get(|| async { StatusCode::UNAUTHORIZED }))
            .route(BOOTSTRAP_PATH, post(|| async { StatusCode::CONFLICT })),
    )
    .await;
    let target = Target { address, host: "solo.krnlcloud.app" };
    let core = PrivateCore::new().unwrap();
    assert!(matches!(core.workspace_id(&target, TOKEN).await, Err(Error::OperatorReview(_))));
    assert!(matches!(core.bootstrap_and_backup(&target, TOKEN, purchased()).await, Err(Error::OperatorReview(_))));
}

#[tokio::test]
async fn maps_other_rejections_and_bounds_success_bodies() {
    use axum::http::StatusCode;

    let address = listen(
        Router::new()
            .route(IDENTITY_PATH, get(|| async { StatusCode::NOT_FOUND }))
            .route(BOOTSTRAP_PATH, post(|| async { "x".repeat(MAX_REPLY_BYTES + 1) })),
    )
    .await;
    let target = Target { address, host: "solo.krnlcloud.app" };
    let core = PrivateCore::new().unwrap();
    assert!(matches!(core.workspace_id(&target, TOKEN).await, Err(Error::Http(404))));
    assert!(matches!(core.bootstrap_and_backup(&target, TOKEN, purchased()).await, Err(Error::Uncertain)));
}

#[tokio::test]
async fn a_timeout_is_uncertain() {
    let received = Arc::new(Notify::new());
    let address = listen(Router::new().route(
        IDENTITY_PATH,
        get({
            let received = received.clone();
            move || async move {
                received.notify_one();
                std::future::pending::<()>().await
            }
        }),
    ))
    .await;
    let mut request = tokio::spawn(async move {
        PrivateCore::new().unwrap().workspace_id(&Target { address, host: "solo.krnlcloud.app" }, TOKEN).await
    });
    tokio::select! {
        _ = received.notified() => (),
        early = &mut request => panic!("request did not reach the core: {:?}", early.unwrap()),
    }
    tokio::time::pause();
    tokio::time::advance(REQUEST_TIMEOUT).await;
    assert!(matches!(request.await.unwrap(), Err(Error::Uncertain)));
}

#[tokio::test]
async fn sets_and_clears_the_private_fence() {
    let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
    let address = listen(Router::new().route(
        FENCE_PATH,
        post(move |headers: HeaderMap, Json(input): Json<Value>| async move {
            check_request(&headers);
            assert_eq!(input.as_object().unwrap().len(), 1);
            sent.send(input["readOnly"].as_bool().unwrap()).unwrap();
            Json(input)
        }),
    ))
    .await;
    let core = PrivateCore::new().unwrap();
    for read_only in [true, false] {
        core.set_fence(Target { address, host: "solo.krnlcloud.app" }, TOKEN, read_only).await.unwrap();
        assert_eq!(received.try_recv().unwrap(), read_only);
    }
}

#[tokio::test]
async fn classifies_private_fence_rejections() {
    use axum::http::StatusCode;

    let core = PrivateCore::new().unwrap();
    for status in [StatusCode::UNAUTHORIZED, StatusCode::FORBIDDEN, StatusCode::INTERNAL_SERVER_ERROR] {
        let address = listen(Router::new().route(FENCE_PATH, post(move || async move { status }))).await;
        let error = core.set_fence(Target { address, host: "solo.krnlcloud.app" }, TOKEN, true).await.unwrap_err();
        if status.is_server_error() {
            assert!(matches!(error, Error::Http(500)));
        } else {
            assert!(matches!(error, Error::OperatorReview(_)));
        }
    }
}
