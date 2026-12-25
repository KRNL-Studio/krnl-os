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
    /// The workspace is asleep or waking, and nothing is broken: it answers once somebody uses it.
    pub asleep: bool,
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
        // Node's fetch takes no proxy from the environment, and the key goes nowhere else. The app's own
        // core is reached only through its socket.
        let builder = reqwest::Client::builder().timeout(Duration::from_secs(30)).no_proxy();
        let client = crate::core_socket::client(builder, cfg.core_socket.as_deref()).build()?;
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

    /// The agents run by a CLI krnld knows, whose session files it can read (`last_words`).
    pub(super) fn agents_with_a_preset(&self) -> Vec<&str> {
        self.mine
            .iter()
            .filter(|(_, name)| self.cfg.presets.contains_key(name))
            .map(|(full, _)| full.as_str())
            .collect()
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
        // The key goes to the app's core only through a socket no other account can have put there. If it
        // is not there (the app is closed), nothing is sent, as when a hub does not answer.
        if let Some(socket) = &self.cfg.core_socket {
            crate::core_socket::check(socket).map_err(|e| no_answer(format!("{e:#}")))?;
        }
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
        // krnl-cloud's gateway/idle.rs `waking`.
        let asleep = status == reqwest::StatusCode::SERVICE_UNAVAILABLE && res.headers().contains_key("x-krnl-asleep");
        let data: Value = match res.bytes().await.map(|bytes| serde_json::from_slice(&bytes)) {
            Ok(Ok(data)) => data,
            // A success whose answer was cut off, or is not JSON, says nothing about what the hub
            // did: it is no answer, and may be asked again (a claim with the same nonce), never a
            // null result. TS read it as `{}`, which lost a claim the hub had given.
            Ok(Err(e)) if status.is_success() => return Err(no_answer(format!("the hub's answer is not JSON: {e}"))),
            Err(e) if status.is_success() => {
                return Err(no_answer(format!("the hub's answer was cut off: {}", chain(&e))))
            }
            _ => Value::Null,
        };
        let error = data.get("error").filter(|e| truthy(e));
        if !status.is_success() || error.is_some() {
            let message = error.and_then(|e| e.get("message")).and_then(Value::as_str).filter(|m| !m.is_empty());
            // A server may echo the bearer token. Never copy it to health reports or logs.
            let message = message
                .filter(|m| !m.contains(&self.cfg.key))
                .map_or_else(|| format!("HTTP {}", status.as_u16()), String::from);
            // The agent API's generic mapping can send this temporary authority error as 400.
            let unavailable = fenced && error.and_then(|e| e["code"].as_str()) == Some("unavailable");
            let status = if unavailable { 503 } else { status.as_u16() };
            return Err(ApiError { status: Some(status), message, asleep });
        }
        let result = data.get("result").cloned().unwrap_or(Value::Null);
        if fenced && !result["mayStart"].is_boolean() {
            return Err(no_answer("shared run update did not receive a result".into()));
        }
        Ok(result)
    }
}

