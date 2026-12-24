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
        verification: None,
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
async fn an_unhealthy_core_still_answers_the_restore_probe() {
    use axum::http::StatusCode;
    let address = listen(Router::new().route(
        "/healthz",
        get(|| async { (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"ready":false,"database":"unreachable"}))) }),
    ))
    .await;
    let target = Target { address, host: "solo.cloud.test" };
    let core = PrivateCore::new().unwrap();
    assert!(core.health(&target).await.is_err());
    assert!(core.answers(&target).await.unwrap());
}

#[tokio::test]
async fn a_core_that_is_only_slow_is_not_lost() {
    let address = listen(Router::new().route(
        "/healthz",
        get(|| async {
            // The clock stands still for the wait alone, so the sockets are never raced.
            tokio::time::pause();
            tokio::time::sleep(REQUEST_TIMEOUT * 4).await;
            tokio::time::resume();
            Json(json!({"ready":true}))
        }),
    ))
    .await;
    let target = Target { address, host: "solo.cloud.test" };
    assert!(PrivateCore::new().unwrap().answers(&target).await.unwrap());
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
async fn waits_minutes_for_the_final_backup_of_a_large_workspace() {
    let (received, copied) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let address = listen(Router::new().route(
        FINAL_BACKUP_PATH,
        post({
            let (received, copied) = (received.clone(), copied.clone());
            move || async move {
                received.notify_one();
                copied.notified().await;
                Json(json!({ "reference": "workspaces/a/backups/final", "createdAt": 12 }))
            }
        }),
    ))
    .await;
    let asked = tokio::spawn(async move {
        PrivateCore::new().unwrap().verify_backup(&Target { address, host: "solo.krnlcloud.app" }, TOKEN).await
    });
    received.notified().await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(300)).await;
    tokio::time::resume();
    copied.notify_one();
    assert_eq!(asked.await.unwrap().unwrap().reference, "workspaces/a/backups/final");
}

