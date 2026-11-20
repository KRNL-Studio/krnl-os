//! The docs tools over the agent dispatcher and a person's own connection, against the what's true? stand-in.

use krnl_core::{AppError, AppResult, Table};
use serde_json::{json, Value};

use super::person_call;
use crate::functions::agent_dispatch::{dispatch, sha256_hex, Dispatch, Reply};
use crate::functions::whats_true::lib::TestKey;
use crate::functions::whats_true::standin::{Standin, TRUE};
use crate::functions::world::World;
use crate::functions::{find, now_ms, Run};
use crate::rpc::ActionCtx;

struct Agent<'a> {
    w: &'a World,
    hash: String,
}

impl Agent<'_> {
    fn call(&self, action: &str, args: Value) -> Reply {
        let arg_keys = args.as_object().map(|a| a.keys().cloned().collect()).unwrap_or_default();
        let d = Dispatch {
            token_hash: &self.hash,
            agent: "claude-code@laptop",
            action,
            args: &args,
            arg_keys,
            grant_token_hash: None,
            session: None,
        };
        dispatch(&self.w.app, &d)
    }

    fn result(&self, action: &str, args: Value) -> Value {
        match self.call(action, args) {
            Reply::Result(v) => v,
            other => panic!("{action}: {other:?}"),
        }
    }
}

fn refused(reply: Reply) -> (u16, String) {
    match reply {
        Reply::Refused { status, message, .. } => (status, message),
        other => panic!("not refused: {other:?}"),
    }
}

// TS: hub/convex/whatsTrue.test.ts:258-296.
#[test]
fn agents_read_a_projects_docs_through_the_docs_tools_with_only_the_arguments_each_tool_takes() {
    let w = World::new("wt-docs-tools");
    let _key = TestKey::set();
    let standin = Standin::default();
    w.app.outbound.route(standin.routes());
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Cube Arena" }));
    let product = standin.add_product("Cube Arena", "cube-arena");
    let token = standin.add_token(&product);
    w.ok(&w.owner, "whatsTrue:link", json!({ "projectId": project, "origin": TRUE, "token": token }));
    {
        let mut s = standin.state();
        s.docs.insert(
            product.clone(),
            vec![
                json!({ "docId": "refunds", "title": "Refunds", "tier": "support", "status": "published", "due": null,
                "text": "Refunds within 14 days." }),
            ],
        );
        s.facts.insert(
            product.clone(),
            vec![json!({ "key": "refund_days", "value": "14" }), json!({ "key": "plan", "value": "Pro" })],
        );
    }
    let made = w.ok(&w.owner, "keys:create", json!({ "workspaceId": w.ws, "label": "Laptop" }));
    let agent = Agent { w: &w, hash: sha256_hex(made["key"].as_str().unwrap()) };
    assert_eq!(refused(agent.call("docs_list", json!({ "project": "Cube Arena" }))).1, "Check in before reading docs");
    agent.result("checkin", json!({}));
    standin.state().calls.clear();

    let p = |extra: Value| {
        let mut a = json!({ "project": "Cube Arena" });
        a.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        a
    };
    assert_eq!(agent.result("docs_list", p(json!({ "tier": "support" })))["docs"].as_array().unwrap().len(), 1);
    assert_eq!(agent.result("docs_get", p(json!({ "docId": "refunds" })))["doc"]["title"], "Refunds");
    let check = agent.result("docs_check", p(json!({ "text": "Refunds within 24 hours.", "tier": "support" })));
    assert_eq!(check["findings"].as_array().unwrap().len(), 1);
    assert_eq!(
        agent.result("facts_get", p(json!({ "key": "plan" }))),
        json!({ "fact": { "key": "plan", "value": "Pro" } })
    );
    assert_eq!(agent.result("facts_usage", p(json!({ "key": "refund_days" })))["fact"]["value"], "14");
    assert_eq!(agent.result("stale_list", p(json!({ "status": "active" }))), json!({ "records": [] }));
    assert_eq!(
        standin.state().calls.clone(),
        [
            ("docs.list".to_owned(), json!({ "tier": "support" })),
            ("docs.get".to_owned(), json!({ "docId": "refunds" })),
            ("docs.check".to_owned(), json!({ "text": "Refunds within 24 hours.", "tier": "support" })),
            ("facts.list".to_owned(), json!({})),
            ("facts.usage".to_owned(), json!({ "key": "refund_days" })),
            ("stale.list".to_owned(), json!({ "status": "active" })),
        ]
    );

    // What a tool does not take is refused before anything is sent, and what's true?'s own refusals come back.
    standin.state().calls.clear();
    assert_eq!(refused(agent.call("stale_list", p(json!({ "command": "review.decide" })))).0, 400);
    assert_eq!(
        refused(agent.call("docs_get", p(json!({ "docId": "nope" })))),
        (404, "what's true?: Doc not found on the default branch.".to_owned())
    );
    assert_eq!(refused(agent.call("facts_get", p(json!({ "key": "nope" })))).0, 404);
    assert_eq!(standin.commands(), ["docs.get", "facts.list"]);

    let bare = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Bare" }));
    let (status, message) = refused(agent.call("docs_list", json!({ "project": bare })));
    assert_eq!(status, 404);
    assert!(message.contains("has no docs linked"), "{message}");
    assert_eq!(refused(agent.call("docs_list", json!({}))).0, 400);
    assert_eq!(refused(agent.call("docs_list", json!({ "project": " " }))).1, "Name the project: its name, key or id");
}

