//! Live queries for the runner (TS: hub/public/agent/atlas-live.mjs), so it waits on a subscription
//! instead of polling. KRNL OS answers a query with the realtime topics it read, and the query is run
//! again only when a write is announced on one of them (a run queued, a run cancelled).
//!
//! It speaks the Phoenix websocket protocol the core's realtime socket and Supabase Realtime speak,
//! with Phoenix's 1.0.0 frames, as atlas-live.mjs does. Channels are private: the socket admits this
//! device only with a pass from KRNL OS (`/api/realtime-token`), which names the key's workspace and
//! lasts ten minutes, and is renewed before it runs out. Without one, `Live::start` gives None and
//! the runner polls instead.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message;

use super::api::Hub;

/// TS: `setInterval(..., 25_000)`, the heartbeat that also renews the pass.
const HEARTBEAT: Duration = Duration::from_secs(25);
/// TS: `backoff = 1000`, and at most a minute between tries to reconnect.
const RECONNECT_FIRST: Duration = Duration::from_secs(1);
const RECONNECT_MAX: Duration = Duration::from_secs(60);
const JOIN_TIMEOUT: Duration = Duration::from_secs(10);
/// A pass is renewed once it has less than this left. TS: `pass.expiresAt - Date.now() > 120_000`
const RENEW_BEFORE_MS: f64 = 120_000.0;

/// The live socket.
enum Socket {
    /// Over the network: a hosted KRNL OS (wss), or this computer's when it has no socket of its own.
    /// Both are boxed: a websocket stream is a few hundred bytes, TLS makes one far larger.
    Net(Box<tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>>),
    /// The KRNL OS app's core, through its own socket (`crate::core_socket`).
    Core(Box<tokio_tungstenite::WebSocketStream<tokio::net::UnixStream>>),
}

impl Socket {
    /// Opens the socket at `url`: through `core` when the home has one, else over the network.
    async fn open(url: &str, core: Option<&Path>) -> anyhow::Result<Socket> {
        Ok(match core {
            None => Socket::Net(Box::new(tokio_tungstenite::connect_async(url).await?.0)),
            Some(path) => {
                let io = crate::core_socket::connect(path).await?;
                Socket::Core(Box::new(tokio_tungstenite::client_async(url, io).await?.0))
            }
        })
    }

    async fn send(&mut self, msg: Message) -> Result<(), tokio_tungstenite::tungstenite::Error> {
        match self {
            Socket::Net(ws) => ws.send(msg).await,
            Socket::Core(ws) => ws.send(msg).await,
        }
    }

    async fn next(&mut self) -> Option<Result<Message, tokio_tungstenite::tungstenite::Error>> {
        match self {
            Socket::Net(ws) => ws.next().await,
            Socket::Core(ws) => ws.next().await,
        }
    }
}
type OnUpdate = Box<dyn Fn(Value) + Send>;
type OnError = Box<dyn Fn(&str) + Send>;

/// One topic a query read, and the tables it read there.
#[derive(Clone, Debug, PartialEq)]
struct Dep {
    topic: String,
    tables: Vec<String>,
}

/// A pass to listen with, and when it runs out (ms).
#[derive(Clone)]
struct Pass {
    token: String,
    expires_at: f64,
}

/// What is said to the connection's task.
enum Say {
    Watch {
        name: String,
        args: Value,
        on_update: OnUpdate,
        on_error: OnError,
    },
    /// A query's answer: its value and deps, or why it failed.
    Answered {
        watch: usize,
        result: Result<(Value, Vec<Dep>), String>,
    },
    /// The hub answers again.
    Reconnect,
    /// The hub does not answer: ask it nothing until it does.
    Rest,
}

/// A live connection. Dropping it closes the socket and stops every query it has out (TS: `close()`).
pub struct Live {
    say: mpsc::UnboundedSender<Say>,
    task: tokio::task::JoinHandle<()>,
    open: Arc<AtomicBool>,
}

impl Drop for Live {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// The HTTP side: where KRNL OS is, and the device key.
#[derive(Clone)]
struct Http {
    base: String,
    key: String,
    client: reqwest::Client,
    /// The app's core's socket, which every request goes through when the home has one.
    socket: Option<PathBuf>,
}

fn ms_now() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs_f64() * 1000.0
}

impl Http {
    /// Whether a request may go: the app's core's socket, when the home has one, is still this
    /// account's alone. Nothing is sent otherwise.
    fn check(&self) -> Result<(), String> {
        match &self.socket {
            Some(socket) => crate::core_socket::check(socket).map_err(|e| format!("{e:#}")),
            None => Ok(()),
        }
    }

