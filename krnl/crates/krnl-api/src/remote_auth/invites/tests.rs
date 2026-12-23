//! Invites against a real token-mode core: built as `krnl-serve --auth-mode token` builds one, served on
//! loopback, and reached over HTTP as the desktop and `krnl-serve invite` reach it.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use krnl_store::Store;
use serde_json::{json, Value};

use super::*;
use crate::remote_auth::RemoteAuth;
use crate::{App, Identity};

const ALICE: &str = "alice-token-0123456789abcdef0123456789";
const BOB: &str = "bob-token-0123456789abcdef0123456789abcd";
const ADMIN: &str = "admin-only-token-0123456789abcdef012345";
const HOST: &str = "krnl.example.com";

fn tokens() -> String {
    json!([
        { "token": ALICE, "id": "alice", "name": "Alice", "email": "alice@example.com", "admin": true },
        { "token": BOB, "id": "bob", "name": "Bob", "email": "bob@example.com" },
    ])
    .to_string()
}

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn new_dir(name: &str) -> Dir {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("krnl-invites-{}-{name}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    Dir(dir)
}

/// A token core on the database in `dir`, served on loopback until `stop`.
struct Core {
    app: Arc<App>,
    port: u16,
    stop: tokio::sync::oneshot::Sender<()>,
    task: tokio::task::JoinHandle<()>,
}

impl Core {
    async fn start(dir: &Path, json: &str, admin: Option<&str>) -> Core {
        Core::start_with(dir, json, admin, false).await
    }

    /// `fenced`: the core starts behind the writer fence, as one that restarts fenced does.
    async fn start_with(dir: &Path, json: &str, admin: Option<&str>, fenced: bool) -> Core {
        let store = Store::open(&dir.join("krnl.db"), &[4u8; 32]).unwrap();
        let owner = Identity { token_identifier: "local|owner".into(), name: "Owner".into(), email: String::new() };
        let mut app = App::new(store, owner, None);
        if fenced {
            app.set_read_only(true).unwrap();
        }
        app.install_remote_auth(RemoteAuth::tokens(json, admin).unwrap());
        app.set_allowed_hosts(vec![HOST.to_owned()]);
        app.set_public_origin(url::Url::parse(&format!("https://{HOST}")).unwrap());
        let app = Arc::new(app);
        let listener = crate::bind(0).await.unwrap();
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let (port, task) = crate::serve_on_until(app.clone(), listener, async {
            stopped.await.ok();
        })
        .unwrap();
        Core { app, port, stop, task }
    }

    /// Stop serving and let go of the database, as a restart does.
    async fn stop(self) {
        let Core { app, stop, task, .. } = self;
        stop.send(()).ok();
        tokio::time::timeout(Duration::from_secs(10), task).await.unwrap().unwrap();
        app.begin_shutdown();
        let left = app.finish_shutdown(tokio::time::Instant::now() + Duration::from_secs(10)).await;
        assert!(left.is_empty(), "{left:?}");
        // The server returns once each connection's task has said it is done, and that task lets go of
        // its handle on the core only after. Wait for the last one to go, as krnl-serve does before it
        // opens the database again, or the restart finds it still open.
        let released = async {
            while Arc::strong_count(&app) > 1 {
                tokio::task::yield_now().await;
            }
        };
        tokio::time::timeout(Duration::from_secs(10), released).await.expect("the stopped core is still held");
        drop(app);
    }

    fn server(&self) -> url::Url {
        url::Url::parse(&format!("http://127.0.0.1:{}", self.port)).unwrap()
    }

    /// One request, as a client on the network makes it, naming the server's public host.
    async fn call(&self, method: &str, path: &str, bearer: Option<&str>, body: Option<Value>) -> (u16, Value) {
        let url = self.server().join(path).unwrap();
        let mut headers = vec![("host".to_owned(), HOST.to_owned())];
        if let Some(bearer) = bearer {
            headers.push(("authorization".to_owned(), format!("Bearer {bearer}")));
        }
        let body = match body {
            Some(body) => {
                headers.push(("content-type".to_owned(), "application/json".to_owned()));
                bytes::Bytes::from(body.to_string())
            }
            None => bytes::Bytes::new(),
        };
        let res = crate::storage_s3::exchange(&url, method, &headers, body).await.unwrap();
        let res = crate::storage_s3::read_whole(res, 1024 * 1024).await.unwrap();
        (res.status, serde_json::from_slice(&res.body).unwrap_or(Value::Null))
    }

    async fn rpc(&self, bearer: &str, kind: &str, path: &str) -> (u16, Value) {
        let body = json!({ "calls": [{ "kind": kind, "path": path, "args": {} }] });
        self.call("POST", "/api/rpc", Some(bearer), Some(body)).await
    }

    async fn redeem(&self, code: &str) -> (u16, Value) {
        self.call("POST", REDEEM, None, Some(json!({ "code": code, "device": "Ana's laptop\u{7}" }))).await
    }
}

fn local() -> Identity {
    Identity { token_identifier: "local|spare".into(), name: String::new(), email: String::new() }
}

/// The UI asks for the admin routes only where `/api/config` says the core has invites: a token core does,
/// signed in or not (agent_keys_tests.rs pins that a local core's answer has no such field).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_token_core_says_it_has_invites_in_its_public_config() {
    let dir = new_dir("config");
    let core = Core::start(&dir.0, &tokens(), Some(ADMIN)).await;
    let (status, body) = core.call("GET", "/api/config", None, None).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["invites"], true);
    // A server has no window: a browser signs in to connect dev mode.
    assert_eq!(body["devmodeHandoff"], "sign-in");
    core.stop().await;
}

