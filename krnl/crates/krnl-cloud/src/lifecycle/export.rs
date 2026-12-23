use std::sync::Arc;
use std::time::Duration;

use aes_gcm::aead::{Aead, Payload};
use anyhow::{anyhow, Context, Result};
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use krnl_store::rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use rand::RngCore;
use serde_json::{json, Value};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::billing::queue::{self, Job};
use crate::db::ControlDb;
use crate::provisioning::{journal::Lease, Worker};
use crate::{db_result, now, session_digest, Dashboard, HttpResult};

const TTL: i64 = 86_400;
const MAX_OUTSTANDING: usize = 2;
pub(crate) const TIMEOUT: Duration = Duration::from_secs(55 * 60);

// Apply to earlier ready exports too, including the last check before streaming.
const OWNERSHIP: &str = "EXISTS (SELECT 1 FROM resources o WHERE o.workspace_id=w.id
    AND o.provision_review IS NULL AND o.lifecycle_review IS NULL)";
const ELIGIBLE: &str = "w.slug IS NOT NULL AND r.provision_step = 'complete'
    AND r.provision_generation = w.generation
    AND (w.access_state = 'active' OR (w.access_state = 'suspended' AND w.retention_deadline > ?2))";

pub(crate) async fn request(
    State(state): State<Arc<Dashboard>>,
    Path(workspace): Path<String>,
    headers: HeaderMap,
) -> HttpResult<Response> {
    let digest = session_digest(&state, &headers)?;
    state.check_csrf(&digest, &headers, headers.get("x-csrf-token").and_then(|v| v.to_str().ok()))?;
    let owner = state.account(digest).await?;
    let env = state.lifecycle_environment()?;
    db_result(
        state
            .db
            .run(move |conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let now = now();
                if crate::db::session_owner(&tx, digest, now)?.as_deref() != Some(&owner) {
                    return Ok(Err(StatusCode::UNAUTHORIZED));
                }
                let row: Option<(i64, bool)> = tx
                    .query_row(
                        &format!(
                            "SELECT w.generation, coalesce(({ELIGIBLE} AND {OWNERSHIP}), 0) FROM workspaces w
                      LEFT JOIN resources r ON r.workspace_id = w.id WHERE w.id = ?1 AND w.owner_id = ?3"
                        ),
                        params![workspace, now, owner],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?;
                let Some((generation, eligible)) = row else { return Ok(Err(StatusCode::NOT_FOUND)) };
                if !eligible {
                    return Ok(Err(StatusCode::CONFLICT));
                }
                let pending: Option<(String, i64)> = tx
                    .query_row(
                        "SELECT id, expires_at FROM workspace_exports WHERE workspace_id = ?1 AND state = 'pending'",
                        [&workspace],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?;
                if let Some((export, expiry)) = pending {
                    if now >= expiry {
                        return Ok(Err(StatusCode::TOO_MANY_REQUESTS));
                    }
                    return Ok(Ok(
                        (StatusCode::ACCEPTED, Json(json!({"export_id": export, "status": "pending"}))).into_response()
                    ));
                }
                let outstanding: usize = tx.query_row(
                    "SELECT count(*) FROM jobs WHERE workspace_id = ?1 AND action = 'export'",
                    [&workspace],
                    |row| row.get(0),
                )?;
                if outstanding >= MAX_OUTSTANDING {
                    return Ok(Err(StatusCode::TOO_MANY_REQUESTS));
                }
                let export = Uuid::new_v4().to_string();
                tx.execute(
                    "INSERT INTO workspace_exports (id, workspace_id, owner_id, state, created_at, expires_at)
             VALUES (?1, ?2, ?3, 'pending', ?4, ?5)",
                    params![export, workspace, owner, now, now + TTL],
                )?;
                queue::enqueue(&tx, env, "export", &export, Some((&workspace, generation)), now)?;
                tx.commit()?;
                Ok(Ok((StatusCode::ACCEPTED, Json(json!({"export_id": export, "status": "pending"}))).into_response()))
            })
            .await,
    )?
}

struct Export {
    state: String,
    expires_at: i64,
    object: Option<String>,
    sha256: Option<String>,
    bytes: Option<u64>,
    key: Option<Vec<u8>>,
    error: Option<String>,
    generation: i64,
}

fn read(conn: &Connection, workspace: &str, export: &str, owner: &str) -> Result<Option<Export>> {
    Ok(conn
        .query_row(
            &format!("SELECT e.state, e.expires_at, e.object_key, e.sha256, e.bytes, e.encrypted_unlock_key, e.error, w.generation
         FROM workspace_exports e JOIN workspaces w ON w.id = e.workspace_id
         WHERE e.workspace_id = ?1 AND e.id = ?2 AND e.owner_id = ?3 AND w.owner_id = ?3 AND {OWNERSHIP}"),
            params![workspace, export, owner],
            |row| {
                Ok(Export {
                    state: row.get(0)?,
                    expires_at: row.get(1)?,
                    object: row.get(2)?,
                    sha256: row.get(3)?,
                    bytes: row.get(4)?,
                    key: row.get(5)?,
                    error: row.get(6)?,
                    generation: row.get(7)?,
                })
            },
        )
        .optional()?)
}

async fn authorised(
    state: &Dashboard,
    headers: &HeaderMap,
    workspace: String,
    export: String,
    track: bool,
) -> HttpResult<(Export, Option<crate::gateway::ConnectionGuard>)> {
    let digest = session_digest(state, headers)?;
    state.account(digest).await?;
    let gateway = state.gateway.clone();
    db_result(
        state
            .db
            .run(move |conn| {
                let Some(owner) = crate::db::session_owner(conn, digest, now())? else {
                    return Ok(Err(StatusCode::UNAUTHORIZED));
                };
                let Some(record) = read(conn, &workspace, &export, &owner)? else {
                    return Ok(Err(StatusCode::NOT_FOUND));
                };
                if now() >= record.expires_at || record.state == "expired" {
                    return Ok(Err(StatusCode::GONE));
                }
                // Register under the same database lock used to commit deletion and revoke ingress.
                let guard = track.then(|| gateway.track(&workspace, record.generation));
                Ok(Ok((record, guard)))
            })
            .await,
    )?
}

pub(crate) async fn status(
    State(state): State<Arc<Dashboard>>,
    Path((workspace, export)): Path<(String, String)>,
    headers: HeaderMap,
) -> HttpResult<Json<Value>> {
    let (row, _) = authorised(&state, &headers, workspace.clone(), export.clone(), false).await?;
    let mut result = json!({"export_id": export, "status": row.state, "expires_at": row.expires_at});
    if row.state == "ready" {
        let envelope = row.key.ok_or(StatusCode::INTERNAL_SERVER_ERROR)?;
        let (nonce, ciphertext) = envelope.split_first_chunk::<12>().ok_or(StatusCode::INTERNAL_SERVER_ERROR)?;
        let key = Zeroizing::new(
            state
                .db
                .export_cipher
                .decrypt(nonce.into(), Payload { msg: ciphertext, aad: export.as_bytes() })
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?,
        );
        result["unlock_key_hex"] = json!(hex::encode(key.as_slice()));
        result["sha256"] = json!(row.sha256);
        result["bytes"] = json!(row.bytes);
        result["download_url"] = json!(format!("/workspaces/{workspace}/exports/{export}/download"));
    } else if let Some(error) = row.error {
        result["error"] = json!(error);
    }
    Ok(Json(result))
}

pub(crate) async fn download(
    State(state): State<Arc<Dashboard>>,
    Path((workspace, export)): Path<(String, String)>,
    headers: HeaderMap,
) -> HttpResult<Response> {
    let (row, guard) = authorised(&state, &headers, workspace.clone(), export.clone(), true).await?;
    let guard = guard.expect("registered export download");
    if row.state != "ready" {
        return Err(StatusCode::CONFLICT);
    }
    let id = Uuid::parse_str(&workspace).map_err(|_| StatusCode::NOT_FOUND)?;
    let worker = state.provisioning.as_ref().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let bytes = row.bytes.filter(|&bytes| bytes > 0).ok_or(StatusCode::INTERNAL_SERVER_ERROR)?;
    let key = row.object.ok_or(StatusCode::INTERNAL_SERVER_ERROR)?;
    let body = tokio::select! {
        biased;
        _ = guard.revoked() => return Err(StatusCode::GONE),
        result = async {
            let storage = worker.storage(id).await?;
            storage.stream_object(&key, bytes).await
        } => result.map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?,
    };
    let generation = row.generation;
    let ready: bool = db_result(
        state
            .db
            .run(move |conn| {
                Ok(conn.query_row(
                    &format!(
                        "SELECT EXISTS (SELECT 1 FROM workspace_exports e JOIN workspaces w ON w.id = e.workspace_id
                  WHERE e.id = ?1 AND e.state = 'ready' AND e.expires_at > ?2 AND w.generation = ?3
                    AND e.owner_id=w.owner_id AND {OWNERSHIP})"
                    ),
                    params![export, now(), generation],
                    |row| row.get(0),
                )?)
            })
            .await,
    )?;
    if !ready {
        return Err(StatusCode::GONE);
    }
    Ok((
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CONTENT_DISPOSITION, "attachment; filename=\"workspace.krnl\""),
            (header::CONTENT_LENGTH, &bytes.to_string()),
        ],
        guard.wrap(body),
    )
        .into_response())
}