    /// TS: atlas-live.mjs rpc, a query by its name with no sign-in: the key is in its arguments.
    async fn rpc(&self, name: &str, args: &Value) -> Result<(Value, Vec<Dep>), String> {
        self.check()?;
        let body = json!({ "calls": [{ "kind": "query", "path": name, "args": args }] });
        let res = self
            .client
            .post(format!("{}/api/rpc", self.base))
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body.to_string())
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !res.status().is_success() {
            return Err(format!("HTTP {}", res.status().as_u16()));
        }
        let answer = json_of(res).await?;
        let r = &answer["results"][0];
        if r["status"] != "success" {
            let message = [&r["errorData"]["message"], &r["errorMessage"]]
                .into_iter()
                .find_map(|m| m.as_str().filter(|m| !m.is_empty()))
                .unwrap_or("Query failed");
            return Err(message.to_owned());
        }
        Ok((r["value"].clone(), deps_of(&r["deps"])))
    }

    /// A pass, from KRNL OS for the device key. TS: freshPass's fetch
    async fn pass(&self) -> Result<Pass, String> {
        self.check()?;
        let res = self
            .client
            .post(format!("{}/api/realtime-token", self.base))
            .bearer_auth(&self.key)
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !res.status().is_success() {
            return Err(format!("HTTP {}", res.status().as_u16()));
        }
        let body = json_of(res).await?;
        let token = body["pass"]["token"].as_str().filter(|t| !t.is_empty()).ok_or("no pass")?;
        Ok(Pass { token: token.to_owned(), expires_at: body["pass"]["expiresAt"].as_f64().unwrap_or(0.0) })
    }
}

/// A response's body as JSON (TS: `res.json()`).
async fn json_of(res: reqwest::Response) -> Result<Value, String> {
    let bytes = res.bytes().await.map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

fn deps_of(v: &Value) -> Vec<Dep> {
    let Some(deps) = v.as_array() else { return Vec::new() };
    deps.iter()
        .filter_map(|d| {
            let topic = d["topic"].as_str()?.to_owned();
            let tables = d["tables"].as_array()?.iter().filter_map(|t| t.as_str().map(str::to_owned)).collect();
            Some(Dep { topic, tables })
        })
        .collect()
}

/// TS: encodeURIComponent
fn uri_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Whether a pass may go to the realtime server at `realtime`, which is told it in the socket's
/// frames: over https or wss always, and in the clear only to the host the hub itself is reached
/// at in the clear, where the key already goes. TS: atlas-live.mjs maySendPass (KOB-505).
fn may_send_pass(hub: &str, realtime: &str) -> bool {
    let (Ok(hub), Ok(rt)) = (reqwest::Url::parse(hub), reqwest::Url::parse(realtime)) else { return false };
    match rt.scheme() {
        "https" | "wss" => true,
        "http" | "ws" => hub.scheme() == "http" && hub.host_str() == rt.host_str(),
        _ => false,
    }
}

/// Whether the live updates at `realtime` are those of the app's core at `hub`, which a home with a
/// socket reaches through it: plain http or ws at the same host.
fn the_cores_own(hub: &str, realtime: &str) -> bool {
    let (Ok(hub), Ok(rt)) = (reqwest::Url::parse(hub), reqwest::Url::parse(realtime)) else { return false };
    matches!(rt.scheme(), "http" | "ws") && hub.host_str() == rt.host_str()
}

impl Live {
    /// A connection to the hub this runner answers to, or None when live updates are unavailable
    /// there, saying why. TS: atlas-live.mjs live
    pub async fn start(hub: &Hub) -> Option<Live> {
        let base = hub.cfg.url.trim_end_matches('/').to_owned();
        // As the agent API's calls: no proxy from the environment. Nor a redirect, which would send
        // the key in a query's arguments on to wherever it pointed (TS: redirect: 'error'; KOB-505).
        let builder = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none());
        let socket = hub.cfg.core_socket.clone();
        let client = crate::core_socket::client(builder, socket.as_deref()).build().ok()?;
        let http = Http { base, key: hub.cfg.key.clone(), client, socket };
        let config = async {
            http.check()?;
            let res = http
                .client
                .get(format!("{}/api/config", http.base))
                .timeout(Duration::from_secs(15))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            json_of(res).await
        };
        let rt = match config.await {
            Ok(config) => config["realtime"].clone(),
            Err(e) => {
                tracing::info!("could not reach KRNL OS for live updates ({e}); polling instead");
                return None;
            }
        };
        let (Some(url), Some(key)) =
            (rt["url"].as_str().filter(|u| !u.is_empty()), rt["key"].as_str().filter(|k| !k.is_empty()))
        else {
            tracing::info!("this KRNL OS server has no live updates; polling instead");
            return None;
        };
        if !may_send_pass(&http.base, url) {
            tracing::info!("this KRNL OS server's live updates are not over https; polling instead");
            return None;
        }
        // The app's core serves its own live updates, through the same socket. One that names
        // anywhere else is not the core's.
        if http.socket.is_some() && !the_cores_own(&http.base, url) {
            tracing::info!("this KRNL OS app's live updates are not its own; polling instead");
            return None;
        }
        let pass = match http.pass().await {
            Ok(pass) => pass,
            Err(e) => {
                tracing::info!("could not get a live-updates pass ({e}); polling instead");
                return None;
            }
        };
        let socket_url = format!(
            "{}/realtime/v1/websocket?apikey={}&vsn=1.0.0",
            url.strip_prefix("http").map_or_else(|| url.to_owned(), |rest| format!("ws{rest}")),
            uri_component(key)
        );
        let (say, heard) = mpsc::unbounded_channel();
        let open = Arc::new(AtomicBool::new(false));
        let conn = Connection {
            open: open.clone(),
            opened_at: None,
            http,
            url: socket_url,
            pass: Some(pass),
            say: say.clone(),
            watches: Vec::new(),
            topics: HashMap::new(),
            ws: None,
            r#ref: 0,
            backoff: RECONNECT_FIRST,
            reconnect_at: Some(Instant::now()),
        };
        let task = tokio::spawn(conn.run(heard));
        Some(Live { say, task, open })
    }

    /// Whether the socket is open now. While it is not, a change would not be heard.
    pub fn is_open(&self) -> bool {
        self.open.load(Ordering::Relaxed)
    }

    /// Connects now if the socket is not open, rather than when the backoff ends: the hub answers again.
    pub fn reconnect(&self) {
        let _ = self.say.send(Say::Reconnect);
    }

    /// Without an open socket, asks the hub nothing more until `reconnect`: it does not answer the runner's polls.
    pub fn rest(&self) {
        let _ = self.say.send(Say::Rest);
    }

    /// Calls `on_update` with every new result of the query, and `on_error` with each failure.
    /// TS: watch
    pub fn watch(
        &self,
        name: &str,
        args: Value,
        on_update: impl Fn(Value) + Send + 'static,
        on_error: impl Fn(&str) + Send + 'static,
    ) {
        let _ = self.say.send(Say::Watch {
            name: name.to_owned(),
            args,
            on_update: Box::new(on_update),
            on_error: Box::new(on_error),
        });
    }
}

