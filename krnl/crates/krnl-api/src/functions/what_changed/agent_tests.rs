//! The Releases tools an agent calls (whatChanged.ts:763-861), through the dispatcher as an agent's
//! request reaches them, against a stand-in what changed?.

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use krnl_core::Table;
use serde_json::{json, Value};

use crate::access::DECIDE_IN_A_RUN;
use crate::functions::agent_api::tests::{sha256, Studio, World};
use crate::functions::agent_dispatch::tests::AgentRoute;
use crate::functions::agent_dispatch::Reply;
use crate::outbound::{Request, Response, Routes};

const ORIGIN: &str = "https://changes.example.com";
const URL: &str = "POST https://changes.example.com/api/integration/krnl";
const CODEX: &str = "codex@mac";
const CLAUDE: &str = "claude@pad";
const MANAGE: &str = "Only an owner or admin can link a product";
const NOT_SET_UP: &str = "Enable releases is not set up on this KRNL OS. Use Self-hosted what changed? instead.";
const NOT_REVOKED: &str = "The link is removed, but its token could not be revoked. Open what changed?, go to Agents and revoke it there, or it stays valid.";
const TOOLS: [&str; 5] = ["release_products", "release_enable", "release_unlink", "release_drafts", "release_capture"];

/// One agent request, as the dispatcher answers it.
fn tool(w: &World, key: &str, agent: &str, action: &str, args: Value) -> Result<Value, (String, String)> {
    match w.dispatch(key, agent, action, args) {
        Reply::Result(v) => Ok(v),
        Reply::Refused { code, message, .. } => Err((code, message)),
        Reply::Crashed => panic!("{action} crashed"),
    }
}

fn configure(w: &World) {
    let key = STANDARD.encode([8u8; 32]);
    w.app.outbound.set_env(&[
        ("WHAT_CHANGED_ORIGINS", ORIGIN),
        ("WHAT_CHANGED_ENCRYPTION_KEY", key.as_str()),
        ("ATLAS_PUBLIC_URL", "https://os.krnl.studio"),
    ]);
}

/// A stand-in what changed? that knows one product, reached by the token wc_cube.
fn standin(w: &World) -> std::sync::Arc<Routes> {
    w.app.outbound.route(Routes::new().on(URL, |request: &Request| {
        assert_eq!(request.header_value("authorization"), Some("Bearer wc_cube"));
        let body: Value = serde_json::from_str(&request.text()).unwrap();
        let products = json!([{ "id": "prod_cube", "name": "Cube Arena", "slug": "cube-arena" }]);
        let data = match body["command"].as_str() {
            Some("workspace.get") => json!({ "products": products, "entries": [], "releases": [] }),
            _ => json!({ "id": "entry_1" }),
        };
        Ok(Response::of_json(200, &json!({ "ok": true, "data": data })))
    }))
}

/// Eli, a member who can edit the project, and the key of Eli's device.
fn eli(w: &World, s: &Studio, project: &str) -> String {
    let user = w.put(Table::Users, json!({ "tokenIdentifier": "local|eli", "name": "Eli" }));
    let eli = w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "userId": user, "kind": "human", "name": "Eli", "role": "member" }),
    );
    let edit = json!({ "chat": "none", "issues": "edit", "docs": "edit", "boards": "none", "agents": "none" });
    w.set_access(&eli, Some(project), edit);
    let (id, key) = w.key(s, "Eli pad");
    w.patch(Table::ApiKeys, &id, json!({ "createdBy": eli }));
    key
}

fn links(w: &World, project: &str) -> Option<Value> {
    w.app.store.read(|r| r.get(Table::Projects, project)).unwrap().unwrap().get("whatChanged").cloned()
}

// TS: hub/convex/whatChangedEnable.test.ts:1105-1158. Provisioning is off here (D4): release_products and
// release_enable answer not_configured, the owner links the product by hand, and unlinking revokes nothing
// and says so. Status is release_status's, which answers `canEnable: false` with provisioning off.
#[tokio::test]
async fn an_agent_asks_as_its_device_owner_and_captures_a_finished_issue_as_itself_never_above_editor() {
    for route in [AgentRoute::Http, AgentRoute::Mcp] {
        linked_release_tools(route).await;
    }
}

