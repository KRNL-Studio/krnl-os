use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;
use std::sync::{Arc, Mutex as StdMutex};

use axum::body::Bytes;
use axum::extract::{Path as UrlPath, State};
use axum::http::HeaderMap;
use axum::routing::{post, put};
use axum::{Json, Router};

use super::*;
use crate::runner::tools::shown_tools;

const TOKEN: &str = "run-token-0123456789abcdef";

fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
}

fn run_env(url: &str, level: &str) -> HashMap<String, String> {
    env(&[
        ("ATLAS_URL", url),
        ("ATLAS_RUN_ID", "run1"),
        ("ATLAS_RUN_TOKEN", TOKEN),
        ("ATLAS_KEY", "device-key-should-not-be-used"),
        ("ATLAS_AGENT", "claude-code@mac"),
        ("ATLAS_RUN_LEVEL", level),
    ])
}

/// A folder of the test's own, removed when it ends.
struct Temp(PathBuf);

impl Temp {
    fn new() -> Temp {
        let dir = std::env::temp_dir().join(format!("krnld-mcp-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        Temp(std::fs::canonicalize(dir).unwrap())
    }

    fn file(&self, name: &str, bytes: &[u8]) -> String {
        let p = self.0.join(name);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, bytes).unwrap();
        p.to_string_lossy().into_owned()
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// What a stand-in home saw: each agent API call with its bearer token, and the uploads.
#[derive(Default)]
struct Seen {
    calls: Vec<(String, Value)>,
    chunks: Vec<(String, Option<String>, Vec<u8>)>,
    started: Vec<Value>,
    board: Vec<(Option<String>, Vec<u8>)>,
}

type Shared = Arc<StdMutex<Seen>>;

fn bearer(h: &HeaderMap) -> String {
    h.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or_default().to_owned()
}

async fn agent_api(
    State(seen): State<Shared>,
    h: HeaderMap,
    Json(body): Json<Value>,
) -> (axum::http::StatusCode, Json<Value>) {
    seen.lock().unwrap().calls.push((bearer(&h), body.clone()));
    let result = match body["action"].as_str().unwrap_or_default() {
        "post" => json!("posted"),
        "issues" => json!({ "issues": [{ "key": "ATL-1" }] }),
        "board_upload_url" => json!({ "url": "/upload/board?sig=1" }),
        "db_row_files" if body["args"].get("files").is_some() => json!({ "ok": true, "files": body["args"]["files"] }),
        "db_row_files" => json!({ "pageId": "page1" }),
        "board_image" => json!({ "placed": body["args"]["storageId"] }),
        "projects" => {
            return (
                axum::http::StatusCode::FORBIDDEN,
                Json(json!({ "error": { "message": "This run may not list projects" } })),
            )
        }
        _ => json!(null),
    };
    (axum::http::StatusCode::OK, Json(json!({ "result": result })))
}

async fn start(State(seen): State<Shared>, h: HeaderMap, Json(body): Json<Value>) -> Json<Value> {
    assert_eq!(bearer(&h), format!("Bearer {TOKEN}"));
    seen.lock().unwrap().started.push(body);
    Json(json!({ "uploadId": "up/1", "uploadKey": "uk", "chunkBytes": 4 }))
}

async fn chunk(
    State(seen): State<Shared>,
    UrlPath((id, n)): UrlPath<(String, String)>,
    h: HeaderMap,
    body: Bytes,
) -> Json<Value> {
    let key = h.get("x-atlas-upload-key").and_then(|v| v.to_str().ok()).map(String::from);
    seen.lock().unwrap().chunks.push((format!("{id}/{n}"), key, body.to_vec()));
    Json(json!({}))
}

async fn finish(UrlPath(id): UrlPath<String>, h: HeaderMap) -> Json<Value> {
    assert_eq!(h.get("x-atlas-upload-key").unwrap(), "uk");
    Json(json!({ "storageId": format!("stored-{id}") }))
}

async fn board_upload(State(seen): State<Shared>, h: HeaderMap, body: Bytes) -> Json<Value> {
    let kind = h.get("content-type").and_then(|v| v.to_str().ok()).map(String::from);
    seen.lock().unwrap().board.push((kind, body.to_vec()));
    Json(json!({ "storageId": "board-image-1" }))
}

/// A stand-in home's routes, and what it saw.
fn home_routes() -> (Router, Shared) {
    let seen = Shared::default();
    let app = Router::new()
        .route("/api/agent", post(agent_api))
        .route("/api/attachments/start", post(start))
        .route("/api/attachments/{id}/chunk/{n}", put(chunk))
        .route("/api/attachments/{id}/finish", post(finish))
        .route("/upload/board", post(board_upload))
        .with_state(seen.clone());
    (app, seen)
}

/// A stand-in home on 127.0.0.1, and what it saw.
async fn home() -> (String, Shared) {
    let (app, seen) = home_routes();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, seen)
}

fn server(url: &str, level: &str, keep_out: Vec<PathBuf>) -> Server {
    Server::new(Settings::from_env(&run_env(url, level), keep_out).unwrap()).unwrap()
}

fn text(answer: &Value) -> &str {
    answer["result"]["content"][0]["text"].as_str().unwrap()
}

#[test]
fn it_serves_only_a_run_and_speaks_with_the_runs_own_token() {
    let e = Settings::from_env(&env(&[("ATLAS_URL", "http://127.0.0.1:1"), ("ATLAS_KEY", "k")]), vec![]).err().unwrap();
    assert!(e.to_string().contains("serves a run that krnld started"), "{e}");
    let e = Settings::from_env(&env(&[("ATLAS_RUN_ID", "r"), ("ATLAS_KEY", "k")]), vec![]).err().unwrap();
    assert!(e.to_string().contains("not configured"), "{e}");

    let s = Settings::from_env(&run_env("http://127.0.0.1:1//", "edit"), vec!["/x".into()]).unwrap();
    assert_eq!((s.url.as_str(), s.key.as_str(), s.agent.as_str()), ("http://127.0.0.1:1", TOKEN, "claude-code@mac"));
    assert_eq!(s.level, Level::Edit);
    assert!(s.keep_out.ends_with(&[PathBuf::from("/x")]) && s.keep_out[0].ends_with(".atlas"));
    // A home that gives runs no token: the runner hands the device key over instead.
    let mut no_token = run_env("http://127.0.0.1:1", "anything");
    no_token.remove("ATLAS_RUN_TOKEN");
    let s = Settings::from_env(&no_token, vec![]).unwrap();
    assert_eq!((s.key.as_str(), s.level), ("device-key-should-not-be-used", Level::Chat));
}

#[test]
fn a_run_lists_its_levels_tools() {
    let edit = server("http://127.0.0.1:1", "edit", vec![]);
    let names: Vec<String> = edit.listed().iter().map(|t| t["name"].as_str().unwrap().to_owned()).collect();
    assert_eq!(names, shown_tools(Level::Edit));
    let chat = server("http://127.0.0.1:1", "chat", vec![]);
    let chat_names: Vec<String> = chat.listed().iter().map(|t| t["name"].as_str().unwrap().to_owned()).collect();
    assert_eq!(chat_names, shown_tools(Level::Chat));
    assert!(!chat_names.iter().any(|n| n == "board_image" || n == "db_row_file"));
    for t in edit.listed() {
        assert_eq!(t.as_object().unwrap().keys().collect::<Vec<_>>(), ["description", "inputSchema", "name"]);
    }
    // A merged tool stands for its family, with only what the run may do. A chat run has no file of the device to add.
    assert!(names.iter().any(|n| n == "db_row") && !names.iter().any(|n| n == "db_row_move"));
    let ops = |s: &Server| {
        let row = s.listed().into_iter().find(|t| t["name"] == "db_row").unwrap();
        serde_json::from_value::<Vec<String>>(row["inputSchema"]["properties"]["op"]["enum"].clone()).unwrap()
    };
    assert!(ops(&edit).iter().any(|o| o == "attach_file"));
    let without: Vec<String> = ops(&edit).into_iter().filter(|o| o != "attach_file").collect();
    assert_eq!(ops(&chat), without);
}

#[test]
fn it_answers_the_protocol_as_the_kits_server_does() {
    let s = server("http://127.0.0.1:1", "chat", vec![]);
    let init = s.answer(
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-03-26" } }),
    );
    let init = init.unwrap().unwrap();
    assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(init["result"]["serverInfo"]["name"], "krnl-os");
    assert_eq!(init["result"]["instructions"], INSTRUCTIONS);
    let bare = s.answer(&json!({ "jsonrpc": "2.0", "id": 2, "method": "initialize" })).unwrap().unwrap();
    assert_eq!(bare["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(s.answer(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).unwrap(), None);
    assert_eq!(
        s.answer(&json!({ "jsonrpc": "2.0", "id": 3, "method": "ping" })).unwrap().unwrap()["result"],
        json!({})
    );
    let unknown = s.answer(&json!({ "jsonrpc": "2.0", "id": 4, "method": "resources/list" })).unwrap().unwrap();
    assert_eq!(unknown["error"], json!({ "code": -32601, "message": "Unknown method: resources/list" }));
    assert_eq!(s.answer(&json!({ "jsonrpc": "2.0", "method": "resources/list" })).unwrap(), None);
    let call = s.answer(&json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": { "name": "post" } }));
    assert_eq!(call.unwrap_err(), (json!(5), json!({ "name": "post" })));
}

#[tokio::test]
async fn a_call_goes_to_the_agent_api_as_the_run() {
    let (url, seen) = home().await;
    let s = server(&url, "chat", vec![]);
    let call = |name: &str, args: Value| json!({ "name": name, "arguments": args });

    let posted = s.tools_call(json!(1), &call("post", json!({ "text": "hi", "channel": "general" }))).await;
    assert_eq!(text(&posted), "posted");
    assert!(posted["result"].get("isError").is_none());
    // An old name still answers, and an agent given in the call is who it speaks as. The answer is not indented.
    let listed = s.tools_call(json!(2), &call("atlas_issues", json!({ "agent": " codex@mac ", "open": true }))).await;
    assert_eq!(text(&listed), r#"{"issues":[{"key":"ATL-1"}]}"#);

    let refused = s.tools_call(json!(3), &call("projects", json!({}))).await;
    assert_eq!(refused["result"]["isError"], true);
    assert_eq!(text(&refused), "Error: This run may not list projects");
    let bad = s.tools_call(json!(4), &call("issues", json!({ "folderz": 1 }))).await;
    assert_eq!(
        text(&bad),
        "Error: issues does not take \"folderz\". It takes: project, folder, status, assignee, label, open, cursor."
    );
    // A run never reads the owner's history, nor deletes for good, whatever it asks for.
    for name in ["search_history", "delete_forever", "board_image"] {
        let gone = s.tools_call(json!(5), &call(name, json!({}))).await;
        assert_eq!(text(&gone), format!("Error: Unknown tool: {name}"));
    }

    let args = json!({ "op": "attach_file", "database": "d", "row": "r", "property": "Files", "path": "/etc/hosts" });
    let gone = s.tools_call(json!(5), &call("db_row", args)).await;
    assert_eq!(text(&gone), "Error: Unknown tool: db_row_file");
    let bad = s.tools_call(json!(6), &call("db_row", json!({ "row": "r" }))).await;
    let ops = "write_page, move, copy, attach, comment, delete_comment";
    assert_eq!(text(&bad), format!("Error: db_row needs op, one of: {ops}."));
    // A merged tool's call reaches the home as the call it stands for.
    let args = json!({ "op": "move", "database": "d", "row": "r", "parent": null, "agent": "codex@mac" });
    s.tools_call(json!(7), &call("db_row", args)).await;

    let seen = seen.lock().unwrap();
    let calls: Vec<(&str, &Value)> = seen.calls.iter().map(|(b, c)| (b.as_str(), c)).collect();
    assert_eq!(calls.len(), 4, "the refusals made here never reach the home");
    let moved = json!({ "database": "d", "row": "r", "parent": null });
    assert_eq!(calls[3].1, &json!({ "agent": "codex@mac", "action": "db_row_move", "args": moved, "lean": true }));
    for (auth, _) in &calls {
        assert_eq!(*auth, format!("Bearer {TOKEN}"));
    }
    assert_eq!(
        calls[0].1,
        &json!({ "agent": "claude-code@mac", "action": "post", "args": { "text": "hi", "channel": "general" }, "lean": true })
    );
    assert_eq!(
        calls[1].1,
        &json!({ "agent": "codex@mac", "action": "issues", "args": { "open": true }, "lean": true })
    );
}

#[tokio::test]
async fn an_edit_run_uploads_a_file_to_a_row_in_chunks() {
    let (url, seen) = home().await;
    let t = Temp::new();
    let file = t.file("notes/report.md", b"0123456789");
    let s = server(&url, "edit", vec![]);
    let args = json!({ "op": "attach_file", "database": "db1", "row": "r1", "property": "Files", "path": file });
    let answer = s.tools_call(json!(1), &json!({ "name": "db_row", "arguments": args })).await;
    assert_eq!(serde_json::from_str::<Value>(text(&answer)).unwrap(), json!({ "ok": true, "files": ["stored-up/1"] }));

    let seen = seen.lock().unwrap();
    assert_eq!(
        seen.started,
        [json!({
            "docId": "page1",
            "name": "report.md",
            "contentType": "text/markdown",
            "size": 10,
            "sha256": hex::encode(Sha256::digest(b"0123456789")),
        })]
    );
    let chunks: Vec<(&str, Option<&str>, &[u8])> =
        seen.chunks.iter().map(|(n, k, b)| (n.as_str(), k.as_deref(), b.as_slice())).collect();
    assert_eq!(
        chunks,
        [
            ("up/1/0", Some("uk"), &b"0123"[..]),
            ("up/1/1", Some("uk"), &b"4567"[..]),
            ("up/1/2", Some("uk"), &b"89"[..])
        ]
    );
    let actions: Vec<&Value> = seen.calls.iter().map(|(_, c)| c).collect();
    assert_eq!(actions[0]["args"], json!({ "database": "db1", "row": "r1", "property": "Files" }));
    assert_eq!(
        actions[1]["args"],
        json!({ "database": "db1", "row": "r1", "property": "Files", "files": ["stored-up/1"] })
    );
}

#[tokio::test]
async fn an_edit_run_places_an_image_on_a_board() {
    let (url, seen) = home().await;
    let t = Temp::new();
    let image = t.file("shot.PNG", b"\x89PNG");
    let s = server(&url, "edit", vec![]);
    let place = json!({ "name": "board_image", "arguments": { "id": "b1", "x": 10, "path": image } });
    assert_eq!(
        serde_json::from_str::<Value>(text(&s.tools_call(json!(1), &place).await)).unwrap(),
        json!({ "placed": "board-image-1" })
    );
    let not_image = json!({ "name": "board_image", "arguments": { "id": "b1", "path": t.file("a.txt", b"x") } });
    assert_eq!(text(&s.tools_call(json!(2), &not_image).await), "Error: Use a .png, .jpg, .gif or .webp file");

    let seen = seen.lock().unwrap();
    assert_eq!(seen.board, [(Some("image/png".to_owned()), b"\x89PNG".to_vec())]);
    assert_eq!(seen.calls[0].1["args"], json!({ "id": "b1", "project": null }));
    assert_eq!(seen.calls[1].1["args"], json!({ "id": "b1", "x": 10, "storageId": "board-image-1" }));
}

#[tokio::test]
async fn nothing_is_uploaded_from_a_folder_that_holds_a_key_nor_a_link_or_a_pipe() {
    let (url, seen) = home().await;
    let t = Temp::new();
    let key = t.file("homes/127.0.0.1-4000.json", b"{\"key\":\"secret\"}");
    let s = server(&url, "edit", vec![t.0.join("homes")]);
    let upload =
        |path: &str| json!({ "name": "db_row_file", "arguments": { "database": "d", "row": "r", "path": path } });
    let refused = s.tools_call(json!(1), &upload(&key)).await;
    assert_eq!(refused["result"]["isError"], true);
    assert!(text(&refused).contains("holds this machine's KRNL OS key"), "{}", text(&refused));

    let link = t.0.join("link.md");
    std::os::unix::fs::symlink(&key, &link).unwrap();
    assert_eq!(
        text(&s.tools_call(json!(2), &upload(link.to_str().unwrap())).await),
        format!("Error: {} is a link. Name the file itself.", link.display())
    );
    let fifo = t.0.join("pipe");
    let c = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
    // SAFETY: mkfifo(3) on a path in the test's own folder.
    assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
    assert_eq!(
        text(&s.tools_call(json!(3), &upload(fifo.to_str().unwrap())).await),
        format!("Error: {} is not a file", fifo.display())
    );
    let empty = t.file("empty.txt", b"");
    assert_eq!(text(&s.tools_call(json!(4), &upload(&empty)).await), "Error: Choose a file with content");
    let missing = t.0.join("gone.txt");
    assert_eq!(
        text(&s.tools_call(json!(5), &upload(missing.to_str().unwrap())).await),
        format!("Error: Cannot read {} (ENOENT)", missing.display())
    );
    assert!(seen.lock().unwrap().calls.is_empty(), "nothing reached the home");

    // The kit's folder is always kept out, as atlas-mcp.mjs keeps it out.
    let home_dir = std::env::home_dir().unwrap();
    assert!(s.s.keep_out.iter().any(|k| k == &home_dir.join(".atlas")));
}

#[test]
fn a_file_larger_than_the_limit_is_refused_before_it_is_read() {
    let t = Temp::new();
    let file = t.file("big.bin", &[7u8; 11]);
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(read_local(&file, 11, "too big", &[]).unwrap(), [7u8; 11]);
    assert_eq!(read_local(&file, 10, "too big", &[]).unwrap_err().to_string(), "too big");
}

#[test]
fn links_from_the_home_resolve_against_its_address() {
    assert_eq!(server_url(Some(&json!("/u?x=1")), "http://h:1").unwrap().as_str(), "http://h:1/u?x=1");
    assert_eq!(
        server_url(Some(&json!("https://r2.example/p")), "http://h:1").unwrap().as_str(),
        "https://r2.example/p"
    );
    assert_eq!(server_url(None, "http://h:1").unwrap_err().to_string(), "The server answered no link");
    assert_eq!(encode_component("up/1 ä"), "up%2F1%20%C3%A4");
}

#[tokio::test]
async fn a_line_that_is_not_utf8_is_skipped_and_the_next_is_answered() {
    let s = server("http://127.0.0.1:1", "chat", vec![]);
    let input: &[u8] = b"\xff\xfe not text\n{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n";
    let (writer, mut reader) = tokio::io::duplex(64 * 1024);
    serve_on(s, input, writer).await.unwrap();
    let mut said = String::new();
    tokio::io::AsyncReadExt::read_to_string(&mut reader, &mut said).await.unwrap();
    let answer: Value = serde_json::from_str(said.trim()).unwrap();
    assert_eq!(answer["id"], 1);
    assert_eq!(answer["result"], json!({}));
}

#[tokio::test]
async fn a_run_on_the_apps_core_calls_it_only_through_its_socket() {
    // Whatever holds the core's port, and the core itself on its socket in a folder of this account's.
    let (port_holder, squatter) = home().await;
    // A short folder: a socket's whole path must fit in 104 bytes on macOS.
    let folder = std::env::temp_dir().join(format!("kmcp-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]));
    std::fs::create_dir(&folder).unwrap();
    let t = Temp(std::fs::canonicalize(&folder).unwrap());
    let folder = t.0.clone();
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
    let socket = folder.join("core.sock");
    let (app, core) = home_routes();
    let listener = tokio::net::UnixListener::bind(&socket).unwrap();
    std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let settings = Settings::from_env(&run_env(&port_holder, "chat"), vec![]).unwrap();
    let s = Server::new(settings.through(Some(socket.clone())).unwrap()).unwrap();
    let call = json!({ "name": "post", "arguments": { "text": "hi", "channel": "general" } });
    assert_eq!(text(&s.tools_call(json!(1), &call).await), "posted");
    assert_eq!(
        core.lock().unwrap().calls,
        [(
            format!("Bearer {TOKEN}"),
            json!({ "agent": "claude-code@mac", "action": "post", "args": { "text": "hi", "channel": "general" }, "lean": true })
        )]
    );
    assert!(squatter.lock().unwrap().calls.is_empty(), "the run's token went to whatever holds the port");

    // A socket another account could have swapped is not used, and nothing goes over TCP instead.
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o777)).unwrap();
    let refused = s.tools_call(json!(2), &call).await;
    assert_eq!(refused["result"]["isError"], true, "{refused}");
    assert!(text(&refused).contains("is not usable"), "{refused}");
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(core.lock().unwrap().calls.len(), 1);
    assert!(squatter.lock().unwrap().calls.is_empty());

    // Only this computer's own core over plain http has a socket.
    let remote = Settings::from_env(&run_env("https://os.krnl.studio", "chat"), vec![]).unwrap();
    assert!(remote.through(Some(socket)).is_err());
}