/// One watched query.
struct Watch {
    name: String,
    args: Value,
    on_update: OnUpdate,
    on_error: OnError,
    deps: Vec<Dep>,
    running: bool,
    again: bool,
    failures: u32,
    retry_at: Option<Instant>,
    /// The query out now, stopped if the connection is dropped.
    asking: Option<tokio::task::AbortHandle>,
}

impl Watch {
    fn depends_on(&self, topic: &str) -> bool {
        self.deps.iter().any(|d| d.topic == topic)
    }

    fn hears(&self, topic: &str, tables: &[String]) -> bool {
        self.deps.iter().any(|d| d.topic == topic && d.tables.iter().any(|t| tables.contains(t)))
    }
}

// TS: hub/public/agent/atlas-live.mjs:119 (join, retryJoin, onmessage).
#[derive(Default)]
struct Topic {
    watches: usize,
    pending: Option<u64>,
    joined: Option<u64>,
    deadline: Option<Instant>,
    failures: u32,
}

impl Topic {
    fn failed(&mut self, now: Instant) {
        self.pending = None;
        self.joined = None;
        let backoff = (RECONNECT_FIRST * 2u32.pow(self.failures.min(6))).min(RECONNECT_MAX);
        self.deadline = Some(now + backoff);
        self.failures = self.failures.saturating_add(1);
    }

    fn acknowledged(&mut self, reply_ref: Option<u64>, ok: bool, now: Instant) -> bool {
        if self.pending.is_none() || self.pending != reply_ref {
            return false;
        }
        if !ok {
            self.failed(now);
            return false;
        }
        self.joined = self.pending.take();
        self.deadline = None;
        self.failures = 0;
        true
    }
}

/// The connection's task: the socket, the topics joined, and the watches.
struct Connection {
    /// Whether the socket is open, for `Live::is_open`.
    open: Arc<AtomicBool>,
    /// When the socket opened.
    opened_at: Option<Instant>,
    http: Http,
    url: String,
    pass: Option<Pass>,
    say: mpsc::UnboundedSender<Say>,
    watches: Vec<Watch>,
    topics: HashMap<String, Topic>,
    ws: Option<Socket>,
    r#ref: u64,
    backoff: Duration,
    /// When to try to connect again, while there is no socket.
    reconnect_at: Option<Instant>,
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.open.store(false, Ordering::Relaxed);
        for w in &self.watches {
            if let Some(q) = &w.asking {
                q.abort();
            }
        }
    }
}

