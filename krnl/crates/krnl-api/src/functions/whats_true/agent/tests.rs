//! The docs tools over the agent dispatcher, against the what's true? stand-in.

use serde_json::{json, Value};

use crate::functions::agent_dispatch::{dispatch, sha256_hex, Dispatch, Reply};
use crate::functions::whats_true::lib::TestKey;
use crate::functions::whats_true::standin::{Standin, TRUE};
use crate::functions::world::World;
use crate::functions::{find, Run};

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
