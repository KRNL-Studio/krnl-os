//! Attestation on the private Flycast connection used by the KRNL Cloud worker.

use std::sync::Arc;

use anyhow::{ensure, Context, Result};
use axum::extract::{Request, State};
use axum::http::{header, StatusCode};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use krnl_store::{
    rusqlite::{Connection, OptionalExtension},
    Store,
};
use serde_json::json;
use uuid::Uuid;

use crate::{backup, json_answer, no_route, App};

pub const HOST: &str = "provisioning.krnl.internal";
pub const IDENTITY_PATH: &str = "/api/admin/workspace-identity";
pub const BACKUP_PATH: &str = "/api/admin/first-verified-backup";
pub const WORKSPACE_ID_ENV: &str = "KRNL_CLOUD_WORKSPACE_ID";

#[cfg(test)]
mod tests;

pub fn parse_workspace_id(value: &str) -> Result<Uuid> {
    Uuid::parse_str(value)
        .ok()
        .filter(|id| id.to_string() == value)
        .with_context(|| format!("{WORKSPACE_ID_ENV} must be a canonical lowercase hyphenated UUID"))
}

fn stored_workspace_id(conn: &Connection) -> Result<Option<String>> {
    Ok(conn.query_row("SELECT value FROM meta WHERE key = 'cloud_workspace_id'", [], |row| row.get(0)).optional()?)
}

/// Check the binding before serving an existing workspace or installing a restored copy.
pub(crate) fn check_workspace(conn: &Connection, configured: Option<Uuid>) -> Result<()> {
    match (configured, stored_workspace_id(conn)?) {
        (None, None) => Ok(()),
        (None, Some(_)) => {
            anyhow::bail!("the database is bound to a cloud workspace but {WORKSPACE_ID_ENV} is missing")
        }
        (Some(_), None) => anyhow::bail!("the database has no persisted cloud workspace ID"),
        (Some(id), Some(stored)) => {
            ensure!(stored == id.to_string(), "the configured cloud workspace ID differs from the database");
            Ok(())
        }
    }
}

// A first boot may have created the schema and its local bookkeeping before it stopped.
// Check ordinary tables too, including rows outside the main document tables and deleted row history.
fn is_uninitialised(conn: &Connection) -> Result<bool> {
    let only_boot_state = conn.query_row(
        "SELECT NOT EXISTS (SELECT 1 FROM meta WHERE key NOT IN
            ('device', 'hosted_single_writer_confirmed', 'hosted_compact_journal'))
         AND NOT EXISTS (SELECT 1 FROM storageCeilingGeneration WHERE generation <> 0)",
        [],
        |row| row.get::<_, bool>(0),
    )?;
    if !only_boot_state {
        return Ok(false);
    }
    let mut tables = conn.prepare(
        "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table'
         AND name NOT IN ('sqlite_schema', 'meta', 'migrations', 'productSealingKey', 'storageCeilingGeneration')",
    )?;
    let mut rows = tables.query([])?;
    while let Some(row) = rows.next()? {
        let table: String = row.get(0)?;
        let table = table.replace('"', "\"\"");
        let has_data: bool =
            conn.query_row(&format!("SELECT EXISTS (SELECT 1 FROM main.\"{table}\")"), [], |row| row.get(0))?;
        if has_data {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Bind an empty database on init, or check the existing binding on every hosted start.
pub fn bind_workspace(store: &Store, configured: Option<Uuid>, initialise: bool) -> Result<()> {
    if let Some(id) = configured.filter(|_| initialise) {
        store.write(|w| {
            let conn = w.conn();
            if stored_workspace_id(conn)?.is_some() {
                return check_workspace(conn, configured);
            }
            ensure!(is_uninitialised(conn)?, "refusing to bind a cloud workspace ID to a database with existing data");
            conn.execute("INSERT INTO meta VALUES ('cloud_workspace_id', ?1)", [id.to_string()])?;
            Ok(())
        })?;
    } else {
        store.read(|r| check_workspace(r.conn(), configured))?;
    }
    Ok(())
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
