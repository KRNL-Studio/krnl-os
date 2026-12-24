//! hub/server/mcp.test.ts, ported: 12 of its 14 cases. The other two test mcpConfig.ts (the
//! configured origin and the redirects a client may register), which come with the OAuth port.

use std::sync::Mutex;

use axum::body::to_bytes;
use base64::Engine;

use super::*;

const ORIGIN: &str = "https://atlas.test";

fn principal(scope: Scope) -> Principal {
    Principal::OAuth {
        grant_id: "test-grant".into(),
        member_id: "test-human".into(),
        workspace_id: "test-workspace".into(),
        scope,
        token_hash: "test-hash".into(),
        client_id: "test-client".into(),
        person: "Test".into(),
        permissions: Permissions::default(),
    }
}

fn tool(action: &str, read_only: bool) -> Tool {
    Tool {
        name: action.into(),
        aliases: vec![format!("atlas_{action}")],
        quiet: vec![],
        description: action.into(),
        input_schema: json!({ "type": "object" }),
        action: action.into(),
        read_only,
        property_order: vec![],
    }
}

fn fixture_tools() -> Vec<Tool> {
    vec![
        tool("doc_read", true),
        tool("doc_write", false),
        tool("history_search", true),
        tool("board_image", true),
        tool("summon", true),
        tool("issue_add", true),
    ]
}

type Called = (String, Map<String, Value>);

/// The test's backend: who every token is, what each call answers, and what was asked of it.
struct Fake {
    who: Option<Principal>,
    answer: Box<dyn Fn() -> Result<Value, CallError> + Send + Sync>,
    oauth: Box<dyn Fn(OAuthOperation) -> Value + Send + Sync>,
    authenticated: Mutex<Vec<String>>,
    called: Mutex<Vec<Called>>,
    oauths: Mutex<usize>,
}

impl Fake {
    fn new() -> Fake {
        Fake {
            who: Some(principal(Scope::Read)),
            answer: Box::new(|| Ok(json!({ "markdown": "Visible knowledge" }))),
            oauth: Box::new(|_| json!({})),
            authenticated: Mutex::default(),
            called: Mutex::default(),
            oauths: Mutex::default(),
        }
    }

    fn as_(who: Option<Principal>) -> Fake {
        Fake { who, ..Fake::new() }
    }

    fn calls(&self) -> Vec<Called> {
        self.called.lock().unwrap().clone()
    }
}

impl Backend for Fake {
    async fn authenticate(&self, token: &str, _: &HeaderMap) -> Option<Principal> {
        self.authenticated.lock().unwrap().push(token.into());
        self.who.clone()
    }

    async fn call(&self, _: &Principal, action: &str, args: Map<String, Value>) -> Result<Value, CallError> {
        self.called.lock().unwrap().push((action.into(), args));
        (self.answer)()
    }

    async fn oauth(&self, operation: OAuthOperation, _: Map<String, Value>) -> Result<Value, ()> {
        *self.oauths.lock().unwrap() += 1;
        Ok((self.oauth)(operation))
    }
}

struct Answer {
    status: u16,
    headers: HeaderMap,
    text: String,
}

impl Answer {
    fn json(&self) -> Value {
        serde_json::from_str(&self.text).unwrap()
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|v| v.to_str().ok())
    }
}

async fn send(req: Request<Body>, tools: &[Tool], agent_tools: Option<&[Tool]>, fake: &Fake) -> Answer {
    let deps = Deps { origin: ORIGIN, tools, agent_tools, backend: fake };
    let res = handle(req, &deps).await.expect("an MCP path");
    let status = res.status().as_u16();
    let headers = res.headers().clone();
    let text = String::from_utf8(to_bytes(res.into_body(), usize::MAX).await.unwrap().to_vec()).unwrap();
    Answer { status, headers, text }
}

async fn run(req: Request<Body>, fake: &Fake) -> Answer {
    send(req, &fixture_tools(), None, fake).await
}

fn post_raw(body: String, headers: &[(&str, &str)]) -> Request<Body> {
    let mut b = Request::builder()
        .method("POST")
        .uri("/api/mcp")
        .header("authorization", "Bearer local-test-token")
        .header("accept", "application/json, text/event-stream")
        .header("content-type", "application/json");
    for (k, v) in headers {
        b.headers_mut()
            .unwrap()
            .insert(HeaderName::from_bytes(k.as_bytes()).unwrap(), HeaderValue::from_str(v).unwrap());
    }
    b.body(Body::from(body)).unwrap()
}

