//! Calls to KRNL OS's agent API (TS: atlas-runner.mjs api).

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::config::Config;
use super::random_uuid;

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ClaimVersion {
    pub authority_epoch: u64,
    pub generation: u64,
}

// Wire form from krnl-store's sync_authority_store::Fence. The runner does not link the store.
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
pub(super) struct Fence {
    pub epoch: u64,
    pub generation: u64,
    claimant: [u8; 32],
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Operation {
    Redeem,
    Recover,
}

/// Fields kept verbatim with any fenced request that may have to be sent again.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorityUpdate {
    pub(super) fence: Fence,
    request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    operation: Option<Operation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stopped: Option<bool>,
}

impl AuthorityUpdate {
    pub(super) fn new(fence: Fence, operation: Option<Operation>, stopped: bool) -> Self {
        Self { fence, request_id: random_uuid(), operation, stopped: stopped.then_some(true) }
    }
}

/// A call the hub did not answer with a result. `status` is the HTTP status, or none when there
/// was no answer at all (no connection, a dropped one, a timeout). A fenced update with an
/// unavailable authority is treated as a retryable 503 by the launch outbox.
#[derive(Debug, Clone, thiserror::Error)]
#[error("{message}")]
pub struct ApiError {
    pub status: Option<u16>,
    pub message: String,
}

impl ApiError {
    /// The hub said no: an answer that is not a server error or "too many requests". Asking
    /// again will not change it.
    pub fn refused(&self) -> bool {
        self.status.is_some_and(|s| s < 500 && s != 429)
    }
}

/// The hub this device answers to: its config, and who the runner speaks as.
pub struct Hub {
    pub cfg: Config,
    /// TS: SPEAKER, the device's first agent.
    pub speaker: String,
    /// TS: MINE, each agent's full name (`codex@rog`) and its name in the config.
    mine: Vec<(String, String)>,
    client: reqwest::Client,
    // cycle passes only the run ID to claim_run and Claim keeps the standalone response shape.
    shared_runs: Mutex<HashMap<String, ClaimVersion>>,
    won_fences: Mutex<HashMap<String, Fence>>,
}

impl Hub {
    pub fn new(cfg: Config) -> anyhow::Result<Hub> {
        // reqwest's rustls brings no cryptography of its own here; it uses ring, as russh does.
        let _ = rustls::crypto::ring::default_provider().install_default();
        // Node's fetch takes no proxy from the environment, and the key goes nowhere else.
        let client = reqwest::Client::builder().timeout(Duration::from_secs(30)).no_proxy().build()?;
        let mine: Vec<(String, String)> =
            cfg.agents.iter().map(|(name, _)| (format!("{name}@{}", cfg.device), name.clone())).collect();
        let speaker = mine
            .first()
            .map(|(full, _)| full.clone())
            .ok_or_else(|| anyhow::anyhow!("agents needs at least one entry"))?;
        Ok(Hub { cfg, speaker, mine, client, shared_runs: Mutex::default(), won_fences: Mutex::default() })
    }

    /// TS: `MINE[full]`, the config's name for one of this device's agents.
    pub fn mine(&self, full: &str) -> Option<&str> {
        self.mine.iter().find(|(f, _)| f == full).map(|(_, name)| name.as_str())
    }

    /// TS: `Object.keys(MINE)`, the device's agents by their full names.
    pub fn agents(&self) -> Vec<&str> {
        self.mine.iter().map(|(full, _)| full.as_str()).collect()
    }

    pub(super) fn claim_version(&self, id: &str) -> Option<ClaimVersion> {
        self.shared_runs.lock().unwrap().get(id).copied()
    }

    pub(super) fn keep_fence(&self, nonce: String, fence: Fence) {
        self.won_fences.lock().unwrap().insert(nonce, fence);
    }

    pub(super) fn take_fence(&self, nonce: &str) -> Option<Fence> {
        self.won_fences.lock().unwrap().remove(nonce)
    }

    /// TS: atlas-runner.mjs api. POSTs `{agent, action, args}` to the hub's agent API with the
    /// device key and returns its `result`.
    pub async fn api<A: Serialize>(&self, action: &str, args: &A) -> Result<Value, ApiError> {
        let mut fenced = false;
        if action == "run_update" {
            let update = serde_json::to_value(args).map_err(|e| no_answer(e.to_string()))?;
            if let Some((id, nonce, recovery)) = self.fenced_recovery(&update) {
                let answer = self.request(action, &recovery, true).await?;
                self.settle_recovery(id, nonce, &answer);
                return Ok(answer);
            }
            fenced = update.get("fence").is_some();
        }
        let answer = self.request(action, args, fenced).await?;
        if action == "runner_poll" {
            let mut shared = HashMap::new();
            for run in answer["runs"].as_array().into_iter().flatten() {
                if run.get("authorityEpoch").is_some() || run.get("generation").is_some() {
                    let id = run["id"].as_str().ok_or_else(|| no_answer("shared poll is missing a run ID".into()))?;
                    let version = serde_json::from_value(run.clone()).map_err(|e| no_answer(e.to_string()))?;
                    shared.insert(id.to_owned(), version);
                }
            }
            *self.shared_runs.lock().unwrap() = shared;
        }
        Ok(answer)
    }

    async fn request<A: Serialize>(&self, action: &str, args: &A, fenced: bool) -> Result<Value, ApiError> {
        #[derive(Serialize)]
        struct Body<'a, A> {
            agent: &'a str,
            action: &'a str,
            args: &'a A,
        }
        let body =
            serde_json::to_vec(&Body { agent: &self.speaker, action, args }).map_err(|e| no_answer(e.to_string()))?;
        let res = self
            .client
            .post(format!("{}/api/agent", self.cfg.url))
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .bearer_auth(&self.cfg.key)
            .body(body)
            .send()
            .await
            .map_err(|e| no_answer(chain(&e)))?;
        let status = res.status();
        let data: Value = match res.bytes().await {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
            Err(_) => Value::Null,
        };
        let error = data.get("error").filter(|e| truthy(e));
        if !status.is_success() || error.is_some() {
            let message = error.and_then(|e| e.get("message")).and_then(Value::as_str).filter(|m| !m.is_empty());
            let message = message.map_or_else(|| format!("HTTP {}", status.as_u16()), String::from);
            // The agent API's generic mapping can send this temporary authority error as 400.
            let unavailable = fenced && error.and_then(|e| e["code"].as_str()) == Some("unavailable");
            return Err(ApiError { status: Some(if unavailable { 503 } else { status.as_u16() }), message });
        }
        let result = data.get("result").cloned().unwrap_or(Value::Null);
        if fenced && !result["mayStart"].is_boolean() {
            return Err(no_answer("shared run update did not receive a result".into()));
        }
        Ok(result)
    }
}

fn no_answer(message: String) -> ApiError {
    ApiError { status: None, message }
}

pub(crate) fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// An error and each of its causes, as one line.
fn chain(e: &dyn std::error::Error) -> String {
    let mut out = e.to_string();
    let mut cause = e.source();
    while let Some(c) = cause {
        out.push_str(": ");
        out.push_str(&c.to_string());
        cause = c.source();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_server_error_too_many_requests_or_no_answer_is_worth_asking_again() {
        let e = |status| ApiError { status, message: String::new() };
        assert!(e(Some(400)).refused());
        assert!(e(Some(403)).refused());
        assert!(e(Some(200)).refused());
        assert!(!e(Some(429)).refused());
        assert!(!e(Some(500)).refused());
        assert!(!e(Some(503)).refused());
        assert!(!e(None).refused());
    }
}