impl Connection {
    async fn run(mut self, mut heard: mpsc::UnboundedReceiver<Say>) {
        let mut heartbeat = tokio::time::interval_at(Instant::now() + HEARTBEAT, HEARTBEAT);
        loop {
            let retry_at = self.watches.iter().filter_map(|w| w.retry_at).min();
            let reconnect_at = self.reconnect_at.filter(|_| self.ws.is_none());
            let join_at = self.topics.values().filter_map(|topic| topic.deadline).min();
            tokio::select! {
                said = heard.recv() => match said {
                    Some(Say::Watch { name, args, on_update, on_error }) => {
                        self.watches.push(Watch { name, args, on_update, on_error, deps: Vec::new(), running: false, again: false, failures: 0, retry_at: None, asking: None });
                        self.refresh(self.watches.len() - 1);
                    }
                    Some(Say::Answered { watch, result }) => self.answered(watch, result).await,
                    Some(Say::Reconnect) => self.reconnect_now(),
                    Some(Say::Rest) => self.rest(),
                    None => return,
                },
                frame = next_frame(&mut self.ws) => match frame {
                    Some(text) => self.on_frame(&text),
                    None => self.closed(),
                },
                _ = heartbeat.tick(), if self.ws.is_some() => {
                    self.send(json!({ "topic": "phoenix", "event": "heartbeat", "payload": {} })).await;
                    self.renew(false).await;
                }
                _ = sleep_until(reconnect_at), if reconnect_at.is_some() => {
                    if self.connect().await {
                        heartbeat.reset();
                    }
                }
                _ = sleep_until(join_at), if join_at.is_some() && self.ws.is_some() => {
                    self.retry_joins().await;
                }
                _ = sleep_until(retry_at), if retry_at.is_some() => {
                    let now = Instant::now();
                    for i in 0..self.watches.len() {
                        if self.watches[i].retry_at.is_some_and(|at| at <= now) {
                            self.watches[i].retry_at = None;
                            self.refresh(i);
                        }
                    }
                }
            }
        }
    }

    /// TS: connect and onopen. Anything may have happened while disconnected, so every watch is
    /// asked again. A pass is fetched anew on every connection: a core started again since has a
    /// new secret, and its socket refuses the last pass, which atlas-live.mjs would keep using
    /// until it ran out.
    async fn connect(&mut self) -> bool {
        let opened =
            tokio::time::timeout(Duration::from_secs(15), Socket::open(&self.url, self.http.socket.as_deref()));
        let Ok(Ok(ws)) = opened.await else {
            self.closed();
            return false;
        };
        self.ws = Some(ws);
        self.reconnect_at = None;
        self.opened_at = Some(Instant::now());
        self.open.store(true, Ordering::Relaxed);
        self.renew(true).await;
        let topics: Vec<String> = self.topics.keys().cloned().collect();
        for t in topics {
            self.join(&t).await;
        }
        for i in 0..self.watches.len() {
            self.refresh(i);
        }
        true
    }

    /// TS: onclose. Connect again after the backoff, which doubles up to a minute. It starts again
    /// from a second only once a socket has stayed open a minute, so a server that takes the socket
    /// and drops it at once is not asked every second (TS starts again on every open).
    fn closed(&mut self) {
        if self.opened_at.take().is_some_and(|at| at.elapsed() >= RECONNECT_MAX) {
            self.backoff = RECONNECT_FIRST;
        }
        self.open.store(false, Ordering::Relaxed);
        self.ws = None;
        for topic in self.topics.values_mut() {
            topic.pending = None;
            topic.joined = None;
            topic.deadline = None;
        }
        self.reconnect_at = Some(Instant::now() + self.backoff);
        self.backoff = (self.backoff * 2).min(RECONNECT_MAX);
    }

    /// Nothing is tried until `reconnect_now`. Connecting asks every watch again.
    fn rest(&mut self) {
        if self.ws.is_none() {
            self.reconnect_at = None;
            for w in &mut self.watches {
                w.retry_at = None;
            }
        }
    }

    /// The next try is now. The backoff stays, so a socket that still fails is tried less and less often.
    fn reconnect_now(&mut self) {
        if self.ws.is_none() {
            self.reconnect_at = Some(Instant::now());
        }
    }

