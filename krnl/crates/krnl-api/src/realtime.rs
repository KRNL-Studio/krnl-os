//! The realtime side of the wire: the pass a window joins topics with, and the Phoenix websocket
//! (the subset realtime-js speaks) that carries change notices and presence. A port of the verify
//! skill's stand-in (hub/verify/realtimeStandin.ts), which is what the UI is tested against.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::ws::{Message, WebSocket};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use tokio::sync::broadcast::error::RecvError;

use crate::live::{home_of_topic, may_hear, public_dependency, Notice};
use crate::{App, SocketSlot};

const PASS_SECONDS: u64 = 600;

/// The largest message, and frame, a socket takes from its client. A pass, a join or a presence beat is
/// a few KiB at most; a socket that sends more is closed.
pub(crate) const MAX_MESSAGE: usize = 64 * 1024;

/// What a realtime pass says about its holder.
#[derive(Clone, Debug, Default)]
pub struct Claims {
    pub user: Option<String>,
    pub workspaces: BTreeMap<String, bool>,
    /// When the pass runs out, in seconds. An open socket hears nothing on it after that, so someone
    /// removed, or whose account is waiting to be deleted, stops hearing a workspace once the pass
    /// they had runs out. The app asks for a new pass before then (hub/src/backend/client.ts).
    pub exp: u64,
    /// Hears only their own topics.
    personal: bool,
    /// Per workspace, the only users whose presence its holder hears there (a guest).
    peers: BTreeMap<String, Vec<String>>,
    version: Option<uuid::Uuid>,
    device: Option<(String, uuid::Uuid)>,
}

impl Claims {
    fn current(&self, app: &App) -> bool {
        let admissions = app.hub.admissions.borrow();
        if let Some((id, version)) = &self.device {
            if !admissions.device_current(id, *version) {
                return false;
            }
        }
        match self.version {
            Some(version) => version == admissions.version(self.user.as_deref()),
            None => app.provisioned_workspace.is_none() || app.remote_auth.workos_org().is_none(),
        }
    }

    /// Whether a notice is about someone its holder may hear of. Only presence names a person.
    fn may_know(&self, n: &Notice) -> bool {
        let Some(ws) = home_of_topic(&n.topic).and_then(|h| h.strip_prefix('p')) else { return true };
        self.peers.get(ws).is_none_or(|seen| n.user.as_ref().is_some_and(|u| seen.contains(u)))
    }

    fn may_hear(&self, topic: &str) -> bool {
        self.exp > now()
            && (!self.personal || topic.starts_with("atlas-u"))
            && home_of_topic(topic).is_some_and(|home| may_hear(home, self.user.as_deref(), &self.workspaces))
    }

    /// Only presence topics take broadcasts from windows.
    fn may_send(&self, topic: &str) -> bool {
        topic.starts_with("atlas-p") && self.may_hear(topic)
    }
}

// Socket tests run on a single-threaded runtime. Other tests keep their own clock.
#[cfg(test)]
thread_local! {
    pub(crate) static SECOND: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
}

fn now() -> u64 {
    #[cfg(test)]
    if let Some(second) = SECOND.get() {
        return second;
    }
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()
}

