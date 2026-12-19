//! Attestation on the private Flycast connection used by the KRNL Cloud worker.

use std::sync::Arc;

use anyhow::{ensure, Context, Result};
use axum::extract::{Request, State};
use axum::http::{header, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use krnl_core::Table;
use krnl_store::{
    rusqlite::{Connection, OptionalExtension},
    Store,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::functions::{users::users_ensure, workspaces::create_for_owner};
use crate::rpc::Ctx;
use crate::{backup, json_answer, no_route, App, Identity};

pub const HOST: &str = "provisioning.krnl.internal";
pub const IDENTITY_PATH: &str = "/api/admin/workspace-identity";
pub const BACKUP_PATH: &str = "/api/admin/first-verified-backup";
pub const EXPORT_PATH: &str = "/api/admin/export";
pub const FENCE_PATH: &str = super::ADMIN_FENCE;
pub const FINAL_BACKUP_PATH: &str = "/api/admin/final-verified-backup";
pub const BOOTSTRAP_PATH: &str = "/api/admin/bootstrap-workspace";
pub const WORKSPACE_ID_ENV: &str = "KRNL_CLOUD_WORKSPACE_ID";
pub const SEED_ENV: &str = "KRNL_CLOUD_BRING_IN";
pub const SEED: &str = "cloud_workspace_seed";
pub const WORKSPACE_ROW: &str = "cloud_workspace_row";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceBootstrap {
    pub workspace_id: Uuid,
    pub name: String,
    pub owner_subject: String,
    pub organisation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<Uuid>,
}

#[derive(Debug)]
struct BootstrapConflict;

impl std::fmt::Display for BootstrapConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the purchased workspace or its owner conflicts with the core binding or existing rows")
    }
}

impl std::error::Error for BootstrapConflict {}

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

/// A restore flag alone skips an existing database. On a retry the volume
/// must already contain this exact import. Fence before starting any jobs.
pub fn fence_import(store: &Store, seed: Uuid) -> Result<()> {
    store.read(|r| check_seed(r.conn(), Some(seed)))?;
    super::persist_fence(&super::fence_path(store.path()))
}

fn check_seed(conn: &Connection, seed: Option<Uuid>) -> Result<()> {
    let stored: Option<String> =
        conn.query_row("SELECT value FROM meta WHERE key = ?1", [SEED], |r| r.get(0)).optional()?;
    ensure!(stored == seed.map(|id| id.to_string()), BootstrapConflict);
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
        .route(FINAL_BACKUP_PATH, post(final_backup))
        .route(EXPORT_PATH, post(export))
        .route(BOOTSTRAP_PATH, post(bootstrap_and_backup))
        .route(FENCE_PATH, axum::routing::any(super::admin_fence))
        .route_layer(middleware::from_fn_with_state(app.clone(), authorise))
        .with_state(app)
        .fallback_service(public.layer(middleware::from_fn(reject_private_alias)))
}

async fn authorise(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    if !private_host(&request) {
        return no_route();
    }
    if !super::has_admin_token(&app, request.headers()) {
        return json_answer(StatusCode::UNAUTHORIZED, json!({ "error": "unauthenticated" }));
    }
    next.run(request).await
}

fn private_host(request: &Request) -> bool {
    let mut hosts = request.headers().get_all(header::HOST).iter();
    matches!((hosts.next(), hosts.next()), (Some(host), None) if host == HOST)
}

async fn reject_private_alias(request: Request, next: Next) -> Response {
    if crate::is_api_path_alias(request.uri(), |path| matches!(path, FENCE_PATH | EXPORT_PATH)) {
        return no_route();
    }
    next.run(request).await
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PortableRequest {
    pub export_id: Uuid,
    pub attempt: Uuid,
    pub unlock_key_hex: String,
}

async fn export(State(app): State<Arc<App>>, Json(input): Json<PortableRequest>) -> Response {
    use zeroize::Zeroizing;
    let hex = Zeroizing::new(input.unlock_key_hex);
    let mut key = Zeroizing::new([0; 32]);
    if hex::decode_to_slice(hex.as_bytes(), key.as_mut()).is_err() {
        return json_answer(StatusCode::BAD_REQUEST, json!({"error": "invalid_unlock_key"}));
    }
    let exported = tokio::task::spawn_blocking(move || {
        let _work = app.shutdown.blocking_work();
        backup::live_portable_export(&app, input.export_id, input.attempt, &key)
    })
    .await;
    match exported {
        Ok(Ok(receipt)) => Json(receipt).into_response(),
        _ => json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({"error": "export_unavailable"})),
    }
}

async fn final_backup(State(app): State<Arc<App>>) -> Response {
    let made = tokio::task::spawn_blocking(move || {
        let _work = app.shutdown.blocking_work();
        let _fence = app.fence.transition.lock().unwrap_or_else(|e| e.into_inner());
        backup::final_verified(&app)
    })
    .await;
    match made {
        Ok(Ok(backup)) => {
            json_answer(StatusCode::OK, json!({ "reference": backup.object, "createdAt": backup.created_at }))
        }
        _ => {
            tracing::warn!("[backup] could not verify the final backup");
            json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "backup_unavailable" }))
        }
    }
}

