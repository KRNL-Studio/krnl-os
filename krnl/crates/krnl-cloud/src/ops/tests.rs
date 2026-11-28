use std::net::SocketAddr;
use std::sync::atomic::AtomicUsize;

use axum::body::{to_bytes, Body};
use axum::extract::ConnectInfo;
use axum::{routing::get, Router};
use krnl_store::rusqlite::params;
use serde_json::Value;
use tower::ServiceExt;

use super::*;
use crate::dashboard_router;

#[tokio::test]
async fn operator_route_requires_its_own_token_and_never_proxies_to_a_tenant() {
    let dir = tempfile::tempdir().unwrap();
    let database = dir.path().join("control.db");
    let database = database.to_str().unwrap();
    let settings = |key: &str| {
        Some(match key {
            "KRNL_CLOUD_DB_PATH" => database.into(),
            "KRNL_CLOUD_DB_KEY_HEX" => "12".repeat(32),
            "KRNL_CLOUD_COOKIE_KEY_HEX" => "34".repeat(32),
            "KRNL_CLOUD_BASE_DOMAIN" => "cloud.test".into(),
            "KRNL_CLOUD_CALLBACK_URL" => "https://app.cloud.test/auth/callback".into(),
            "KRNL_CLOUD_LOGOUT_RETURN_URL" => "https://app.cloud.test/".into(),
            "KRNL_CLOUD_WORKOS_CLIENT_ID" => "fixture".into(),
            "KRNL_CLOUD_WORKOS_ISSUER" => "https://login.example.test".into(),
            "KRNL_WORKOS_API_KEY" => "synthetic-api-key".into(),
            _ => return None,
        })
    };
    let request = |host, path, token: Option<&str>| {
        let mut builder = Request::builder()
            .uri(path)
            .header(header::HOST, host)
            .extension(ConnectInfo("127.0.0.1:2222".parse::<SocketAddr>().unwrap()));
        if let Some(token) = token {
            builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
        }
        builder.body(Body::empty()).unwrap()
    };
    let config = || crate::Config::read(settings).unwrap();
    let mut state = Dashboard::new(config()).unwrap();
    state.ops = Operations::new(Config::read(|_| None).unwrap());
    let path = "/api/operator/ops";
    let response = dashboard_router(Arc::new(state))
        .oneshot(request("app.cloud.test", path, Some("fixture-token")))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let requests = Arc::new(AtomicUsize::new(0));
    let count = requests.clone();
    let upstream = tokio::spawn(async move {
        let app = Router::new().route("/ok", get(|| async { "tenant" })).fallback(move || async move {
            count.fetch_add(1, Ordering::Relaxed);
            StatusCode::SERVICE_UNAVAILABLE
        });
        axum::serve(listener, app).await.unwrap();
    });
    let mut state = Dashboard::new(config()).unwrap();
    state.ops = Operations::new(
        Config::read(|key| (key == "KRNL_CLOUD_OPERATOR_TOKEN").then(|| "fixture-token".into())).unwrap(),
    );
    state
        .db
        .with_connection(|conn| {
            let id = uuid::Uuid::new_v4().to_string();
            conn.execute("INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner', 'subject', 1)", [])?;
            conn.execute(
                "INSERT INTO workspaces (id, slug, owner_id, display_name, plan, seats, region,
               billing_state, access_state, observed_state, generation, created_at)
             VALUES (?1, 'tenant', 'owner', 'Tenant', 'solo', 1, 'sin', 'paid', 'active', 'ready', 1, 1)",
                [&id],
            )?;
            conn.execute(
                "INSERT INTO resources (workspace_id, upstream_addr) VALUES (?1, ?2)",
                params![id, address.to_string()],
            )?;
            Ok(())
        })
        .unwrap();
    let app = dashboard_router(Arc::new(state));
    for (host, path, token, expected) in [
        ("app.cloud.test", path, None, StatusCode::UNAUTHORIZED),
        ("app.cloud.test", path, Some("wrong"), StatusCode::UNAUTHORIZED),
        ("tenant.cloud.test", "/ok", None, StatusCode::OK),
        ("tenant.cloud.test", path, Some("fixture-token"), StatusCode::NOT_FOUND),
        ("tenant.cloud.test", "/api/operator", None, StatusCode::NOT_FOUND),
        ("tenant.cloud.test", "/ignored/../api/operator/anything", None, StatusCode::NOT_FOUND),
        ("tenant.cloud.test", "/api/%6fperator%2fops", None, StatusCode::NOT_FOUND),
        ("tenant.cloud.test", "/unavailable", None, StatusCode::SERVICE_UNAVAILABLE),
    ] {
        let response = app.clone().oneshot(request(host, path, token)).await.unwrap();
        assert_eq!(response.status(), expected, "{host}{path}");
    }
    assert_eq!(requests.load(Ordering::Relaxed), 1);
    let response = app.oneshot(request("app.cloud.test", path, Some("fixture-token"))).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let body = to_bytes(response.into_body(), 100_000).await.unwrap();
    let status: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(status["workspaces"][0]["slug"], "tenant");
    assert_eq!(status["fleet"]["http"]["client_errors"], 6);
    assert_eq!(status["fleet"]["http"]["server_errors"], 1);
    assert_eq!(status["fleet"]["http"]["route_failures"], 1);
    upstream.abort();
}