    /// TS: send. A frame and its ref, only while the socket is open.
    async fn send(&mut self, mut msg: Value) {
        let Some(ws) = self.ws.as_mut() else { return };
        self.r#ref += 1;
        msg["ref"] = json!(self.r#ref.to_string());
        if ws.send(Message::Text(msg.to_string().into())).await.is_err() {
            self.closed();
        }
    }

    /// TS: join
    async fn join(&mut self, topic: &str) {
        let sent = self.r#ref + 1;
        let token = self.pass.as_ref().map(|p| p.token.clone());
        let msg = json!({
            "topic": format!("realtime:{topic}"),
            "event": "phx_join",
            "join_ref": sent.to_string(),
            "payload": {
                "config": { "broadcast": { "self": false }, "presence": { "key": "" }, "private": true },
                "access_token": token,
            },
        });
        self.send(msg).await;
        if self.ws.is_some() {
            if let Some(state) = self.topics.get_mut(topic) {
                state.pending = Some(sent);
                state.deadline = Some(Instant::now() + JOIN_TIMEOUT);
            }
        }
    }

    /// TS: hub/public/agent/atlas-live.mjs:130 (retryJoin). One renewed pass serves every topic due to retry on this wake.
    async fn retry_joins(&mut self) {
        let now = Instant::now();
        let mut due = Vec::new();
        for (topic, state) in &mut self.topics {
            if state.deadline.is_none_or(|at| at > now) {
                continue;
            }
            if state.pending.is_some() {
                state.failed(now);
            } else {
                state.deadline = None;
                due.push(topic.clone());
            }
        }
        if !due.is_empty() {
            self.renew(true).await;
            for topic in due {
                self.join(&topic).await;
            }
        }
    }

    /// TS: renew. A renewed pass goes to every channel, as Supabase's own client does. A failure
    /// keeps the current pass; the next heartbeat tries again. `force` fetches one however long the
    /// current one has left.
    async fn renew(&mut self, force: bool) {
        let before = self.pass.as_ref().map(|p| p.token.clone());
        if !force && self.pass.as_ref().is_some_and(|p| p.expires_at - ms_now() > RENEW_BEFORE_MS) {
            return;
        }
        let Ok(pass) = self.http.pass().await else { return };
        let token = pass.token.clone();
        self.pass = Some(pass);
        if before.as_deref() != Some(token.as_str()) {
            let topics: Vec<String> = self.topics.keys().cloned().collect();
            for t in topics {
                let msg = json!({ "topic": format!("realtime:{t}"), "event": "access_token", "payload": { "access_token": token } });
                self.send(msg).await;
            }
        }
    }

    /// TS: onmessage. A change notice on a topic a watch read, naming a table it read there.
    fn on_frame(&mut self, text: &str) {
        let Ok(m) = serde_json::from_str::<Value>(text) else { return };
        let full = m["topic"].as_str().unwrap_or_default();
        let topic = full.strip_prefix("realtime:").unwrap_or(full);
        if matches!(m["event"].as_str(), Some("phx_error" | "phx_close")) {
            if let Some(state) = self.topics.get_mut(topic) {
                let reference = if m["join_ref"].is_null() { &m["ref"] } else { &m["join_ref"] };
                let matches = if reference.is_null() {
                    state.joined.is_some()
                } else {
                    reference
                        .as_str()
                        .and_then(|r| r.parse().ok())
                        .is_some_and(|r| state.joined.or(state.pending) == Some(r))
                };
                if matches {
                    state.failed(Instant::now());
                }
            }
            return;
        }
        if m["event"] == "phx_reply" {
            let joined = self.topics.get_mut(topic).is_some_and(|state| {
                let reply_ref = m["ref"].as_str().and_then(|r| r.parse().ok());
                state.acknowledged(reply_ref, m["payload"]["status"] == "ok", Instant::now())
            });
            // TS: hub/public/agent/atlas-live.mjs:168 (onmessage). A write may have landed between the read and joining.
            if joined {
                for i in 0..self.watches.len() {
                    if self.watches[i].depends_on(topic) {
                        self.refresh(i);
                    }
                }
            }
            return;
        }
        if m["event"] != "broadcast" || m["payload"]["event"] != "changed" {
            return;
        }
        let tables: Vec<String> = m["payload"]["payload"]["tables"]
            .as_array()
            .map(|t| t.iter().filter_map(|t| t.as_str().map(str::to_owned)).collect())
            .unwrap_or_default();
        for i in 0..self.watches.len() {
            if self.watches[i].hears(topic, &tables) {
                self.refresh(i);
            }
        }
    }

    /// TS: refresh. One query at a time per watch: asked while one is out, it is asked again once
    /// that one is answered.
    fn refresh(&mut self, i: usize) {
        let w = &mut self.watches[i];
        if w.running {
            w.again = true;
            return;
        }
        w.running = true;
        w.again = false;
        let (http, name, args, say) = (self.http.clone(), w.name.clone(), w.args.clone(), self.say.clone());
        let asking = tokio::spawn(async move {
            let result = http.rpc(&name, &args).await;
            let _ = say.send(Say::Answered { watch: i, result });
        });
        w.asking = Some(asking.abort_handle());
    }

    /// A query's answer: its new topics are joined before the old ones are left, so nothing is
    /// missed between them. A query that fails leaves the watch with no topics to hear, so it is
    /// asked again with backoff, up to a minute: until it succeeds once more, nothing else would
    /// wake it.
    async fn answered(&mut self, i: usize, result: Result<(Value, Vec<Dep>), String>) {
        match result {
            Ok((value, deps)) => {
                self.watches[i].failures = 0;
                self.watches[i].retry_at = None;
                // A broadcast on an already joined topic may have reached only other watches.
                let watch = &self.watches[i];
                let catch_up = deps.iter().any(|dep| {
                    self.topics.get(&dep.topic).is_some_and(|topic| topic.joined.is_some())
                        && dep.tables.iter().any(|table| {
                            !watch.deps.iter().any(|old| old.topic == dep.topic && old.tables.contains(table))
                        })
                });
                self.watches[i].again |= catch_up;
                self.track(&deps, true).await;
                let old = std::mem::replace(&mut self.watches[i].deps, deps);
                self.track(&old, false).await;
                (self.watches[i].on_update)(value);
            }
            Err(e) => {
                let w = &mut self.watches[i];
                (w.on_error)(&e);
                if w.retry_at.is_none() {
                    w.failures += 1;
                    let wait = Duration::from_millis(1000 * 2u64.pow(w.failures.min(6))).min(RECONNECT_MAX);
                    w.retry_at = Some(Instant::now() + wait);
                }
            }
        }
        let w = &mut self.watches[i];
        w.running = false;
        w.asking = None;
        if w.again {
            self.refresh(i);
        }
    }

    /// TS: track. Joins a topic when a first watch reads it and leaves it when the last stops.
    async fn track(&mut self, deps: &[Dep], add: bool) {
        for d in deps {
            let n = self.topics.get(&d.topic).map_or(0, |state| state.watches);
            if !add && n <= 1 {
                self.topics.remove(&d.topic);
                self.send(json!({ "topic": format!("realtime:{}", d.topic), "event": "phx_leave", "payload": {} }))
                    .await;
            } else if add {
                if n == 0 {
                    self.topics.insert(d.topic.clone(), Topic { watches: 1, ..Topic::default() });
                    self.join(&d.topic).await;
                } else if let Some(state) = self.topics.get_mut(&d.topic) {
                    state.watches += 1;
                }
            } else if let Some(state) = self.topics.get_mut(&d.topic) {
                state.watches -= 1;
            }
        }
    }
}

/// The next text frame, None once the socket is closed. Pending forever while there is no socket.
async fn next_frame(ws: &mut Option<Socket>) -> Option<String> {
    let Some(ws) = ws.as_mut() else { return std::future::pending().await };
    loop {
        match ws.next().await? {
            Ok(Message::Text(t)) => return Some(t.to_string()),
            Ok(Message::Close(_)) | Err(_) => return None,
            Ok(_) => continue,
        }
    }
}

async fn sleep_until(at: Option<Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // TS: hub/tests/atlas-live.test.ts:164 (an acknowledged join refreshes the read).
    #[test]
    fn a_join_acknowledgement_coalesces_with_an_in_flight_read() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let (say, _) = mpsc::unbounded_channel();
        let watch = |topic: &str| Watch {
            name: String::new(),
            args: Value::Null,
            on_update: Box::new(|_| {}),
            on_error: Box::new(|_| {}),
            deps: vec![Dep { topic: topic.into(), tables: vec!["runs".into()] }],
            running: true,
            again: false,
            failures: 0,
            retry_at: None,
            asking: None,
        };
        let mut conn = Connection {
            open: Arc::new(AtomicBool::new(false)),
            opened_at: None,
            http: Http { base: String::new(), key: String::new(), client: reqwest::Client::new(), socket: None },
            url: String::new(),
            pass: None,
            say,
            watches: vec![watch("watched"), watch("other")],
            topics: HashMap::from([("watched".into(), Topic { watches: 1, pending: Some(5), ..Topic::default() })]),
            ws: None,
            r#ref: 5,
            backoff: RECONNECT_FIRST,
            reconnect_at: None,
        };
        let ack = |reference: &str| {
            json!({ "topic": "realtime:watched", "event": "phx_reply", "ref": reference, "payload": { "status": "ok" } }).to_string()
        };
        conn.on_frame(&ack("4"));
        assert!(!conn.watches[0].again);
        conn.on_frame(&ack("5"));
        assert!(conn.watches[0].again);
        assert!(!conn.watches[1].again);
        conn.watches[0].again = false;
        conn.on_frame(&ack("5"));
        assert!(!conn.watches[0].again);
    }