/// A live connection `member` approved with `scope`, for the address the app serves MCP at, whose access
/// token is `token`; the grant's id.
fn connection(w: &World, member: &str, scope: &str, token: &str) -> String {
    let row = w.app.store.read(|r| r.get(Table::Members, member)).unwrap().unwrap();
    let grant = w.put(
        Table::McpGrants,
        json!({ "clientId": "test-client", "userId": row["userId"], "memberId": member, "workspaceId": row["workspaceId"],
                "scope": scope, "resource": w.app.mcp.resource().unwrap(), "createdAt": now_ms() }),
    );
    w.put(
        Table::McpTokens,
        json!({ "grantId": grant, "tokenHash": sha256_hex(token), "kind": "access", "expiresAt": now_ms() + 60_000.0,
                "family": token }),
    );
    grant
}

// TS: whatsTrue.ts:524-546 agentContext for a person's own connection (:530-533), as server/handler.ts:349
// sends it: the person reads a project's docs through the docs tools with no device key and no check-in, and
// is refused when the token is empty or no live connection, or when they cannot see the project's knowledge.
#[test]
fn a_persons_connection_reads_a_projects_docs_through_the_docs_tools() {
    let w = World::new("wt-docs-tools-person");
    let _key = TestKey::set();
    let standin = Standin::default();
    w.app.outbound.route(standin.routes());
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Cube Arena" }));
    let product = standin.add_product("Cube Arena", "cube-arena");
    let token = standin.add_token(&product);
    w.ok(&w.owner, "whatsTrue:link", json!({ "projectId": project, "origin": TRUE, "token": token }));
    {
        let mut s = standin.state();
        s.docs.insert(
            product.clone(),
            vec![
                json!({ "docId": "refunds", "title": "Refunds", "tier": "support", "status": "published", "due": null,
                "text": "Refunds within 14 days." }),
            ],
        );
        s.facts.insert(product.clone(), vec![json!({ "key": "plan", "value": "Pro" })]);
        s.calls.clear();
    }
    let grant = connection(&w, &w.me, "read", "atlas_mcp_person");
    let nobody = crate::functions::prosemirror::nobody();
    let ctx = ActionCtx::new(&w.app, Some(&nobody));
    let ask = |token: &str, action: &str, args: Value| person_call(&ctx, token, action, &args);
    let person = sha256_hex("atlas_mcp_person");
    let p = |extra: Value| {
        let mut a = json!({ "project": "Cube Arena" });
        a.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        a
    };
    assert_eq!(
        ask(&person, "docs_list", p(json!({ "tier": "support" }))).unwrap()["docs"].as_array().unwrap().len(),
        1
    );
    assert_eq!(ask(&person, "docs_get", p(json!({ "docId": "refunds" }))).unwrap()["doc"]["title"], "Refunds");
    assert_eq!(
        ask(&person, "facts_get", p(json!({ "key": "plan" }))).unwrap(),
        json!({ "fact": { "key": "plan", "value": "Pro" } })
    );
    assert_eq!(standin.commands(), ["docs.list", "docs.get", "facts.list"]);
    let agents = || {
        let eq = [("workspaceId", json!(w.ws)), ("kind", json!("agent"))];
        w.app.store.read(|r| r.count(Table::Members, &eq)).unwrap()
    };
    assert_eq!(agents(), 0, "a person's calls make no agent");

    let refused = |result: AppResult<Value>| match result {
        Err(AppError::App { code, message }) => (code, message),
        other => panic!("not refused: {other:?}"),
    };
    let unavailable = ("forbidden", "This operation is unavailable to cloud clients".to_owned());
    let invalid = ("unauthorized", "OAuth access token is invalid or expired".to_owned());
    assert_eq!(refused(ask("", "docs_list", p(json!({})))), unavailable);
    assert_eq!(refused(ask(&sha256_hex("atlas_mcp_nobody"), "docs_list", p(json!({})))), invalid);
    // Someone who cannot see the project's knowledge.
    let (_, sam) = w.join("sam");
    connection(&w, &sam, "read", "atlas_mcp_sam");
    let sams = w.app.store.read(|r| r.first(Table::Grants, &[("memberId", json!(sam))])).unwrap().unwrap();
    let none = json!({ "chat": "edit", "issues": "edit", "docs": "none", "boards": "edit", "agents": "edit" });
    w.patch(Table::Grants, sams["_id"].as_str().unwrap(), json!({ "perms": none }));
    assert_eq!(
        refused(ask(&sha256_hex("atlas_mcp_sam"), "docs_list", p(json!({})))),
        ("forbidden", "You need access to knowledge in this project".to_owned())
    );
    // A revoked connection speaks for no one.
    w.patch(Table::McpGrants, &grant, json!({ "revokedAt": now_ms() }));
    assert_eq!(refused(ask(&person, "docs_list", p(json!({})))), invalid);
    assert_eq!(standin.commands(), ["docs.list", "docs.get", "facts.list"], "nothing refused reached what's true?");
}

