//! The docs tools over the agent dispatcher and a person's own connection, against the what's true? stand-in.

use krnl_core::{AppError, AppResult, Table};
use serde_json::{json, Value};

use super::person_call;
use crate::functions::agent_dispatch::tests::{agent_tool, mcp_result, mcp_tool, AgentRoute};
use crate::functions::agent_dispatch::{dispatch, sha256_hex, Dispatch, Reply};
use crate::functions::whats_true::lib::{TestKey, WorkspaceTestKey};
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
#[tokio::test]
async fn agents_read_a_projects_docs_through_the_docs_tools_with_only_the_arguments_each_tool_takes() {
    const NAME: &str = "claude-code@laptop";
    const PERSON: &str = "atlas_mcp_product_reader";
    let w = World::new("wt-docs-tools");
    let _key = WorkspaceTestKey::set(&w.ws);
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
    let key = made["key"].as_str().unwrap();
    let (status, body) = agent_tool(&w.app, key, NAME, "docs_list", json!({ "project": "Cube Arena" })).await;
    assert_eq!(
        (status, body["error"].clone()),
        (
            401,
            json!({
                "code": "unauthorized", "message": "Check in before reading docs"
            })
        )
    );
    assert_eq!(agent_tool(&w.app, key, NAME, "checkin", json!({})).await.0, 200);
    let grant = connection(&w, &w.me, "read", PERSON);
    standin.state().calls.clear();

    let p = |extra: Value| {
        let mut a = json!({ "project": "Cube Arena" });
        a.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        a
    };
    let request = |action: &'static str, args: Value| {
        let args = p(args);
        let app = &w.app;
        async move {
            let http = AgentRoute::Http.call(app, key, NAME, action, args.clone()).await.unwrap();
            let mcp = AgentRoute::Mcp.call(app, key, NAME, action, args.clone()).await.unwrap();
            let (status, reply) = mcp_tool(app, PERSON, None, action, args).await;
            assert_eq!(mcp, http, "{action}");
            assert_eq!(mcp_result(status, &reply).unwrap(), http, "{action}");
            http
        }
    };
    assert_eq!(request("docs_list", json!({ "tier": "support" })).await["docs"].as_array().unwrap().len(), 1);
    assert_eq!(request("docs_get", json!({ "docId": "refunds" })).await["doc"]["title"], "Refunds");
    let check = request("docs_check", json!({ "text": "Refunds within 24 hours.", "tier": "support" })).await;
    assert_eq!(check["findings"].as_array().unwrap().len(), 1);
    assert_eq!(
        request("facts_get", json!({ "key": "plan" })).await,
        json!({ "fact": { "key": "plan", "value": "Pro" } })
    );
    assert_eq!(request("facts_usage", json!({ "key": "refund_days" })).await["fact"]["value"], "14");
    assert_eq!(request("stale_list", json!({ "status": "active" })).await, json!({ "records": [] }));
    let sent = [
        ("docs.list", json!({ "tier": "support" })),
        ("docs.get", json!({ "docId": "refunds" })),
        ("docs.check", json!({ "text": "Refunds within 24 hours.", "tier": "support" })),
        ("facts.list", json!({})),
        ("facts.usage", json!({ "key": "refund_days" })),
        ("stale.list", json!({ "status": "active" })),
    ];
    assert_eq!(
        standin.state().calls,
        sent.into_iter()
            .flat_map(|(action, args)| std::iter::repeat_n((action.to_owned(), args), 3))
            .collect::<Vec<_>>()
    );
    w.patch(Table::McpGrants, &grant, json!({ "revokedAt": now_ms() }));
    let (status, reply) = mcp_tool(&w.app, PERSON, None, "docs_list", p(json!({}))).await;
    assert_eq!(status, 401, "{reply}");
    assert_eq!(standin.state().calls.len(), 18);

    // What a tool does not take is refused before anything is sent, and what's true?'s own refusals come back.
    standin.state().calls.clear();
    let agent = Agent { w: &w, hash: sha256_hex(key) };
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

// TS: server/handler.ts:349 and whatsTrue.ts:524-546. A person's MCP error identifies
// invalid input, while a key sees why an authorized project has no docs available.
#[tokio::test]
async fn unlinked_docs_tools_use_the_same_eligibility_checks_over_agent_http_and_mcp() {
    const PERSON: &str = "atlas_mcp_person";
    const NAME: &str = "claude-code@laptop";
    let w = World::new("wt-docs-tools-mcp");
    w.app.set_mcp_origin("http://127.0.0.1:5173");
    connection(&w, &w.me, "read", PERSON);
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Bare" }));
    let made = w.ok(&w.owner, "keys:create", json!({ "workspaceId": w.ws, "label": "Laptop" }));
    let key = made["key"].as_str().unwrap();
    assert_eq!(agent_tool(&w.app, key, NAME, "checkin", json!({})).await.0, 200);

    let (status, reply) = mcp_tool(&w.app, PERSON, None, "docs_list", json!({ "project": " " })).await;
    assert_eq!(mcp_result(status, &reply), Err("Name the project: its name, key or id".into()));
    let needs_link = "Bare has no docs linked. A person enables docs on the project's Docs page.";
    for (tool, ..) in crate::functions::whats_true::lib::DOCS_TOOLS {
        let args = json!({ "project": project });
        let (status, body) = agent_tool(&w.app, key, NAME, tool, args.clone()).await;
        assert_eq!((status, &body["error"]), (404, &json!({ "code": "not_found", "message": needs_link })));
        assert_eq!(AgentRoute::Mcp.call(&w.app, key, NAME, tool, args.clone()).await, Err(needs_link.into()));
        let (status, reply) = mcp_tool(&w.app, PERSON, None, tool, args).await;
        assert_eq!(mcp_result(status, &reply), Err("KRNL OS denied or could not complete this request.".into()));
    }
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