async fn linked_release_tools(route: AgentRoute) {
    let w = World::new("release-tools");
    let s = w.studio("Studio");
    let project = w.project(&s, "Cube Arena");
    let (id, codex) = w.key(&s, "Asha mac");
    w.patch(Table::ApiKeys, &id, json!({ "permissions": { "delete": "allow" } }));
    let raw = w.raw_key("Asha mac");
    let call = |action: &'static str, args| route.call(&w.app, &raw, CODEX, action, args);
    configure(&w);
    let routes = standin(&w);
    let on = json!({ "project": "Cube Arena" });
    assert_eq!(
        call("release_status", on.clone()).await,
        Ok(json!({ "products": [], "role": "editor", "canManage": true, "canEnable": false }))
    );
    // What changed? would be asked in the owner's name; Enable releases is not set up here.
    assert_eq!(call("release_products", on.clone()).await, Err(NOT_SET_UP.to_owned()));
    let enable = json!({ "project": "Cube Arena", "workspace": "personal", "slug": "cube-arena" });
    assert_eq!(call("release_enable", enable).await, Err(NOT_SET_UP.to_owned()));
    assert!(routes.seen().is_empty());
    assert!(links(&w, &project).is_none());
    // The owner links it by hand; the agent never sees the token.
    w.ui(
        "whatChanged:link",
        json!({ "projectId": project, "origin": ORIGIN, "productId": "prod_cube", "token": "wc_cube" }),
    );
    let status = call("release_status", on.clone()).await.unwrap();
    assert_eq!(
        status["products"],
        json!([{ "id": "prod_cube", "name": "Cube Arena", "slug": "cube-arena", "url": format!("{ORIGIN}/cube-arena") }])
    );
    assert!(!status.to_string().contains("wc_cube"));

    // Eli's agent captures a finished issue through the link as itself, at most an editor; enabling is not its to do.
    eli(&w, &s, &project);
    let raw_peer = w.raw_key("Eli pad");
    let peer = |action: &'static str, args| route.call(&w.app, &raw_peer, CLAUDE, action, args);
    let status = peer("release_status", on.clone()).await.unwrap();
    assert_eq!(
        (&status["role"], &status["canManage"], &status["canEnable"]),
        (&json!("editor"), &json!(false), &json!(false))
    );
    let manage = Err(MANAGE.to_owned());
    assert_eq!(peer("release_enable", json!({ "project": "Cube Arena", "workspace": "personal" })).await, manage);
    assert_eq!(peer("release_unlink", on.clone()).await, manage);
    let open = w.ui("issues:create", json!({ "projectId": project, "title": "Not finished" }));
    let issue =
        w.ui("issues:create", json!({ "projectId": project, "title": "Arena shows the score", "status": "done" }));
    let unfinished = peer("release_capture", json!({ "issue": open["id"] })).await.unwrap_err();
    assert!(unfinished.contains("Complete the issue"), "{unfinished}");
    let before = routes.seen().len();
    peer("release_capture", json!({ "issue": issue["id"], "product": "cube-arena" })).await.unwrap();
    let sent: Vec<Value> = routes.seen()[before..].iter().map(|r| serde_json::from_str(&r.text()).unwrap()).collect();
    let sent = sent.iter().find(|c| c["command"] == "entry.create").unwrap();
    assert_eq!(sent["args"]["title"], "Arena shows the score");
    assert_eq!(sent["args"]["sources"][0]["type"], "krnl");
    assert_eq!(sent["args"]["sources"][0]["id"], format!("issue:{}", issue["id"].as_str().unwrap()));
    assert_eq!((&sent["maxRole"], &sent["actor"]["name"]), (&json!("editor"), &json!(CLAUDE)));
    assert_eq!(peer("release_drafts", on.clone()).await, Ok(json!({ "changes": [], "releases": [] })));
    let elsewhere =
        peer("release_drafts", json!({ "project": "Cube Arena", "product": "elsewhere" })).await.unwrap_err();
    assert!(elsewhere.contains("not linked to this project"), "{elsewhere}");

    // In a run nothing is decided, even by the owner's agent; reading still works.
    let run = w.ui("runs:start", json!({ "agentId": w.member(&s, CODEX), "prompt": "Tidy up" }));
    let claimed = w.ok(
        &codex,
        CODEX,
        "run_claim",
        json!({ "id": run, "device": "mac", "runner": "r1", "hold": true, "levels": true }),
    );
    let in_run = sha256(claimed["token"].as_str().unwrap());
    let calls = routes.seen().len();
    let decide = Err(("forbidden".to_owned(), DECIDE_IN_A_RUN.to_owned()));
    assert_eq!(tool(&w, &in_run, "", "release_unlink", on.clone()), decide);
    assert_eq!(
        tool(&w, &in_run, "", "release_enable", json!({ "project": "Cube Arena", "workspace": "personal" })),
        decide
    );
    assert_eq!(routes.seen().len(), calls);
    assert_eq!(tool(&w, &in_run, "", "release_status", on.clone()).unwrap()["canManage"], false);

    // The owner's agent unlinks the product it names by its name: the link goes, its token is not revoked here.
    let unlinked = call("release_unlink", json!({ "project": "Cube Arena", "product": "Cube Arena" })).await;
    assert_eq!(unlinked, Ok(json!({ "revoked": false, "notice": NOT_REVOKED })));
    assert!(links(&w, &project).is_none());
}