async fn identity(State(app): State<Arc<App>>) -> Response {
    json_answer(StatusCode::OK, json!({ "workspaceId": app.provisioned_workspace }))
}

async fn first_backup(State(app): State<Arc<App>>) -> Response {
    verified_backup(app, None).await
}

async fn bootstrap_and_backup(State(app): State<Arc<App>>, Json(input): Json<WorkspaceBootstrap>) -> Response {
    verified_backup(app, Some(input)).await
}

fn bootstrap(app: &App, input: WorkspaceBootstrap) -> Result<()> {
    let subject = input.owner_subject.as_str();
    let name = input.name.trim();
    ensure!(
        app.provisioned_workspace == Some(input.workspace_id)
            && app.remote_auth.matches_provisioned_owner(subject, input.organisation.as_deref())
            && subject.strip_prefix("user_").is_some_and(|id| {
                !id.is_empty() && subject.len() <= 256 && id.bytes().all(|c| c.is_ascii_alphanumeric())
            })
            && !name.is_empty()
            && name.chars().count() <= 120
            && !name.chars().any(char::is_control),
        BootstrapConflict
    );
    let identity =
        Identity { token_identifier: format!("workos|{subject}"), name: String::new(), email: String::new() };
    let ctx = Ctx::new(app, &identity);
    let check_owner = |r: &krnl_store::Read, row: String| -> Result<()> {
        let user = ctx.user(r)?.ok_or(BootstrapConflict)?;
        let workspace = r.get(Table::Workspaces, &row)?.ok_or(BootstrapConflict)?;
        let member = r
            .first(Table::Members, &[("workspaceId", json!(row)), ("userId", user["_id"].clone())])?
            .ok_or(BootstrapConflict)?;
        ensure!(
            workspace["createdBy"] == user["_id"]
                && member["kind"] == "human"
                && member["role"] == "owner"
                && member.get("removed") != Some(&json!(true)),
            BootstrapConflict
        );
        Ok(())
    };
    if input.seed.is_some() {
        return app.store.read(|r| {
            check_workspace(r.conn(), Some(input.workspace_id))?;
            check_seed(r.conn(), input.seed)?;
            let row = r
                .conn()
                .query_row("SELECT value FROM meta WHERE key = ?1", [WORKSPACE_ROW], |r| r.get(0))
                .optional()?
                .ok_or(BootstrapConflict)?;
            check_owner(r, row)
        });
    }
    let _permit = app.shutdown.write_permit().context("the core is stopping")?;
    ensure!(!app.read_only(), "the core is fenced");
    app.store.write(|w| {
        let conn = w.conn();
        ensure!(
            stored_workspace_id(conn)?.as_deref() == Some(input.workspace_id.to_string().as_str()),
            BootstrapConflict
        );
        check_seed(conn, None)?;
        let previous: Option<String> =
            conn.query_row("SELECT value FROM meta WHERE key = ?1", [WORKSPACE_ROW], |row| row.get(0)).optional()?;
        if let Some(workspace_id) = previous {
            return check_owner(w, workspace_id);
        }
        ensure!(w.first(Table::Workspaces, &[])?.is_none() && w.first(Table::Users, &[])?.is_none(), BootstrapConflict);
        users_ensure(&ctx, w, json!({}))?;
        let user = ctx.user(w)?.context("the provisioned owner row is missing")?;
        let workspace = create_for_owner(w, &user, name)?;
        conn.execute("INSERT INTO meta VALUES (?1, ?2)", (WORKSPACE_ROW, workspace))?;
        // A pre-bootstrap receipt cannot attest to the new rows.
        backup::clear_first_backup_receipts(conn)?;
        Ok(())
    })
}

async fn verified_backup(app: Arc<App>, input: Option<WorkspaceBootstrap>) -> Response {
    let made = tokio::task::spawn_blocking(move || {
        let _work = app.shutdown.blocking_work();
        if input.as_ref().is_some_and(|request| request.seed.is_some()) {
            let _transition = app.fence.transition.lock().unwrap_or_else(|e| e.into_inner());
            if app.read_only() {
                bootstrap(&app, input.context("missing purchase")?)?;
                return backup::imported_first_backup(&app);
            }
            // An Open retry can arrive after the fence was lifted but before
            // the worker recorded its result. Recheck the same purchase below.
        }
        backup::first_verified(&app, || input.map_or(Ok(()), |input| bootstrap(&app, input)))
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|made| made);
    match made {
        Ok(backup) => {
            json_answer(StatusCode::OK, json!({ "reference": backup.reference, "createdAt": backup.created_at }))
        }
        Err(error) if error.is::<BootstrapConflict>() => {
            json_answer(StatusCode::CONFLICT, json!({ "error": "workspace_bootstrap_conflict" }))
        }
        Err(error) => {
            tracing::warn!("[backup] could not verify the first backup: {error:#}");
            json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "backup_unavailable" }))
        }
    }
}
