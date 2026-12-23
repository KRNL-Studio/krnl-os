//! The agent kit's live updates over HTTP and the websocket, as hub/public/agent/atlas-live.mjs makes
//! them: GET /api/config, a realtime pass for an agent key, `agentLive:` queries sent to /api/rpc
//! with no sign-in, and the socket. Ports hub/server/handler.test.ts:396 ("Realtime passes name only
//! the caller's workspaces, for people and for agent keys"), and checks that a key from one workspace
//! is told nothing of another and that every other call still needs the person's sign-in.

use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use krnl_core::Table;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::Message;

use crate::functions::agent_api::tests::{sha256, Studio, World};
use crate::live::home_of_topic;
use crate::App;

/// Two workspaces of the app's person, each with a device key whose agent has checked in, served.
struct Two {
    w: World,
    a: Studio,
    b: Studio,
    key_a: String,
    key_b: String,
    port: u16,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Two {
    fn drop(&mut self) {
        self.task.abort();
    }
}

const AGENT_A: &str = "codex@a";
const AGENT_B: &str = "codex@b";

async fn two(name: &str) -> Two {
    let w = World::new(name);
    let a = w.studio("Alpha");
    let b = w.studio("Beta");
    let (_, hash_a) = w.key(&a, "Alpha device");
    let (_, hash_b) = w.key(&b, "Beta device");
    w.ok(&hash_a, AGENT_A, "checkin", json!({}));
    w.ok(&hash_b, AGENT_B, "checkin", json!({}));
    let (key_a, key_b) = (w.raw_key("Alpha device"), w.raw_key("Beta device"));
    let (port, task) = crate::serve(w.app.clone(), 0).await.unwrap();
    Two { w, a, b, key_a, key_b, port, task }
}

impl Two {
    fn app(&self) -> &Arc<App> {
        &self.w.app
    }

    /// One request by hand, with `auth` as the Authorization header (none for None): the status, and
    /// the body as JSON (or as a string when it is not JSON).
    async fn send(&self, method: &str, path: &str, auth: Option<&str>, body: &str) -> (u16, Value) {
        self.send_to(&format!("127.0.0.1:{}", self.port), method, path, auth, body).await
    }

    async fn send_to(&self, host: &str, method: &str, path: &str, auth: Option<&str>, body: &str) -> (u16, Value) {
        let auth = auth.map(|a| format!("Authorization: {a}\r\n")).unwrap_or_default();
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: {host}\r\n{auth}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", self.port)).await.unwrap();
        s.write_all(request.as_bytes()).await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        let text = out.split_once("\r\n\r\n").map(|(_, b)| b.to_owned()).unwrap_or_default();
        (out[9..12].parse().unwrap(), serde_json::from_str(&text).unwrap_or(Value::String(text)))
    }

    fn launch(&self) -> String {
        format!("Bearer {}", self.app().token)
    }

    /// /api/rpc with no sign-in, as atlas-live.mjs calls it.
    async fn keyed(&self, calls: Value) -> (u16, Value) {
        self.send("POST", "/api/rpc", None, &json!({ "calls": calls }).to_string()).await
    }

    /// /api/rpc as the app's own person.
    async fn person(&self, calls: Value) -> Value {
        let (status, body) =
            self.send("POST", "/api/rpc", Some(&self.launch()), &json!({ "calls": calls }).to_string()).await;
        assert_eq!(status, 200, "{body}");
        body
    }