    // TS: hub/tests/atlas-live.test.ts:106 (a refused join retries with a fresh pass).
    #[test]
    fn refused_joins_back_off_and_only_the_pending_acknowledgement_counts() {
        let now = Instant::now();
        let mut topic = Topic { watches: 1, pending: Some(4), ..Topic::default() };
        assert!(!topic.acknowledged(Some(3), true, now));
        assert_eq!(topic.pending, Some(4));
        assert!(!topic.acknowledged(Some(4), false, now));
        assert_eq!(topic.deadline, Some(now + Duration::from_secs(1)));
        assert_eq!(topic.pending, None);
        topic.pending = Some(5);
        assert!(!topic.acknowledged(Some(5), false, now));
        assert_eq!(topic.deadline, Some(now + Duration::from_secs(2)));
        for _ in 0..10 {
            topic.failed(now);
        }
        assert_eq!(topic.deadline, Some(now + Duration::from_secs(60)));
        topic.pending = Some(6);
        assert!(topic.acknowledged(Some(6), true, now));
        assert_eq!(topic.deadline, None);
        assert_eq!(topic.failures, 0);
    }

    // TS: hub/tests/atlas-live.test.ts (a second watch catches up after its first read).
    #[tokio::test]
    async fn a_second_watch_catches_up_on_a_topic_that_is_already_joined() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let (say, _) = mpsc::unbounded_channel();
        let dep = Dep { topic: "watched".into(), tables: vec!["runs".into()] };
        let watch = |deps| Watch {
            name: String::new(),
            args: Value::Null,
            on_update: Box::new(|_| {}),
            on_error: Box::new(|_| {}),
            deps,
            running: true,
            again: false,
            failures: 0,
            retry_at: None,
            asking: None,
        };
        let mut conn = Connection {
            open: Arc::new(AtomicBool::new(true)),
            opened_at: None,
            http: Http { base: String::new(), key: String::new(), client: reqwest::Client::new(), socket: None },
            url: String::new(),
            pass: None,
            say,
            watches: vec![watch(vec![dep.clone()]), watch(Vec::new())],
            topics: HashMap::from([("watched".into(), Topic { watches: 1, joined: Some(1), ..Topic::default() })]),
            ws: None,
            r#ref: 1,
            backoff: RECONNECT_FIRST,
            reconnect_at: None,
        };
        conn.on_frame(r#"{"topic":"realtime:watched","event":"broadcast","payload":{"event":"changed","payload":{"tables":["runs"]}}}"#);
        assert!(conn.watches[0].again);
        assert!(!conn.watches[1].again);
        conn.answered(1, Ok((json!(1), vec![dep.clone()]))).await;
        assert!(conn.watches[1].running);
        conn.watches[1].asking.take().unwrap().abort();
        conn.answered(1, Ok((json!(2), vec![dep]))).await;
        assert!(!conn.watches[1].running);
        assert_eq!(conn.topics["watched"].watches, 2);
    }

