//! Private operator status and control database recovery commands.

mod backup;
mod metrics;

use std::io::Write;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use anyhow::{bail, Context, Result};
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::{db_result, now, Dashboard, DatabaseConfig, HttpResult};

pub(crate) struct Config {
    token_hash: Option<[u8; 32]>,
    backup: Option<backup::Bucket>,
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
        Ok(Self { token_hash, backup: backup::Bucket::read(get)? })
    }
}

pub(crate) struct Operations {
    config: Config,
    http: metrics::HttpCounters,
    backup_configured: bool,
    latest_backup: Arc<AtomicI64>,
}

impl Operations {
    pub(crate) fn new(config: Config) -> Self {
        Self {
            backup_configured: config.backup.is_some(),
            config,
            http: metrics::HttpCounters::default(),
            latest_backup: Arc::default(),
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
}

fn bearer(headers: &HeaderMap) -> Option<&[u8]> {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let (value, None) = (values.next()?, values.next()) else { return None };
    let (scheme, token) = value.to_str().ok()?.split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then_some(token.as_bytes())
}

pub(crate) async fn status(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
) -> HttpResult<Json<metrics::Snapshot>> {
    let Some(expected) = state.ops.config.token_hash else { return Err(StatusCode::NOT_FOUND) };
    let provided: [u8; 32] = Sha256::digest(bearer(&headers).unwrap_or_default()).into();
    if !bool::from(expected.ct_eq(&provided)) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let http = Some(state.ops.http.read());
    let latest = state.ops.latest_backup.load(Ordering::Relaxed);
    let backup_configured = state.ops.backup_configured;
    let snapshot = state.db.run(move |conn| metrics::snapshot(conn, now(), http, backup_configured, latest)).await;
    db_result(snapshot).map(Json)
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
    state.ops.http.record(response.status(), !on_dashboard);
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
    let value = match (command, args) {
        ("ops-status", []) => {
            let database = DatabaseConfig::read(get)?;
            let bucket = backup::Bucket::read(get)?;
            tokio::task::spawn_blocking(move || {
                let conn = backup::open_existing(&database)?;
                let latest = bucket.as_ref().map(backup::Bucket::latest).transpose()?.flatten();
                metrics::snapshot(
                    &conn,
                    now(),
                    None,
                    bucket.is_some(),
                    latest.map_or(0, |manifest| manifest.created_at),
                )
            })
            .await??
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

fn write_json(mut output: impl Write, value: &impl serde::Serialize) -> Result<()> {
    serde_json::to_writer_pretty(&mut output, value)?;
    Ok(writeln!(output)?)
}

fn environment(name: &str) -> Option<String> {
    std::env::var_os(name).map(|value| value.into_string().unwrap_or_default())
}

#[cfg(test)]
mod tests;
