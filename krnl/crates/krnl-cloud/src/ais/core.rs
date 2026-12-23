//! One question to one core, with a signed statement of who asks (krnl-api hosted/provisioning/spaces.rs).
use super::places::Way;
use super::*;
use crate::providers::secrets::WorkspaceSecrets;
use krnl_api::hosted::provisioning::{request_digest, StatementKey, HOST, STATEMENT, STATEMENT_LIFE};

/// What a core's reply may weigh. The largest answers carry a file.
const MAX_REPLY: usize = 32 * 1024 * 1024;

/// How this control plane speaks to the cores for people: one pool of connections, and each core's key.
pub(crate) struct Cores {
    client: reqwest::Client,
    keys: Mutex<HashMap<String, (i64, StatementKey)>>,
}

#[derive(Deserialize)]
pub(super) struct Reply {
    /// The workspace's name as it is now.
    pub name: Option<String>,
    #[serde(default)]
    pub value: Value,
    pub error: Option<Refusal>,
    /// Why the team keeps this person's own AIs out, if it does.
    pub closed: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum Refusal {
    Said { code: Option<String>, message: String },
    Plain(String),
}

impl Cores {
    pub(crate) fn new() -> Result<Self> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(3))
            // A machine that slept has forgotten its connections, and it takes longer than this to fall asleep.
            .pool_idle_timeout(Duration::from_secs(60))
            .build()
            .context("the client for private cores")?;
        Ok(Self { client, keys: Mutex::default() })
    }

    fn known(&self, target: &Target) -> Option<StatementKey> {
        let keys = self.keys.lock().unwrap_or_else(|e| e.into_inner());
        keys.get(&target.id).filter(|(generation, _)| *generation == target.generation).map(|(_, key)| key.clone())
    }

    fn forget(&self, target: &Target) {
        self.keys.lock().unwrap_or_else(|e| e.into_inner()).remove(&target.id);
    }

    /// The key is made from the workspace's admin token, which is read from escrow once and not kept.
    async fn key(&self, state: &Dashboard, target: &Target) -> Option<StatementKey> {
        if let Some(key) = self.known(target) {
            return Some(key);
        }
        let worker = state.provisioning.as_ref()?;
        let secrets = WorkspaceSecrets::load_escrowed(Uuid::parse_str(&target.id).ok()?, &*worker.keys).await.ok()?;
        let key = StatementKey::of(secrets.admin_token());
        let mut keys = self.keys.lock().unwrap_or_else(|e| e.into_inner());
        keys.insert(target.id.clone(), (target.generation, key.clone()));
        Some(key)
    }
}

/// Ask, and stop as soon as the person or the AI loses the way in.
pub(super) async fn ask(
    state: &Dashboard,
    way: &Way,
    path: &str,
    body: &Value,
    wait: Duration,
) -> std::result::Result<Reply, Shut> {
    let gone = way.guard.revoked();
    tokio::select! {
        biased;
        () = gone => Err(if way.ai.is_some() { Shut::Ended } else { Shut::Gone }),
        reply = asked(state, way, path, body, wait) => reply,
    }
}