    #[tokio::test]
    async fn without_a_socket_a_hub_that_fails_is_asked_nothing_until_it_answers_again() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let later = Some(Instant::now() + Duration::from_secs(3600));
        let failed = Watch {
            name: String::new(),
            args: Value::Null,
            on_update: Box::new(|_| {}),
            on_error: Box::new(|_| {}),
            deps: Vec::new(),
            running: false,
            again: false,
            failures: 1,
            retry_at: later,
            asking: None,
        };
        let (io, _other) = tokio::net::UnixStream::pair().unwrap();
        let role = tokio_tungstenite::tungstenite::protocol::Role::Client;
        let ws = tokio_tungstenite::WebSocketStream::from_raw_socket(io, role, None).await;
        let mut conn = Connection {
            open: Arc::new(AtomicBool::new(true)),
            opened_at: None,
            http: Http { base: String::new(), key: String::new(), client: reqwest::Client::new(), socket: None },
            url: String::new(),
            pass: None,
            say: mpsc::unbounded_channel().0,
            watches: vec![failed],
            topics: HashMap::new(),
            ws: Some(Socket::Core(Box::new(ws))),
            r#ref: 0,
            backoff: RECONNECT_MAX,
            reconnect_at: None,
        };
        conn.rest();
        conn.reconnect_now();
        assert!(conn.ws.is_some() && conn.reconnect_at.is_none(), "an open socket is left alone");
        assert_eq!(conn.watches[0].retry_at, later);

