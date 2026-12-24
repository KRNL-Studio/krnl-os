#![cfg(unix)]
//! `krnld mcp` as Claude Code or Codex starts it for a run: the run's settings in its environment,
//! JSON-RPC on stdin and stdout, a line each.

use std::process::Stdio;
use std::sync::{Arc, Mutex};

use axum::http::HeaderMap;
use axum::routing::post;
use axum::{extract::State, Json, Router};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

type Seen = Arc<Mutex<Vec<(String, Value)>>>;

async fn agent_api(State(seen): State<Seen>, h: HeaderMap, Json(body): Json<Value>) -> Json<Value> {
    let auth = h.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or_default().to_owned();
    let text = body["args"]["text"].as_str().unwrap_or_default().to_owned();
    seen.lock().unwrap().push((auth, body));
    Json(json!({ "result": format!("posted {text}") }))
}

#[tokio::test]
async fn krnld_mcp_serves_a_runs_tools_over_stdio() {
    let seen = Seen::default();
    let app = Router::new().route("/api/agent", post(agent_api)).with_state(seen.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let mut child = Command::new(env!("CARGO_BIN_EXE_krnld"))
        .args(["mcp", "--keep-out", "/nonexistent-krnld-test"])
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("HOME", std::env::temp_dir())
        .env("ATLAS_URL", &url)
        .env("ATLAS_RUN_ID", "run1")
        .env("ATLAS_RUN_TOKEN", "run-token")
        .env("ATLAS_AGENT", "codex@ci")
        .env("ATLAS_RUN_LEVEL", "chat")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();

    // Two calls go in before the list is asked for: the list answers at once, the calls in order.
    let requests = [
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18" } }),
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "post", "arguments": { "text": "one" } } }),
        json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "post", "arguments": { "text": "two" } } }),
        json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/list" }),
    ];
    let mut input = String::from("not json\n");
    for r in &requests {
        input.push_str(&format!("{r}\n"));
    }
    stdin.write_all(input.as_bytes()).await.unwrap();
    // Closing stdin still lets the queued calls finish before krnld mcp exits.
    drop(stdin);

    let mut answers = Vec::new();
    while let Some(line) = lines.next_line().await.unwrap() {
        answers.push(serde_json::from_str::<Value>(&line).unwrap());
    }
    assert!(child.wait().await.unwrap().success());

    let ids: Vec<i64> = answers.iter().map(|a| a["id"].as_i64().unwrap()).collect();
    assert_eq!(ids.len(), 4, "{answers:?}");
    assert_eq!(ids[0], 1, "the initialize answer comes first");
    let calls: Vec<i64> = ids.iter().copied().filter(|id| [2, 3].contains(id)).collect();
    assert_eq!(calls, [2, 3]);
    let by_id = |id: i64| answers.iter().find(|a| a["id"] == id).unwrap();
    assert_eq!(by_id(1)["result"]["serverInfo"]["name"], "krnl-os");
    assert_eq!(by_id(2)["result"]["content"][0]["text"], "posted one");
    assert_eq!(by_id(3)["result"]["content"][0]["text"], "posted two");
    let names: Vec<&str> =
        by_id(4)["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert!(names.contains(&"post") && !names.contains(&"db_row_file"), "{names:?}");

    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 2);
    for (auth, body) in seen.iter() {
        assert_eq!(auth, "Bearer run-token");
        assert_eq!(body["agent"], "codex@ci");
        assert_eq!(body["lean"], true, "an AI reads the answer");
    }
}

#[tokio::test]
async fn krnld_mcp_refuses_to_start_outside_a_run() {
    let out = Command::new(env!("CARGO_BIN_EXE_krnld"))
        .arg("mcp")
        .env_clear()
        .env("HOME", std::env::temp_dir())
        .env("ATLAS_URL", "http://127.0.0.1:9")
        .env("ATLAS_KEY", "device-key")
        .stdin(Stdio::null())
        .output()
        .await
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("serves a run that krnld started"));
}