pub(crate) async fn run(
    db: &ControlDb,
    worker: &Worker,
    job: Job,
    clock: impl Fn() -> i64 + Copy + Send + Sync + 'static,
) -> Result<()> {
    let lease = Lease::new(db.clone(), &job, clock).context("invalid export job")?;
    let export: Uuid = job.reference.parse()?;
    let reference = job.reference.clone();
    let (state, expires_at, eligible): (String, i64, bool) = lease
        .journal(lease.workspace, move |conn, workspace| {
            Ok(conn.query_row(
                &format!(
                    "SELECT e.state, e.expires_at, coalesce(({ELIGIBLE} AND e.owner_id=w.owner_id AND {OWNERSHIP}), 0)
                      FROM workspace_exports e JOIN workspaces w ON w.id = e.workspace_id
                      JOIN resources r ON r.workspace_id = w.id WHERE e.workspace_id = ?1 AND e.id = ?3"
                ),
                params![workspace, clock(), reference],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?)
        })
        .await?;
    if clock() >= expires_at {
        let result = clear(worker, lease.workspace, export).await;
        return db
            .run(move |conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                if lease.held(&tx, clock())? {
                    tx.execute(
                        "UPDATE workspace_exports SET state = 'expired', encrypted_unlock_key = NULL WHERE id = ?1",
                        [&job.reference],
                    )?;
                    if result.is_ok() {
                        tx.execute("UPDATE workspace_exports SET object_key = NULL WHERE id = ?1", [&job.reference])?;
                        tx.execute("DELETE FROM jobs WHERE id = ?1", [job.id])?;
                    } else {
                        queue::retry(&tx, &job, clock())?;
                    }
                }
                tx.commit()?;
                Ok(())
            })
            .await;
    }

    let mut key = Zeroizing::new([0; 32]);
    rand::rngs::OsRng.try_fill_bytes(key.as_mut())?;
    let result = if state == "pending" && eligible {
        let attempt = Uuid::new_v4();
        tokio::time::timeout(TIMEOUT, worker.make_export(&lease, export, attempt, key.clone())).await.ok()
    } else {
        None
    };
    let cipher = db.export_cipher.clone();
    db.run(move |conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = clock();
        if !lease.held(&tx, now)? {
            return Ok(());
        }
        let current: bool = tx.query_row(
            &format!(
                "SELECT w.generation = ?2 AND w.access_state IN ('active', 'suspended') AND e.state = 'pending'
             AND e.owner_id=w.owner_id AND {OWNERSHIP}
             FROM workspace_exports e JOIN workspaces w ON w.id = e.workspace_id WHERE e.id = ?1"
            ),
            params![job.reference, lease.generation],
            |row| row.get(0),
        )?;
        if current && now < expires_at {
            match result {
                Some(Ok((object, receipt)))
                    if receipt.bytes > 0
                        && receipt.sha256.len() == 64
                        && receipt.sha256.bytes().all(|b| b.is_ascii_hexdigit()) =>
                {
                    let mut nonce = [0; 12];
                    rand::rngs::OsRng.try_fill_bytes(&mut nonce)?;
                    let ciphertext = cipher
                        .encrypt((&nonce).into(), Payload { msg: key.as_ref(), aad: job.reference.as_bytes() })
                        .map_err(|_| anyhow!("sealing export key"))?;
                    let envelope = [nonce.as_slice(), &ciphertext].concat();
                    tx.execute(
                        "UPDATE workspace_exports SET state = 'ready', completed_at = ?2, object_key = ?3,
                         sha256 = ?4, bytes = ?5, encrypted_unlock_key = ?6 WHERE id = ?1",
                        params![job.reference, now, object, receipt.sha256, receipt.bytes, envelope],
                    )?;
                    crate::email::enqueue_export_ready(
                        &tx,
                        &lease.workspace.to_string(),
                        &job.reference,
                        now,
                        expires_at,
                    )?;
                    queue::reschedule(&tx, &job, expires_at, 0)?;
                }
                _ if eligible && job.attempts < 3 => queue::retry(&tx, &job, now)?,
                _ => {
                    tx.execute(
                        "UPDATE workspace_exports SET state = 'failed', completed_at = ?2,
                         error = 'export_unavailable' WHERE id = ?1",
                        params![job.reference, now],
                    )?;
                    queue::reschedule(&tx, &job, expires_at, 0)?;
                }
            }
        } else if state == "pending" && now < expires_at {
            queue::retry(&tx, &job, now)?;
        } else {
            queue::reschedule(&tx, &job, expires_at, 0)?;
        }
        tx.commit()?;
        Ok(())
    })
    .await
}

async fn clear(worker: &Worker, workspace: Uuid, export: Uuid) -> Result<()> {
    let storage = worker.storage(workspace).await?;
    let prefix = format!("{}/exports/{export}/", storage.config.prefix);
    tokio::task::spawn_blocking(move || storage.clear(&prefix)).await?
}