    /// A realtime pass for this Authorization header: the status and the pass's token.
    async fn pass(&self, auth: Option<&str>) -> (u16, Option<String>) {
        let (status, body) = self.send("POST", "/api/realtime-token", auth, "").await;
        (status, body["pass"]["token"].as_str().map(str::to_owned))
    }
}

fn runner_watch(key: &str, agent: &str) -> Value {
    json!({ "kind": "query", "path": "agentLive:runnerWatch", "args": { "token": key, "agent": agent, "device": "test" } })
}

fn feed(key: &str, agent: &str) -> Value {
    json!({ "kind": "query", "path": "agentLive:feed", "args": { "token": key, "agent": agent, "since": 0 } })
}

/// The homes of a result's deps (`g`, `w<id>`, `u<id>`).
fn homes(result: &Value) -> Vec<String> {
    result["deps"]
        .as_array()
        .map(|d| d.iter().map(|t| home_of_topic(t["topic"].as_str().unwrap()).unwrap().to_owned()).collect())
        .unwrap_or_default()
}

/// A pass's claims, after checking it is signed with this app's secret.
fn claims_of(app: &App, token: &str) -> Value {
    assert!(crate::realtime::verify(&app.secrets.realtime, token).is_some(), "not this app's pass");
    let payload = token.split('.').nth(1).unwrap();
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap()
}

#[tokio::test]
async fn config_names_this_core_as_where_live_updates_are() {
    let t = two("config").await;
    let at = format!("http://127.0.0.1:{}", t.port);
    // Public, with no sign-in, as today's.
    let (status, body) = t.send("GET", "/api/config", None, "").await;
    // A core for one person with no window: dev mode's Connect waits for the app (mcp_handoff/devmode.rs).
    // It has no sign-in and does not say whose workspace is on it.
    assert_eq!(
        (status, body),
        (200, json!({ "realtime": { "url": at, "key": "local" }, "devmodeHandoff": "app", "signIn": "app" }))
    );
    // At the origin the request names, as the desktop UI takes `window.location.origin`.
    let (_, body) = t.send_to(&format!("localhost:{}", t.port), "GET", "/api/config", None, "").await;
    assert_eq!(body["realtime"]["url"], format!("http://localhost:{}", t.port));
    // Today's answers any method on the path.
    assert_eq!(t.send("POST", "/api/config", None, "{}").await.0, 200);
    // And a host that is not this core's is still refused.
    assert_eq!(t.send_to("example.com", "GET", "/api/config", None, "").await.0, 403);
}

#[tokio::test]
async fn config_says_where_a_desktop_core_was_before_its_port_moved() {
    let t = two("config-moved").await;
    t.app().set_moved_from("http://127.0.0.1:4321");
    let (status, body) = t.send("GET", "/api/config", None, "").await;
    assert_eq!(status, 200);
    assert_eq!(body["movedFrom"], "http://127.0.0.1:4321");
    assert_eq!(body["realtime"]["url"], format!("http://127.0.0.1:{}", t.port));
}

// TS: hub/server/handler.test.ts:396, the passes.
#[tokio::test]
async fn realtime_passes_name_only_the_callers_workspaces_for_people_and_for_agent_keys() {
    let t = two("passes").await;
    assert_eq!(t.pass(None).await.0, 401);
    assert_eq!(t.pass(Some("Bearer atlas_not_a_key")).await.0, 401);
    // A bearer that is neither the launch token nor an agent key.
    assert_eq!(t.pass(Some("Bearer dev")).await.0, 401);

    let (status, token) = t.pass(Some(&t.launch())).await;
    assert_eq!(status, 200);
    let person = claims_of(t.app(), &token.unwrap());
    // The anon role: the project's other apps grant `authenticated` more than Atlas should.
    assert_eq!((person["role"].clone(), person["atlas"].clone()), (json!("anon"), json!("1")));
    assert!(person["atlas_user"].is_string());
    assert_eq!(person["atlas_workspaces"], json!({ t.a.ws.clone(): true, t.b.ws.clone(): true }));
    assert_eq!(person["exp"].as_u64().unwrap() - person["iat"].as_u64().unwrap(), 600);

    // An agent key's pass names its own workspace and no user.
    let (status, token) = t.pass(Some(&format!("Bearer {}", t.key_a))).await;
    assert_eq!(status, 200);
    let agent = claims_of(t.app(), &token.unwrap());
    assert!(agent.get("atlas_user").is_none(), "{agent}");
    assert_eq!(agent["atlas_workspaces"], json!({ t.a.ws.clone(): true }));
    assert_eq!((agent["role"].clone(), agent["atlas"].clone()), (json!("anon"), json!("1")));
    // It says when it runs out, in ms, as the client renews it by.
    let (_, body) = t.send("POST", "/api/realtime-token", Some(&format!("Bearer {}", t.key_a)), "").await;
    let exp = claims_of(t.app(), body["pass"]["token"].as_str().unwrap())["exp"].as_f64().unwrap();
    assert_eq!(body["pass"]["expiresAt"].as_f64(), Some(exp * 1000.0));
    // Read as the Authorization header is read everywhere: `/^Bearer\s+(\S+)$/i`.
    let (status, token) = t.pass(Some(&format!("bearer   {}", t.key_b))).await;
    assert_eq!(status, 200);
    assert_eq!(claims_of(t.app(), &token.unwrap())["atlas_workspaces"], json!({ t.b.ws.clone(): true }));

    // A workspace API key that has expired gets none, as the agent API refuses its calls (keys.ts
    // keyFor). TS: runtime.ts:421 agentTopicAccess
    let expired = expired_key(&t);
    assert_eq!(t.pass(Some(&format!("Bearer {expired}"))).await.0, 401);

    // A revoked key gets none.
    let id = t.w.id_of(Table::ApiKeys, &[("tokenHash", json!(sha256(&t.key_a)))]);
    t.w.patch(Table::ApiKeys, &id, json!({ "revoked": true }));
    assert_eq!(t.pass(Some(&format!("Bearer {}", t.key_a))).await.0, 401);
}

/// A read-only workspace API key in workspace A that ran out long ago.
fn expired_key(t: &Two) -> String {
    let key = "atlas_expired_workspace_key_0123456789abcdefghijk".to_owned();
    t.w.put(
        Table::ApiKeys,
        json!({ "workspaceId": t.a.ws, "label": "Old", "tokenHash": sha256(&key), "hint": "hijk", "createdBy": t.a.owner,
                "revoked": false, "scope": { "level": "read", "expiresAt": 1 } }),
    );
    key
}

// TS: hub/server/handler.test.ts:396, the live query: "The agent kit's live queries sign in with the
// key in their arguments, and are told the topics in that workspace, so a queued run wakes the runner."
#[tokio::test]
async fn the_runners_watch_signs_in_with_its_key_and_is_told_the_topics_in_that_workspace() {
    let t = two("runner-watch").await;
    let wa = format!("w{}", t.a.ws);
    let (status, body) = t.keyed(json!([runner_watch(&t.key_a, AGENT_A)])).await;
    assert_eq!(status, 200);
    let r = &body["results"][0];
    assert_eq!(r["status"], "success", "{r}");
    assert!(!homes(r).is_empty());
    assert!(homes(r).iter().all(|h| h == "g" || *h == wa), "{r}");
    // The same query without a valid key is told nothing.
    let (_, body) = t.keyed(json!([runner_watch("atlas_wrong", AGENT_A)])).await;
    assert!(homes(&body["results"][0]).is_empty(), "{body}");
}

#[tokio::test]
async fn a_live_query_with_no_sign_in_is_told_only_its_keys_workspace() {
    let t = two("rpc-deps").await;
    let wa = format!("w{}", t.a.ws);
    let wb = format!("w{}", t.b.ws);
    t.w.send(&t.a, &t.w.channel(&t.a, None), "An Alpha note", &[]);
    t.w.send(&t.b, &t.w.channel(&t.b, None), "A Beta secret", &[]);
    // Each call in one request hears by its own key, and reads only its own workspace.
    let (status, body) = t.keyed(json!([feed(&t.key_a, AGENT_A), feed(&t.key_b, AGENT_B)])).await;
    assert_eq!(status, 200, "{body}");
    let (ra, rb) = (&body["results"][0], &body["results"][1]);
    assert_eq!((ra["status"].clone(), rb["status"].clone()), (json!("success"), json!("success")), "{body}");
    let (ha, hb) = (homes(ra), homes(rb));
    assert!(ha.contains(&wa), "{ha:?}");
    assert!(ha.iter().all(|h| h == "g" || *h == wa), "{ha:?}");
    assert!(hb.contains(&wb), "{hb:?}");
    assert!(hb.iter().all(|h| h == "g" || *h == wb), "{hb:?}");
    let (va, vb) = (ra["value"].to_string(), rb["value"].to_string());
    assert!(va.contains("An Alpha note") && !va.contains("A Beta secret"), "{va}");
    assert!(vb.contains("A Beta secret") && !vb.contains("An Alpha note"), "{vb}");

    // The same query without a valid key is told nothing.
    let (_, body) = t.keyed(json!([feed("atlas_wrong", AGENT_A)])).await;
    let r = &body["results"][0];
    assert_eq!(r["status"], "error");
    assert_eq!(r["errorData"]["message"], "That key is not valid", "{r}");
    assert!(homes(r).is_empty());
    // Nor with another workspace's key under this one's agent name.
    let (_, body) = t.keyed(json!([feed(&t.key_b, AGENT_A)])).await;
    assert_eq!(body["results"][0]["status"], "error", "{body}");
    assert!(homes(&body["results"][0]).is_empty(), "{body}");
    // Nor with a workspace API key that has expired.
    let (_, body) = t.keyed(json!([feed(&expired_key(&t), AGENT_A)])).await;
    assert!(!body.to_string().contains("An Alpha note"), "{body}");
    assert!(homes(&body["results"][0]).is_empty(), "{body}");
    // A token that is not a string is not a key.
    let (_, body) = t.keyed(json!([{ "kind": "query", "path": "agentLive:feed", "args": { "token": 7, "agent": AGENT_A, "since": 0 } }])).await;
    assert!(homes(&body["results"][0]).is_empty(), "{body}");

    // A revoked key: the query refuses it, and it is told nothing.
    let id = t.w.id_of(Table::ApiKeys, &[("tokenHash", json!(sha256(&t.key_a)))]);
    t.w.patch(Table::ApiKeys, &id, json!({ "revoked": true }));
    let (_, body) = t.keyed(json!([feed(&t.key_a, AGENT_A)])).await;
    assert_eq!(body["results"][0]["status"], "error", "{body}");
    assert!(homes(&body["results"][0]).is_empty());
}

#[tokio::test]
async fn every_other_call_still_needs_the_persons_sign_in() {
    let t = two("person-only").await;
    let mine = json!({ "kind": "query", "path": "workspaces:mine", "args": {} });
    let unauthenticated = json!({ "status": "error", "errorMessage": "Unauthenticated", "code": "unauthenticated" });
    // A request with no live query is refused whole, as before.
    let (status, body) = t.keyed(json!([mine])).await;
    assert_eq!((status, body), (401, unauthenticated.clone()));
    let (status, _) = t.keyed(json!([])).await;
    assert_eq!(status, 401);

    // Beside a live query, every other call is refused unrun, a write included.
    let users = || {
        t.app()
            .store
            .read(|r| Ok(r.conn().query_row("select count(*) from users", [], |n| n.get::<_, i64>(0))?))
            .unwrap()
    };
    let before = users();
    let ensure = json!({ "kind": "mutation", "path": "users:ensure", "args": { "name": "Nobody" } });
    let (status, body) = t.keyed(json!([feed(&t.key_a, AGENT_A), mine, ensure])).await;
    assert_eq!(status, 200);
    assert_eq!(body["results"][0]["status"], "success", "{body}");
    assert_eq!(body["results"][1], unauthenticated);
    assert_eq!(body["results"][2], unauthenticated);
    assert_eq!(users(), before);

    // An `agentLive:` path runs only as the query it is.
    let (_, body) = t
        .keyed(json!([{ "kind": "mutation", "path": "agentLive:feed", "args": { "token": t.key_a, "agent": AGENT_A, "since": 0 } }]))
        .await;
    assert_eq!(body["results"][0]["errorMessage"], "Could not find public function for 'agentLive:feed'");

    // A sign-in that is wrong is refused whole, a key sent as one included, as today's backend
    // refuses a bearer it cannot verify.
    for auth in [format!("Bearer {}", t.key_a), "Bearer dev".to_owned()] {
        let body = json!({ "calls": [feed(&t.key_a, AGENT_A)] }).to_string();
        let (status, answer) = t.send("POST", "/api/rpc", Some(&auth), &body).await;
        assert_eq!((status, answer), (401, unauthenticated.clone()), "{auth}");
    }
    // The person's own live query is told the person's topics, as before.
    let body = t.person(json!([feed(&t.key_a, AGENT_A)])).await;
    assert_eq!(body["results"][0]["status"], "success");
    assert!(homes(&body["results"][0]).contains(&format!("w{}", t.a.ws)), "{body}");
}

#[tokio::test]
async fn a_call_with_no_sign_in_is_kept_out_of_the_error_reports() {
    let t = two("no-reports").await;
    let reports = || {
        t.app()
            .store
            .read(|r| Ok(r.conn().query_row("select count(*) from clientErrors", [], |n| n.get::<_, i64>(0))?))
            .unwrap()
    };
    let bad = json!({ "kind": "query", "path": "agentLive:feed", "args": { "token": t.key_a, "agent": AGENT_A, "since": 0, "nope": 1 } });
    let before = reports();
    for n in 0..3 {
        let mut call = bad.clone();
        call["args"][format!("nope{n}")] = json!(1);
        let (_, body) = t.keyed(json!([call])).await;
        assert_eq!(body["results"][0]["errorMessage"], "Server Error", "{body}");
    }
    assert_eq!(reports(), before);
    // The person's own call that a validator refuses is still reported.
    t.person(json!([bad])).await;
    assert_eq!(reports(), before + 1);
}

/// The socket, as atlas-live.mjs opens it (Phoenix's 1.0.0 frames) or as realtime-js does (2.0.0).
pub(crate) struct Socket(tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>);

impl Socket {
    pub(crate) async fn open(port: u16, vsn: &str) -> Socket {
        let url = format!("ws://127.0.0.1:{port}/realtime/v1/websocket?apikey=local&vsn={vsn}");
        Socket(tokio_tungstenite::connect_async(url).await.unwrap().0)
    }