/// The sign-in page names the workspace it opens. A server with several says none of their names to a stranger.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_names_its_workspace_at_the_door_only_while_it_has_one() {
    let dir = new_dir("door");
    let core = Core::start(&dir.0, &tokens(), Some(ADMIN)).await;
    let door = async || {
        let (_, body) = core.call("GET", "/api/config", None, None).await;
        (body["signIn"].clone(), body["workspace"].clone())
    };
    let create = async |name: &str| {
        // One at a time: the calls of one batch run side by side, and nobody can create one before they are known.
        for (path, args) in [("users:ensure", json!({})), ("workspaces:create", json!({ "name": name }))] {
            let call = json!({ "calls": [{ "kind": "mutation", "path": path, "args": args }] });
            let (status, body) = core.call("POST", "/api/rpc", Some(ALICE), Some(call)).await;
            assert_eq!((status, &body["results"][0]["status"]), (200, &json!("success")), "{path}: {body}");
        }
    };
    assert_eq!(door().await, (json!("token"), Value::Null));
    create("Studio").await;
    assert_eq!(door().await, (json!("token"), json!("Studio")));
    create("Second").await;
    assert_eq!(door().await, (json!("token"), Value::Null));
    core.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_invite_gives_one_device_a_token_of_its_own_that_can_be_revoked() {
    let dir = new_dir("flow");
    let core = Core::start(&dir.0, &tokens(), Some(ADMIN)).await;
    let made = json!({ "email": "carol@example.com", "name": "Carol" });

    // Only an admin makes invites: not Bob, not anyone without a token, not the launch token.
    let launch = core.app.token.clone();
    for bearer in [Some(BOB), None, Some(launch.as_str())] {
        let (status, _) = core.call("POST", ADMIN_INVITES, bearer, Some(made.clone())).await;
        assert_eq!(status, 401, "{bearer:?}");
        assert_eq!(core.call("GET", ADMIN_DEVICES, bearer, None).await.0, 401, "{bearer:?}");
    }

    // The admin token makes one, through the command line's own call: a code shown once, and its link.
    let host = Some(HOST);
    let (status, invite) =
        admin_call(&core.server(), host, ADMIN, "POST", ADMIN_INVITES, Some(made.clone())).await.unwrap();
    assert_eq!(status, 200, "{invite}");
    let code = invite["code"].as_str().unwrap().to_owned();
    assert!(code.starts_with(INVITE_PREFIX) && code.len() == INVITE_PREFIX.len() + 43, "{code}");
    assert_eq!(invite["link"], format!("https://{HOST}{PAGE}#{code}"));
    assert_eq!(invite["user"]["id"], "token|carol@example.com");
    assert_eq!((invite["user"]["name"].clone(), invite["user"]["admin"].clone()), (json!("Carol"), json!(false)));
    let lasts = (invite["expiresAt"].as_u64().unwrap() / 1000).saturating_sub(now());
    assert!((DEFAULT_TTL - 60..=DEFAULT_TTL).contains(&lasts), "{invite}");

    // Listed without its code; and the code is no bearer token.
    let (status, listed) = admin_call(&core.server(), host, ADMIN, "GET", ADMIN_INVITES, None).await.unwrap();
    assert_eq!(status, 200);
    assert_eq!(listed["invites"].as_array().unwrap().len(), 1);
    assert_eq!(listed["invites"][0]["id"], invite["id"]);
    assert!(!listed.to_string().contains(&code[INVITE_PREFIX.len()..]), "{listed}");
    assert_eq!(core.rpc(&code, "query", "users:me").await.0, 401);

    // A wrong code, or a code with a wrong prefix, is refused.
    let wrong = format!("{INVITE_PREFIX}{}", "A".repeat(43));
    assert_eq!(core.redeem(&wrong).await.1["error"], "invite_invalid");
    assert_eq!(core.redeem(&code.replace(INVITE_PREFIX, DEVICE_PREFIX)).await.0, 401);

    // The right one gives a device token once.
    let (status, redeemed) = core.redeem(&code).await;
    assert_eq!(status, 200, "{redeemed}");
    let token = redeemed["token"].as_str().unwrap().to_owned();
    assert!(token.starts_with(DEVICE_PREFIX) && token.len() == DEVICE_PREFIX.len() + 43, "{token}");
    assert_eq!(redeemed["user"]["id"], "token|carol@example.com");
    let (status, again) = core.redeem(&code).await;
    assert_eq!((status, again["error"].clone()), (401, json!("invite_invalid")), "{again}");
    let (_, listed) = admin_call(&core.server(), host, ADMIN, "GET", ADMIN_INVITES, None).await.unwrap();
    assert_eq!(listed["invites"], json!([]));

    // The device signs in as Carol, with an account the app makes, as on any first connect.
    let (status, ensured) = core.rpc(&token, "mutation", "users:ensure").await;
    assert_eq!((status, ensured["results"][0]["status"].clone()), (200, json!("success")), "{ensured}");
    let (_, me) = core.rpc(&token, "query", "users:me").await;
    assert_eq!(me["results"][0]["value"]["email"], "carol@example.com", "{me}");
    // It is not an admin, and it signs no browser in.
    assert_eq!(core.call("GET", ADMIN_DEVICES, Some(&token), None).await.0, 401);
    let (status, _) = core.call("POST", "/auth/session", None, Some(json!({ "token": token }))).await;
    assert_ne!(status, 200);

    // Listed for an admin, with no secret and a name with no control characters.
    let (status, devices) = core.call("GET", ADMIN_DEVICES, Some(ALICE), None).await;
    assert_eq!(status, 200, "{devices}");
    let device = &devices["devices"][0];
    assert_eq!(devices["devices"].as_array().unwrap().len(), 1);
    assert_eq!((device["device"].clone(), device["invite"].clone()), (json!("Ana's laptop"), invite["id"].clone()));
    assert_eq!(device["user"]["email"], "carol@example.com");
    assert!(device["lastUsedAt"].as_u64().is_some(), "{device}");
    assert!(!devices.to_string().contains(&token[DEVICE_PREFIX.len()..]), "{devices}");

    // Revoked, its next request is refused, and a second revoke finds nothing.
    let gone = format!("{ADMIN_DEVICES}/{}", device["id"].as_str().unwrap());
    assert_eq!(core.call("DELETE", &gone, Some(BOB), None).await.0, 401);
    assert_eq!(core.call("DELETE", &gone, Some(ALICE), None).await.0, 200);
    assert_eq!(core.rpc(&token, "query", "users:me").await.0, 401);
    assert_eq!(core.call("DELETE", &gone, Some(ALICE), None).await.0, 404);
    assert_eq!(core.call("GET", ADMIN_DEVICES, Some(ALICE), None).await.1["devices"], json!([]));
    core.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_device_token_is_kept_across_a_restart_as_its_hash_and_keeps_its_rights() {
    let dir = new_dir("restart");
    let core = Core::start(&dir.0, &tokens(), None).await;
    // Alice, an admin signed in with her static token, invites another device of her own.
    let (status, invite) = core.call("POST", ADMIN_INVITES, Some(ALICE), Some(json!({ "forSelf": true }))).await;
    assert_eq!(status, 200, "{invite}");
    assert_eq!((invite["user"]["id"].clone(), invite["user"]["admin"].clone()), (json!("token|alice"), json!(true)));
    // An invite for yourself names no one else; the admin token alone is no one to invite as.
    let (status, _) =
        core.call("POST", ADMIN_INVITES, Some(ALICE), Some(json!({ "forSelf": true, "email": "x@example.com" }))).await;
    assert_eq!(status, 400);
    let (status, redeemed) = core.redeem(invite["code"].as_str().unwrap()).await;
    assert_eq!(status, 200, "{redeemed}");
    let token = redeemed["token"].as_str().unwrap().to_owned();
    // Her device is her: an admin, the same account.
    assert_eq!(core.call("GET", ADMIN_DEVICES, Some(&token), None).await.0, 200);
    core.rpc(ALICE, "mutation", "users:ensure").await;
    let (_, me) = core.rpc(&token, "query", "users:me").await;
    assert_eq!(me["results"][0]["value"]["name"], "Alice");

    // The database holds the token's hash, never the token or the code.
    let held: Vec<String> = core
        .app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare("select hash || caller || device from deviceTokens")?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .unwrap();
    assert_eq!(held.len(), 1);
    assert!(held[0].contains(&hex::encode(sha256(&token))) && !held[0].contains(&token[DEVICE_PREFIX.len()..]));
    core.stop().await;

    // After a restart, with the admin token now set, the device still signs in as Alice, an admin.
    let core = Core::start(&dir.0, &tokens(), Some(ADMIN)).await;
    assert_eq!(core.app.remote_auth.invites.held(), 1);
    let (status, me) = core.rpc(&token, "query", "users:me").await;
    assert_eq!((status, me["results"][0]["value"]["name"].clone()), (200, json!("Alice")), "{me}");
    assert_eq!(core.call("GET", ADMIN_DEVICES, Some(&token), None).await.0, 200);
    core.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invites_run_out_can_be_withdrawn_and_attempts_are_limited() {
    let dir = new_dir("limits");
    // No static token at all: the admin token invites everyone.
    let core = Core::start(&dir.0, "[]", Some(ADMIN)).await;
    let admin = Some(ADMIN);
    for bad in [
        json!({ "email": "dan@example.com", "expiresInSecs": 60 }),
        json!({ "email": "dan@example.com", "expiresInSecs": 8 * 24 * 60 * 60 }),
        json!({ "name": "No id" }),
        json!({ "id": "has space" }),
        json!({ "email": "dan@example.com", "role": "owner" }),
        json!({ "forSelf": true }),
    ] {
        let (status, why) = core.call("POST", ADMIN_INVITES, admin, Some(bad.clone())).await;
        assert_eq!(status, 400, "{bad}: {why}");
    }

    // One that has run out says so once, and is gone after.
    let (_, old) = core.call("POST", ADMIN_INVITES, admin, Some(json!({ "id": "dan", "admin": true }))).await;
    core.app
        .store
        .write(|w| Ok(w.conn().execute("update remoteInvites set expires = 1 where id = ?1", [old["id"].as_str()])?))
        .unwrap();
    let code = old["code"].as_str().unwrap();
    let ran_out = json!({ "ok": false, "error": "invite_expired", "errorMessage": "This invite has run out. Ask for a new one." });
    assert_eq!(core.redeem(code).await, (410, ran_out));
    assert_eq!(core.redeem(code).await.1["error"], "invite_invalid");

    // A withdrawn one is no longer good.
    let (_, made) = core.call("POST", ADMIN_INVITES, admin, Some(json!({ "id": "erin" }))).await;
    let withdraw = format!("{ADMIN_INVITES}/{}", made["id"].as_str().unwrap());
    assert_eq!(core.call("DELETE", &withdraw, admin, None).await.0, 200);
    assert_eq!(core.call("DELETE", &withdraw, admin, None).await.0, 404);
    assert_eq!(core.redeem(made["code"].as_str().unwrap()).await.1["error"], "invite_invalid");

    // Ten failed attempts a minute from one address, then each failure is told to wait.
    let (_, good) = core.call("POST", ADMIN_INVITES, admin, Some(json!({ "id": "fay" }))).await;
    let wrong = format!("{INVITE_PREFIX}{}", "B".repeat(43));
    let mut refused = 0;
    for _ in 0..REDEEM_FAILURES {
        if core.redeem(&wrong).await.0 == 429 {
            refused += 1;
        }
    }
    // Three failures above were counted already.
    assert_eq!(refused, 3);
    let (status, answer) = core.redeem(&wrong).await;
    assert_eq!((status, answer["error"].clone()), (429, json!("rate_limited")));
    // A good code is still used, from that same address: every client behind a proxy shares one, so
    // junk sent through it cannot keep a real invite out.
    let (status, answer) = core.redeem(good["code"].as_str().unwrap()).await;
    assert_eq!(status, 200, "{answer}");
    // And a success is not counted: more good codes go through while junk is still refused.
    for id in ["gil", "hana"] {
        let (_, made) = core.call("POST", ADMIN_INVITES, admin, Some(json!({ "id": id }))).await;
        assert_eq!(core.redeem(made["code"].as_str().unwrap()).await.0, 200, "{id}");
        assert_eq!(core.redeem(&wrong).await.0, 429);
    }
    core.stop().await;
}

#[tokio::test]
async fn a_fenced_core_makes_no_invite_and_redeems_none() {
    let dir = new_dir("fenced");
    let core = Core::start(&dir.0, &tokens(), Some(ADMIN)).await;
    let (_, invite) = core.call("POST", ADMIN_INVITES, Some(ADMIN), Some(json!({ "id": "gus" }))).await;
    core.app.set_read_only(true).unwrap();
    let (status, _) = core.call("POST", ADMIN_INVITES, Some(ADMIN), Some(json!({ "id": "hal" }))).await;
    assert_eq!(status, 503);
    assert_eq!(core.redeem(invite["code"].as_str().unwrap()).await.0, 503);
    // Still listed, and still good once the fence is down.
    assert_eq!(core.call("GET", ADMIN_INVITES, Some(ADMIN), None).await.1["invites"].as_array().unwrap().len(), 1);
    core.app.set_read_only(false).unwrap();
    assert_eq!(core.redeem(invite["code"].as_str().unwrap()).await.0, 200);
    core.stop().await;
}

#[tokio::test]
async fn a_core_that_starts_fenced_makes_invites_once_the_fence_is_down() {
    let dir = new_dir("start-fenced");
    // A database that has never held an invite, fenced before the core starts: it makes no table.
    let core = Core::start_with(&dir.0, &tokens(), Some(ADMIN), true).await;
    assert_eq!(core.call("GET", ADMIN_INVITES, Some(ADMIN), None).await.1["invites"], json!([]));
    assert_eq!(core.call("POST", ADMIN_INVITES, Some(ADMIN), Some(json!({ "id": "ivy" }))).await.0, 503);
    core.app.set_read_only(false).unwrap();
    let (status, invite) = core.call("POST", ADMIN_INVITES, Some(ADMIN), Some(json!({ "id": "ivy" }))).await;
    assert_eq!(status, 200, "{invite}");
    assert_eq!(core.redeem(invite["code"].as_str().unwrap()).await.0, 200);
    core.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_devices_rights_follow_the_tokens_file_as_it_is_now() {
    let dir = new_dir("rights");
    let core = Core::start(&dir.0, &tokens(), Some(ADMIN)).await;
    // Alice (an admin in the file) invites a device of her own. The admin token invites Bob, whom the
    // file names and does not make an admin: asking for admin does not make him one.
    let (_, mine) = core.call("POST", ADMIN_INVITES, Some(ALICE), Some(json!({ "forSelf": true }))).await;
    let (_, bobs) = core.call("POST", ADMIN_INVITES, Some(ADMIN), Some(json!({ "id": "bob", "admin": true }))).await;
    assert_eq!(bobs["user"]["admin"], false, "{bobs}");
    // Dan, whom the file does not name, is invited as an admin.
    let (_, dans) = core.call("POST", ADMIN_INVITES, Some(ADMIN), Some(json!({ "id": "dan", "admin": true }))).await;
    let mut device = Vec::new();
    for invite in [&mine, &bobs, &dans] {
        let (status, redeemed) = core.redeem(invite["code"].as_str().unwrap()).await;
        assert_eq!(status, 200, "{redeemed}");
        device.push(redeemed["token"].as_str().unwrap().to_owned());
    }
    let (alice_device, bob_device, dan_device) = (&device[0], &device[1], &device[2]);
    assert_eq!(core.call("GET", ADMIN_DEVICES, Some(alice_device), None).await.0, 200);
    assert_eq!(core.call("GET", ADMIN_DEVICES, Some(bob_device), None).await.0, 401);
    assert_eq!(core.call("GET", ADMIN_DEVICES, Some(dan_device), None).await.0, 200);
    core.stop().await;

    // The file changes: Alice is no longer an admin, and Bob is gone.
    let changed = json!([
        { "token": ALICE, "id": "alice", "name": "Alice", "email": "alice@example.com" },
    ])
    .to_string();
    let core = Core::start(&dir.0, &changed, Some(ADMIN)).await;
    // Alice's device still signs her in, but is no longer an admin.
    assert_eq!(core.rpc(alice_device, "query", "users:me").await.0, 200);
    assert_eq!(core.call("GET", ADMIN_DEVICES, Some(alice_device), None).await.0, 401);
    // Bob's device signs no one in.
    assert_eq!(core.rpc(bob_device, "query", "users:me").await.0, 401);
    // Dan, only ever invited, keeps what the invite gave.
    let (status, devices) = core.call("GET", ADMIN_DEVICES, Some(dan_device), None).await;
    assert_eq!(status, 200);
    let by_person =
        |id: &str| devices["devices"].as_array().unwrap().iter().find(|d| d["user"]["id"] == id).cloned().unwrap();
    let alice = by_person("token|alice");
    assert_eq!((alice["user"]["admin"].clone(), alice["signsIn"].clone()), (json!(false), json!(true)));
    let bob = by_person("token|bob");
    assert_eq!((bob["user"]["admin"].clone(), bob["signsIn"].clone()), (json!(false), json!(false)));
    core.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn revoking_a_device_withdraws_the_invites_it_made() {
    let dir = new_dir("revoke-invites");
    let core = Core::start(&dir.0, &tokens(), Some(ADMIN)).await;
    let (_, mine) = core.call("POST", ADMIN_INVITES, Some(ALICE), Some(json!({ "forSelf": true }))).await;
    let (_, redeemed) = core.redeem(mine["code"].as_str().unwrap()).await;
    let laptop = redeemed["token"].as_str().unwrap().to_owned();
    let laptop_id = redeemed["deviceId"].as_str().unwrap().to_owned();

    // The laptop, an admin device, invites two people; Alice's own token invites a third.
    let (_, one) = core.call("POST", ADMIN_INVITES, Some(&laptop), Some(json!({ "id": "jo" }))).await;
    let (_, two) = core.call("POST", ADMIN_INVITES, Some(&laptop), Some(json!({ "id": "kit", "admin": true }))).await;
    let (_, kept) = core.call("POST", ADMIN_INVITES, Some(ALICE), Some(json!({ "id": "lee" }))).await;
    let (_, listed) = core.call("GET", ADMIN_INVITES, Some(ADMIN), None).await;
    let made_from = |invite: &Value| {
        let found = listed["invites"].as_array().unwrap().iter().find(|i| i["id"] == invite["id"]).cloned();
        found.unwrap()["madeByDevice"].clone()
    };
    assert_eq!((made_from(&one), made_from(&kept)), (json!(laptop_id), Value::Null), "{listed}");

    // The laptop is lost: revoking it withdraws what it made, and nothing else.
    let (status, answer) = core.call("DELETE", &format!("{ADMIN_DEVICES}/{laptop_id}"), Some(ALICE), None).await;
    assert_eq!((status, answer["withdrawn"].clone()), (200, json!(2)), "{answer}");
    for gone in [&one, &two] {
        assert_eq!(core.redeem(gone["code"].as_str().unwrap()).await.1["error"], "invite_invalid");
    }
    assert_eq!(core.redeem(kept["code"].as_str().unwrap()).await.0, 200);
    core.stop().await;
}

#[tokio::test]
async fn the_invite_page_says_what_to_do_and_holds_no_script() {
    let dir = new_dir("page");
    let core = Core::start(&dir.0, &tokens(), None).await;
    let url = core.server().join(PAGE).unwrap();
    let headers = vec![("host".to_owned(), HOST.to_owned())];
    let res = crate::storage_s3::exchange(&url, "GET", &headers, bytes::Bytes::new()).await.unwrap();
    let res = crate::storage_s3::read_whole(res, 1024 * 1024).await.unwrap();
    let page = String::from_utf8(res.body).unwrap();
    assert_eq!(res.status, 200);
    assert!(page.contains("Add a remote home") && !page.contains("<script"), "{page}");
    core.stop().await;
}

#[test]
fn a_limit_counts_within_a_sliding_window_and_per_key() {
    let limit = Limiter::default();
    for _ in 0..3 {
        assert!(limit.take("a", 3));
    }
    assert!(!limit.take("a", 3));
    assert!(limit.take("b", 3));
    // A window that has passed is forgotten: pinned here by putting the earlier ones out of it.
    {
        let mut seen = limit.seen.lock().unwrap();
        for at in seen.get_mut("a").unwrap() {
            *at -= WINDOW;
        }
    }
    assert!(limit.take("a", 3));
}

#[tokio::test]
async fn other_modes_have_no_invites() {
    let dir = new_dir("local");
    let store = Store::open(&dir.0.join("krnl.db"), &[4u8; 32]).unwrap();
    let app = Arc::new(App::new(store, local(), None));
    let port = app.token.clone();
    let req = axum::http::Request::builder()
        .method("POST")
        .uri(REDEEM)
        .header("host", "127.0.0.1:0")
        .header("authorization", format!("Bearer {port}"))
        .body(axum::body::Body::from("{}"))
        .unwrap();
    let res = tower::ServiceExt::oneshot(crate::router(app.clone()), req).await.unwrap();
    assert_ne!(res.status(), 200);
    assert!(app.remote_auth.invites.verify(&format!("{DEVICE_PREFIX}{}", "C".repeat(43))).is_none());
}