fn sign(secret: &[u8], msg: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("any key length");
    mac.update(msg.as_bytes());
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

// The gateway closes sockets on removal. Limit a human pass used to reconnect
// without a browser cookie, even if the provider is temporarily unavailable.
fn deadline(at: u64, until: Option<u64>, cloud_person: bool) -> u64 {
    let end = at + if cloud_person { 90 } else { PASS_SECONDS };
    until.unwrap_or(end).min(end)
}

/// A pass for `user` in `workspaces`: an HS256 JWT in today's shape (wire notes, section 8). An
/// agent key's pass has no user (`atlas_user` is left out), so it hears no person's own topics.
/// TS: hub/server/realtime.ts:17 realtimePass. A pass never outlives the sign-in it was given for
/// (`until`, a hosted caller's token or session end, unix seconds).
pub fn pass(secret: &[u8], user: Option<&str>, workspaces: &[String], until: Option<u64>) -> Value {
    hosted_pass(secret, user, workspaces, until, Limits::default())
}

/// What holds a pass back beyond its workspaces.
#[derive(Default)]
pub(super) struct Limits {
    /// Its holder's admission: revoking it ends the pass and closes the sockets that use it.
    pub version: Option<uuid::Uuid>,
    pub device: Option<(String, uuid::Uuid)>,
    /// A person KRNL Cloud let in, whose passes are short.
    pub cloud_person: bool,
    pub personal: bool,
    pub peers: BTreeMap<String, Vec<String>>,
}

pub(super) fn hosted_pass(
    secret: &[u8],
    user: Option<&str>,
    workspaces: &[String],
    until: Option<u64>,
    Limits { version, device, cloud_person, personal, peers }: Limits,
) -> Value {
    let iat = now();
    let exp = deadline(iat, until, cloud_person);
    let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
    let ws: serde_json::Map<String, Value> = workspaces.iter().map(|w| (w.clone(), Value::Bool(true))).collect();
    let mut claims = json!({ "role": "anon", "atlas": "1", "atlas_workspaces": ws, "iat": iat, "exp": exp });
    if let Some(device) = device {
        claims["device"] = json!(device);
    }
    if let Some(v) = version {
        claims["admission"] = json!(v);
    }
    if let Some(user) = user {
        claims["atlas_user"] = json!(user);
    }
    if personal {
        claims["personal"] = json!(true);
    }
    if !peers.is_empty() {
        claims["peers"] = json!(peers);
    }
    let payload = URL_SAFE_NO_PAD.encode(claims.to_string());
    let body = format!("{header}.{payload}");
    let sig = sign(secret, &body);
    json!({ "pass": { "token": format!("{body}.{sig}"), "expiresAt": exp * 1000 } })
}

/// The claims of a pass, if it is ours and still good.
pub fn verify(secret: &[u8], token: &str) -> Option<Claims> {
    let mut parts = token.split('.');
    let (h, p, s) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    let expected = sign(secret, &format!("{h}.{p}"));
    if !bool::from(subtle::ConstantTimeEq::ct_eq(expected.as_bytes(), s.as_bytes())) {
        return None;
    }
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(p).ok()?).ok()?;
    let exp = claims["exp"].as_u64()?;
    if claims["atlas"] != "1" || exp <= now() {
        return None;
    }
    let workspaces = claims["atlas_workspaces"]
        .as_object()
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.as_bool() == Some(true))).collect())
        .unwrap_or_default();
    Some(Claims {
        user: claims["atlas_user"].as_str().map(str::to_owned),
        workspaces,
        exp,
        personal: claims["personal"] == true,
        peers: match claims.get("peers") {
            Some(peers) => serde_json::from_value(peers.clone()).ok()?,
            None => BTreeMap::new(),
        },
        device: serde_json::from_value(claims["device"].clone()).ok()?,
        version: claims["admission"].as_str().and_then(|s| s.parse().ok()),
    })
}

static SOCKETS: AtomicU64 = AtomicU64::new(1);

/// How a socket's frames are written, by the `vsn` it connected with. realtime-js (the UI) speaks
/// Phoenix's 2.0.0 arrays, `[join_ref, ref, topic, event, payload]`; the agent kit's live client
/// (hub/public/agent/atlas-live.mjs) asks for `vsn=1.0.0`, Phoenix's first serializer, whose frames
/// are objects `{topic, event, payload, ref}` and which has no binary frames.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Vsn {
    V1,
    V2,
}

impl Vsn {
    /// The serializer a connection's query string asks for: 1.0.0 by name, 2.0.0 otherwise.
    pub fn of_query(query: Option<&str>) -> Vsn {
        let asks = |pair: &str| pair.split_once('=').is_some_and(|(k, v)| k == "vsn" && v == "1.0.0");
        if query.unwrap_or_default().split('&').any(asks) {
            Vsn::V1
        } else {
            Vsn::V2
        }
    }
}

