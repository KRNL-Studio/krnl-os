//! Attestation on the private Flycast connection used by the KRNL Cloud worker.

use std::sync::Arc;

use anyhow::{ensure, Context, Result};
use axum::extract::{Request, State};
use axum::http::{header, StatusCode};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use krnl_store::{rusqlite::OptionalExtension, Store};
use serde_json::json;
use uuid::Uuid;

use crate::{backup, json_answer, no_route, App};

pub const HOST: &str = "provisioning.krnl.internal";
pub const IDENTITY_PATH: &str = "/api/admin/workspace-identity";
pub const BACKUP_PATH: &str = "/api/admin/first-verified-backup";

#[cfg(test)]
mod tests;

/// The worker configures KRNL_S3_PREFIX as workspaces/<UUID> on both starts. Record the
/// ID only on a fresh init. An existing database must already vouch for that ID.
pub fn bind_workspace(store: &Store, prefix: Option<&str>, initialise: bool) -> Result<Option<Uuid>> {
    let Some(id) = prefix.and_then(|p| p.strip_prefix("workspaces/")).and_then(|id| Uuid::parse_str(id).ok()) else {
        return Ok(None);
    };
    ensure!(!id.is_nil() && prefix == Some(&format!("workspaces/{id}")), "invalid cloud workspace prefix");
    if initialise {
        store.write(|w| {
            w.conn().execute("INSERT INTO meta VALUES ('cloud_workspace_id', ?1)", [id.to_string()])?;
            Ok(())
        })?;
    }
    let persisted: String = store
        .read(|r| {
            Ok(r.conn()
                .query_row("SELECT value FROM meta WHERE key = 'cloud_workspace_id'", [], |row| row.get(0))
                .optional()?)
        })?
        .context("the database has no persisted cloud workspace ID")?;
    let persisted = Uuid::parse_str(&persisted).context("invalid persisted cloud workspace ID")?;
    ensure!(id == persisted, "the configured cloud workspace ID differs from the database");
    Ok(Some(persisted))
}

pub(crate) fn router(app: Arc<App>, public: Router) -> Router {
    if app.provisioned_workspace.is_none() {
        return public;
    }
    // The public gateway blocks /api/admin. Keep these routes outside the core's public
    // routing and path rewrites as well, even when the caller has the admin token.
    Router::new()
        .route(IDENTITY_PATH, get(identity))
        .route(BACKUP_PATH, post(first_backup))
        .route_layer(middleware::from_fn_with_state(app.clone(), authorise))
        .with_state(app)
        .fallback_service(public)
}

async fn authorise(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    let mut hosts = request.headers().get_all(header::HOST).iter();
    if !matches!((hosts.next(), hosts.next()), (Some(host), None) if host == HOST) {
        return no_route();
    }
    if !super::has_admin_token(&app, request.headers()) {
        return json_answer(StatusCode::UNAUTHORIZED, json!({ "error": "unauthenticated" }));
    }
    next.run(request).await
}

async fn identity(State(app): State<Arc<App>>) -> Response {
    json_answer(StatusCode::OK, json!({ "workspaceId": app.provisioned_workspace }))
}

async fn first_backup(State(app): State<Arc<App>>) -> Response {
    let made = tokio::task::spawn_blocking(move || {
        let _work = app.shutdown.blocking_work();
        backup::first_verified(&app)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|made| made);
    match made {
        Ok(backup) => {
            json_answer(StatusCode::OK, json!({ "reference": backup.reference, "createdAt": backup.created_at }))
        }
        Err(error) => {
            tracing::warn!("[backup] could not verify the first backup: {error:#}");
            json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "backup_unavailable" }))
        }
    }
}
