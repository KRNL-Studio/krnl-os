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

mod people;
mod sleep;
mod spaces;
pub use crate::functions::sharing::ShareLevel;
pub(crate) use people::read_guests;
pub use people::{AccountChange, PersonChange, Sharing, PEOPLE_PATH, PROJECTS_PATH};
pub use sleep::{Rest, Waiting, SLEEP_PATH};
pub(crate) use spaces::Taken;
pub use spaces::{
    request_digest, HandOver, HandStep, StatedAi, Statement, StatementKey, CALL_PATH, END_PATH, HOLDS_PATH, MOVE_PATH,
    RPC_PATH, STATEMENT, STATEMENT_LIFE,
};
pub const HOST: &str = "provisioning.krnl.internal";
pub const IDENTITY_PATH: &str = "/api/admin/workspace-identity";
pub const BACKUP_PATH: &str = "/api/admin/first-verified-backup";
pub const EXPORT_PATH: &str = "/api/admin/export";
pub const FENCE_PATH: &str = super::ADMIN_FENCE;
pub const FINAL_BACKUP_PATH: &str = "/api/admin/final-verified-backup";
/// The whole copy for the final backup before an update, made while people still write.
pub const PREPARE_UPDATE_PATH: &str = "/api/admin/prepare-update";
/// The final backup before an update, on top of that copy.
pub const UPDATE_BACKUP_PATH: &str = "/api/admin/final-update-backup";
pub const BOOTSTRAP_PATH: &str = "/api/admin/bootstrap-workspace";
pub const VISIT_PATH: &str = "/api/admin/support-visit";
pub const VITALS_PATH: &str = "/api/admin/vitals";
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
    /// Distinguish the final check from initial verification on this fence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification: Option<i64>,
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

pub(crate) fn stored_workspace_id(conn: &Connection) -> Result<Option<String>> {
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
    if configured.is_some() {
        store.read(|r| guard_import(r.conn(), store.path()))?;
    }
    Ok(())
}

const RELEASED: &str = "cloud_workspace_released";
const OPENED: &str = "cloud_workspace_opened";

fn pending_import(conn: &Connection) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT value FROM meta WHERE key = ?1 AND
             (value IS NOT (SELECT value FROM meta WHERE key = ?2)
              OR value IS NOT (SELECT value FROM meta WHERE key = ?3))",
            [SEED, RELEASED, OPENED],
            |row| row.get(0),
        )
        .optional()?)
}

/// Write the fence before installing the database. Repeat on ordinary boot
/// so even a missing sidecar cannot authorise an unreleased import.
pub(crate) fn guard_import(conn: &Connection, destination: &std::path::Path) -> Result<()> {
    if pending_import(conn)?.is_some() {
        super::persist_fence(&super::fence_path(destination))?;
    }
    Ok(())
}

/// Only the connection holding the write fence may record the first release.
/// The marker survives a regular boot and is specific to this imported copy.
pub(super) fn release_import(app: &App, conn: &Connection) -> Result<Option<String>> {
    // A failed COMMIT can leave an uncommitted marker on the maintenance
    // connection. Only trust what a separate reader can see on retry.
    if conn.is_autocommit() {
        conn.execute_batch("BEGIN IMMEDIATE")?;
    }
    let pending = app.store.read(|r| pending_import(r.conn()))?;
    if let Some(seed) = &pending {
        let client = app.blobs.get().context("missing object store for import")?;
        backup::verify_import_files(conn, client, false)?;
        conn.execute_batch(crate::remote_auth::session::TABLES)?;
        conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES (?1, ?2)", [RELEASED, seed])?;
        conn.execute_batch("COMMIT; BEGIN IMMEDIATE")?;
    }
    Ok(pending)
}

/// Record the first successful removal while the process still refuses writes.
/// A crash before this commit forces another fenced boot and full file check.
pub(super) fn complete_import(conn: &Connection, seed: &str) -> Result<()> {
    conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES (?1, ?2)", [OPENED, seed])?;
    conn.execute_batch("COMMIT")?;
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
        .route(IDENTITY_PATH, get(identity).post(confirm_attachment))
        .route(VISIT_PATH, post(crate::functions::support::issue))
        .route(VITALS_PATH, get(vitals))
        .route(BACKUP_PATH, post(first_backup))
        .route(FINAL_BACKUP_PATH, post(final_backup))
        .route(PREPARE_UPDATE_PATH, post(prepare_update))
        .route(UPDATE_BACKUP_PATH, post(update_backup))
        .route(EXPORT_PATH, post(export))
        .route(BOOTSTRAP_PATH, post(bootstrap_and_backup))
        .route(PEOPLE_PATH, post(people::change))
        .route(PROJECTS_PATH, post(people::validate))
        .route(SLEEP_PATH, post(sleep::prepare))
        .route(FENCE_PATH, axum::routing::any(super::admin_fence))
        .route_layer(middleware::from_fn_with_state(app.clone(), authorise))
        .merge(spaces::routes(&app))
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
    behind_fence(app, |app| {
        let copy = backup::final_once(app, jiff::Timestamp::now())?;
        Ok(backup::FirstBackup { reference: copy.object, created_at: copy.created_at })
    })
    .await
}

async fn update_backup(State(app): State<Arc<App>>) -> Response {
    behind_fence(app, |app| backup::final_after_prepared(app, jiff::Timestamp::now())).await
}