fn frame(vsn: Vsn, join_ref: Option<&str>, r#ref: Option<&str>, topic: &str, event: &str, payload: Value) -> Message {
    let text = match vsn {
        Vsn::V2 => json!([join_ref, r#ref, topic, event, payload]),
        // Phoenix's V1 JSON serializer writes no join ref.
        Vsn::V1 => json!({ "topic": topic, "event": event, "payload": payload, "ref": r#ref }),
    };
    Message::Text(text.to_string().into())
}

fn reply(vsn: Vsn, join_ref: Option<&str>, r#ref: Option<&str>, topic: &str, status: &str, response: Value) -> Message {
    frame(vsn, join_ref, r#ref, topic, "phx_reply", json!({ "status": status, "response": response }))
}

/// A broadcast a window sent as a binary frame (kind 3): join ref, ref, topic, event and payload.
fn parse_binary(b: &[u8]) -> Option<(String, String, String, String, Value)> {
    if b.len() < 7 || b[0] != 3 {
        return None;
    }
    let lens = [b[1] as usize, b[2] as usize, b[3] as usize, b[4] as usize, b[5] as usize];
    let mut at = 7;
    let mut take = |n: usize| {
        let s = b.get(at..at + n).map(|x| String::from_utf8_lossy(x).into_owned());
        at += n;
        s
    };
    let (jr, r, topic, event, _meta) = (take(lens[0])?, take(lens[1])?, take(lens[2])?, take(lens[3])?, take(lens[4])?);
    let payload = serde_json::from_slice(b.get(at..)?).ok()?;
    Some((jr, r, topic, event, payload))
}

/// A lagged socket refreshes its public dependencies, under the same pass as an ordinary notice.
fn catch_up<'a>(
    vsn: Vsn,
    claims: Option<&'a Claims>,
    joined: &'a HashMap<String, Option<String>>,
) -> impl Iterator<Item = Message> + 'a {
    let mut tables: Vec<&str> =
        krnl_core::Table::ALL.iter().map(|t| t.name()).filter(|name| public_dependency(name)).collect();
    tables.sort_unstable();
    joined
        .iter()
        .filter(move |(topic, _)| !topic.starts_with("atlas-p") && claims.is_some_and(|c| c.may_hear(topic)))
        .map(move |(topic, join_ref)| {
            frame(
                vsn,
                join_ref.as_deref(),
                None,
                &format!("realtime:{topic}"),
                "broadcast",
                json!({ "type": "broadcast", "event": "changed", "payload": { "tables": tables } }),
            )
        })
}

/// One window's socket, or an agent kit's.
pub async fn socket(app: Arc<App>, ws: WebSocket, vsn: Vsn) {
    socket_until(app, ws, vsn, None, None).await
}

/// The longest one frame may take to go out. A peer that stops reading fills its socket's buffers and
/// then holds every send; past this (or past the socket's sign-in deadline, if sooner) it is dropped, so
/// it cannot keep its place under the socket limits.
pub(crate) const SEND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Send `m` within `SEND_TIMEOUT`, and before `by` when given. False when it did not go out in time.
async fn send_within(ws: &mut WebSocket, m: Message, by: Option<tokio::time::Instant>) -> bool {
    let limit = tokio::time::Instant::now() + SEND_TIMEOUT;
    let limit = by.map_or(limit, |by| by.min(limit));
    matches!(tokio::time::timeout_at(limit, ws.send(m)).await, Ok(Ok(())))
}

/// `socket`, closed if it has joined with no good pass within `auth_deadline` (a hosted core's sockets),
/// and closed when the core shuts down. Every send is bounded (`send_within`). `slot` is its place under the
/// socket limits, which becomes the person's when their pass is taken.
pub(crate) async fn socket_until(
    app: Arc<App>,
    mut ws: WebSocket,
    vsn: Vsn,
    auth_deadline: Option<std::time::Duration>,
    mut slot: Option<&mut SocketSlot>,
) {
    let _counted = app.shutdown.socket();
    let me = SOCKETS.fetch_add(1, Ordering::Relaxed);
    let deadline = auth_deadline.map(|d| tokio::time::Instant::now() + d);
    let mut rx = app.hub.subscribe();
    let mut admissions = app.hub.admissions.subscribe();
    let mut claims: Option<Claims> = None;
    // Joined topics (without "realtime:") and their join refs.
    let mut joined: HashMap<String, Option<String>> = HashMap::new();

    loop {
        let unauthenticated = deadline.filter(|_| claims.is_none());
        tokio::select! {
            biased;
            _ = admissions.changed() => {
                if claims.as_ref().is_some_and(|c| !c.current(&app)) { return; }
            }
            _ = app.shutdown.signaled() => {
                send_within(&mut ws, Message::Close(Some(axum::extract::ws::CloseFrame { code: 1001, reason: "the server is stopping".into() })), None).await;
                return;
            }
            _ = async { tokio::time::sleep_until(unauthenticated.unwrap_or_else(tokio::time::Instant::now)).await }, if unauthenticated.is_some() => {
                let soon = tokio::time::Instant::now() + std::time::Duration::from_secs(1);
                send_within(&mut ws, Message::Close(Some(axum::extract::ws::CloseFrame { code: 1008, reason: "no realtime pass".into() })), Some(soon)).await;
                return;
            }
            incoming = ws.recv() => {
                let Some(Ok(msg)) = incoming else { break };
                let had_pass = claims.is_some();
                let out = match msg {
                    Message::Text(t) => on_text(&app, me, vsn, &t, &mut claims, &mut joined),
                    Message::Binary(b) if vsn == Vsn::V2 => on_binary(&app, me, &b, &claims, &joined),
                    Message::Close(_) => break,
                    _ => Vec::new(),
                };
                // A socket moves to its person only as their pass is checked and taken.
                if let (false, Some(Claims { user: Some(user), .. })) = (had_pass, &claims) {
                    if let Some(slot) = slot.as_deref_mut() {
                        slot.signed_in(user);
                    }
                }
                let by = deadline.filter(|_| claims.is_none());
                for m in out {
                    if !send_within(&mut ws, m, by).await {
                        return;
                    }
                }
            }
            notice = rx.recv() => {
                match notice {
                    Ok(n) => {
                        if n.from == Some(me) {
                            continue;
                        }
                        let Some(join_ref) = joined.get(&n.topic) else { continue };
                        if !claims.as_ref().is_some_and(|c| c.may_hear(&n.topic) && c.may_know(&n)) {
                            continue;
                        }
                        let mut told = json!({ "type": "broadcast", "event": n.event, "payload": n.payload });
                        if n.event == "changed" {
                            told["at"] = app.hub.changed_at(&n.topic);
                        }
                        let m = frame(vsn, join_ref.as_deref(), None, &format!("realtime:{}", n.topic), "broadcast", told);
                        if !send_within(&mut ws, m, None).await {
                            return;
                        }
                    }
                    Err(RecvError::Lagged(_)) => {
                        let frames: Vec<Message> = catch_up(vsn, claims.as_ref(), &joined).collect();
                        for m in frames {
                            if !send_within(&mut ws, m, None).await {
                                return;
                            }
                        }
                    }
                    Err(RecvError::Closed) => break,
                }
            }
        }
    }
}

/// A text frame's join ref, ref, topic, event and payload, in the socket's serializer.
fn parse_text(vsn: Vsn, text: &str) -> Option<[Value; 5]> {
    match (vsn, serde_json::from_str::<Value>(text).ok()?) {
        (Vsn::V2, Value::Array(m)) => <[Value; 5]>::try_from(m).ok(),
        (Vsn::V1, Value::Object(mut m)) => {
            let mut take = |k: &str| m.remove(k).unwrap_or(Value::Null);
            Some([take("join_ref"), take("ref"), take("topic"), take("event"), take("payload")])
        }
        _ => None,
    }
}

fn on_text(
    app: &App,
    me: u64,
    vsn: Vsn,
    text: &str,
    claims: &mut Option<Claims>,
    joined: &mut HashMap<String, Option<String>>,
) -> Vec<Message> {
    let Some(m) = parse_text(vsn, text) else { return Vec::new() };
    let join_ref = m[0].as_str();
    let r = m[1].as_str();
    let full = m[2].as_str().unwrap_or_default();
    let event = m[3].as_str().unwrap_or_default();
    let payload = &m[4];
    if full == "phoenix" && event == "heartbeat" {
        return vec![reply(vsn, None, r, "phoenix", "ok", json!({}))];
    }
    let topic = full.strip_prefix("realtime:").unwrap_or(full).to_owned();
    match event {
        "phx_join" => {
            // A join with a pass that has run out keeps the socket's last good one, as the stand-in
            // does: it must not silence the topics already joined. `access_token` still clears it.
            if let Some(c) = payload["access_token"]
                .as_str()
                .and_then(|t| verify(&app.secrets.realtime, t).filter(|c| c.current(app)))
            {
                *claims = Some(c);
            }
            let private = payload["config"]["private"] == true;
            if private && claims.as_ref().is_some_and(|c| c.may_hear(&topic)) {
                let changed = app.hub.changed_at(&topic);
                joined.insert(topic, join_ref.map(str::to_owned));
                vec![reply(vsn, join_ref, r, full, "ok", json!({ "postgres_changes": [], "changed": changed }))]
            } else {
                vec![reply(
                    vsn,
                    join_ref,
                    r,
                    full,
                    "error",
                    json!({ "reason": "Unauthorized: you do not have permissions to read from this Channel topic" }),
                )]
            }
        }
        "access_token" => {
            *claims = payload["access_token"]
                .as_str()
                .and_then(|t| verify(&app.secrets.realtime, t).filter(|c| c.current(app)));
            // Stop hearing topics the new pass no longer covers.
            joined.retain(|t, _| claims.as_ref().is_some_and(|c| c.may_hear(t)));
            Vec::new()
        }
        "phx_leave" => {
            joined.remove(&topic);
            vec![reply(vsn, join_ref, r, full, "ok", json!({}))]
        }
        "broadcast" => {
            let sent = relay(
                app,
                me,
                &topic,
                payload["event"].as_str().unwrap_or_default(),
                payload["payload"].clone(),
                claims.as_ref(),
                joined,
            );
            if r.is_some() && sent {
                vec![reply(vsn, join_ref, r, full, "ok", json!({}))]
            } else {
                Vec::new()
            }
        }
        _ => Vec::new(),
    }
}

fn on_binary(
    app: &App,
    me: u64,
    b: &[u8],
    claims: &Option<Claims>,
    joined: &HashMap<String, Option<String>>,
) -> Vec<Message> {
    let Some((jr, r, full, event, payload)) = parse_binary(b) else { return Vec::new() };
    let topic = full.strip_prefix("realtime:").unwrap_or(&full).to_owned();
    let sent = relay(app, me, &topic, &event, payload, claims.as_ref(), joined);
    if !r.is_empty() && sent {
        vec![reply(Vsn::V2, Some(&jr), Some(&r), &full, "ok", json!({}))]
    } else {
        Vec::new()
    }
}

fn relay(
    app: &App,
    me: u64,
    topic: &str,
    event: &str,
    payload: Value,
    claims: Option<&Claims>,
    joined: &HashMap<String, Option<String>>,
) -> bool {
    let Some(claims) = claims.filter(|c| c.may_send(topic)) else { return false };
    if !joined.contains_key(topic) || event.is_empty() {
        return false;
    }
    let user = claims.user.clone();
    app.hub.send(Notice { topic: topic.to_owned(), event: event.to_owned(), payload, from: Some(me), user });
    true
}

/// `POST /realtime/v1/api/broadcast`: a window saying goodbye as it closes, or a presence beat
/// sent while its channel was not joined.
pub fn rest_broadcast(app: &App, bearer: Option<&str>, body: &Value) -> axum::http::StatusCode {
    use axum::http::StatusCode;
    let Some(claims) = bearer.and_then(|t| verify(&app.secrets.realtime, t).filter(|c| c.current(app))) else {
        return StatusCode::UNAUTHORIZED;
    };
    let Some(messages) = body["messages"].as_array() else { return StatusCode::BAD_REQUEST };
    for m in messages {
        let (Some(topic), Some(event)) = (m["topic"].as_str(), m["event"].as_str()) else { continue };
        if m["private"] == true && claims.may_send(topic) {
            app.hub.send(Notice {
                topic: topic.to_owned(),
                event: event.to_owned(),
                payload: m["payload"].clone(),
                from: None,
                user: claims.user.clone(),
            });
        }
    }
    StatusCode::ACCEPTED
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_team_pass_cannot_outlive_its_session_or_ninety_seconds() {
        assert_eq!(super::deadline(100, Some(145), true), 145);
        assert_eq!(super::deadline(100, None, true), 190);
        assert_eq!(super::deadline(100, Some(900), true), 190);
        assert_eq!(super::deadline(100, None, false), 100 + super::PASS_SECONDS);
    }
    use super::*;

    #[test]
    fn a_pass_never_outlives_the_sign_in_it_was_given_for() {
        let secret = [3u8; 32];
        let until = now() + 42;
        let p = pass(&secret, Some("me"), &[], Some(until));
        assert_eq!(p["pass"]["expiresAt"], json!(until * 1000));
        assert_eq!(verify(&secret, p["pass"]["token"].as_str().unwrap()).unwrap().exp, until);
        // A sign-in that lasts longer than a pass leaves the pass its usual length.
        let p = pass(&secret, Some("me"), &[], Some(now() + 10 * PASS_SECONDS));
        assert!(verify(&secret, p["pass"]["token"].as_str().unwrap()).unwrap().exp <= now() + PASS_SECONDS);
        // One already over makes a pass that is no good.
        let p = pass(&secret, Some("me"), &[], Some(now() - 1));
        assert!(verify(&secret, p["pass"]["token"].as_str().unwrap()).is_none());
    }

    #[test]
    fn a_pass_verifies_and_a_forged_one_does_not() {
        let secret = [3u8; 32];
        let p = pass(&secret, Some("me"), &["w1".to_string()], None);
        let token = p["pass"]["token"].as_str().unwrap();
        let c = verify(&secret, token).unwrap();
        assert_eq!(c.user.as_deref(), Some("me"));
        assert!(c.may_hear("atlas-ww1-abc"));
        assert!(c.may_send("atlas-pw1-abc"));
        assert!(!c.may_send("atlas-ww1-abc"));
        assert!(!c.may_hear("atlas-ww2-abc"));
        assert!(verify(&[4u8; 32], token).is_none());
        // On a socket that keeps it past its time, the pass hears and sends nothing.
        let ran_out = Claims { exp: now() - 1, ..c };
        assert!(!ran_out.may_hear("atlas-ww1-abc"));
        assert!(!ran_out.may_send("atlas-pw1-abc"));
        let mut forged = token.to_string();
        forged.push('x');
        assert!(verify(&secret, &forged).is_none());
    }

    #[test]
    fn reads_a_binary_broadcast() {
        // As captured from realtime-js (wire notes 9.8).
        let mut b = vec![3u8, 1, 2, 24, 4, 0, 1];
        b.extend_from_slice(b"9");
        b.extend_from_slice(b"10");
        b.extend_from_slice(b"realtime:atlas-pABC-pres");
        b.extend_from_slice(b"here");
        b.extend_from_slice(br#"{"userId":"m1","tab":"t1","pass":"sig"}"#);
        let (jr, r, topic, event, payload) = parse_binary(&b).unwrap();
        assert_eq!(
            (jr.as_str(), r.as_str(), topic.as_str(), event.as_str()),
            ("9", "10", "realtime:atlas-pABC-pres", "here")
        );
        assert_eq!(payload["tab"], "t1");
    }

    #[test]
    fn a_lagged_socket_with_an_expired_pass_hears_no_catch_up() {
        let joined = HashMap::from([("atlas-g-0123456789abcdefghijkl".to_owned(), None)]);
        let expired = Claims::default();
        assert!(catch_up(Vsn::V1, Some(&expired), &joined).next().is_none());
        let live = Claims { exp: now() + 60, ..expired };
        assert_eq!(catch_up(Vsn::V1, Some(&live), &joined).count(), 1);
    }
}