#[tokio::test]
async fn asks_a_core_for_the_copy_before_an_update_and_takes_an_older_one_as_it_is() {
    use axum::http::StatusCode;

    let answer = |status: StatusCode| post(move || async move { status });
    let made =
        |reference: &'static str| post(move || async move { Json(json!({ "reference": reference, "createdAt": 12 })) });
    let ask = async |prepare, update| {
        let app = Router::new().route(PREPARE_UPDATE_PATH, prepare).route(UPDATE_BACKUP_PATH, update);
        let target = Target { address: listen(app).await, host: "solo.krnlcloud.app" };
        let core = PrivateCore::new().unwrap();
        let prepared = core.prepare_update(&target, TOKEN).await;
        (prepared, core.verify_update(&target, TOKEN).await.map(|receipt| receipt.map(|receipt| receipt.reference)))
    };
    let (prepared, update) = ask(made("workspaces/a/backups/whole"), made("workspaces/a/changes/whole/000002")).await;
    assert!(prepared.unwrap());
    assert_eq!(update.unwrap().as_deref(), Some("workspaces/a/changes/whole/000002"));
    // An older core refuses the private host name for a route that it does not have.
    let (prepared, update) = ask(answer(StatusCode::FORBIDDEN), answer(StatusCode::FORBIDDEN)).await;
    assert!(!prepared.unwrap() && update.unwrap().is_none());
    let (prepared, _) = ask(answer(StatusCode::CONFLICT), made("unused")).await;
    assert!(!prepared.unwrap());
    // A copy that failed is no reason to make people wait for another behind the fence.
    let failed = answer(StatusCode::SERVICE_UNAVAILABLE);
    let (prepared, update) = ask(failed.clone(), failed).await;
    assert!(matches!((prepared, update), (Err(Error::Http(503)), Err(Error::Http(503)))));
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

#[tokio::test]
async fn a_busy_or_older_core_stays_awake_and_a_wrong_token_is_an_error() {
    use axum::http::StatusCode;

    let core = PrivateCore::new().unwrap();
    let ask = |status: StatusCode| {
        let core = &core;
        async move {
            let answer = move || async move {
                (status, Json(json!({ "reference": "backups/one", "createdAt": 12, "wakeAt": 90 })))
            };
            let address = listen(Router::new().route(SLEEP_PATH, post(answer))).await;
            core.prepare_sleep(&Target { address, host: "solo.krnlcloud.app" }, TOKEN).await
        }
    };
    let rest = ask(StatusCode::OK).await.unwrap().unwrap();
    assert_eq!((rest.reference.as_str(), rest.created_at, rest.wake_at), ("backups/one", 12, Some(90)));
    for status in [StatusCode::CONFLICT, StatusCode::FORBIDDEN, StatusCode::NOT_FOUND] {
        assert!(matches!(ask(status).await, Ok(None)), "{status}");
    }
    assert!(matches!(ask(StatusCode::UNAUTHORIZED).await, Err(Error::OperatorReview(_))));
    assert!(matches!(ask(StatusCode::SERVICE_UNAVAILABLE).await, Err(Error::Http(503))));
}

#[tokio::test]
async fn reads_vitals_and_takes_a_refused_route_for_an_older_core() {
    use axum::http::StatusCode;

    let core = PrivateCore::new().unwrap();
    for (status, old) in [(StatusCode::OK, false), (StatusCode::FORBIDDEN, true), (StatusCode::NOT_FOUND, true)] {
        let answer = move |headers: HeaderMap| async move {
            check_request(&headers);
            (status, Json(json!({ "verifiedBackupAt": 12, "volumeUsedPct": 40.5 })))
        };
        let address = listen(Router::new().route(VITALS_PATH, get(answer))).await;
        let vitals = core.vitals(&Target { address, host: "solo.krnlcloud.app" }, TOKEN).await.unwrap();
        let said = vitals.map(|vitals| (vitals.verified_backup_at, vitals.volume_used_pct));
        assert_eq!(said, (!old).then_some((Some(12), Some(40.5))));
    }
}

#[tokio::test]
async fn initial_restore_health_requires_an_explicit_read_only_flag() {
    let core = PrivateCore::new().unwrap();
    for read_only in [Value::Null, json!(false), json!(true)] {
        let expected = read_only == true;
        let address = listen(Router::new().route(
            "/healthz",
            get(move || async move { Json(json!({"ready":true, "database":"ok", "readOnly":read_only})) }),
        ))
        .await;
        assert_eq!(core.ready(&Target { address, host: "solo.krnlcloud.app" }).await.unwrap(), expected);
    }
}

#[tokio::test]
async fn visit_refused_by_core_prints_no_link() {
    let address = listen(Router::new().route(
        krnl_api::hosted::provisioning::VISIT_PATH,
        post(|headers: HeaderMap, Json(body): Json<Value>| async move {
            check_request(&headers);
            assert_eq!(body, json!({"workspace":WORKSPACE,"reason":"Check a page"}));
            axum::http::StatusCode::CONFLICT
        }),
    ))
    .await;
    let error = PrivateCore::new()
        .unwrap()
        .visit(&Target { address, host: "solo.cloud.test" }, TOKEN, WORKSPACE, "Check a page")
        .await
        .unwrap_err();
    assert_eq!(error.to_string(), "This workspace has not allowed a visit, or the permission has ended.");
}

#[tokio::test]
async fn accepts_a_one_use_code_for_the_support_table() {
    let code = format!("{}.{}", krnl_core::new_id(krnl_core::Table::SupportAccess), "a".repeat(64));
    let expected = code.clone();
    let address = listen(
        Router::new()
            .route(krnl_api::hosted::provisioning::VISIT_PATH, post(move || async move { Json(json!({"code":code})) })),
    )
    .await;
    let reply = PrivateCore::new()
        .unwrap()
        .visit(&Target { address, host: "solo.cloud.test" }, TOKEN, WORKSPACE, "Check a page")
        .await
        .unwrap();
    assert!(reply == expected);
}
