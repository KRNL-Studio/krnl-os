//! Calls to KRNL OS's agent API (TS: atlas-runner.mjs api).

use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

use super::config::Config;

/// A call the hub did not answer with a result. `status` is the HTTP status, or none when there
/// was no answer at all (no connection, a dropped one, a timeout).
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
        Ok(Hub { cfg, speaker, mine, client })
    }

    /// TS: `MINE[full]`, the config's name for one of this device's agents.
    pub fn mine(&self, full: &str) -> Option<&str> {
        self.mine.iter().find(|(f, _)| f == full).map(|(_, name)| name.as_str())
    }

    /// TS: `Object.keys(MINE)`, the device's agents by their full names.
    pub fn agents(&self) -> Vec<&str> {
        self.mine.iter().map(|(full, _)| full.as_str()).collect()
    }

    /// TS: atlas-runner.mjs api. POSTs `{agent, action, args}` to the hub's agent API with the
    /// device key and returns its `result`.
    pub async fn api<A: Serialize>(&self, action: &str, args: &A) -> Result<Value, ApiError> {
        #[derive(Serialize)]
        struct Body<'a, A> {
            agent: &'a str,
            action: &'a str,
            args: &'a A,
        }
        let no_answer = |message: String| ApiError { status: None, message };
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
            return Err(ApiError { status: Some(status.as_u16()), message });
        }
        Ok(data.get("result").cloned().unwrap_or(Value::Null))
    }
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
