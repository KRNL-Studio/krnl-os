//! Moving a workspace between two real krnl-serve processes, as the desktop app's "Move to…" does
//! (krnl-api moves.rs): this laptop's core (local mode, its launch token) and a server (token mode, a
//! device invited as its admin). The full move and the move back, a failure injected at each step, a
//! cancel, the limits, and the copy left behind refusing writes, across a restart too.
//!
//! Every check waits on a condition (a process's first line, an answer), never on the clock.

use std::io::{BufRead as _, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use krnl_api::moves::client::{finish, Endpoint, Mover, Options, Standing, Step};
use krnl_store::test_support::{test_dir, TempDir};
use serde_json::{json, Value};

const ADMIN_TOKEN: &str = "admin-token-for-the-move-tests-0123456789";
const LAPTOP_TOKEN: &str = "laptop-launch-token-0123456789abcdef";

fn random_hex() -> String {
    use rand::RngCore as _;
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

/// One krnl-serve process, stopped when dropped.
struct Core {
    child: Child,
    url: url::Url,
    db: PathBuf,
    key: String,
    args: Vec<String>,
    envs: Vec<(String, String)>,
    log: PathBuf,
}

impl Drop for Core {
    fn drop(&mut self) {
        self.child.kill().ok();
        self.child.wait().ok();
        // A failed test shows what each core said.
        if std::thread::panicking() {
            let log = std::fs::read_to_string(&self.log).unwrap_or_default();
            let tail: Vec<&str> = log.lines().rev().take(40).collect();
            eprintln!("--- {} ---\n{}", self.log.display(), tail.into_iter().rev().collect::<Vec<_>>().join("\n"));
        }
    }
}

fn start(db: &Path, key: &str, args: &[String], envs: &[(String, String)], log: &Path) -> (Child, url::Url) {
    let log_file = std::fs::OpenOptions::new().create(true).append(true).open(log).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_krnl-serve"))
        .arg("--db")
        .arg(db)
        .arg("--key-hex")
        .arg(key)
        .args(args)
        .envs(envs.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .env("KRNL_SHUTDOWN_GRACE_SECS", "5")
        .env_remove("KRNL_ADMIN_TOKEN")
        .env_remove("KRNL_MAX_IMPORT_BYTES")
        .envs(envs.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .stdout(Stdio::piped())
        .stderr(log_file)
        .spawn()
        .expect("krnl-serve starts");
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let said: Value = serde_json::from_str(&line).unwrap_or_else(|_| {
        panic!("krnl-serve did not start: {line:?}\n{}", std::fs::read_to_string(log).unwrap_or_default())
    });
    (child, said["url"].as_str().unwrap().parse().unwrap())
}

impl Core {
    fn launch(dir: &Path, name: &str, args: Vec<String>, envs: Vec<(String, String)>) -> Core {
        let db = dir.join(name).join("krnl.db");
        std::fs::create_dir_all(db.parent().unwrap()).unwrap();
        let key = random_hex();
        let log = dir.join(format!("{name}.log"));
        let (child, url) = start(&db, &key, &args, &envs, &log);
        Core { child, url, db, key, args, envs, log }
    }

    /// This laptop's own core: local mode, a fixed launch token.
    fn laptop(dir: &Path) -> Core {
        let args = ["--port", "0", "--token", LAPTOP_TOKEN, "--name", "Rohit", "--email", "rohit@example.com"];
        Core::launch(dir, "laptop", args.iter().map(|s| s.to_string()).collect(), Vec::new())
    }

    /// A fresh server: token mode, nothing but its admin token.
    fn server(dir: &Path, extra: &[(&str, &str)]) -> Core {
        let args = ["--auth-mode", "token", "--listen", "127.0.0.1:0", "--init"];
        let mut envs = vec![("KRNL_ADMIN_TOKEN".to_owned(), ADMIN_TOKEN.to_owned())];
        envs.extend(extra.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        Core::launch(dir, "server", args.iter().map(|s| s.to_string()).collect(), envs)
    }

    /// Stop it hard and start it again on the same database.
    fn restart(&mut self) {
        self.child.kill().unwrap();
        self.child.wait().unwrap();
        let args: Vec<String> = self.args.iter().filter(|a| *a != "--init").cloned().collect();
        let (child, url) = start(&self.db, &self.key, &args, &self.envs, &self.log);
        self.child = child;
        self.url = url;
    }

    fn endpoint(&self, bearer: &str, name: &str) -> Endpoint {
        Endpoint { url: self.url.clone(), bearer: bearer.into(), name: name.into() }
    }
}

/// One plain HTTP request; the status and the JSON answer.
async fn http(url: &url::Url, method: &str, path: &str, bearer: Option<&str>, body: Option<Value>) -> (u16, Value) {
    use http_body_util::BodyExt as _;
    let stream = tokio::net::TcpStream::connect((url.host_str().unwrap(), url.port().unwrap())).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream)).await.unwrap();
    tokio::spawn(conn);
    let mut req = hyper::Request::builder()
        .method(method)
        .uri(path)
        .header("host", format!("{}:{}", url.host_str().unwrap(), url.port().unwrap()));
    if let Some(bearer) = bearer {
        req = req.header("authorization", format!("Bearer {bearer}"));
    }
    let body = match body {
        Some(b) => {
            req = req.header("content-type", "application/json");
            bytes::Bytes::from(b.to_string())
        }
        None => bytes::Bytes::new(),
    };
    let res = sender.send_request(req.body(http_body_util::Full::new(body)).unwrap()).await.unwrap();
    let status = res.status().as_u16();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn rpc(url: &url::Url, bearer: &str, kind: &str, path: &str, args: Value) -> (u16, Value) {
    http(
        url,
        "POST",
        "/api/rpc",
        Some(bearer),
        Some(json!({ "calls": [{ "kind": kind, "path": path, "args": args }] })),
    )
    .await
}

/// A call that must succeed: its value.
async fn ok(url: &url::Url, bearer: &str, kind: &str, path: &str, args: Value) -> Value {
    let (status, said) = rpc(url, bearer, kind, path, args).await;
    assert_eq!(status, 200, "{path}: {said}");
    assert_eq!(said["results"][0]["status"], "success", "{path}: {said}");
    said["results"][0]["value"].clone()
}

/// Rohit's workspace on the laptop, with a page in it. Its id.
async fn seed(laptop: &Core) -> String {
    ok(&laptop.url, LAPTOP_TOKEN, "mutation", "users:ensure", json!({})).await;
    let ws = ok(&laptop.url, LAPTOP_TOKEN, "mutation", "workspaces:create", json!({ "name": "Atlas" })).await;
    let ws = ws.as_str().or(ws["workspaceId"].as_str()).or(ws["_id"].as_str()).expect("a workspace id").to_owned();
    for title in ["Plans", "Notes"] {
        ok(&laptop.url, LAPTOP_TOKEN, "mutation", "docs:create", json!({ "workspaceId": ws, "title": title })).await;
    }
    ws
}

/// Write one page to `ws` on `core`: true if it took it.
async fn writes(url: &url::Url, bearer: &str, ws: &str, title: &str) -> bool {
    let (status, said) =
        rpc(url, bearer, "mutation", "docs:create", json!({ "workspaceId": ws, "title": title })).await;
    status == 200 && said["results"][0]["status"] == "success"
}

/// The workspaces `bearer` sees on `url`, by name.
async fn workspace_names(url: &url::Url, bearer: &str) -> Vec<String> {
    let mine = ok(url, bearer, "query", "workspaces:mine", json!({})).await;
    let mut names: Vec<String> = mine
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["name"].as_str().or(w["workspace"]["name"].as_str()).unwrap_or_default().to_owned())
        .collect();
    names.sort();
    names
}

async fn state(url: &url::Url, bearer: &str) -> Value {
    let (status, said) = http(url, "GET", "/api/admin/move", Some(bearer), None).await;
    assert_eq!(status, 200, "{said}");
    said
}

async fn summary(url: &url::Url, bearer: &str) -> Value {
    let (status, said) = http(url, "GET", "/api/admin/move/summary", Some(bearer), None).await;
    assert_eq!(status, 200, "{said}");
    said["summary"].clone()
}

/// The rows a person made: workspaces, members, channels and pages. (Scheduled work, such as a page's
/// revisions, may add rows of its own at any time on a core that takes writes; the mover compares
/// everything while both are paused.)
async fn made(url: &url::Url, bearer: &str) -> Value {
    let tables = summary(url, bearer).await["tables"].clone();
    json!({ "workspaces": tables["workspaces"], "members": tables["members"], "channels": tables["channels"], "docs": tables["docs"] })
}

/// An invite for Rohit on the server, used: his device token there.
async fn invite(server: &Core, admin: bool) -> String {
    let (status, made) = http(
        &server.url,
        "POST",
        "/api/admin/invites",
        Some(ADMIN_TOKEN),
        Some(json!({ "id": "rohit", "name": "Rohit", "email": "rohit@example.com", "admin": admin })),
    )
    .await;
    assert_eq!(status, 200, "{made}");
    let (status, redeemed) = http(
        &server.url,
        "POST",
        "/api/invites/redeem",
        None,
        Some(json!({ "code": made["code"], "device": "Rohit's laptop" })),
    )
    .await;
    assert_eq!(status, 200, "{redeemed}");
    let token = redeemed["token"].as_str().unwrap().to_owned();
    // As the desktop does when it opens the home: the account comes first.
    ok(&server.url, &token, "mutation", "users:ensure", json!({})).await;
    token
}

struct Pair {
    laptop: Core,
    server: Core,
    device: String,
    ws: String,
    // Last: the cores' logs outlive them.
    _dir: TempDir,
}

async fn pair(name: &str, server_env: &[(&str, &str)]) -> Pair {
    let dir = test_dir(&format!("krnl-move-{name}-"));
    let laptop = Core::laptop(dir.path());
    let server = Core::server(dir.path(), server_env);
    let ws = seed(&laptop).await;
    let device = invite(&server, true).await;
    Pair { laptop, server, device, ws, _dir: dir }
}

impl Pair {
    fn laptop_end(&self) -> Endpoint {
        self.laptop.endpoint(LAPTOP_TOKEN, "this Mac")
    }
    fn server_end(&self) -> Endpoint {
        self.server.endpoint(&self.device, "the VPS")
    }
    async fn move_away(&self, options: Options) -> krnl_api::moves::client::Progress {
        Mover::new().run(&self.laptop_end(), &self.server_end(), options).await
    }
}

fn quick() -> Options {
    Options { install_wait: Duration::from_secs(60), ..Options::default() }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_workspace_moves_to_a_server_and_back_and_the_copy_left_behind_refuses_writes() {
    let mut p = pair("full", &[]).await;
    let before = made(&p.laptop.url, LAPTOP_TOKEN).await;
    assert_eq!(state(&p.server.url, &p.device).await["canReceive"], true);

    let done = p.move_away(quick()).await;
    assert_eq!(done.standing, Standing::Done, "{done:?}");
    assert_eq!(done.step, Step::Done);

    // The server holds the same rows, and Rohit, on the device he was invited with, owns them there.
    assert_eq!(made(&p.server.url, &p.device).await, before);
    assert_eq!(workspace_names(&p.server.url, &p.device).await, ["Atlas"]);
    assert!(writes(&p.server.url, &p.device, &p.ws, "Written on the server").await);
    // The server kept its own devices: the admin token and Rohit's device token both still work.
    let (status, _) = http(&p.server.url, "GET", "/api/admin/devices", Some(ADMIN_TOKEN), None).await;
    assert_eq!(status, 200);

    // The laptop's copy is marked as moved, read-only, and stays so.
    let left = state(&p.laptop.url, LAPTOP_TOKEN).await;
    assert_eq!(left["readOnly"], true);
    assert_eq!(left["movedTo"]["name"], "the VPS");
    assert_eq!(left["movedTo"]["url"], p.server.url.origin().ascii_serialization());
    assert!(!writes(&p.laptop.url, LAPTOP_TOKEN, &p.ws, "Written on the laptop").await);
    // The refusal says where the workspace went, not to try again in a moment.
    let (status, said) =
        rpc(&p.laptop.url, LAPTOP_TOKEN, "mutation", "docs:create", json!({ "workspaceId": p.ws })).await;
    assert_eq!(status, 503, "{said}");
    assert_eq!(said["movedTo"]["name"], "the VPS", "{said}");
    assert!(said["errorMessage"].as_str().unwrap().contains("moved to the VPS"), "{said}");
    let (status, said) =
        http(&p.laptop.url, "POST", "/api/admin/fence", Some(LAPTOP_TOKEN), Some(json!({ "readOnly": false }))).await;
    assert_eq!((status, said["error"].as_str()), (409, Some("moved")), "{said}");
    // Its reads still work, so the person can see what was there.
    assert_eq!(workspace_names(&p.laptop.url, LAPTOP_TOKEN).await, ["Atlas"]);
    let (_, health) = http(&p.laptop.url, "GET", "/healthz", None, None).await;
    assert_eq!((health["readOnly"].as_bool(), health["moved"].as_bool()), (Some(true), Some(true)));
    // Across a restart too, even with its fence file gone.
    std::fs::remove_file(krnl_api::hosted::fence_path(&p.laptop.db)).ok();
    p.laptop.restart();
    assert_eq!(state(&p.laptop.url, LAPTOP_TOKEN).await["readOnly"], true);
    assert!(!writes(&p.laptop.url, LAPTOP_TOKEN, &p.ws, "Written after a restart").await);
    // A moved copy is no source for another move.
    let again = Mover::new().run(&p.laptop_end(), &p.server_end(), quick()).await;
    assert_eq!(again.standing, Standing::Failed);
    assert!(writes(&p.server.url, &p.device, &p.ws, "Still the server's").await);

    // And back to the laptop, with what was written on the server.
    let on_server = made(&p.server.url, &p.device).await;
    let back = Mover::new().run(&p.server_end(), &p.laptop_end(), quick()).await;
    assert_eq!(back.standing, Standing::Done, "{back:?}");
    assert_eq!(made(&p.laptop.url, LAPTOP_TOKEN).await, on_server);
    // The server's copy, paused since, is the one the laptop holds now, row for row.
    let (laptop_rows, server_rows) =
        (summary(&p.laptop.url, LAPTOP_TOKEN).await, summary(&p.server.url, &p.device).await);
    assert_eq!(laptop_rows["tables"]["docs"], server_rows["tables"]["docs"]);
    assert!(writes(&p.laptop.url, LAPTOP_TOKEN, &p.ws, "Home again").await);
    let server_left = state(&p.server.url, &p.device).await;
    assert_eq!(
        (server_left["readOnly"].as_bool(), server_left["movedTo"]["name"].as_str()),
        (Some(true), Some("this Mac"))
    );
    assert!(!writes(&p.server.url, &p.device, &p.ws, "Written on the old server copy").await);
    // The databases each replaced are kept beside them.
    for core in [&p.laptop, &p.server] {
        let dir = core.db.parent().unwrap();
        let kept = std::fs::read_dir(dir)
            .unwrap()
            .filter_map(Result::ok)
            .any(|e| e.file_name().to_string_lossy().contains(".replaced-"));
        assert!(kept, "no replaced copy kept in {}", dir.display());
    }
}

/// A move stopped at `step` leaves the laptop taking writes, its rows as they were, and never two
/// writers: the server is either untouched or holds a read-only copy marked as the laptop's.
async fn fails_safely(p: &Pair, step: Step, n: usize) {
    let before = made(&p.laptop.url, LAPTOP_TOKEN).await;
    let target_before = state(&p.server.url, &p.device).await;
    let stopped = p.move_away(Options { fail_at: Some(step), ..quick() }).await;
    assert_eq!(stopped.standing, Standing::Failed, "{step:?}: {stopped:?}");
    assert!(stopped.error.as_deref().is_some_and(|e| !e.contains("putting things back failed")), "{stopped:?}");
    // The laptop is as it was, and takes writes again.
    let laptop = state(&p.laptop.url, LAPTOP_TOKEN).await;
    assert_eq!((laptop["readOnly"].as_bool(), laptop["movedTo"].is_null()), (Some(false), true), "{step:?}");
    assert_eq!(made(&p.laptop.url, LAPTOP_TOKEN).await, before, "{step:?}");
    assert!(writes(&p.laptop.url, LAPTOP_TOKEN, &p.ws, &format!("After a failed move {n}")).await, "{step:?}");
    // The server never takes writes to the workspace.
    let server = state(&p.server.url, &p.device).await;
    if step <= Step::Transfer && target_before["readOnly"] == false {
        assert_eq!(server["readOnly"], false, "{step:?}: the server is as it was");
        assert_eq!(server["workspaces"].as_array().map(Vec::len), Some(0), "{step:?}");
    } else {
        assert_eq!(server["readOnly"], true, "{step:?}: {server}");
        assert_eq!(server["movedTo"]["name"], "this Mac", "{step:?}: {server}");
        assert!(!writes(&p.server.url, &p.device, &p.ws, "On a copy given up on").await, "{step:?}");
    }
    assert_eq!(server["pending"], false, "{step:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failure_at_any_step_before_the_mark_puts_the_laptop_back() {
    let p = pair("fail", &[]).await;
    let steps = [
        Step::Check,
        Step::FenceSource,
        Step::FenceTarget,
        Step::Transfer,
        Step::Install,
        Step::Verify,
        Step::Mark,
        // The server now holds a copy given up on: it is fenced already, and a move may replace it.
        Step::Transfer,
        Step::FenceTarget,
    ];
    for (n, step) in steps.into_iter().enumerate() {
        fails_safely(&p, step, n).await;
    }
    // After all that, the move still goes through, with every page written meanwhile.
    let before = made(&p.laptop.url, LAPTOP_TOKEN).await;
    let done = p.move_away(quick()).await;
    assert_eq!(done.standing, Standing::Done, "{done:?}");
    assert_eq!(made(&p.server.url, &p.device).await, before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failure_after_the_mark_leaves_both_read_only_until_the_move_is_finished() {
    let p = pair("unfinished", &[]).await;
    let stopped = p.move_away(Options { fail_at: Some(Step::Open), ..quick() }).await;
    assert_eq!(stopped.standing, Standing::Unfinished, "{stopped:?}");
    // Nobody writes anywhere: the laptop has moved, the server is not open yet.
    assert!(!writes(&p.laptop.url, LAPTOP_TOKEN, &p.ws, "laptop").await);
    assert!(!writes(&p.server.url, &p.device, &p.ws, "server").await);
    assert_eq!(state(&p.laptop.url, LAPTOP_TOKEN).await["movedTo"]["name"], "the VPS");
    finish(&p.server_end()).await.unwrap();
    assert!(writes(&p.server.url, &p.device, &p.ws, "server").await);
    assert!(!writes(&p.laptop.url, LAPTOP_TOKEN, &p.ws, "laptop").await);
}

/// Cancel a move once it has reached `step`: how it ended.
async fn cancel_at(p: &Pair, step: Step) -> krnl_api::moves::client::Progress {
    let mover = Arc::new(Mover::new());
    let (laptop, server) = (p.laptop_end(), p.server_end());
    let running = {
        let mover = mover.clone();
        tokio::spawn(async move { mover.run(&laptop, &server, Options { pause_at: Some(step), ..quick() }).await })
    };
    // Wait for the move to reach the step, then cancel it there.
    let reached = async {
        while mover.progress().step != step {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(60), reached).await.expect("the move reaches the step");
    assert!(mover.progress().cancellable);
    assert!(mover.cancel());
    let ended = running.await.unwrap();
    assert!(!mover.cancel(), "a move that ended cannot be cancelled");
    ended
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cancelled_move_puts_the_laptop_back() {
    let p = pair("cancel", &[]).await;
    // Cancelled before it starts: nothing is touched.
    let mover = Mover::new();
    assert!(mover.cancel());
    assert_eq!(mover.run(&p.laptop_end(), &p.server_end(), quick()).await.standing, Standing::Cancelled);
    assert!(writes(&p.laptop.url, LAPTOP_TOKEN, &p.ws, "still here").await);
    assert_eq!(state(&p.server.url, &p.device).await["readOnly"], false);

    // Cancelled with both paused, before the copy goes: both take writes as before.
    let ended = cancel_at(&p, Step::Transfer).await;
    assert_eq!(ended.standing, Standing::Cancelled, "{ended:?}");
    assert!(writes(&p.laptop.url, LAPTOP_TOKEN, &p.ws, "after a cancel").await);
    let server = state(&p.server.url, &p.device).await;
    assert_eq!((server["readOnly"].as_bool(), server["workspaces"].as_array().map(Vec::len)), (Some(false), Some(0)));

    // Cancelled while the server puts the copy in place: that copy stays read-only, marked as the laptop's.
    let ended = cancel_at(&p, Step::Install).await;
    assert_eq!(ended.standing, Standing::Cancelled, "{ended:?}");
    assert!(writes(&p.laptop.url, LAPTOP_TOKEN, &p.ws, "after another cancel").await);
    let server = state(&p.server.url, &p.device).await;
    assert_eq!((server["readOnly"].as_bool(), server["movedTo"]["name"].as_str()), (Some(true), Some("this Mac")));
    assert!(!writes(&p.server.url, &p.device, &p.ws, "on the copy given up on").await);

    // A finished move cannot be cancelled after the fact.
    let mover = Mover::new();
    assert_eq!(mover.run(&p.laptop_end(), &p.server_end(), quick()).await.standing, Standing::Done);
    assert!(!mover.cancel());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_takes_only_what_its_limit_and_its_admins_allow() {
    // Too large for the server: refused as it arrives, and the laptop takes writes again.
    let p = pair("limit", &[("KRNL_MAX_IMPORT_BYTES", "4096")]).await;
    let stopped = p.move_away(quick()).await;
    assert_eq!(stopped.standing, Standing::Failed);
    assert!(stopped.error.as_deref().unwrap().contains("413"), "{stopped:?}");
    assert!(writes(&p.laptop.url, LAPTOP_TOKEN, &p.ws, "kept").await);
    assert_eq!(state(&p.server.url, &p.device).await["readOnly"], false);

    // Someone invited without admin rights cannot move a workspace in.
    let member = invite(&p.server, false).await;
    let refused = Mover::new().run(&p.laptop_end(), &p.server.endpoint(&member, "the VPS"), quick()).await;
    assert_eq!(refused.standing, Standing::Failed);
    assert!(refused.error.as_deref().unwrap().contains("not an admin"), "{refused:?}");
    let (status, _) = http(&p.server.url, "GET", "/api/admin/move", Some(&member), None).await;
    assert_eq!(status, 401);
    // The admin token alone names no one to own the workspace.
    let anonymous = Mover::new().run(&p.laptop_end(), &p.server.endpoint(ADMIN_TOKEN, "the VPS"), quick()).await;
    assert_eq!(anonymous.standing, Standing::Failed);
    assert!(writes(&p.laptop.url, LAPTOP_TOKEN, &p.ws, "kept again").await);
    // Nor can anyone send a copy straight to the import route without the fence and a hash.
    let (status, said) = http(&p.server.url, "PUT", "/api/admin/move/import", Some(&p.device), None).await;
    assert!(matches!(status, 400 | 411), "{status} {said}");
    let (status, _) = http(&p.server.url, "PUT", "/api/admin/move/import", None, None).await;
    assert_eq!(status, 401);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_with_a_workspace_of_its_own_is_never_overwritten() {
    let p = pair("occupied", &[]).await;
    ok(&p.server.url, &p.device, "mutation", "workspaces:create", json!({ "name": "Server's own" })).await;
    let stopped = p.move_away(quick()).await;
    assert_eq!(stopped.standing, Standing::Failed);
    assert!(stopped.error.as_deref().unwrap().contains("already has a workspace"), "{stopped:?}");
    assert_eq!(workspace_names(&p.server.url, &p.device).await, ["Server's own"]);
    assert!(writes(&p.laptop.url, LAPTOP_TOKEN, &p.ws, "kept").await);
}