    pub(crate) async fn send(&mut self, frame: Value) {
        self.0.send(Message::Text(frame.to_string().into())).await.unwrap();
    }

    /// The next text frame within `wait`.
    pub(crate) async fn next(&mut self, wait: Duration) -> Option<Value> {
        loop {
            match tokio::time::timeout(wait, self.0.next()).await.ok()??.ok()? {
                Message::Text(t) => return serde_json::from_str(&t).ok(),
                _ => continue,
            }
        }
    }

    /// Joins `topic` as atlas-live.mjs does, and says whether it was let in.
    pub(crate) async fn join(&mut self, topic: &str, pass: &str, r: u32) -> bool {
        self.send(json!({
            "topic": format!("realtime:{topic}"), "event": "phx_join", "join_ref": r.to_string(), "ref": r.to_string(),
            "payload": { "config": { "broadcast": { "self": false }, "presence": { "key": "" }, "private": true }, "access_token": pass },
        }))
        .await;
        let reply = self.next(Duration::from_secs(5)).await.expect("a reply");
        assert_eq!(
            (reply["event"].clone(), reply["ref"].clone()),
            (json!("phx_reply"), json!(r.to_string())),
            "{reply}"
        );
        assert_eq!(reply["topic"], format!("realtime:{topic}"));
        reply["payload"]["status"] == "ok"
    }
}

fn topics(result: &Value, home: &str) -> Vec<String> {
    result["deps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["topic"].as_str().unwrap().to_owned())
        .filter(|t| home_of_topic(t) == Some(home))
        .collect()
}

#[tokio::test]
async fn an_agent_keys_pass_hears_its_workspace_on_the_socket_and_nothing_of_another() {
    let t = two("socket").await;
    let (_, pass) = t.pass(Some(&format!("Bearer {}", t.key_a))).await;
    let pass = pass.unwrap();
    let (_, body) = t.keyed(json!([feed(&t.key_a, AGENT_A)])).await;
    let mine = topics(&body["results"][0], &format!("w{}", t.a.ws));
    assert!(!mine.is_empty(), "{body}");
    // Workspace B's topics, as its person is told them.
    let theirs =
        t.person(json!([{ "kind": "query", "path": "workspaces:get", "args": { "workspaceId": t.b.ws } }])).await;
    let theirs = topics(&theirs["results"][0], &format!("w{}", t.b.ws));
    assert!(!theirs.is_empty());
    let me = t.w.first(Table::Users, &[]).unwrap()["_id"].as_str().unwrap().to_owned();

    let mut ws = Socket::open(t.port, "1.0.0").await;
    let mut r = 0;
    for topic in &mine {
        r += 1;
        assert!(ws.join(topic, &pass, r).await, "{topic}");
    }
    for topic in theirs.iter().chain([&format!("atlas-u{me}-0123456789abcdefghijkl")]) {
        r += 1;
        assert!(!ws.join(topic, &pass, r).await, "{topic}");
    }
    // A heartbeat is answered in the same frames.
    ws.send(json!({ "topic": "phoenix", "event": "heartbeat", "payload": {}, "ref": "hb" })).await;
    let beat = ws.next(Duration::from_secs(5)).await.unwrap();
    assert_eq!(
        (beat["topic"].clone(), beat["ref"].clone(), beat["payload"]["status"].clone()),
        (json!("phoenix"), json!("hb"), json!("ok"))
    );

    // A message in B, then one in A: only A's is heard, as atlas-live.mjs reads a change notice.
    let send = |channel: String, text: &str| json!([{ "kind": "mutation", "path": "messages:send", "args": { "channelId": channel, "body": text } }]);
    for (s, text) in [(&t.b, "in Beta"), (&t.a, "in Alpha")] {
        let sent = t.person(send(t.w.channel(s, None), text)).await;
        assert_eq!(sent["results"][0]["status"], "success", "{sent}");
    }
    let heard = ws.next(Duration::from_secs(5)).await.expect("a change notice");
    assert_eq!(
        (heard["event"].clone(), heard["payload"]["event"].clone()),
        (json!("broadcast"), json!("changed")),
        "{heard}"
    );
    let topic = heard["topic"].as_str().unwrap().strip_prefix("realtime:").unwrap();
    assert!(mine.iter().any(|t| t == topic), "{heard}");
    assert!(heard["payload"]["payload"]["tables"].as_array().unwrap().contains(&json!("messages")), "{heard}");
    while let Some(more) = ws.next(Duration::from_millis(500)).await {
        let topic = more["topic"].as_str().unwrap().strip_prefix("realtime:").unwrap();
        assert!(mine.iter().any(|t| t == topic), "{more}");
    }
}

#[tokio::test]
async fn the_ui_socket_still_speaks_arrays() {
    let t = two("socket-v2").await;
    let (_, pass) = t.pass(Some(&format!("Bearer {}", t.key_a))).await;
    let (_, body) = t.keyed(json!([feed(&t.key_a, AGENT_A)])).await;
    let topic = topics(&body["results"][0], &format!("w{}", t.a.ws)).remove(0);
    let mut ws = Socket::open(t.port, "2.0.0").await;
    let config = json!({ "config": { "private": true }, "access_token": pass });
    ws.send(json!(["1", "1", format!("realtime:{topic}"), "phx_join", config])).await;
    let reply = ws.next(Duration::from_secs(5)).await.unwrap();
    assert_eq!(reply[3], "phx_reply", "{reply}");
    assert_eq!(reply[4]["status"], "ok", "{reply}");
    // An object frame means nothing on a 2.0.0 socket.
    ws.send(json!({ "topic": "phoenix", "event": "heartbeat", "payload": {}, "ref": "x" })).await;
    assert!(ws.next(Duration::from_millis(500)).await.is_none());
}

/// A window asks again only for what an answer does not have (hub/src/backend/client.ts), so an answer, a join and a
/// notice each say how far the count of changes was.
#[tokio::test]
async fn an_answer_a_join_and_a_notice_say_which_changes_they_have() {
    let t = two("counts").await;
    let (_, pass) = t.pass(Some(&format!("Bearer {}", t.key_a))).await;
    let asked = || async { t.keyed(json!([feed(&t.key_a, AGENT_A)])).await.1["results"][0].clone() };
    let post = || async {
        let args = json!({ "channelId": t.w.channel(&t.a, None), "body": "One more" });
        t.person(json!([{ "kind": "mutation", "path": "messages:send", "args": args }])).await["results"][0].clone()
    };
    let count = |at: &Value| at[1].as_u64().unwrap_or_else(|| panic!("no count in {at}"));

    let before = asked().await;
    let topic = topics(&before, &format!("w{}", t.a.ws)).remove(0);
    let sent = post().await;
    assert!(count(&sent["at"]) > count(&before["at"]));

    let mut ws = Socket::open(t.port, "2.0.0").await;
    let config = json!({ "config": { "private": true }, "access_token": pass });
    ws.send(json!(["1", "1", format!("realtime:{topic}"), "phx_join", config])).await;
    let joined = ws.next(Duration::from_secs(5)).await.unwrap()[4]["response"]["changed"].clone();
    assert!(count(&joined) > count(&before["at"]), "the first answer is from before the message");
    assert!(count(&joined) <= count(&asked().await["at"]), "an answer from after it has it");

    let sent = post().await;
    let told = ws.next(Duration::from_secs(5)).await.unwrap()[4]["at"].clone();
    assert!(count(&told) > count(&joined));
    assert!(count(&told) <= count(&sent["at"]), "what the writer reads next has its own change");
    assert_eq!(told[0], before["at"][0], "one run of the core");
}

#[tokio::test]
async fn a_lagged_socket_catches_up_with_public_dependencies_only() {
    let t = two("socket-catch-up").await;
    let (_, pass) = t.pass(Some(&format!("Bearer {}", t.key_a))).await;
    let topic = t.w.app.topics.topic(&format!("ws:{}", t.a.ws), &format!("w{}", t.a.ws));
    let mut ws = Socket::open(t.port, "1.0.0").await;
    assert!(ws.join(&topic, &pass.unwrap(), 1).await);
    // The test runs on one runtime thread, so the socket cannot consume any of this burst.
    for _ in 0..4097 {
        t.w.app.hub.send(crate::live::Notice {
            topic: "unjoined".into(),
            event: "changed".into(),
            payload: Value::Null,
            from: None,
            user: None,
        });
    }
    let frame = ws.next(Duration::from_secs(5)).await.unwrap();
    assert_eq!(frame["topic"], format!("realtime:{topic}"));
    let tables = frame["payload"]["payload"]["tables"].as_array().unwrap();
    assert!(tables.contains(&json!("runs")));
    assert!(tables.iter().all(|table| !table.as_str().unwrap().starts_with('_')));
    assert!(tables.windows(2).all(|pair| pair[0].as_str() < pair[1].as_str()));
}