        conn.closed();
        assert!(conn.reconnect_at.is_some());
        conn.rest();
        assert_eq!((conn.reconnect_at, conn.watches[0].retry_at), (None, None));
        conn.reconnect_now();
        assert!(conn.reconnect_at.is_some_and(|at| at <= Instant::now()));
        assert_eq!(conn.backoff, RECONNECT_MAX, "a socket that still fails is tried as seldom as before");
    }

    // TS: hub/tests/atlas-live.test.ts (a channel error rejoins while the socket stays open).
    #[tokio::test]
    async fn a_dropped_channel_rejoins_on_the_same_socket() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            loop {
                let message = socket.next().await.unwrap().unwrap().into_text().unwrap();
                let join: Value = serde_json::from_str(&message).unwrap();
                assert_eq!(join["event"], "phx_join");
                if join["ref"] == "2" {
                    return join;
                }
                let ack = json!({ "topic": join["topic"], "event": "phx_reply", "ref": join["ref"], "payload": { "status": "ok" } });
                socket.send(Message::Text(ack.to_string().into())).await.unwrap();
            }
        });
        let (say, _) = mpsc::unbounded_channel();
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}")).await.unwrap();
        let mut conn = Connection {
            open: Arc::new(AtomicBool::new(true)),
            opened_at: None,
            http: Http { base: String::new(), key: String::new(), client: reqwest::Client::new(), socket: None },
            url: String::new(),
            pass: None,
            say,
            watches: Vec::new(),
            topics: HashMap::from([("watched".into(), Topic { watches: 1, ..Topic::default() })]),
            ws: Some(Socket::Net(Box::new(ws))),
            r#ref: 0,
            backoff: RECONNECT_FIRST,
            reconnect_at: None,
        };
        conn.join("watched").await;
        let ack = tokio::time::timeout(Duration::from_secs(5), next_frame(&mut conn.ws)).await.unwrap().unwrap();
        conn.on_frame(&ack);
        conn.on_frame(r#"{"topic":"realtime:watched","event":"phx_error","join_ref":"0"}"#);
        assert_eq!(conn.topics["watched"].joined, Some(1));
        conn.on_frame(r#"{"topic":"realtime:watched","event":"phx_error","join_ref":"1"}"#);
        let state = conn.topics.get_mut("watched").unwrap();
        assert!(state.deadline.is_some() && state.joined.is_none());
        state.deadline = Some(Instant::now());
        conn.retry_joins().await;
        let join = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap();
        assert_eq!(join["topic"], "realtime:watched");
        assert_eq!(join["join_ref"], "2");
        assert_eq!(conn.topics["watched"].pending, Some(2));
    }

    #[test]
    fn a_key_is_encoded_as_encode_uri_component_encodes_it() {
        assert_eq!(uri_component("local"), "local");
        assert_eq!(uri_component("a b&c=d/é"), "a%20b%26c%3Dd%2F%C3%A9");
        assert_eq!(uri_component("-_.!~*'()"), "-_.!~*'()");
    }

    #[test]
    fn a_pass_goes_in_the_clear_only_where_the_key_already_does() {
        assert!(may_send_pass("https://os.krnl.studio", "https://abc.supabase.co"));
        assert!(may_send_pass("http://127.0.0.1:4000", "wss://abc.supabase.co"));
        assert!(may_send_pass("http://127.0.0.1:4000", "http://127.0.0.1:4000"));
        assert!(may_send_pass("http://lab.local:4000", "ws://lab.local:4001"));
        assert!(!may_send_pass("https://os.krnl.studio", "http://os.krnl.studio"));
        assert!(!may_send_pass("http://127.0.0.1:4000", "http://realtime.example"));
        assert!(!may_send_pass("http://127.0.0.1:4000", "ftp://127.0.0.1"));
        assert!(!may_send_pass("http://127.0.0.1:4000", "not a url"));
    }

    #[test]
    fn a_home_with_a_socket_takes_only_its_own_live_updates() {
        // The core names itself at the port it has now, which may not be the one krnld paired with.
        assert!(the_cores_own("http://127.0.0.1:4000", "http://127.0.0.1:4100"));
        assert!(the_cores_own("http://127.0.0.1:4000", "ws://127.0.0.1:4000"));
        assert!(!the_cores_own("http://127.0.0.1:4000", "wss://abc.supabase.co"));
        assert!(!the_cores_own("http://127.0.0.1:4000", "https://127.0.0.1:4000"));
        assert!(!the_cores_own("http://127.0.0.1:4000", "http://realtime.example"));
        assert!(!the_cores_own("http://127.0.0.1:4000", "not a url"));
    }

    #[test]
    fn a_watch_hears_a_change_only_to_a_table_it_read_on_a_topic_it_read() {
        let w = Watch {
            name: String::new(),
            args: Value::Null,
            on_update: Box::new(|_| {}),
            on_error: Box::new(|_| {}),
            deps: deps_of(&json!([{ "topic": "atlas-wA-x", "tables": ["runs", "apiKeys"] }])),
            running: false,
            again: false,
            failures: 0,
            retry_at: None,
            asking: None,
        };
        assert!(w.hears("atlas-wA-x", &["runs".into()]));
        assert!(!w.hears("atlas-wA-x", &["messages".into()]));
        assert!(!w.hears("atlas-wB-x", &["runs".into()]));
    }
}