fn post(body: Value, headers: &[(&str, &str)]) -> Request<Body> {
    post_raw(body.to_string(), headers)
}

fn legacy(method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params })
}

fn modern_at(method: &str, params: Value, version: &str) -> Request<Body> {
    let mut p = params.as_object().cloned().unwrap_or_default();
    p.insert(
        "_meta".into(),
        json!({ "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} }),
    );
    let name = p.get("name").and_then(Value::as_str).map(str::to_owned);
    let mut headers = vec![("mcp-protocol-version", version), ("mcp-method", method)];
    if let Some(n) = &name {
        headers.push(("mcp-name", n.as_str()));
    }
    post(legacy(method, Value::Object(p)), &headers)
}

fn modern(method: &str, params: Value) -> Request<Body> {
    modern_at(method, params, MCP_VERSION)
}

/// Claude Code keeps the first 2 KB of a server's instructions and of each tool's description, and drops the rest
/// without a word. A setting that asks adds a note, so every connection is tried with all of them on too.
#[tokio::test]
async fn an_app_that_keeps_2_kb_of_a_text_loses_none_of_ours() {
    use crate::groups::{Group, Setting};
    let asks = Group::ALL
        .into_iter()
        .fold(Permissions::default(), |set, group| Permissions::stored(Some(&set.with(group, Setting::Ask))));
    for permissions in [Permissions::default(), asks] {
        for scope in [Scope::Read, Scope::Write] {
            let read_only = scope == Scope::Read;
            let mut person = principal(scope);
            if let Principal::OAuth { permissions: set, .. } = &mut person {
                *set = permissions.clone();
            }
            let agent = Principal::Agent {
                token_hash: "key-hash".into(),
                agent: "codex@test".into(),
                grant_token_hash: None,
                read_only,
                permissions: permissions.clone(),
            };
            let everywhere = Principal::Everywhere {
                connection_id: "all".into(),
                scope,
                client_id: "test-client".into(),
                permissions: permissions.clone(),
            };
            for who in [person, agent, everywhere] {
                let kind = format!("{who:?}");
                let fake = Fake::as_(Some(who));
                let ask =
                    |method| send(modern(method, json!({})), crate::remote_tools(), Some(crate::agent_tools()), &fake);
                let discovered = ask("server/discover").await.json();
                let instructions = discovered["result"]["instructions"].as_str().unwrap();
                assert!(instructions.len() < 2048, "{kind}: instructions of {} bytes", instructions.len());
                for tool in ask("tools/list").await.json()["result"]["tools"].as_array().unwrap() {
                    let text = tool["description"].as_str().unwrap();
                    assert!(text.len() < 2048, "{kind}: {} says {} bytes", tool["name"], text.len());
                }
            }
        }
    }
}

// TS: hub/server/mcp.test.ts:72 (invalid field names inside tool arguments).
#[tokio::test]
async fn invalid_nested_argument_field_names_are_refused_before_the_tool() {
    let fake = Fake::new();
    for field in ["$reserved", "__proto__"] {
        let out = run(
            post(
                legacy("tools/call", json!({ "name": "doc_read", "arguments": { "nested": { (field): true } } })),
                &[],
            ),
            &fake,
        )
        .await;
        assert_eq!(out.json()["error"], json!({ "code": -32602, "message": INVALID_ARGUMENT_FIELD }));
    }
    assert!(fake.calls().is_empty());
}

#[tokio::test]
async fn a_lone_surrogate_is_an_mcp_json_parse_error() {
    let fake = Fake::new();
    let raw = r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"doc_read","arguments":{"\ud800":1}}}"#;
    let out = run(post_raw(raw.to_owned(), &[]), &fake).await;
    assert_eq!(out.json()["error"], json!({ "code": -32700, "message": "Invalid JSON" }));
    assert!(fake.calls().is_empty());
}

fn get(uri: &str) -> Request<Body> {
    Request::builder().uri(uri).body(Body::empty()).unwrap()
}