// TS: hub/tests/agent-parity.test.ts:122-127 (the five functions the Releases tools stand for) and
// whatChanged.ts:839-861: each tool is served, and asks first for what it is about.
#[test]
fn each_releases_tool_is_served_and_names_what_it_needs() {
    let w = World::new("release-tools-served");
    let s = w.studio("Studio");
    w.project(&s, "Cube Arena");
    let (_, key) = w.key(&s, "Asha mac");
    for action in TOOLS {
        let refused = tool(&w, &key, CODEX, action, json!({})).unwrap_err();
        let needs = if action == "release_capture" {
            "Name the issue: its key, like KOB-3, or its id"
        } else {
            "Name the project: its name, key or id"
        };
        assert_eq!(refused, ("bad_request".into(), needs.into()), "{action}");
    }
    // whatChanged.ts:793-799: text that is blank, too long or not text is refused, not cut.
    for project in [json!(""), json!(" "), json!(3), json!("x".repeat(201))] {
        let refused = tool(&w, &key, CODEX, "release_drafts", json!({ "project": project })).unwrap_err();
        assert_eq!(refused, ("bad_request".into(), "project must be text of at most 200 characters".into()));
    }
    // lib/agentCaller.ts:13-20 agentMember: an agent that has not checked in is asked to.
    let first = tool(&w, &key, CODEX, "release_unlink", json!({ "project": "Cube Arena" })).unwrap_err();
    assert_eq!(first, ("unauthorized".into(), "Check in first".into()));
    tool(&w, &key, CODEX, "release_status", json!({ "project": "Cube Arena" })).unwrap();
    let workspace = tool(&w, &key, CODEX, "release_enable", json!({ "project": "Cube Arena" })).unwrap_err();
    assert_eq!(
        workspace,
        ("bad_request".into(), "Name the what changed? workspace: its id from release_products".into())
    );
    let absent = tool(&w, &key, CODEX, "release_unlink", json!({ "project": "Nowhere" })).unwrap_err();
    assert_eq!(absent.0, "not_found");
}

// TS: hub/convex/whatChangedEnable.test.ts:1159-1175, with the product linked by hand where the TS enables it
// (provisioning is off here, D4).
#[tokio::test]
async fn an_agent_chooses_what_a_repository_sends_to_a_linked_product_as_its_device_owner_never_in_a_run() {
    for route in [AgentRoute::Http, AgentRoute::Mcp] {
        linked_feed_tools(route).await;
    }
}

async fn linked_feed_tools(route: AgentRoute) {
    let w = World::new("release-feed-tools");
    let s = w.studio("Studio");
    let project = w.project(&s, "Cube Arena");
    w.key(&s, "Asha mac");
    let raw = w.raw_key("Asha mac");
    let call = |action: &'static str, args| route.call(&w.app, &raw, CODEX, action, args);
    configure(&w);
    standin(&w);
    w.ui(
        "whatChanged:link",
        json!({ "projectId": project, "origin": ORIGIN, "productId": "prod_cube", "token": "wc_cube" }),
    );
    w.put(
        Table::GithubRepos,
        json!({ "workspaceId": s.ws, "projectId": project, "installationId": 7, "repoId": 8, "fullName": "studio/arena",
            "defaultBranch": "main", "private": true, "automation": true, "addedBy": s.owner }),
    );
    let on = json!({ "project": "Cube Arena" });
    let arena = |more: Value| {
        let mut a = json!({ "project": "Cube Arena", "repo": "studio/arena" });
        a.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        a
    };
    assert_eq!(
        call("release_feeds", on.clone()).await,
        Ok(json!({ "canManage": true,
            "repos": [{ "repo": "studio/arena", "branch": "main", "mode": "off", "waiting": 0, "stopped": 0 }] }))
    );
    assert_eq!(
        call("release_feed_set", arena(json!({ "mode": "pulls" }))).await,
        Ok(json!({ "repo": "studio/arena", "mode": "pulls" }))
    );
    let all = call("release_feed_set", arena(json!({ "mode": "all" }))).await.unwrap_err();
    assert!(all.contains("mode must be off, pulls or pushes"), "{all}");
    assert_eq!(call("release_feed_retry", arena(json!({}))).await, Ok(json!({ "repo": "studio/arena", "sent": 0 })));
    let named = call("release_feeds", json!({ "project": "Cube Arena", "product": "cube-arena" })).await;
    assert_eq!(named.unwrap()["repos"][0]["mode"], "pulls");
    let claude = eli(&w, &s, &project);
    assert_eq!(tool(&w, &claude, CLAUDE, "release_feeds", on).unwrap()["canManage"], false);
    assert_eq!(
        tool(&w, &claude, CLAUDE, "release_feed_set", arena(json!({ "mode": "off" }))),
        Err(("forbidden".to_owned(), "Only an owner or admin can choose what GitHub sends".to_owned()))
    );
}
