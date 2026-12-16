use std::net::SocketAddr;
use std::sync::atomic::AtomicUsize;

use axum::body::{to_bytes, Body};
use axum::extract::ConnectInfo;
use axum::http::Method;
use axum::{routing::get, Router};
use krnl_store::rusqlite::params;
use serde_json::{json, Value};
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
            "KRNL_CLOUD_INIT" => "1".into(),
            _ => return None,
        })
    };
    let request = |host, path, token: Option<&str>, body: Option<String>| {
        let mut builder = Request::builder()
            .uri(path)
            .header(header::HOST, host)
            .extension(ConnectInfo("127.0.0.1:2222".parse::<SocketAddr>().unwrap()));
        if let Some(token) = token {
            builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
        }
        if let Some(body) = body {
            builder
                .method(Method::POST)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body))
                .unwrap()
        } else {
            builder.body(Body::empty()).unwrap()
        }
    };
    let config = || crate::Config::read(settings).unwrap();
    let mut state = Dashboard::new(config()).unwrap();
    state.ops = Operations::new(Config::read(|_| None).unwrap());
    let path = "/api/operator/ops";
    let id = uuid::Uuid::new_v4().to_string();
    let telemetry_path = format!("/api/operator/workspaces/{id}/telemetry");
    let app = dashboard_router(Arc::new(state));
    let response = app.clone().oneshot(request("app.cloud.test", path, Some("fixture-token"), None)).await.unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let response = app
        .oneshot(request("app.cloud.test", &telemetry_path, Some("fixture-token"), Some("invalid".into())))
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
            conn.execute("INSERT INTO accounts (id, workos_subject, created_at) VALUES ('owner', 'subject', 1)", [])?;
            conn.execute(
                "INSERT INTO workspaces (id, slug, owner_id, display_name, plan, seats, region,
               billing_state, access_state, observed_state, generation, created_at)
             VALUES (?1, 'tenant', 'owner', 'Tenant', 'solo', 1, 'sin', 'paid', 'active', 'ready', 1, 1)",
                [&id],
            )?;
            conn.execute(
                "INSERT INTO resources (workspace_id, upstream_addr, last_verified_backup_at) VALUES (?1, ?2, 1)",
                params![id, address.to_string()],
            )?;
            conn.execute(
                "INSERT INTO workspaces (id, owner_id, display_name, plan, seats, region,
                   billing_state, access_state, observed_state, generation, created_at)
                 VALUES ('unprovisioned', 'owner', 'Unprovisioned', 'solo', 1, 'sin',
                         'pending', 'active', 'absent', 1, 1)",
                [],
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
        let response = app.clone().oneshot(request(host, path, token, None)).await.unwrap();
        assert_eq!(response.status(), expected, "{host}{path}");
    }
    assert_eq!(requests.load(Ordering::Relaxed), 1);
    let get_status = || async {
        let response = app.clone().oneshot(request("app.cloud.test", path, Some("fixture-token"), None)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let body = to_bytes(response.into_body(), 100_000).await.unwrap();
        serde_json::from_slice::<Value>(&body).unwrap()
    };
    let status = get_status().await;
    assert_eq!(status["workspaces"][0]["slug"], "tenant");
    assert_eq!(status["fleet"]["http"]["client_errors"], 6);
    assert_eq!(status["fleet"]["http"]["server_errors"], 1);
    assert_eq!(status["fleet"]["http"]["route_failures"], 1);

    let post = |host, path, token, body| app.clone().oneshot(request(host, path, token, Some(body)));
    let token = Some("fixture-token");
    for (host, token, expected) in [
        ("app.cloud.test", None, StatusCode::UNAUTHORIZED),
        ("app.cloud.test", Some("wrong"), StatusCode::UNAUTHORIZED),
        ("tenant.cloud.test", token, StatusCode::NOT_FOUND),
    ] {
        let response = post(host, &telemetry_path, token, "invalid".into()).await.unwrap();
        assert_eq!(response.status(), expected);
    }
    assert_eq!(requests.load(Ordering::Relaxed), 1);
    let unknown =
        post("app.cloud.test", "/api/operator/workspaces/unknown/telemetry", token, "{}".into()).await.unwrap();
    assert_eq!(unknown.status(), StatusCode::NOT_FOUND);
    let unprovisioned = post(
        "app.cloud.test",
        "/api/operator/workspaces/unprovisioned/telemetry",
        token,
        json!({"last_verified_backup_at": 1}).to_string(),
    )
    .await
    .unwrap();
    assert_eq!(unprovisioned.status(), StatusCode::CONFLICT);
    for invalid in ["-0.1", "100.1", "1e400", "\"80.5\""] {
        let response = post("app.cloud.test", &telemetry_path, token, format!(r#"{{"volume_used_pct":{invalid}}}"#))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    let stale = json!({"code": "stale_verified_backup", "workspace_id": id});
    let high = json!({"code": "volume_high", "workspace_id": id});
    assert_eq!(status["alerts"], json!([stale]));
    let ingest = |value: Value| {
        let pending = post("app.cloud.test", &telemetry_path, token, value.to_string());
        async move {
            let response = pending.await.unwrap();
            assert_eq!(response.status(), StatusCode::NO_CONTENT);
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        }
    };
    ingest(json!({"writer_active": false, "observed_at": 10})).await;
    let idle = get_status().await;
    assert_eq!(idle["alerts"], json!([]));
    assert_eq!(idle["workspaces"][0]["last_verified_backup_at"], 1);

    ingest(json!({"writer_active": true, "volume_used_pct": 80.5, "r2_bytes": 444, "cpu_seconds": 12.5, "observed_at": 11})).await;
    let running = get_status().await;
    assert_eq!(running["alerts"], json!([stale, high]));
    assert_eq!(running["workspaces"][0]["volume_used_pct"], 80.5);
    assert_eq!(running["workspaces"][0]["r2_bytes"], 444);
    assert_eq!(running["workspaces"][0]["cpu_seconds"], 12.5);
    assert_eq!(running["workspaces"][0]["observed_at"], 11);

    let fresh = now();
    ingest(json!({"last_verified_backup_at": fresh, "observed_at": 12})).await;
    ingest(json!({"last_verified_backup_at": fresh - 8000, "writer_active": false, "volume_used_pct": 30, "observed_at": 9})).await;
    let updated = get_status().await;
    assert_eq!(updated["alerts"], json!([high]));
    assert_eq!(updated["workspaces"][0]["last_verified_backup_at"], fresh);
    assert_eq!(updated["workspaces"][0]["writer_active"], true);
    assert_eq!(updated["workspaces"][0]["observed_at"], 12);
    let conn = krnl_store::open_encrypted_connection(std::path::Path::new(database), &[0x12; 32]).unwrap();
    let persisted = conn
        .query_row("SELECT last_verified_backup_at FROM resources WHERE workspace_id = ?1", [&id], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap();
    assert_eq!(persisted, fresh);
    let placeholder = conn
        .query_row("SELECT EXISTS (SELECT 1 FROM resources WHERE workspace_id = 'unprovisioned')", [], |row| {
            row.get::<_, bool>(0)
        })
        .unwrap();
    assert!(!placeholder);
    upstream.abort();
}