async fn asked(
    state: &Dashboard,
    way: &Way,
    path: &str,
    body: &Value,
    wait: Duration,
) -> std::result::Result<Reply, Shut> {
    let aud = Uuid::parse_str(&way.target.id).map_err(|_| Shut::Slow(false))?;
    let body = axum::body::Bytes::from(body.to_string());
    let dig = request_digest(path, &body);
    let cores = &state.cores;
    // A core that got a new admin token refuses the old key before it does anything. Read the new one, once.
    for again in [false, true] {
        let key = cores.key(state, &way.target).await.ok_or(Shut::Slow(false))?;
        let iat = now();
        let statement = Statement {
            aud,
            sub: way.subject.clone(),
            rev: way.revision,
            ai: way.ai.clone(),
            about: way.about.clone(),
            iat,
            exp: iat + STATEMENT_LIFE,
            jti: Uuid::new_v4().to_string(),
            dig: dig.clone(),
        };
        let sent = cores
            .client
            .post(format!("http://{}{path}", way.target.upstream))
            .header(reqwest::header::HOST, HOST)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(STATEMENT, key.sign(&statement))
            .timeout(wait)
            .body(body.clone())
            .send()
            .await;
        let reply = match sent {
            Ok(reply) => reply,
            Err(error) => {
                look_after(state, way);
                return Err(Shut::Slow(!error.is_connect()));
            }
        };
        match reply.status().as_u16() {
            401 if !again => {
                cores.forget(&way.target);
                continue;
            }
            401 | 413 => return Err(Shut::Slow(false)),
            _ => {}
        }
        let (status, body) = (reply.status(), read(reply).await.ok_or(Shut::Slow(true))?);
        let read = serde_json::from_slice::<Reply>(&body).ok();
        return match read {
            Some(reply) if status.is_success() => Ok(reply),
            // A newer core says which. An older one has no such path and refuses the private name.
            Some(reply) if matches!(&reply.error, Some(Refusal::Plain(why)) if why == "not_offered") => Ok(reply),
            _ if matches!(status.as_u16(), 403..=405) => Err(Shut::Update),
            _ => Err(Shut::Slow(true)),
        };
    }
    Err(Shut::Slow(false))
}

async fn read(mut reply: reqwest::Response) -> Option<Vec<u8>> {
    let mut body = Vec::new();
    while let Some(chunk) = reply.chunk().await.ok()? {
        if chunk.len() > MAX_REPLY - body.len() {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    Some(body)
}

/// Fly may have suspended a trial after we stopped waiting for that. The worker looks, as for the gateway.
fn look_after(state: &Dashboard, way: &Way) {
    let sleeps = way.using.as_ref().is_some_and(|using| using.sleeps(&state.trials));
    if let (true, Some(worker)) = (sleeps, state.provisioning.clone()) {
        let (db, id) = (state.db.clone(), way.target.id.clone());
        tokio::spawn(async move { worker.unanswered(&db, &id).await });
    }
}

/// Ask as `by` in one space, which is woken for it if `wake` says so.
pub(super) async fn enter(
    state: &Arc<Dashboard>,
    account: &str,
    workspace: &str,
    by: By,
    wake: bool,
) -> std::result::Result<Way, Shut> {
    let (inner, account, id) = (state.clone(), account.to_owned(), workspace.to_owned());
    let found = state.db.run(move |conn| way_in(conn, &inner, &account, &id, &by, now())).await;
    let mut way = found.map_err(|_| Shut::Slow(false))??;
    if !wake {
        // Nobody opened it: this neither wakes it nor keeps it awake.
        let asleep = way.asleep();
        if let Some(using) = way.using.take() {
            using.ignore();
        }
        return if asleep { Err(Shut::Asleep) } else { Ok(way) };
    }
    if way.asleep() {
        let worker = state.provisioning.as_ref().ok_or(Shut::Slow(false))?;
        if !worker.wake(&state.db, workspace).await {
            return Err(Shut::Waking);
        }
    }
    Ok(way)
}

/// Remember what the workspace is called now, so that a person and their AI use the same name.
pub(super) async fn keep_name(state: &Dashboard, workspace: &str, known: &str, reply: &Reply) {
    let Some(name) = reply.name.clone().filter(|name| name != known && !name.is_empty()) else { return };
    let id = workspace.to_owned();
    let kept = state.db.run(move |conn| {
        // Every look at the Inbox comes past here. An UPDATE takes the write lock even when it changes nothing.
        let new = "SELECT EXISTS (SELECT 1 FROM workspaces WHERE id = ?1 AND name_now IS NOT ?2)";
        if conn.query_row(new, params![id, name], |r| r.get(0))? {
            conn.execute("UPDATE workspaces SET name_now = ?2 WHERE id = ?1", params![id, name])?;
        }
        Ok(())
    });
    if kept.await.is_err() {
        tracing::warn!("could not keep a workspace's new name");
    }
}

use super::places::{way_in, By};
