//! For the side-by-side check only (krnl/tools/side-by-side): whether this core has a scheduled job
//! that is due or running, so the check's `jobs()` step waits for the core's jobs the way it waits
//! for today's backend's, which it reads from that backend's database. Only a krnl-serve built with
//! `--features test-identities` has the route; every other build, the desktop app's included, has
//! none. It reads, and changes nothing.

use std::sync::Arc;

use axum::Router;

use crate::App;

/// Where the route is.
#[cfg_attr(not(any(test, feature = "test-identities")), allow(dead_code))]
pub(crate) const JOBS_PATH: &str = "/api/test/jobs";

/// The route, in a build for the side-by-side check.
#[cfg(feature = "test-identities")]
pub(crate) fn router() -> Router<Arc<App>> {
    Router::new().route(JOBS_PATH, axum::routing::get(jobs))
}

/// No route, in every other build.
#[cfg(not(feature = "test-identities"))]
pub(crate) fn router() -> Router<Arc<App>> {
    Router::new()
}

/// GET, with the launch token: `{ "busy": n }`, the jobs running now or due and not yet started.
#[cfg(feature = "test-identities")]
async fn jobs(
    axum::extract::State(app): axum::extract::State<Arc<App>>,
    headers: axum::http::HeaderMap,
) -> axum::response::Response {
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    if !crate::authorized(&app, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let counted = tokio::task::spawn_blocking(move || app.store.read(|r| busy(r, crate::functions::now_ms()))).await;
    match counted {
        Ok(Ok(n)) => axum::Json(serde_json::json!({ "busy": n })).into_response(),
        Ok(Err(e)) => {
            tracing::error!("[jobs] counting the due and running jobs: {e:#}");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
        Err(e) => {
            tracing::error!("[jobs] counting the due and running jobs stopped: {e}");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// The jobs at `now` that are running (`inProgress`: an action on its thread) or due and not yet
/// started (`pending`, their time come: a due mutation stays so until the write that runs it
/// commits). The same states scheduler.rs `run_due` reads, and today's engine's (runtime.ts:1290).
#[cfg_attr(not(any(test, feature = "test-identities")), allow(dead_code))]
fn busy(r: &krnl_store::Read, now: f64) -> anyhow::Result<i64> {
    Ok(r.conn().query_row(
        "select count(*) from _scheduled_functions where doc ->> '$.state.kind' = 'inProgress'
           or (doc ->> '$.state.kind' = 'pending' and doc ->> '$.scheduledTime' <= ?1)",
        krnl_store::rusqlite::params![now],
        |row| row.get(0),
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::functions::fields;
    use crate::Identity;
    use krnl_core::Table;
    use krnl_store::Store;
    use serde_json::json;

    fn app(name: &str) -> Arc<App> {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("krnl-sbs-{}-{name}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("krnl.db"), &[4u8; 32]).unwrap();
        let me = Identity { token_identifier: "local|me".into(), name: "Me".into(), email: "me@example.com".into() };
        Arc::new(App::new(store, me, None))
    }

    #[test]
    fn a_job_is_busy_while_it_runs_or_is_due_and_not_started() {
        let app = app("busy");
        let now = 1_000_000.0;
        let job = |kind: &str, at: f64| {
            let doc =
                json!({ "name": "agents:retireMore", "args": [{}], "scheduledTime": at, "state": { "kind": kind } });
            app.store.write(|w| w.insert(Table::ScheduledFunctions, fields(doc))).unwrap();
        };
        let count = || app.store.read(|r| busy(r, now)).unwrap();
        assert_eq!(count(), 0);
        job("pending", now + 1.0);
        assert_eq!(count(), 0, "a job set for later is not waited for");
        for kind in ["success", "failed", "canceled"] {
            job(kind, now - 1.0);
        }
        assert_eq!(count(), 0, "finished jobs are not");
        job("pending", now);
        assert_eq!(count(), 1, "a job due now is");
        job("pending", now - 5.0);
        job("inProgress", now - 5.0);
        assert_eq!(count(), 3);
    }

    /// GET `path` from the app served on `port`, with the launch token or without: the status and
    /// the body. An app is served once: it keeps the port it was first served on as its own.
    async fn get(app: &App, port: u16, path: &str, token: bool) -> (u16, String) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let auth = if token { format!("Authorization: Bearer {}\r\n", app.token) } else { String::new() };
        let request = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{auth}Connection: close\r\n\r\n");
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(request.as_bytes()).await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        let body = out.split_once("\r\n\r\n").map(|(_, b)| b.to_owned()).unwrap_or_default();
        (out[9..12].parse().unwrap(), body)
    }

    #[cfg(feature = "test-identities")]
    #[tokio::test]
    async fn the_side_by_side_build_answers_with_the_launch_token_only() {
        let app = app("route");
        let (port, task) = crate::serve(app.clone(), 0).await.unwrap();
        let (status, body) = get(&app, port, JOBS_PATH, true).await;
        assert_eq!(status, 200, "{body}");
        assert!(body.ends_with(r#"{"busy":0}"#), "{body}");
        assert_eq!(get(&app, port, JOBS_PATH, false).await.0, 401);
        task.abort();
    }

    #[cfg(not(feature = "test-identities"))]
    #[tokio::test]
    async fn any_other_build_has_no_such_route() {
        let app = app("none");
        let (port, task) = crate::serve(app.clone(), 0).await.unwrap();
        assert_eq!(get(&app, port, JOBS_PATH, true).await.0, 404);
        task.abort();
    }
}