/// One final backup at a time. The fence cannot change while it is made.
async fn behind_fence(app: Arc<App>, make: fn(&App) -> Result<backup::FirstBackup>) -> Response {
    let turn = app.fence.final_turn.clone().lock_owned().await;
    let made = tokio::task::spawn_blocking(move || {
        let _turn = turn;
        let _work = app.shutdown.blocking_work();
        let _fence = app.fence.transition.lock().unwrap_or_else(|e| e.into_inner());
        make(&app)
    })
    .await;
    match made {
        Ok(Ok(backup)) => receipt(&backup),
        _ => {
            tracing::warn!("[backup] could not verify the final backup");
            json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "backup_unavailable" }))
        }
    }
}

fn receipt(backup: &backup::FirstBackup) -> Response {
    json_answer(StatusCode::OK, json!({ "reference": backup.reference, "createdAt": backup.created_at }))
}

/// KRNL Cloud asks for this before it fences the workspace for an update. 409: the final backup has to be a whole one.
async fn prepare_update(State(app): State<Arc<App>>) -> Response {
    let made = tokio::task::spawn_blocking(move || {
        let _work = app.shutdown.blocking_work();
        let _alone = crate::scheduler::scheduled_backups(&app);
        backup::prepare_final(&app, std::time::Instant::now())
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|made| made);
    match made {
        Ok(Some(copy)) => receipt(&backup::FirstBackup { reference: copy.object, created_at: copy.created_at }),
        Ok(None) => json_answer(StatusCode::CONFLICT, json!({ "error": "whole_backup_needed" })),
        Err(error) => {
            tracing::warn!("[backup] could not make the copy for an update: {error:#}");
            json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "backup_unavailable" }))
        }
    }
}

async fn identity(State(app): State<Arc<App>>) -> Response {
    json_answer(StatusCode::OK, json!({ "workspaceId": app.provisioned_workspace }))
}

/// What the alerts of KRNL Cloud need to know of a running core.
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Vitals {
    /// When the newest verified backup was last known to hold everything, except when a connected device was last
    /// seen (`ScheduledBackups::tick`). None: not since this start.
    pub verified_backup_at: Option<i64>,
    /// When everything written was last known to be in a backup or sent after one, from this start on.
    /// None: this core does not send changes.
    #[serde(default)]
    pub changes_sent_at: Option<i64>,
    pub volume_used_pct: Option<f64>,
}

async fn vitals(State(app): State<Arc<App>>) -> Json<Vitals> {
    let since =
        |at: &std::sync::atomic::AtomicI64| Some(at.load(std::sync::atomic::Ordering::Relaxed)).filter(|at| *at > 0);
    let volume = crate::snapshot::used_pct(&crate::snapshot::dir_of(app.store.path()));
    Json(Vitals {
        verified_backup_at: since(&app.backed_up_at),
        changes_sent_at: since(&app.changes_sent_at),
        volume_used_pct: volume,
    })
}

// Only attest files on an unopened copy. A previous backup receipt cannot
// be reused across a repair, even when the machine stays behind its fence.
async fn confirm_attachment(
    State(app): State<Arc<App>>,
    Json((seed, file)): Json<(Uuid, crate::snapshot::bring_in::DamagedAttachment)>,
) -> StatusCode {
    let result = tokio::task::spawn_blocking(move || {
        let _transition = app.fence.transition.lock().unwrap_or_else(|e| e.into_inner());
        let held = app.fence.held.lock().unwrap_or_else(|e| e.into_inner());
        let conn = held.as_ref().context("missing fence")?;
        ensure!(app.read_only() && pending_import(conn)? == Some(seed.to_string()));
        let client = app.blobs.get().context("missing object store")?;
        file.confirm(conn, client)?;
        app.fence.import_backup.lock().unwrap_or_else(|e| e.into_inner()).take();
        app.fence.final_backup.lock().unwrap_or_else(|e| e.into_inner()).take();
        Ok::<_, anyhow::Error>(())
    })
    .await;
    if matches!(result, Ok(Ok(()))) {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::CONFLICT
    }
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
                let purchase = input.context("missing purchase")?;
                let verification = purchase.verification;
                bootstrap(&app, purchase)?;
                return backup::imported_first_backup(&app, verification);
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
        Ok(backup) => receipt(&backup),
        Err(error) if error.is::<BootstrapConflict>() => {
            json_answer(StatusCode::CONFLICT, json!({ "error": "workspace_bootstrap_conflict" }))
        }
        Err(error) => {
            tracing::warn!("[backup] could not verify the first backup: {error:#}");
            json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "backup_unavailable" }))
        }
    }
}

/// A purchased workspace with one former guest, who could edit one project, as after an import.
#[cfg(feature = "workos-testkit")]
pub fn bootstrap_for_test(app: &App, input: WorkspaceBootstrap) -> Result<(String, String, String)> {
    use crate::functions::{fields, project_keys::insert_project, sharing::ShareLevel};
    bootstrap(app, input)?;
    app.store.write(|w| {
        let ws: String = w.conn().query_row("SELECT value FROM meta WHERE key=?1", [WORKSPACE_ROW], |r| r.get(0))?;
        let uid = w.insert(Table::Users, fields(json!({"name":"Rae","tokenIdentifier":"local|rae"})))?;
        let id = w.insert(
            Table::Members,
            fields(json!({
                "workspaceId":ws, "name":"Rae", "kind":"human", "userId":uid, "role":"guest"
            })),
        )?;
        let project = |name| -> Result<String> {
            let row = insert_project(w, &ws, name, Some("#558899"), Default::default())?;
            Ok(row["_id"].as_str().unwrap().to_owned())
        };
        let launch = project("Launch")?;
        let studio = project("Research")?;
        w.insert(
            Table::Grants,
            fields(json!({
                "workspaceId":ws, "memberId":id, "projectId":studio, "perms":ShareLevel::Edit.perms(false)
            })),
        )?;
        Ok((id, launch, studio))
    })
}