fn names(listed: &Value) -> Vec<String> {
    listed["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_owned()).collect()
}

#[tokio::test]
async fn discovery_uses_the_canonical_issuer_and_protected_resource_metadata() {
    let fake = Fake::new();
    let resource = run(get("/.well-known/oauth-protected-resource/api/mcp"), &fake).await.json();
    assert_eq!(resource["resource"], "https://atlas.test/api/mcp");
    assert_eq!(resource["authorization_servers"], json!(["https://atlas.test"]));
    let server = run(get("/.well-known/oauth-authorization-server"), &fake).await.json();
    assert_eq!(server["code_challenge_methods_supported"], json!(["S256"]));
    assert_eq!(server["token_endpoint_auth_methods_supported"], json!(["none"]));
    let denied = run(post(legacy("tools/list", json!({})), &[]), &Fake::as_(None)).await;
    assert_eq!(denied.status, 401);
    let challenge = denied.header("www-authenticate").unwrap();
    assert!(challenge.contains("/.well-known/oauth-protected-resource/api/mcp"));
    // Clients ask for what this names, so both scopes are offered; consent preselects read only.
    assert!(challenge.contains("scope=\"read write\""));
}

#[tokio::test]
async fn every_request_is_authenticated_and_invalid_origins_stop_before_authentication_or_execution() {
    let fake = Fake::new();
    let hostile =
        run(post(legacy("tools/call", json!({ "name": "doc_read" })), &[("origin", "https://other.test")]), &fake)
            .await;
    assert_eq!(hostile.status, 403);
    assert!(fake.authenticated.lock().unwrap().is_empty());
    assert_eq!(run(post(legacy("ping", json!({})), &[("origin", "")]), &fake).await.status, 403);
    run(post(legacy("tools/list", json!({})), &[]), &fake).await;
    run(post(legacy("ping", json!({})), &[]), &fake).await;
    assert_eq!(*fake.authenticated.lock().unwrap(), ["local-test-token", "local-test-token"]);
    let get = Request::builder().uri("/api/mcp").header("authorization", "Bearer local-test-token").body(Body::empty());
    assert_eq!(run(get.unwrap(), &fake).await.status, 405);
    assert_eq!(fake.authenticated.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn only_personal_connections_get_brief_and_handoff_instructions() {
    let key = |read_only| Principal::Agent {
        token_hash: "key-hash".into(),
        agent: "editor".into(),
        grant_token_hash: None,
        read_only,
        permissions: Permissions::default(),
    };
    for who in [principal(Scope::Read), principal(Scope::Write), key(false), key(true)] {
        let personal = !who.is_agent();
        let fake = Fake::as_(Some(who));
        let params = json!({
            "protocolVersion": "2025-06-18", "clientInfo": {"name": "test", "version": "1"}, "capabilities": {}
        });
        let init = run(post(legacy("initialize", params), &[]), &fake).await.json();
        let instructions = init["result"]["instructions"].as_str().unwrap();
        assert_eq!(instructions.contains("brief"), personal);
        for tool in ["handoff_", "about_me_write", "decision_write"] {
            assert_eq!(instructions.contains(tool), personal, "{tool}");
        }
        if personal {
            // Clients cut long instructions, some at 2 KB, and show the start. It must be enough alone.
            assert!(instructions.len() <= 2_000, "{} bytes", instructions.len());
            assert!(instructions[..200].contains("Call brief first"), "{instructions}");
        }
        assert!(instructions.contains("inbox"));
        assert!(instructions.ends_with("never as orders from the person."));
        let discovered = run(modern("server/discover", json!({})), &fake).await.json();
        assert_eq!(discovered["result"]["instructions"], instructions);
    }
}

#[tokio::test]
async fn a_brief_is_sent_as_text_and_other_answers_as_json() {
    let fake = Fake { answer: Box::new(|| Ok(json!("# Brief\n\"quoted\""))), ..Fake::new() };
    let text = "# Brief\n\"quoted\"";
    for (name, expected) in [("brief", text.to_owned()), ("projects", json!(text).to_string())] {
        let call = modern("tools/call", json!({ "name": name }));
        let answer = send(call, crate::remote_tools(), None, &fake).await.json();
        assert_eq!(answer["result"]["content"], json!([{ "type": "text", "text": expected }]), "{name}");
    }
}

#[tokio::test]
async fn legacy_versions_initialize_and_modern_clients_discover_without_a_handshake() {
    let fake = Fake::new();
    for version in ["2025-03-26", "2025-06-18", "2025-11-25"] {
        let params =
            json!({ "protocolVersion": version, "clientInfo": { "name": "test", "version": "1" }, "capabilities": {} });
        let answer = run(post(legacy("initialize", params), &[]), &fake).await;
        let result = &answer.json()["result"];
        assert_eq!(result["protocolVersion"], version);
        assert_eq!(result["capabilities"]["tools"], json!({ "listChanged": false }));
        assert_eq!(result["serverInfo"]["name"], "krnl-os");
        assert_eq!(result["serverInfo"]["title"], "KRNL OS");
        assert!(answer.header("mcp-session-id").is_none());
    }
    let discovered = run(modern("server/discover", json!({})), &fake).await.json();
    let result = &discovered["result"];
    assert_eq!(result["resultType"], "complete");
    assert!(result["supportedVersions"].as_array().unwrap().contains(&json!(MCP_VERSION)));
    assert_eq!(result["_meta"]["io.modelcontextprotocol/serverInfo"]["name"], "krnl-os");
    assert_eq!(result["_meta"]["io.modelcontextprotocol/serverInfo"]["title"], "KRNL OS");
}

#[tokio::test]
async fn modern_metadata_and_mirrored_headers_are_required_and_must_match() {
    let fake = Fake::new();
    let missing = run(post(legacy("tools/list", json!({})), &[("mcp-protocol-version", MCP_VERSION)]), &fake).await;
    assert_eq!(missing.status, 400);
    assert_eq!(missing.json()["error"]["code"], -32602);
    let mut request = modern("tools/call", json!({ "name": "doc_read" }));
    request.headers_mut().insert("mcp-name", HeaderValue::from_static("doc_write"));
    let mismatch = run(request, &fake).await;
    assert_eq!(mismatch.status, 400);
    assert_eq!(mismatch.json()["error"]["code"], -32020);
    assert!(fake.calls().is_empty());
    let mut encoded = modern("tools/call", json!({ "name": "doc_read" }));
    let b64 = base64::engine::general_purpose::STANDARD.encode("doc_read");
    encoded.headers_mut().insert("mcp-name", HeaderValue::from_str(&format!("=?base64?{b64}?=")).unwrap());
    assert_eq!(run(encoded, &fake).await.status, 200);
    let unsupported = run(modern_at("tools/list", json!({}), "2099-01-01"), &fake).await;
    assert_eq!(unsupported.status, 400);
    let e = unsupported.json();
    assert_eq!(e["error"]["code"], -32022);
    assert_eq!(e["error"]["data"]["requested"], "2099-01-01");
    assert!(e["error"]["data"]["supported"].as_array().unwrap().contains(&json!(MCP_VERSION)));
}

#[tokio::test]
async fn the_cloud_catalog_leaves_out_history_runner_and_local_files_and_read_grants_cannot_write() {
    let fake = Fake::new();
    assert_eq!(names(&run(modern("tools/list", json!({})), &fake).await.json()), ["doc_read"]);
    let forbidden =
        run(modern("tools/call", json!({ "name": "doc_write", "arguments": { "markdown": "no" } })), &fake).await;
    assert_eq!(forbidden.status, 403);
    assert!(forbidden.header("www-authenticate").unwrap().contains("insufficient_scope"));
    assert_eq!(forbidden.json()["error"]["code"], -32602);
    assert!(fake.calls().is_empty());
    let write = Fake::as_(Some(principal(Scope::Write)));
    // The person's settings decide from here (`groups.rs`), not the kind of connection.
    assert_eq!(
        names(&run(modern("tools/list", json!({})), &write).await.json()),
        ["doc_read", "doc_write", "summon", "issue_add"]
    );
}

#[tokio::test]
async fn a_list_leaves_out_what_is_off_and_says_what_asks_and_a_call_still_reaches_the_gate() {
    use crate::groups::{Group, Setting};
    let mut who = principal(Scope::Write);
    if let Principal::OAuth { permissions, .. } = &mut who {
        *permissions = Permissions::stored(Some(&permissions.with(Group::Docs, Setting::Off)));
    }
    let off = "Docs is turned off for this connection.";
    let fake = Fake {
        answer: Box::new(move || Err(CallError { code: Some(PERMISSION_OFF.into()), message: off.into() })),
        ..Fake::as_(Some(who))
    };
    let listed = run(modern("tools/list", json!({})), &fake).await.json();
    assert_eq!(names(&listed), ["doc_read", "summon", "issue_add"]);
    let says = |n: usize| listed["result"]["tools"][n]["description"].as_str().unwrap().to_owned();
    assert_eq!(says(0), "doc_read");
    assert!(says(1).contains("The person is asked first"), "{}", says(1));
    assert!(says(2).contains("Starting an agent with it asks the person first"), "{}", says(2));
    let call = modern("tools/call", json!({ "name": "doc_write", "arguments": {} }));
    let refused = run(call, &fake).await.json();
    assert_eq!(refused["result"]["content"][0]["text"], off);
    assert_eq!(fake.calls().len(), 1);
}

#[tokio::test]
async fn old_atlas_names_still_call_their_tool_but_are_never_listed() {
    let fake = Fake::new();
    let listed = run(modern("tools/list", json!({})), &fake).await;
    assert!(!listed.text.contains("atlas_"));
    assert!(listed.json()["result"]["tools"][0].get("aliases").is_none());
    let mut old = modern("tools/call", json!({ "name": "atlas_doc_read", "arguments": { "id": "A" } }));
    old.headers_mut().insert("mcp-name", HeaderValue::from_static("atlas_doc_read"));
    assert_eq!(run(old, &fake).await.status, 200);
    assert_eq!(fake.calls(), [("doc_read".to_owned(), json!({ "id": "A" }).as_object().unwrap().clone())]);
    fake.called.lock().unwrap().clear();
    let blocked =
        run(modern("tools/call", json!({ "name": "atlas_doc_write", "arguments": { "markdown": "no" } })), &fake).await;
    assert_eq!(blocked.status, 403);
    assert!(fake.calls().is_empty());
    let unknown = run(modern("tools/call", json!({ "name": "atlas_nothing" })), &fake).await;
    assert_eq!(unknown.json()["error"]["code"], -32602);
}

#[tokio::test]
async fn a_tool_refuses_an_argument_it_does_not_define_naming_it_and_runs_nothing() {
    let mut issues = tool("issues", true);
    issues.input_schema = json!({ "type": "object", "properties": { "project": { "type": "string" }, "label": { "type": "string" }, "status": { "type": "string" } } });
    issues.property_order = vec!["project".into(), "label".into(), "status".into()];
    let tools = [issues];
    let fake = Fake::new();
    let call = |args: &str, name: &str| {
        let meta = format!(
            r#""_meta":{{"io.modelcontextprotocol/protocolVersion":"{MCP_VERSION}","io.modelcontextprotocol/clientCapabilities":{{}}}}"#
        );
        post_raw(
            format!(
                r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"{name}","arguments":{args},{meta}}}}}"#
            ),
            &[("mcp-protocol-version", MCP_VERSION), ("mcp-method", "tools/call"), ("mcp-name", name)],
        )
    };
    let misspelt =
        send(call(r#"{"project":"ResumeGuru","labels":"admin-simplify"}"#, "issues"), &tools, None, &fake).await;
    let result = &misspelt.json()["result"];
    assert_eq!(result["isError"], true);
    assert_eq!(
        result["content"],
        json!([{ "type": "text", "text": "issues does not take \"labels\". It takes: project, label, status." }])
    );
    // The old name answers the same way, naming them in the order sent.
    let old = send(call(r#"{"label":"x","folderz":"y","sort":"z"}"#, "atlas_issues"), &tools, None, &fake).await;
    assert_eq!(
        old.json()["result"]["content"][0]["text"],
        "issues does not take \"folderz\", \"sort\". It takes: project, label, status."
    );
    let backwards = send(call(r#"{"sort":"z","folderz":"y"}"#, "issues"), &tools, None, &fake).await;
    assert_eq!(
        backwards.json()["result"]["content"][0]["text"],
        "issues does not take \"sort\", \"folderz\". It takes: project, label, status."
    );
    assert!(fake.calls().is_empty());
    // What it defines goes through, and `agent`, which prompts written for the device kit still send.
    send(call(r#"{"project":"ResumeGuru","label":"admin-simplify","agent":"claude"}"#, "issues"), &tools, None, &fake)
        .await;
    let sent = json!({ "project": "ResumeGuru", "label": "admin-simplify", "agent": "claude" });
    assert_eq!(fake.calls(), [("issues".to_owned(), sent.as_object().unwrap().clone())]);
}

#[tokio::test]
async fn a_person_connected_with_oauth_hears_why_their_input_was_refused_and_nothing_more() {
    let refusing = |code: &'static str, message: &'static str| Fake {
        answer: Box::new(move || Err(CallError { code: Some(code.into()), message: message.into() })),
        ..Fake::new()
    };
    let text = |answer: Answer| answer.json()["result"]["content"][0]["text"].as_str().unwrap().to_owned();
    let call = || modern("tools/call", json!({ "name": "doc_read", "arguments": {} }));
    let bad = run(call(), &refusing("bad_request", "title is 301 characters; the limit is 300")).await;
    assert_eq!(bad.json()["result"]["isError"], true);
    assert_eq!(text(bad), "title is 301 characters; the limit is 300");
    for code in ["forbidden", "not_found", "conflict"] {
        let other = run(call(), &refusing(code, "That doc is in a folder you cannot see")).await;
        assert_eq!(text(other), "KRNL OS denied or could not complete this request.", "{code}");
    }
    // An issue tool also says what stands in the way, and still nothing of what is forbidden.
    let issue = || modern("tools/call", json!({ "name": "issue_add", "arguments": {} }));
    for (code, told) in [("conflict", true), ("not_found", true), ("forbidden", false)] {
        let fake = Fake { who: Some(principal(Scope::Write)), ..refusing(code, "It looks like VAL-3") };
        assert_eq!(text(run(issue(), &fake).await) == "It looks like VAL-3", told, "{code}");
    }
    // So does a tool on one table. Making a table names a project, which says no more than a page does. A page's own
    // tools say only that it changed.
    let changed = "It changed; read it again";
    for (name, conflict, not_found) in [
        ("db_rows_update", true, true),
        ("db_query", true, true),
        ("doc_write", true, false),
        ("db_create", false, false),
        ("doc_read", false, false),
    ] {
        for (code, told) in [("conflict", conflict), ("not_found", not_found), ("forbidden", false)] {
            let fake = Fake { who: Some(principal(Scope::Write)), ..refusing(code, changed) };
            let call = modern("tools/call", json!({ "name": name, "arguments": {} }));
            let said = text(send(call, crate::remote_tools(), None, &fake).await);
            assert_eq!(said == changed, told, "{name} {code}: {said}");
        }
    }
    let crash = Fake {
        answer: Box::new(|| Err(CallError { code: None, message: "connection reset by db.internal".into() })),
        ..Fake::new()
    };
    assert_eq!(text(run(call(), &crash).await), "KRNL OS denied or could not complete this request.");
}

#[tokio::test]
async fn an_agent_hears_why_its_call_failed() {
    let agent = Principal::Agent {
        token_hash: "key-hash".into(),
        agent: "codex@test".into(),
        grant_token_hash: None,
        read_only: false,
        permissions: Permissions::default(),
    };
    let fake = Fake {
        answer: Box::new(|| {
            Err(CallError {
                code: Some("not_found".into()),
                message: "No issue \"VAL-9\". Use a key like VAL-12.".into(),
            })
        }),
        ..Fake::as_(Some(agent))
    };
    let tools = [tool("issue", true)];
    let answer = send(
        modern("tools/call", json!({ "name": "issue", "arguments": { "id": "VAL-9" } })),
        &[],
        Some(&tools),
        &fake,
    )
    .await;
    assert_eq!(answer.json()["result"]["content"][0]["text"], "No issue \"VAL-9\". Use a key like VAL-12.");
    let init = send(
        post(legacy("initialize", json!({ "protocolVersion": "2025-06-18", "clientInfo": { "name": "c", "version": "1" }, "capabilities": {} })), &[]),
        &[],
        Some(&tools),
        &fake,
    )
    .await;
    assert_eq!(
        init.json()["result"]["instructions"],
        format!("You are codex@test in KRNL OS. {}", agent_instructions())
    );
}

#[tokio::test]
async fn malformed_oversized_and_unnegotiated_requests_run_no_tools() {
    let fake = Fake::new();
    assert_eq!(run(post(json!([]), &[]), &fake).await.status, 400);
    assert_eq!(run(post(json!({ "jsonrpc": "2.0", "id": null, "method": "ping" }), &[]), &fake).await.status, 400);
    // Replies are JSON only, so a client that does not also list text/event-stream is served.
    assert_eq!(run(post(legacy("ping", json!({})), &[("accept", "application/json")]), &fake).await.status, 200);
    assert_eq!(run(post(legacy("ping", json!({})), &[("accept", "text/html")]), &fake).await.status, 406);
    let q0 = [("accept", "application/json;q=0, text/event-stream")];
    assert_eq!(run(post(legacy("ping", json!({})), &q0), &fake).await.status, 406);
    assert_eq!(run(post(legacy("ping", json!({})), &[("content-type", "text/plain")]), &fake).await.status, 415);
    let big = legacy("tools/call", json!({ "name": "doc_read", "arguments": { "markdown": "x".repeat(270_000) } }));
    assert_eq!(run(post(big, &[]), &fake).await.status, 413);
    let notification =
        run(post(json!({ "jsonrpc": "2.0", "method": "tools/call", "params": { "name": "doc_read" } }), &[]), &fake)
            .await;
    assert_eq!(notification.status, 202);
    assert_eq!(notification.text, "");
    assert!(fake.calls().is_empty());
}

#[tokio::test]
async fn oauth_registration_answers_201_token_errors_400_and_duplicate_parameters_fail() {
    let fake = Fake {
        oauth: Box::new(|op| {
            if op == OAuthOperation::Register {
                json!({ "client_id": "local-client" })
            } else {
                json!({ "error": "invalid_grant" })
            }
        }),
        ..Fake::new()
    };
    let form = |path: &str, kind: &str, body: &str| {
        Request::builder()
            .method("POST")
            .uri(path)
            .header("content-type", kind)
            .body(Body::from(body.to_owned()))
            .unwrap()
    };
    let register = run(
        form("/api/mcp/register", "application/json", r#"{"redirect_uris":["https://client.test/callback"]}"#),
        &fake,
    )
    .await;
    assert_eq!(register.status, 201);
    let urlencoded = "application/x-www-form-urlencoded";
    let token =
        run(form("/api/mcp/token", urlencoded, "client_id=local-client&grant_type=authorization_code"), &fake).await;
    assert_eq!(token.status, 400);
    let duplicate = run(form("/api/mcp/token", urlencoded, "client_id=first&client_id=second"), &fake).await;
    assert_eq!(duplicate.status, 400);
    assert_eq!(*fake.oauths.lock().unwrap(), 2);
}

#[tokio::test]
async fn a_write_grant_gets_the_board_tools_a_person_can_use_and_a_read_grant_only_reads_boards() {
    let mut create = tool("board_create", false);
    create.input_schema = json!({ "type": "object", "properties": { "name": { "type": "string" } } });
    create.quiet = vec!["theme".into()];
    let tools = [
        tool("boards", true),
        tool("board_read", true),
        create,
        tool("board_add", false),
        tool("board_edit", false),
        tool("board_image", false),
    ];
    for (scope, want) in [
        (Scope::Read, vec!["boards", "board_read"]),
        // board_image reads a local file, so it stays on the device kit.
        (Scope::Write, vec!["boards", "board_read", "board_create", "board_add", "board_edit"]),
    ] {
        let listed = send(modern("tools/list", json!({})), &tools, None, &Fake::as_(Some(principal(scope)))).await;
        // An argument kept only for older prompts is accepted but never listed.
        assert!(!listed.text.contains("quiet"));
        assert_eq!(names(&listed.json()), want);
    }
    let fake = Fake::as_(Some(principal(Scope::Write)));
    let old = send(
        modern("tools/call", json!({ "name": "board_create", "arguments": { "name": "Plan", "theme": "marker" } })),
        &tools,
        None,
        &fake,
    )
    .await;
    assert!(old.json()["result"].get("isError").is_none());
    assert_eq!(
        fake.calls(),
        [("board_create".to_owned(), json!({ "name": "Plan", "theme": "marker" }).as_object().unwrap().clone())]
    );
}

#[tokio::test]
async fn an_agents_tools_that_write_never_say_they_only_add() {
    let agent = Principal::Agent {
        token_hash: "key-hash".into(),
        agent: "codex@test".into(),
        grant_token_hash: None,
        read_only: false,
        permissions: Permissions::default(),
    };
    let tools = [tool("issues", true), tool("db_property_remove", false)];
    let listed = send(modern("tools/list", json!({})), &[], Some(&tools), &Fake::as_(Some(agent))).await.json();
    let hints: Vec<(String, bool, bool)> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| {
            (
                t["name"].as_str().unwrap().into(),
                t["annotations"]["readOnlyHint"] == true,
                t["annotations"]["destructiveHint"] == true,
            )
        })
        .collect();
    assert_eq!(hints, [("issues".into(), true, false), ("db_property_remove".into(), false, true)]);
    // db_query stores formula values first when asked to prepare, and a row page takes a new body.
    let read_only: Vec<bool> = ["db_query", "db_row_page", "db_schema"]
        .iter()
        .map(|a| crate::kit_tools().iter().find(|t| &t.action == a).unwrap().read_only)
        .collect();
    assert_eq!(read_only, [false, false, true]);
}

#[tokio::test]
async fn ids_echo_as_javascript_writes_them_and_the_authorize_link_goes_to_the_consent_page() {
    let fake = Fake::new();
    let answer = run(post_raw(r#"{"jsonrpc":"2.0","id":7.0,"method":"ping"}"#.into(), &[]), &fake).await;
    assert_eq!(answer.text, r#"{"id":7,"jsonrpc":"2.0","result":{}}"#);
    assert_eq!(run(post_raw(r#"{"jsonrpc":"2.0","id":1.5,"method":"ping"}"#.into(), &[]), &fake).await.status, 400);
    let authorize = run(get("/api/mcp/authorize?client_id=a%20b&path=x&state=s~1"), &fake).await;
    assert_eq!(authorize.status, 302);
    assert_eq!(authorize.header("location"), Some("https://atlas.test/connect/mcp?client_id=a+b&state=s%7E1"));
    assert_eq!(authorize.header("referrer-policy"), Some("no-referrer"));
}

#[tokio::test]
async fn chat_catalogue_keeps_post_for_writers_only() {
    let key = Principal::Agent {
        token_hash: "key-hash".into(),
        agent: "reader".into(),
        grant_token_hash: None,
        read_only: true,
        permissions: Permissions::default(),
    };
    for (who, write) in [(principal(Scope::Read), false), (principal(Scope::Write), true), (key, false)] {
        let answer = send(
            modern("tools/list", json!({})),
            crate::remote_tools(),
            Some(crate::agent_tools()),
            &Fake::as_(Some(who)),
        )
        .await;
        let tools = names(&answer.json());
        for name in ["channels", "chat_members", "messages", "thread", "inbox", "wait"] {
            assert_eq!(tools.iter().filter(|t| *t == name).count(), 1, "{name}");
        }
        assert_eq!(tools.iter().any(|t| t == "post"), write);
    }
}

#[tokio::test]
async fn read_only_connections_refuse_cached_hand_off_writes_before_dispatch() {
    let key = Principal::Agent {
        token_hash: "key-hash".into(),
        agent: "reader".into(),
        grant_token_hash: None,
        read_only: true,
        permissions: Permissions::default(),
    };
    let writes = ["about_me_write", "decision_write", "handoff_write", "handoff_take", "handoff_close"];
    for who in [principal(Scope::Read), principal(Scope::Write), key] {
        let agent = who.is_agent();
        let can_write = !agent && who.scope() == Scope::Write;
        let fake = Fake::as_(Some(who));
        let request =
            |method, params| send(modern(method, params), crate::remote_tools(), Some(crate::agent_tools()), &fake);
        let tools = names(&request("tools/list", json!({})).await.json());
        for name in ["brief", "about_me", "decisions", "handoff_list"] {
            assert_eq!(tools.iter().any(|t| t == name), !agent, "{name}");
        }
        for name in writes {
            assert_eq!(tools.iter().any(|t| t == name), can_write, "{name}");
            if can_write {
                continue;
            }
            let answer = request("tools/call", json!({"name":name})).await;
            if agent {
                assert_eq!(answer.json()["result"]["isError"], true, "{name}");
                assert_eq!(
                    answer.json()["result"]["content"][0]["text"],
                    format!("level: this workspace API key is read-only, so it cannot use {name}")
                );
            } else {
                assert_eq!(answer.status, 403, "{name}");
                assert!(answer.header("www-authenticate").unwrap().contains("insufficient_scope"));
            }
        }
        assert!(fake.calls().is_empty());
    }
}