fn no_answer(message: String) -> ApiError {
    ApiError { status: None, message, asleep: false }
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
    use std::sync::Arc;

    /// A hub that answers every call with `reply`, as raw HTTP, then hangs up.
    async fn hub_answering(reply: &'static str) -> Hub {
        let (url, _) = listen_answering(reply).await;
        hub_at(url, None)
    }

    /// A listener on 127.0.0.1 answering every request with `reply`, and every request it was sent.
    async fn listen_answering(reply: &'static str) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let heard = Arc::new(Mutex::new(Vec::new()));
        let kept = heard.clone();
        tokio::spawn(async move {
            while let Ok((io, _)) = listener.accept().await {
                answer(io, reply, kept.clone()).await;
            }
        });
        (url, heard)
    }

    async fn answer<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
        mut io: S,
        reply: &str,
        heard: Arc<Mutex<Vec<String>>>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut request = vec![0u8; 64 * 1024];
        let n = io.read(&mut request).await.unwrap_or(0);
        heard.lock().unwrap().push(String::from_utf8_lossy(&request[..n]).into_owned());
        let _ = io.write_all(reply.as_bytes()).await;
    }

    fn hub_at(url: String, core_socket: Option<std::path::PathBuf>) -> Hub {
        let cfg = Config {
            path: std::path::PathBuf::from("agent.json"),
            url,
            key: "key".into(),
            device: "dev".into(),
            agents: vec![("claude".into(), vec!["claude".into()])],
            chat: Default::default(),
            presets: Default::default(),
            dirs: Vec::new(),
            max_concurrent: 1,
            timeout_minutes: 60.0,
            auto_update: false,
            core_socket,
        };
        Hub::new(cfg).unwrap()
    }

    #[tokio::test]
    async fn a_server_cannot_echo_the_device_key_in_an_error() {
        let reply = "HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n{\"error\":{\"message\":\"rejected key\"}}";
        let e = hub_answering(reply).await.api("runner_poll", &serde_json::json!({})).await.unwrap_err();
        assert_eq!(e.message, "HTTP 403");
    }

    #[tokio::test]
    async fn only_a_503_that_says_so_means_the_workspace_is_asleep() {
        let sleeps =
            "HTTP/1.1 503 Service Unavailable\r\nx-krnl-asleep: 1\r\nretry-after: 60\r\nconnection: close\r\n\r\n\
                      {\"error\":{\"code\":\"waking\",\"message\":\"The workspace was asleep.\"}}";
        let broken = "HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n{}";
        let other = "HTTP/1.1 500 Internal Server Error\r\nx-krnl-asleep: 1\r\nconnection: close\r\n\r\n{}";
        for (reply, status, asleep) in [(sleeps, 503, true), (broken, 503, false), (other, 500, false)] {
            let e = hub_answering(reply).await.api("runner_poll", &serde_json::json!({})).await.unwrap_err();
            assert_eq!((e.status, e.asleep), (Some(status), asleep), "{e:?}");
        }
    }

    #[tokio::test]
    async fn a_success_cut_off_or_not_json_is_no_answer_and_worth_asking_again() {
        let cut = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 50\r\n\r\n{\"result\"";
        let not_json = "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 6\r\n\r\n<html>";
        for reply in [cut, not_json] {
            let e = hub_answering(reply).await.api("run_claim", &serde_json::json!({})).await.unwrap_err();
            assert_eq!(e.status, None, "{e:?}");
            assert!(!e.refused());
        }
        let fine = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 15\r\n\r\n{\"result\":true}";
        assert_eq!(
            hub_answering(fine).await.api("run_claim", &serde_json::json!({})).await.unwrap(),
            Value::Bool(true)
        );
        // A refusal with an answer that cannot be read is still the refusal its status says.
        let refused = "HTTP/1.1 403 Forbidden\r\ncontent-length: 3\r\n\r\nno.";
        let e = hub_answering(refused).await.api("run_claim", &serde_json::json!({})).await.unwrap_err();
        assert_eq!(e.status, Some(403));
    }

    const RUN_FOR_YOU: &str = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nconnection: close\r\n\
                               content-length: 67\r\n\r\n\
                               {\"result\":{\"runs\":[{\"id\":\"r1\",\"agent\":\"claude@dev\",\"prompt\":\"x\"}]}}";

    #[tokio::test]
    async fn the_apps_core_is_reached_only_through_its_socket_never_whatever_holds_its_port() {
        use std::os::unix::fs::PermissionsExt;
        // Something else on the core's port, answering as a hub would.
        let (url, port_heard) = listen_answering(RUN_FOR_YOU).await;
        let id = uuid::Uuid::now_v7().simple().to_string();
        let dir = std::env::temp_dir().join(format!("krnld-api-{}", &id[20..]));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let dir = std::fs::canonicalize(dir).unwrap();
        let socket = dir.join("core.sock");
        let hub = hub_at(url, Some(socket.clone()));

        // The app is closed: no socket. Nothing is sent anywhere, and it is no answer, to ask again later.
        let e = hub.api("runner_poll", &serde_json::json!({})).await.unwrap_err();
        assert_eq!(e.status, None, "{e:?}");
        assert!(!e.refused());

        // The app's core is there: every call goes to it, with the key, and still none to the port.
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).unwrap();
        let core_heard = Arc::new(Mutex::new(Vec::new()));
        let kept = core_heard.clone();
        tokio::spawn(async move {
            while let Ok((io, _)) = listener.accept().await {
                answer(io, RUN_FOR_YOU, kept.clone()).await;
            }
        });
        let polled = hub.api("runner_poll", &serde_json::json!({})).await.unwrap();
        assert_eq!(polled["runs"][0]["id"], "r1");
        hub.api("run_claim", &serde_json::json!({ "id": "r1" })).await.unwrap();
        let core_heard = core_heard.lock().unwrap().clone();
        assert_eq!(core_heard.len(), 2, "{core_heard:?}");
        assert!(core_heard.iter().all(|r| r.contains("authorization: Bearer key")), "{core_heard:?}");
        assert!(port_heard.lock().unwrap().is_empty(), "the port was sent {:?}", port_heard.lock().unwrap());

        // A socket another account could have swapped is not used, and nothing goes to the port either.
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o777)).unwrap();
        let e = hub.api("runner_poll", &serde_json::json!({})).await.unwrap_err();
        assert!(e.message.contains("can be changed by other users"), "{e:?}");
        assert!(port_heard.lock().unwrap().is_empty());
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_a_server_error_too_many_requests_or_no_answer_is_worth_asking_again() {
        let e = |status| ApiError { status, message: String::new(), asleep: false };
        assert!(e(Some(400)).refused());
        assert!(e(Some(403)).refused());
        assert!(e(Some(200)).refused());
        assert!(!e(Some(429)).refused());
        assert!(!e(Some(500)).refused());
        assert!(!e(Some(503)).refused());
        assert!(!e(None).refused());
    }
}