// server/handler.ts:349 `isDocsTool(action)`: over /api/mcp at the desktop's address, a person's docs tool call
// is answered by the docs tools as the person. A refusal of their own input comes back in full.
#[tokio::test]
async fn over_mcp_a_persons_docs_tool_call_reaches_the_docs_tools() {
    let w = World::new("wt-docs-tools-mcp");
    w.app.set_mcp_origin("http://127.0.0.1:5173");
    connection(&w, &w.me, "read", "atlas_mcp_person");
    let call = |name: &str, args: Value| {
        let body =
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": args } });
        let req = axum::http::Request::post("/api/mcp")
            .header("authorization", "Bearer atlas_mcp_person")
            .header("accept", "application/json")
            .header("content-type", "application/json")
            .header("mcp-protocol-version", "2025-06-18")
            .body(axum::body::Body::from(body.to_string()))
            .unwrap();
        crate::functions::agent_dispatch::serve_mcp(w.app.clone(), req)
    };
    let res = call("docs_list", json!({ "project": " " })).await;
    assert_eq!(res.status(), 200);
    let answer: Value =
        serde_json::from_slice(&axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(
        answer["result"],
        json!({ "isError": true, "content": [{ "type": "text", "text": "Name the project: its name, key or id" }] })
    );
}

// D6 (krnl/DECISIONS.md): a link an import brought has no credential for the tools to read with.
#[test]
fn a_link_an_import_brought_cannot_be_read_by_the_docs_tools() {
    let w = World::new("wt-docs-tools-imported");
    let _key = TestKey::set();
    let standin = Standin::default();
    let routes = w.app.outbound.route(standin.routes());
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Cube Arena" }));
    w.put(
        krnl_core::Table::WhatsTrueLinks,
        json!({ "workspaceId": w.ws, "projectId": project, "origin": TRUE, "productId": "prd_1", "name": "Cube Arena",
            "slug": "cube-arena", "enabledBy": w.me }),
    );
    let made = w.ok(&w.owner, "keys:create", json!({ "workspaceId": w.ws, "label": "Laptop" }));
    let agent = Agent { w: &w, hash: sha256_hex(made["key"].as_str().unwrap()) };
    agent.result("checkin", json!({}));
    assert_eq!(
        agent.call("docs_list", json!({ "project": "Cube Arena" })),
        Reply::Refused {
            code: "not_configured".into(),
            message: "what's true? encryption is not configured on this KRNL OS".into(),
            status: 400,
            retry_after: None,
        }
    );
    assert!(routes.seen().is_empty());
}

// TS: hub/tests/agent-parity.test.ts:134 and :226-233, as far as the core has them: every docs tool is an
// agent tool, and the Docs page's public actions are here. whatsTrue:overview is what docs_list and stale_list
// read; enable, link, products and unlink are kept to people, so no tool reaches them.
#[test]
fn the_docs_pages_reads_have_tools_and_its_changes_are_kept_to_people() {
    for (tool, ..) in crate::functions::whats_true::lib::DOCS_TOOLS {
        assert!(krnl_mcp::kit_tools().iter().any(|t| t.action == tool), "{tool}");
    }
    for path in ["whatsTrue:overview", "whatsTrue:enable", "whatsTrue:link", "whatsTrue:products", "whatsTrue:unlink"] {
        assert!(matches!(find(path, "action"), Some(Run::Action(_))), "{path}");
    }
}
