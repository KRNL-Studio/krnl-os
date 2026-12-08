//! The control plane's own health check, for the platform's checks and the deploy smoke test.
//!
//! `GET /healthz` answers on the dashboard host and on a bare IP address, because Fly's checks
//! address the machine directly. A tenant host keeps its own `/healthz`, which the gateway
//! forwards to that workspace's core, so this check never stands in for a workspace.

use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};

use crate::Dashboard;

const PATH: &str = "/healthz";
const DATABASE_TIMEOUT: Duration = Duration::from_secs(3);

pub(crate) async fn check(State(state): State<Arc<Dashboard>>, req: Request, next: Next) -> Response {
    if req.uri().path() != PATH
        || !matches!(*req.method(), Method::GET | Method::HEAD)
        || !own_host(state.gateway.dashboard_host(), &req)
    {
        return next.run(req).await;
    }
    let probe =
        state.db.run(|conn| Ok(conn.query_row("SELECT count(*) FROM sqlite_master", [], |row| row.get::<_, i64>(0))?));
    let database_ok = matches!(tokio::time::timeout(DATABASE_TIMEOUT, probe).await, Ok(Ok(_)));
    if !database_ok {
        tracing::error!("[health] control database check failed");
    }
    answer(database_ok)
}

fn answer(database_ok: bool) -> Response {
    let (status, mut body): (StatusCode, Value) = if database_ok {
        (StatusCode::OK, json!({"ok": true, "ready": true, "database": "ok"}))
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, json!({"ok": false, "ready": false, "database": "unavailable"}))
    };
    body["service"] = json!("krnl-cloud");
    body["version"] = json!(env!("CARGO_PKG_VERSION"));
    body["commit"] = json!(option_env!("KRNL_BUILD_COMMIT").map(str::trim).filter(|commit| !commit.is_empty()));
    let mut response = (status, Json(body)).into_response();
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// The dashboard host, or a bare IP address with or without a port. Never a workspace host.
fn own_host(dashboard: &str, req: &Request) -> bool {
    let mut hosts = req.headers().get_all(header::HOST).iter();
    let (Some(host), None) = (hosts.next(), hosts.next()) else { return false };
    let Ok(host) = host.to_str() else { return false };
    if host.eq_ignore_ascii_case(dashboard) {
        return true;
    }
    let Ok(authority) = host.parse::<axum::http::uri::Authority>() else { return false };
    // An authority can carry user information, which a Host header never should.
    if authority.as_str() != host || host.contains('@') {
        return false;
    }
    authority.host().trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>().is_ok()
}

#[cfg(test)]
mod tests {
    use axum::body::Body;

    use super::*;

    fn request(host: &[&str]) -> Request {
        let mut builder = Request::builder().uri(PATH);
        for host in host {
            builder = builder.header(header::HOST, *host);
        }
        builder.body(Body::empty()).unwrap()
    }

    #[test]
    fn only_the_dashboard_host_and_bare_addresses_are_its_own() {
        let dashboard = "app.krnlcloud.test";
        for host in
            ["app.krnlcloud.test", "APP.krnlcloud.test", "172.19.0.2:8080", "10.0.0.1", "[fdaa::3]:8080", "[::1]"]
        {
            assert!(own_host(dashboard, &request(&[host])), "{host}");
        }
        for host in [
            "alpha.krnlcloud.test",
            "krnlcloud.test",
            "app.krnlcloud.test.attacker.test",
            "app.krnlcloud.test:443",
            "user@10.0.0.1",
            "10.0.0.1.nip.io",
            "",
        ] {
            assert!(!own_host(dashboard, &request(&[host])), "{host}");
        }
        assert!(!own_host(dashboard, &request(&[])));
        assert!(!own_host(dashboard, &request(&["10.0.0.1", "app.krnlcloud.test"])));
    }
}
