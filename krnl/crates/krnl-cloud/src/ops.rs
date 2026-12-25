//! Private operator status and control database recovery commands.

mod alerts;
mod backup;
mod metrics;
mod restore;
pub(crate) mod review;
mod upgrade;

use std::collections::HashMap;
use std::io::Write;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use axum::extract::{FromRequest, Path, Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use krnl_store::rusqlite::{params, Connection};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::db::ControlDb;
use crate::provisioning::Worker;
use crate::{db_result, now, Dashboard, DatabaseConfig, HttpResult};

/// Often enough that an hourly look at the backups is known well before the two hours of `stale_verified_backup`.
const VITALS_EVERY: Duration = Duration::from_secs(5 * 60);

pub(crate) struct Config {
    token_hash: Option<[u8; 32]>,
    backup: Option<backup::Bucket>,
    alerting: Option<alerts::Alerting>,
}

impl Config {
    pub(crate) fn from_env() -> Result<Self> {
        Self::read(environment)
    }

    fn read(get: impl Fn(&str) -> Option<String>) -> Result<Self> {
        let token_hash = get("KRNL_CLOUD_OPERATOR_TOKEN")
            .map(zeroize::Zeroizing::new)
            .filter(|token| !token.is_empty())
            .map(|token| Sha256::digest(token.as_bytes()).into());
        let backup = backup::Bucket::read(&get)?;
        Ok(Self { token_hash, backup, alerting: alerts::Alerting::read(&get)? })
    }
}

type Telemetry = Arc<RwLock<HashMap<String, metrics::WorkspaceTelemetry>>>;

pub(crate) struct Operations {
    config: Config,
    http: Arc<metrics::HttpCounters>,
    backup_configured: bool,
    latest_backup: Arc<AtomicI64>,
    telemetry: Telemetry,
}

impl Operations {
    pub(crate) fn new(config: Config) -> Self {
        Self {
            backup_configured: config.backup.is_some(),
            config,
            http: Arc::default(),
            latest_backup: Arc::default(),
            telemetry: Arc::default(),
        }
    }

    pub(crate) fn start_backup_worker(&mut self, db: &DatabaseConfig) -> Result<()> {
        if let Some(bucket) = self.config.backup.take() {
            tokio::runtime::Handle::try_current()
                .context("KRNL Cloud operations backup requires a Tokio runtime")?
                .spawn(bucket.run(db.clone(), self.latest_backup.clone()));
        }
        Ok(())
    }

    /// Keep asking the cores how they are.
    pub(crate) fn start_vitals_worker(&self, db: ControlDb, worker: Arc<Worker>) -> Result<()> {
        let telemetry = self.telemetry.clone();
        tokio::runtime::Handle::try_current().context("KRNL Cloud operations require a Tokio runtime")?.spawn(
            async move {
                loop {
                    if let Err(error) = ask_cores(&db, &worker, &telemetry, now()).await {
                        tracing::error!(%error, "asking the cores how their backups are failed");
                    }
                    tokio::time::sleep(VITALS_EVERY).await;
                }
            },
        );
        Ok(())
    }

    /// Email the operator when the alerts change, when KRNL_CLOUD_ALERT_EMAIL and Resend are set.
    pub(crate) fn start_alert_worker(&mut self, db: &ControlDb) -> Result<()> {
        if let Some(alerting) = self.config.alerting.take() {
            let evidence = alerts::Evidence {
                http: self.http.clone(),
                backup_configured: self.backup_configured,
                latest_backup: self.latest_backup.clone(),
                telemetry: self.telemetry.clone(),
                started_at: now(),
            };
            tokio::runtime::Handle::try_current()
                .context("KRNL Cloud operator alerts require a Tokio runtime")?
                .spawn(alerts::run(db.clone(), evidence, alerting));
        }
        Ok(())
    }
}

fn bearer(headers: &HeaderMap) -> Option<&[u8]> {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let (value, None) = (values.next()?, values.next()) else { return None };
    let (scheme, token) = value.to_str().ok()?.split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then_some(token.as_bytes())
}

fn require_operator(config: &Config, headers: &HeaderMap) -> HttpResult<()> {
    let Some(expected) = config.token_hash else { return Err(StatusCode::NOT_FOUND) };
    let provided: [u8; 32] = Sha256::digest(bearer(headers).unwrap_or_default()).into();
    if !bool::from(expected.ct_eq(&provided)) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(())
}

pub(crate) async fn status(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
) -> HttpResult<Json<metrics::Snapshot>> {
    require_operator(&state.ops.config, &headers)?;
    let http = Some(state.ops.http.read(now()));
    let latest = state.ops.latest_backup.load(Ordering::Relaxed);
    let backup_configured = state.ops.backup_configured;
    let telemetry = state.ops.telemetry.clone();
    let snapshot = state
        .db
        .run(move |conn| {
            let telemetry = telemetry.read().map_err(|_| anyhow::anyhow!("workspace telemetry lock failed"))?;
            metrics::snapshot(conn, now(), http, backup_configured, latest, &telemetry)
        })
        .await;
    db_result(snapshot).map(Json)
}

#[derive(Deserialize)]
struct TelemetryReport {
    last_verified_backup_at: Option<i64>,
    #[serde(flatten)]
    live: metrics::WorkspaceTelemetry,
}

impl TelemetryReport {
    fn record(self, conn: &Connection, telemetry: &Telemetry, id: String) -> Result<StatusCode> {
        let exists: bool =
            conn.query_row("SELECT EXISTS (SELECT 1 FROM workspaces WHERE id = ?1)", [&id], |row| row.get(0))?;
        if !exists {
            return Ok(StatusCode::NOT_FOUND);
        }
        if let Some(at) = self.last_verified_backup_at {
            // Provisioning owns creation of the resources row and its initial checkpoint.
            let changed = conn.execute(
                "UPDATE resources SET last_verified_backup_at = max(coalesce(last_verified_backup_at, ?2), ?2)
                  WHERE workspace_id = ?1",
                params![id, at],
            )?;
            if changed == 0 {
                return Ok(StatusCode::CONFLICT);
            }
        }
        let mut telemetry = telemetry.write().map_err(|_| anyhow::anyhow!("workspace telemetry lock failed"))?;
        telemetry.entry(id).or_default().record(self.live);
        Ok(StatusCode::NO_CONTENT)
    }
}

/// Ask every core that is awake, and keep the answers for the alerts.
async fn ask_cores(db: &ControlDb, worker: &Worker, telemetry: &Telemetry, now: i64) -> Result<()> {
    let answers = worker.vitals(db, now).await?;
    let telemetry = telemetry.clone();
    db.run(move |conn| {
        for (id, vitals) in answers {
            let report = TelemetryReport {
                // A core whose clock runs ahead must not silence its own alert.
                last_verified_backup_at: vitals.verified_backup_at.map(|at| at.min(now)),
                live: metrics::WorkspaceTelemetry::answer(
                    vitals.volume_used_pct,
                    vitals.changes_sent_at.map(|at| at.min(now)),
                    now,
                ),
            };
            report.record(conn, &telemetry, id)?;
        }
        Ok(())
    })
    .await
}

pub(crate) async fn record_telemetry(
    State(state): State<Arc<Dashboard>>,
    Path(id): Path<String>,
    request: Request,
) -> HttpResult<StatusCode> {
    require_operator(&state.ops.config, request.headers())?;
    let Json(mut report) =
        Json::<TelemetryReport>::from_request(request, &state).await.map_err(|_| StatusCode::BAD_REQUEST)?;
    if report.live.volume_used_pct.is_some_and(|pct| !(0.0..=100.0).contains(&pct)) {
        return Err(StatusCode::BAD_REQUEST);
    }
    report.live.observed_at = Some(report.live.observed_at.unwrap_or_else(now));
    let telemetry = state.ops.telemetry.clone();
    db_result(state.db.run(move |conn| report.record(conn, &telemetry, id)).await)
}

// This layer encloses the host gateway so operator paths stop before the tenant proxy.
pub(crate) async fn boundary(State(state): State<Arc<Dashboard>>, req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .or_else(|| req.uri().authority().map(|authority| authority.as_str()));
    let dashboard = state.callback.host_str().expect("validated dashboard host");
    let on_dashboard = host.is_some_and(|host| host.eq_ignore_ascii_case(dashboard));
    let response = if !on_dashboard && operator_path(&state.callback, req.uri().path()) {
        (StatusCode::NOT_FOUND, [(header::CACHE_CONTROL, "no-store")]).into_response()
    } else {
        next.run(req).await
    };
    state.ops.http.count(now());
    // A workspace that sleeps has not failed.
    if !response.headers().contains_key(crate::gateway::idle::ASLEEP) {
        state.ops.http.record(response.status(), !on_dashboard);
    }
    response
}

fn operator_path(origin: &url::Url, path: &str) -> bool {
    let private =
        |path: &str| path.strip_prefix("/api/operator").is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
    if private(path) {
        return true;
    }
    if !path.contains('%') && !path.contains("/.") && !path.contains('\\') {
        return false;
    }
    let mut decoded = Vec::with_capacity(path.len());
    let mut rest = path.as_bytes();
    while let Some((&byte, remaining)) = rest.split_first() {
        let mut escaped = [0];
        if byte == b'%' && remaining.get(..2).is_some_and(|pair| hex::decode_to_slice(pair, &mut escaped).is_ok()) {
            decoded.push(escaped[0]);
            rest = &remaining[2..];
        } else {
            decoded.push(byte);
            rest = remaining;
        }
    }
    let mut normalized = origin.clone();
    let decoded = String::from_utf8_lossy(&decoded);
    normalized.set_path(&decoded);
    private(&decoded) || private(normalized.path())
}

pub async fn run_ops_command(command: &str, args: &[String], mut output: impl Write) -> Result<()> {
    let get = environment;
    let value: serde_json::Value = match (command, args) {
        ("ops-visit", _) => return crate::provisioning::visit::run(args, output).await,
        ("ops-review", _) => return review::run(args, output),
        ("ops-restore-workspace", _) => return restore::run(args, output).await,
        ("ops-upgrade", _) => return upgrade::run(args, output).await,
        ("ops-status", []) => {
            let (mut status, live) = match running_status(get).await {
                Ok(status) => (status, true),
                Err(error) => {
                    eprintln!(
                        "The running control plane did not answer: {error:#}. This is what the database holds. Requests, \
                         disk use and the alerts that need them are missing."
                    );
                    (serde_json::to_value(stored_status().await?)?, false)
                }
            };
            status["live"] = live.into();
            status
        }
        ("ops-backup-control", []) => {
            let database = DatabaseConfig::read(get)?;
            let bucket = backup::Bucket::read(get)?.context("operations backup bucket is required")?;
            let manifest = tokio::task::spawn_blocking(move || bucket.backup_and_retain(&database)).await??;
            return write_json(output, &manifest);
        }
        ("ops-restore-drill", [] | [_]) => {
            let key = crate::config_key(get, "KRNL_CLOUD_DB_KEY_HEX")?;
            let bucket = backup::Bucket::read(get)?.context("operations backup bucket is required")?;
            let object = args.first().cloned();
            let drill = tokio::task::spawn_blocking(move || bucket.restore_drill(&key, object.as_deref())).await??;
            return write_json(output, &drill);
        }
        _ => bail!(
            "Usage: krnl-cloud {command}{}",
            if command == "ops-restore-drill" { " [<timestamp>-<sha256>.sqlite]" } else { "" }
        ),
    };
    write_json(&mut output, &value)
}

/// The running control plane's own answer. Only it knows how requests went and what each core last said, so only
/// its alerts are complete.
async fn running_status(get: impl Fn(&str) -> Option<String>) -> Result<serde_json::Value> {
    let token = get("KRNL_CLOUD_OPERATOR_TOKEN")
        .filter(|token| !token.is_empty())
        .context("KRNL_CLOUD_OPERATOR_TOKEN is not set")?;
    let listen: SocketAddr = get("KRNL_CLOUD_LISTEN").unwrap_or_else(|| "127.0.0.1:8080".into()).parse()?;
    let callback =
        crate::parse_callback(&get("KRNL_CLOUD_CALLBACK_URL").context("KRNL_CLOUD_CALLBACK_URL is not set")?)?;
    let _ = rustls::crypto::ring::default_provider().install_default();
    let reply = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()?
        // This machine only: the token must not leave it.
        .get(format!("http://127.0.0.1:{}/api/operator/ops", listen.port()))
        .header(header::HOST, callback.host_str().context("the callback names no host")?)
        .bearer_auth(token)
        .send()
        .await?
        .error_for_status()?;
    let status: serde_json::Value = serde_json::from_slice(&reply.bytes().await?)?;
    anyhow::ensure!(status["fleet"].is_object(), "it gave another answer");
    Ok(status)
}

async fn stored_status() -> Result<metrics::Snapshot> {
    let database = DatabaseConfig::read(environment)?;
    let bucket = backup::Bucket::read(environment)?;
    tokio::task::spawn_blocking(move || {
        let conn = backup::open_existing(&database)?;
        let latest = bucket.as_ref().map(backup::Bucket::latest).transpose()?.flatten();
        let latest = latest.map_or(0, |manifest| manifest.created_at);
        metrics::snapshot(&conn, now(), None, bucket.is_some(), latest, &HashMap::new())
    })
    .await?
}

fn write_json(mut output: impl Write, value: &impl serde::Serialize) -> Result<()> {
    serde_json::to_writer_pretty(&mut output, value)?;
    Ok(writeln!(output)?)
}

fn environment(name: &str) -> Option<String> {
    std::env::var_os(name).map(|value| value.into_string().unwrap_or_default())
}

#[cfg(test)]
mod tests;
