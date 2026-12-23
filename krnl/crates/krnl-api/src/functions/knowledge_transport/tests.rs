use super::*;
use crate::functions::agent_api::tests::{Studio, World};
use crate::functions::agent_dispatch::tests::agent_tool;
use crate::functions::agent_dispatch::Reply;
use crate::functions::github_management::tests::post;
use crate::functions::knowledge::{AFTER_EXPORT_LIVE, AFTER_IMPORT_MEMBER};
use crate::functions::{fields, now_ms, prosemirror};
use crate::rpc::Identity;

const AGENT: &str = "codex@rog";
struct Fx {
    w: World,
    s: Studio,
    project: String,
    key_id: String,
    key: String,
}
impl Fx {
    fn new(name: &str) -> Self {
        let w = World::new(name);
        let s = w.studio("Atlas");
        let project = w.project(&s, "Knowledge");
        let (key_id, key) = w.key(&s, "Document writes");
        Self { w, s, project, key_id, key }
    }
    fn call(&self, action: &str, a: Value) -> Reply {
        self.w.dispatch(&self.key, AGENT, action, a)
    }
    fn create(&self, title: &str, markdown: &str) -> Value {
        result(self.call("doc_write", json!({ "title": title, "project": self.project, "markdown": markdown })))
    }
    fn read(&self, id: &Value) -> Value {
        result(self.call("doc_read", json!({ "id": id })))
    }
    fn internal(&self, action: &str, a: Value) -> AppResult<Value> {
        let nobody = prosemirror::nobody();
        call(
            &ActionCtx::new(&self.w.app, Some(&nobody)),
            &Request {
                token_hash: &self.key,
                agent: AGENT,
                action,
                args: &a,
                grant_token_hash: None,
                mcp_token_hash: None,
            },
        )
    }
    fn held_run(&self, who: &Identity) -> (String, String) {
        let agent = self.w.member(&self.s, AGENT);
        let run = self.w.ui_as(who, "runs:start", json!({ "agentId": agent, "prompt": "Document work" })).unwrap();
        let claim = self.w.ok(
            &self.key,
            AGENT,
            "run_claim",
            json!({ "id": run, "device": "rog", "hold": true, "levels": true }),
        );
        assert_eq!(claim["won"], true);
        let id = run.as_str().unwrap().to_owned();
        self.w.patch(Table::Runs, &id, json!({ "actedAt": null }));
        (id, crate::functions::agent_api::tests::sha256(claim["token"].as_str().unwrap()))
    }
}
fn result(reply: Reply) -> Value {
    match reply {
        Reply::Result(v) => v,
        other => panic!("{other:?}"),
    }
}
fn refusal(reply: Reply, status: u16, code: &str, message: &str) {
    match reply {
        Reply::Refused { status: actual, code: c, message: m, .. } => {
            assert_eq!((actual, c.as_str(), m.as_str()), (status, code, message));
        }
        other => panic!("{other:?}"),
    }
}
fn error(reply: AppResult<Value>, code: &str, message: &str) {
    match reply {
        Err(AppError::App { code: c, message: m }) => assert_eq!((c, m.as_str()), (code, message)),
        other => panic!("{other:?}"),
    }
}
fn paragraph(id: &str, text: &str) -> Value {
    json!({ "id": id, "type": "paragraph", "content": [{ "type": "text", "text": text, "styles": {} }] })
}

async fn document_rpc(app: &std::sync::Arc<crate::App>, kind: &str, path: &str, args: Value) -> Value {
    let (status, body) =
        post(app, "/api/rpc", Some(&app.token), json!({ "calls": [{ "kind": kind, "path": path, "args": args }] }))
            .await;
    assert_eq!(status, 200, "{path}: {body}");
    body["results"][0].clone()
}

async fn document_snapshot(app: &std::sync::Arc<crate::App>, id: &Value) -> Value {
    let answer = document_rpc(app, "query", "prosemirror:getSnapshot", json!({ "id": id })).await;
    assert_eq!(answer["status"], "success", "{answer}");
    answer["value"].clone()
}

// TS: prosemirror.ts:288,481 and docsNode.ts:25. A typed edit goes to storage via submitSteps,
// then the agent reads that version. A malformed batch leaves the earlier version intact.
#[tokio::test]
async fn public_document_steps_keep_marks_and_null_attributes_across_rollback_and_reopen() {
    let f = Fx::new("public-yjs-round-trip");
    let app = &f.w.app;
    let key = f.w.raw_key("Document writes");
    let (status, reply) = agent_tool(
        app,
        &key,
        AGENT,
        "doc_write",
        json!({ "title": "Notes", "project": f.project, "markdown": "Before typing" }),
    )
    .await;
    assert_eq!(status, 200, "{reply}");
    let id = &reply["result"]["id"];
    let version = reply["result"]["baseVersion"].as_u64().unwrap();
    let mention = json!({ "type": "mention", "attrs": { "memberId": f.s.owner, "name": "Rohan" },
        "marks": [{ "type": "bold" }] });
    let block = json!({ "type": "blockContainer", "attrs": { "id": "marked-block" }, "content": [{
        "type": "paragraph", "attrs": { "textAlignment": null }, "content": [mention]
    }] });
    let insert = |block| {
        json!({ "stepType": "replace", "from": 1, "to": 1,
        "slice": { "content": [block] } })
        .to_string()
    };
    let submit = |version, steps| {
        document_rpc(
            app,
            "mutation",
            "prosemirror:submitSteps",
            json!({ "id": id, "version": version, "clientId": "editor", "steps": steps }),
        )
    };
    let got = submit(version, vec![insert(block)]).await;
    assert_eq!((&got["status"], &got["value"]), (&json!("success"), &json!({ "status": "synced" })), "{got}");
    let read_args = json!({ "id": id, "format": "blocks" });
    let (status, before) = agent_tool(app, &key, AGENT, "doc_read", read_args.clone()).await;
    assert_eq!(status, 200, "{before}");
    assert_eq!(before["result"]["baseVersion"], version + 1);
    assert_eq!(before["result"]["blocks"][0]["id"], "marked-block");

    let saved = document_snapshot(app, id).await;
    assert_eq!(saved["version"], version + 1, "{saved}");
    let content: Value = serde_json::from_str(saved["content"].as_str().unwrap()).unwrap();
    let paragraph = &content["content"][0]["content"][0]["content"][0];
    assert_eq!(paragraph["attrs"].get("textAlignment"), Some(&Value::Null));
    assert_eq!(paragraph["content"][0], mention);

    let rejected = submit(
        version + 1,
        vec![
            insert(json!({ "type": "blockContainer", "attrs": { "id": "rolled-back" },
            "content": [{ "type": "paragraph" }] })),
            "not a step".to_owned(),
        ],
    )
    .await;
    assert_eq!(rejected["status"], "error", "{rejected}");
    assert_eq!(document_snapshot(app, id).await, saved, "the rejected batch left no partial edit");
    assert_eq!(agent_tool(app, &key, AGENT, "doc_read", read_args.clone()).await, (200, before.clone()));

    let path = app.store.path().to_owned();
    let who = app.identity.clone();
    drop(f.w.app);
    let reopened =
        std::sync::Arc::new(crate::App::new(krnl_store::Store::open_for_test(&path, &[5u8; 32]).unwrap(), who, None));
    assert_eq!(agent_tool(&reopened, &key, AGENT, "doc_read", read_args).await, (200, before));
    assert_eq!(document_snapshot(&reopened, id).await, saved);
}

// TS: hub/convex/knowledgeTransport.test.ts:62, all assertions for these two actions and doc_read.
#[test]
fn public_rich_create_append_replace_and_restore_use_current_live_guards() {
    let f = Fx::new("rich-parity");
    let blocks = json!([
        { "id": "toggle", "type": "toggleListItem", "content": [{ "type": "text", "text": "Details", "styles": {} }], "children": [paragraph("child", "Nested")] },
        { "id": "table", "type": "table", "content": { "type": "tableContent", "headerRows": 1, "rows": [{ "cells": [[{ "type": "text", "text": "Header", "styles": {} }], [{ "type": "text", "text": "Value", "styles": {} }]] }] } },
        { "id": "recording", "type": "audio", "props": { "url": "https://example.com/audio", "name": "Recording", "caption": "Caption" } }
    ]);
    let made = result(f.call("doc_write", json!({ "title": "Rich page", "project": f.project, "blocks": blocks })));
    assert_eq!(made.as_object().unwrap().len(), 5);
    assert_eq!(made["id"], made["documentId"]);
    assert_eq!(made["created"], true);
    assert_eq!(made["revision"], 1);
    assert_eq!(made["baseVersion"], 1);
    let read = result(f.call("doc_read", json!({ "id": made["id"], "format": "blocks" })));
    assert_eq!(
        read["blocks"],
        json!(krnl_docs::document::document_blocks(&krnl_docs::document::blocks_node(&blocks).unwrap()).unwrap())
    );
    for (action, a) in [
        ("doc_write", json!({ "id": made["id"], "markdown": "No guard" })),
        ("doc_restore", json!({ "id": made["id"], "revision": 1 })),
    ] {
        refusal(f.call(action, a), 400, "bad_request", "Replacement requires expectedRevision or baseVersion");
    }
    let appended =
        result(f.call("doc_write", json!({ "id": made["id"], "mode": "append", "markdown": "Appended live content" })));
    assert!(appended.get("markdown").is_none());
    assert_eq!(appended["created"], false);
    assert!(f.read(&made["id"])["markdown"].as_str().unwrap().contains("Appended live content"));
    for guard in ["expectedRevision", "baseVersion"] {
        let mut a = json!({ "id": made["id"], "markdown": "Stale" });
        a[guard] = made[if guard == "expectedRevision" { "revision" } else { guard }].clone();
        assert!(matches!(f.call("doc_write", a), Reply::Refused { status: 409, code, .. } if code == "conflict"));
    }
    let restored = result(f.call("doc_restore", json!({ "id": made["id"], "revision": 1, "expectedRevision": appended["revision"], "baseVersion": appended["baseVersion"] })));
    assert_eq!(restored["created"], false);
    assert_eq!(result(f.call("doc_read", json!({ "id": made["id"], "format": "blocks" })))["blocks"], read["blocks"]);
    let snapshot =
        f.w.first(Table::DocRevisions, &[("docId", made["id"].clone()), ("revision", restored["revision"].clone())])
            .unwrap();
    assert_eq!(snapshot["kind"], "restore");
    assert_eq!(snapshot["restoredFrom"].as_f64(), Some(1.0));
    assert_eq!(snapshot["reason"], "Restore revision 1");
    let replaced = result(f.call(
        "doc_write",
        json!({ "id": made["id"], "markdown": "Guarded replacement", "expectedRevision": restored["revision"] }),
    ));
    let current = f.read(&made["id"]);
    assert_eq!(current["markdown"], "Guarded replacement\n");
    assert_eq!(current["revision"], replaced["revision"]);
    assert_eq!(current["baseVersion"], replaced["baseVersion"]);
    // Native get uses the actual caller as author, not the app's owner.
    let row = f.w.app.store.read(|r| r.get(Table::Docs, made["id"].as_str().unwrap())).unwrap().unwrap();
    assert_eq!(row["updatedBy"], f.w.member(&f.s, AGENT));
}

// TS: hub/convex/knowledgeTransport.test.ts:163-175, first-use, heartbeat and notice control.
#[test]
fn first_read_initialises_once_and_repeated_reads_do_not_touch_the_key() {
    let f = Fx::new("read-heartbeat");
    let id = f.w.ui("docs:create", json!({ "workspaceId": f.s.ws, "title": "Pre-existing page" }));
    let nobody = prosemirror::nobody();
    let action = ActionCtx::new(&f.w.app, Some(&nobody));
    super::super::docs_node::seed(&action, json!({ "docId": id, "markdown": "Existing" })).unwrap();
    // Whether any notice since `notices` was made names the key or member tables.
    let touched = |mut notices: tokio::sync::broadcast::Receiver<crate::live::Notice>| {
        std::iter::from_fn(|| notices.try_recv().ok())
            .any(|n| n.payload["tables"].as_array().is_some_and(|t| t.iter().any(|t| t == "apiKeys" || t == "members")))
    };
    assert!(f.w.first(Table::Members, &[("name", json!(AGENT))]).is_none());
    let notices = f.w.app.hub.subscribe();
    assert_eq!(f.read(&id)["markdown"], "Existing\n");
    assert!(touched(notices), "the first read makes the member");
    let member = f.w.first(Table::Members, &[("name", json!(AGENT))]).unwrap();
    f.w.patch(Table::ApiKeys, &f.key_id, json!({ "lastUsedAt": 0 }));
    let notices = f.w.app.hub.subscribe();
    assert_eq!(f.read(&id)["markdown"], "Existing\n");
    assert_eq!(f.w.first(Table::ApiKeys, &[("tokenHash", json!(f.key))]).unwrap()["lastUsedAt"], 0);
    assert_eq!(f.w.first(Table::Members, &[("name", json!(AGENT))]).unwrap(), member);
    assert!(!touched(notices));
}

// TS: hub/convex/knowledgeTransport.test.ts:177, all its assertions. The doc_write and doc_restore after the
// run's restore are this port's own.
#[test]
fn current_run_seals_narrow_reads_and_writes_and_only_writes_mark_acted() {
    let f = Fx::new("write-run-seals");
    let public = f.create("Public page", "Public");
    let folder = f.w.ui("folders:create", json!({ "projectId": f.project, "name": "Private" }));
    let private = result(f.call(
        "doc_write",
        json!({ "title": "Private page", "project": f.project, "folder": folder, "markdown": "Private" }),
    ));
    let agent_id = f.w.member(&f.s, AGENT);
    f.w.ui("folders:setAccess", json!({ "folderId": folder, "members": [agent_id] }));
    assert_eq!(f.read(&private["id"])["markdown"], "Private\n");
    let sam = Identity { token_identifier: "local|sam".into(), name: "Sam".into(), email: String::new() };
    let user = f.w.put(Table::Users, json!({ "tokenIdentifier": sam.token_identifier, "name": "Sam" }));
    let sam_id = f.w.put(
        Table::Members,
        json!({ "workspaceId": f.s.ws, "userId": user, "kind": "human", "name": "Sam", "role": "member" }),
    );
    f.w.set_access(
        &sam_id,
        None,
        json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "edit" }),
    );
    f.w.ui(
        "runLimits:update",
        json!({ "keyId": f.key_id, "settings": { "allowed": [sam_id], "dailyLimit": 20, "overrides": [] } }),
    );
    let (run, token) = f.held_run(&sam);
    assert_eq!(result(f.w.dispatch(&token, "", "doc_read", json!({ "id": public["id"] })))["markdown"], "Public\n");
    assert!(f.w.first(Table::Runs, &[("tokenHash", json!(token))]).unwrap().get("actedAt").is_none_or(|v| v.is_null()));
    for (key, agent, action, a) in [
        (token.as_str(), "", "doc_read", json!({ "id": private["id"] })),
        (token.as_str(), "", "doc_write", json!({ "id": private["id"], "markdown": "Denied", "expectedRevision": 1 })),
        (f.key.as_str(), AGENT, "doc_read", json!({ "id": private["id"] })),
    ] {
        assert!(
            matches!(f.w.dispatch(key, agent, action, a), Reply::Refused { status: 404, code, .. } if code == "not_found")
        );
    }
    assert!(matches!(
        f.w.dispatch(&token, "some-other-agent", "doc_read", json!({ "id": public["id"] })),
        Reply::Refused { status: 403, code, .. } if code == "forbidden"
    ));
    assert!(f.w.first(Table::Runs, &[("tokenHash", json!(token))]).unwrap().get("actedAt").is_none_or(|v| v.is_null()));
    let mut exported = Vec::new();
    let mut args = json!({});
    for n in 0..10 {
        let page = result(f.w.dispatch(&token, "", "knowledge_export", args.clone()));
        exported.extend(page["documents"].as_array().unwrap().iter().map(|d| d["_id"].clone()));
        if page["nextCursor"].is_null() {
            break;
        }
        assert!(n < 9, "run export must terminate");
        args["cursor"] = page["nextCursor"].clone();
    }
    assert!(exported.contains(&public["id"]));
    assert!(!exported.contains(&private["id"]));
    assert!(f
        .w
        .app
        .store
        .read(|r| r.get(Table::Runs, &run))
        .unwrap()
        .unwrap()
        .get("actedAt")
        .is_none_or(|v| v.is_null()));
    // TS :230-256: the run restores a copy, content then links. It stays archived, and it marks the run acted.
    let source = json!({ "_id": "runRecoveryCopy", "title": "Run restored page", "markdown": "Public recovery", "archived": true });
    let recovery = result(f.w.dispatch(
        &token,
        "",
        "knowledge_restore",
        json!({ "workspaceId": f.s.ws, "document": source, "mode": "copy", "phase": "content" }),
    ));
    result(f.w.dispatch(
        &token,
        "",
        "knowledge_restore",
        json!({ "workspaceId": f.s.ws, "document": source, "mode": "copy", "phase": "links",
            "idMap": { "runRecoveryCopy": recovery["documentId"] }, "expectedRevision": recovery["revision"],
            "baseVersion": recovery["baseVersion"] }),
    ));
    let owner = ActionCtx::new(&f.w.app, Some(&f.w.app.identity));
    let restored = super::super::docs_node::read_document(&owner, json!({ "docId": recovery["documentId"] })).unwrap();
    assert_eq!(restored["doc"]["archived"], true);
    assert!(truthy(f.w.app.store.read(|r| r.get(Table::Runs, &run)).unwrap().unwrap().get("actedAt")));
    f.w.patch(Table::Runs, &run, json!({ "actedAt": null }));
    let appended = result(f.w.dispatch(
        &token,
        "",
        "doc_write",
        json!({ "id": public["id"], "mode": "append", "markdown": "Run wrote" }),
    ));
    assert!(truthy(f.w.app.store.read(|r| r.get(Table::Runs, &run)).unwrap().unwrap().get("actedAt")));
    let restored = result(f.w.dispatch(
        &token,
        "",
        "doc_restore",
        json!({ "id": public["id"], "revision": 1, "expectedRevision": appended["revision"] }),
    ));
    assert_eq!(restored["created"], false);
    assert_eq!(result(f.w.dispatch(&token, "", "doc_read", json!({ "id": public["id"] })))["markdown"], "Public\n");
}

// TS: hub/convex/knowledgeTransport.test.ts:259, read/write/import/export assertions.
// Archive restore workspace refusal is retained in the original dispatch control below.
#[test]
fn public_metadata_workspace_and_edit_refusals_preserve_the_page() {
    let f = Fx::new("write-metadata");
    let page = f.create("Scoped page", "Before");
    for action in ["doc_read", "doc_write", "doc_restore", "knowledge_import", "knowledge_export"] {
        let mut a = json!({ "workspaceId": "other" });
        if action.starts_with("doc_") {
            a["id"] = page["id"].clone();
        }
        if matches!(action, "doc_write" | "knowledge_import") {
            a["markdown"] = json!("Denied");
        }
        if matches!(action, "doc_write" | "doc_restore") {
            a["expectedRevision"] = page["revision"].clone();
        }
        refusal(f.call(action, a), 404, "not_found", "No such workspace");
    }
    refusal(
        f.call("doc_write", json!({ "id": page["id"], "markdown": "Denied", "expectedRevision": -1 })),
        400,
        "bad_request",
        "Invalid expectedRevision",
    );
    refusal(
        f.call("doc_write", json!({ "title": "Invalid", "markdown": "Both", "blocks": [] })),
        400,
        "bad_request",
        "Provide exactly one of markdown or blocks",
    );
    assert!(
        matches!(f.call("doc_write", json!({ "title": "Invalid", "blocks": [{ "type": "paragraph", "props": { "dropped": true } }] })), Reply::Refused { status: 400, code, .. } if code == "bad_request")
    );
    let member = f.w.member(&f.s, AGENT);
    f.w.set_access(
        &member,
        None,
        json!({ "chat": "edit", "issues": "edit", "docs": "view", "boards": "edit", "agents": "view" }),
    );
    assert_eq!(f.read(&page["id"])["markdown"], "Before\n");
    assert!(
        matches!(f.call("doc_write", json!({ "id": page["id"], "markdown": "Denied", "expectedRevision": page["revision"] })), Reply::Refused { status: 403, code, .. } if code == "forbidden")
    );
    assert_eq!(f.collect(json!({ "project": f.project }), 10).len(), 1);
    assert!(
        matches!(f.call("knowledge_import", json!({ "project": f.project, "sourceId": "denied", "sourceHash": "v1", "title": "Denied", "markdown": "Denied" })), Reply::Refused { status: 403, code, .. } if code == "forbidden")
    );
    assert!(f.w.first(Table::Docs, &[("sourceId", json!("denied"))]).is_none());
    assert_eq!(f.read(&page["id"])["revision"], page["revision"]);
}

// TS: hub/convex/knowledgeTransport.test.ts:306, actual public write revoked after preparation.
#[test]
fn public_final_write_rechecks_device_revoked_during_preparation() {
    let f = Fx::new("write-revoked");
    let page = f.create("Revocation page", "Before");
    let before = result(f.call("doc_read", json!({ "id": page["id"], "format": "blocks" })));
    let app = f.w.app.clone();
    let key_id = f.key_id.clone();
    super::super::docs_node::AFTER_PREPARE.with(|h| {
        *h.borrow_mut() = Some(Box::new(move || {
            app.store.write(|w| w.patch(Table::ApiKeys, &key_id, fields(json!({ "revoked": true })))).unwrap();
        }))
    });
    refusal(
        f.call(
            "doc_write",
            json!({ "id": page["id"], "markdown": "Revoked pending edit", "expectedRevision": page["revision"] }),
        ),
        401,
        "unauthorized",
        "That key is not valid",
    );
    let live =
        read_document(&ActionCtx::new(&f.w.app, Some(&f.w.app.identity)), json!({ "docId": page["id"] })).unwrap();
    assert_eq!(live["revision"], before["revision"]);
    assert_eq!(live["baseVersion"], before["baseVersion"]);
    assert_eq!(live["blocks"], before["blocks"]);
    assert_eq!(live["markdown"], "Before\n");
}

// TS: hub/convex/knowledgeTransport.test.ts:326-397, a person's remote MCP connection (`mcpTokenHash`).
#[test]
fn cloud_rich_calls_enforce_current_oauth_scope_member_access_caller_exclusivity_and_final_grant_revocation() {
    let f = Fx::new("cloud-rich");
    let page = f.create("Cloud page", "Initial content");
    let code = f.w.ui("rooms:createCode", json!({ "workspaceId": f.s.ws }));
    let sam = crate::functions::world::person("sam");
    f.w.ui_as(&sam, "users:ensure", json!({})).unwrap();
    f.w.ui_as(&sam, "rooms:enter", json!({ "code": code["display"] })).unwrap();
    let me = f.w.ui_as(&sam, "workspaces:get", json!({ "workspaceId": f.s.ws })).unwrap()["me"].clone();
    let grant = |scope: &str, token_hash: &str| {
        let grant = f.w.put(
            Table::McpGrants,
            json!({ "clientId": "test-client", "userId": me["userId"], "memberId": me["_id"], "workspaceId": f.s.ws,
                    "resource": "https://atlas.test/api/mcp", "createdAt": now_ms(), "scope": scope }),
        );
        f.w.put(
            Table::McpTokens,
            json!({ "grantId": grant, "tokenHash": token_hash, "kind": "access", "expiresAt": now_ms() + 60_000.0,
                    "family": token_hash }),
        );
        grant
    };
    grant("read", "read-token");
    let write_grant = grant("write", "write-token");
    let nobody = prosemirror::nobody();
    let remote = |action: &str, a: Value, mcp_token_hash: &str| {
        let req = Request {
            token_hash: "",
            agent: "",
            action,
            args: &a,
            grant_token_hash: None,
            mcp_token_hash: Some(mcp_token_hash),
        };
        call(&ActionCtx::new(&f.w.app, Some(&nobody)), &req)
    };
    assert_eq!(remote("doc_read", json!({ "id": page["id"] }), "read-token").unwrap()["id"], page["id"]);
    error(
        remote(
            "doc_write",
            json!({ "id": page["id"], "markdown": "Denied", "expectedRevision": page["revision"] }),
            "read-token",
        ),
        "forbidden",
        "The connection does not allow this operation",
    );
    let a = json!({ "id": page["id"] });
    let both = Request {
        token_hash: &f.key,
        agent: AGENT,
        action: "doc_read",
        args: &a,
        grant_token_hash: None,
        mcp_token_hash: Some("write-token"),
    };
    error(
        call(&ActionCtx::new(&f.w.app, Some(&nobody)), &both),
        "forbidden",
        "This operation is unavailable to cloud clients",
    );
    error(
        remote("knowledge_restore", json!({ "document": {}, "mode": "copy", "phase": "content" }), "write-token"),
        "forbidden",
        "This operation is unavailable to cloud clients",
    );
    let perms =
        |docs: &str| json!({ "chat": "edit", "issues": "edit", "docs": docs, "boards": "edit", "agents": "view" });
    f.w.ui("members:setAccess", json!({ "memberId": me["_id"], "perms": perms("view") }));
    let denied =
        json!({ "id": page["id"], "markdown": "Denied by current membership", "expectedRevision": page["revision"] });
    match remote("doc_write", denied, "write-token") {
        Err(AppError::App { code: "forbidden", message }) => assert!(message.contains("edit access"), "{message}"),
        other => panic!("{other:?}"),
    }
    f.w.ui("members:setAccess", json!({ "memberId": me["_id"], "perms": perms("edit") }));
    // An edit says which app made it and for whom, so an open page can name the caret.
    f.w.put(Table::McpClients, json!({ "clientId": "test-client", "name": "Claude", "redirectUris": [] }));
    let added =
        remote("doc_write", json!({ "id": page["id"], "markdown": "By Claude", "mode": "append" }), "write-token");
    let version = added.unwrap()["baseVersion"].as_i64().unwrap();
    let steps = f.w.ui("prosemirror:getSteps", json!({ "id": page["id"], "version": version - 1 }));
    assert_eq!(steps["clientIds"], json!([format!("agent:{}:Claude", me["_id"].as_str().unwrap())]));
    let page = f.read(&page["id"]);
    let app = f.w.app.clone();
    super::super::docs_node::AFTER_PREPARE.with(|h| {
        *h.borrow_mut() = Some(Box::new(move || {
            app.store
                .write(|w| w.patch(Table::McpGrants, &write_grant, fields(json!({ "revokedAt": now_ms() }))))
                .unwrap();
        }))
    });
    error(
        remote(
            "doc_write",
            json!({ "id": page["id"], "markdown": "Revoked pending cloud edit", "expectedRevision": page["revision"] }),
            "write-token",
        ),
        "forbidden",
        "OAuth grant does not allow this document operation",
    );
    assert_eq!(f.read(&page["id"])["revision"], page["revision"]);
}

// TS: hub/convex/knowledgeTransport.test.ts:573, including the docs.update font controls.
#[test]
fn title_heading_is_removed_only_for_creation_and_replacement_and_fonts_survive() {
    let f = Fx::new("write-headings");
    assert_eq!(without_title_heading("# Launch plan\n\nBody", Some("Launch plan")), "Body");
    assert_eq!(without_title_heading("# Launch notes\n\nBody", Some("Launch plan")), "# Launch notes\n\nBody");
    for (md, title, expected) in [
        ("\u{feff}\t# LAUNCH PLAN ###\r\n \nBody", Some(" launch plan "), "Body"),
        ("\u{85}# Launch plan\nBody", Some("Launch plan"), "\u{85}# Launch plan\nBody"),
        ("# Launch plan\n\nBody", None, "# Launch plan\n\nBody"),
    ] {
        assert_eq!(without_title_heading(md, title), expected);
    }
    let made = result(f.call("doc_write", json!({ "create": true, "title": "Launch plan", "project": f.project, "markdown": "# Launch plan\n\nWe ship in March.\n\n# Risks\n\nNone yet." })));
    let page = f.read(&made["id"]);
    assert_eq!(page["markdown"], "We ship in March.\n\n# Risks\n\nNone yet.\n");
    let append = result(f.call(
        "doc_write",
        json!({ "id": page["id"], "mode": "append", "markdown": "# Launch plan\n\nAppended section" }),
    ));
    assert!(f.read(&page["id"])["markdown"].as_str().unwrap().contains("# Launch plan\n\nAppended section"));
    f.w.ui("docs:update", json!({ "docId": page["id"], "font": "serif" }));
    let stored = f.w.ui("docs:get", json!({ "docId": page["id"] }));
    assert_eq!(stored["doc"]["font"], "serif");
    assert_eq!(stored["doc"]["revision"], page["revision"].as_u64().unwrap() + 1);
    let replaced = result(f.call(
        "doc_write",
        json!({ "id": page["id"], "markdown": "# Launch plan\n\nAfter", "expectedRevision": append["revision"] }),
    ));
    assert_eq!(f.read(&page["id"])["markdown"], "After\n");
    assert_eq!(f.w.ui("docs:get", json!({ "docId": page["id"] }))["doc"]["font"], "serif");
    f.w.ui("docs:update", json!({ "docId": page["id"], "font": "default" }));
    assert!(f.w.ui("docs:get", json!({ "docId": page["id"] }))["doc"].get("font").is_none());
    assert!(replaced["revision"].as_u64().unwrap() >= 2);
}

// TS: hub/convex/knowledgeTransport.test.ts:595, both code-in-bold and exact named refusal.
#[test]
fn markdown_code_in_bold_survives_and_invalid_blocks_name_the_block() {
    let f = Fx::new("write-code");
    let page = f.create("Reopen rules", "**needs `reopen: true`** to claim");
    assert!(f.read(&page["id"])["markdown"].as_str().unwrap().contains("reopen: true"));
    refusal(f.call("doc_write", json!({ "title": "Broken page", "project": f.project, "blocks": [paragraph("intro", "Intro"), { "type": "paragraph", "content": [{ "type": "text", "text": "needs `reopen`", "styles": { "bold": true, "code": true } }] }] })), 400, "bad_request", "Invalid document block content in block 2 (paragraph): \"needs `reopen`\"");
    assert!(f.w.first(Table::Docs, &[("title", json!("Broken page"))]).is_none());
}

#[test]
fn typed_input_explicit_creation_and_revision_refusals_follow_ts_order() {
    let f = Fx::new("write-refusals");
    let page = f.create("Existing", "Before");
    for (a, message) in [
        (json!({ "create": 1 }), "create must be a boolean"),
        (
            json!({ "create": true, "id": null }),
            "Explicit creation requires a title without id, expectedRevision or baseVersion",
        ),
        (
            json!({ "create": true, "expectedRevision": -1 }),
            "Explicit creation requires a title without id, expectedRevision or baseVersion",
        ),
        (
            json!({ "create": true, "baseVersion": 0 }),
            "Explicit creation requires a title without id, expectedRevision or baseVersion",
        ),
        (json!({ "create": true, "title": " \u{feff}" }), "A title is required for a new document"),
        (json!({ "create": true, "title": 3 }), "Invalid title"),
        (json!({ "title": "x".repeat(201) }), "Invalid title"),
        (json!({ "id": "x".repeat(501) }), "Invalid id"),
        (json!({ "title": "New", "project": false }), "Invalid project"),
        (json!({ "title": "New", "folder": false }), "Invalid folder"),
        (json!({ "title": "New", "mode": "other" }), "mode must be replace or append"),
        (json!({ "title": "New", "mode": 1 }), "Invalid mode"),
        (json!({ "title": "New", "markdown": "x".repeat(900_001) }), "Invalid markdown"),
        (json!({ "title": "New", "markdown": null }), "Invalid markdown"),
        (json!({ "title": "New", "blocks": null }), "blocks must be an array"),
        (json!({ "title": "New" }), "Provide exactly one of markdown or blocks"),
        (json!({ "title": "New", "markdown": "Both", "blocks": [] }), "Provide exactly one of markdown or blocks"),
        (json!({}), "Give a document id or title"),
        (json!([]), "args must be an object"),
    ] {
        error(f.internal("doc_write", a), "bad_request", message);
    }
    for (key, message) in [("expectedRevision", "Invalid expectedRevision"), ("baseVersion", "Invalid baseVersion")] {
        for invalid in [json!(-1), json!(1.5), json!("1"), Value::Null, json!(9_007_199_254_740_992.0)] {
            let mut a = json!({ "id": page["id"], "markdown": "Denied" });
            a[key] = invalid;
            error(f.internal("doc_write", a), "bad_request", message);
        }
    }
    for (a, code, message) in [
        (json!({ "id": page["id"], "mode": "invalid" }), "bad_request", "revision is required"),
        (json!({ "id": page["id"], "revision": -1 }), "bad_request", "Invalid revision"),
        (json!({ "id": page["id"], "revision": 0 }), "not_found", "No such document revision"),
        (
            json!({ "id": page["id"], "revision": 1, "mode": "invalid" }),
            "bad_request",
            "mode must be replace or append",
        ),
    ] {
        error(f.internal("doc_restore", a), code, message);
    }
    for key in ["expectedRevision", "baseVersion"] {
        let mut a = json!({ "title": "Missing", "markdown": "Denied" });
        a[key] = json!(0);
        error(f.internal("doc_write", a), "conflict", "Read the existing document before replacing it");
    }
    let duplicate = result(f.call(
        "doc_write",
        json!({ "create": true, "title": "Existing", "project": f.project, "markdown": "Distinct" }),
    ));
    assert_ne!(duplicate["id"], page["id"]);
    error(
        f.internal(
            "doc_write",
            json!({ "title": "Existing", "project": f.project, "markdown": "Ambiguous", "expectedRevision": 1 }),
        ),
        "bad_request",
        "Cannot resolve this title safely; use a document ID from docs_page.",
    );
}

#[test]
fn implicit_creation_rechecks_absence_and_final_device_and_permission() {
    let f = Fx::new("write-create-final");
    // Register this name before clearing the heartbeat, which final creation would stage again.
    f.w.ok(&f.key, AGENT, "checkin", json!({}));
    f.w.patch(Table::ApiKeys, &f.key_id, json!({ "lastUsedAt": 0 }));
    let app = f.w.app.clone();
    let project = f.project.clone();
    let owner_id = f.s.owner.clone();
    BEFORE_CREATE.with(|h| {
        *h.borrow_mut() = Some(Box::new(move |_| {
            let owner_ctx = Ctx::new(&app, &app.identity);
            app.store
                .write(|w| {
                    let owner = w.get(Table::Members, &owner_id)?.unwrap();
                    create_doc(
                        &owner_ctx,
                        w,
                        &owner,
                        CreateDocArgs { title: Some("Race".into()), project_id: Some(project), ..Default::default() },
                        false,
                    )
                    .map_err(anyhow::Error::from)
                })
                .unwrap();
        }))
    });
    error(
        f.internal("doc_write", json!({ "title": "Race", "project": f.project, "markdown": "Pending" })),
        "conflict",
        "That document was created; read it before replacing it",
    );
    assert_eq!(f.w.app.store.read(|r| r.count(Table::Docs, &[("title", json!("Race"))])).unwrap(), 1);
    assert_eq!(f.w.first(Table::ApiKeys, &[("tokenHash", json!(f.key))]).unwrap()["lastUsedAt"], 0);
    let app = f.w.app.clone();
    let key_id = f.key_id.clone();
    BEFORE_CREATE.with(|h| {
        *h.borrow_mut() = Some(Box::new(move |_| {
            app.store.write(|w| w.patch(Table::ApiKeys, &key_id, fields(json!({ "revoked": true })))).unwrap();
        }))
    });
    error(
        f.internal("doc_write", json!({ "title": "Revoked", "markdown": "Pending" })),
        "unauthorized",
        "That key is not valid",
    );
    assert!(f.w.first(Table::Docs, &[("title", json!("Revoked"))]).is_none());
}

#[test]
fn final_device_permission_and_version_rechecks_do_not_overwrite_concurrent_work() {
    let f = Fx::new("write-final-guards");
    let page = f.create("Page", "Before");
    let app = f.w.app.clone();
    let member = f.w.member(&f.s, AGENT);
    super::super::docs_node::BEFORE_COMMIT.with(|h| *h.borrow_mut() = Some(Box::new(move |_| {
        app.store.write(|w| {
            let g = w.first(Table::Grants, &[("memberId", json!(member)), ("projectId", Value::Null)])?.unwrap();
            w.patch(Table::Grants, str_of(&g, "_id"), fields(json!({ "perms": { "chat": "edit", "issues": "edit", "docs": "view", "boards": "edit", "agents": "view" } })))
        }).unwrap();
    })));
    refusal(
        f.call("doc_write", json!({ "id": page["id"], "markdown": "Denied", "expectedRevision": page["revision"] })),
        403,
        "forbidden",
        "You cannot edit this doc",
    );
    super::super::docs_node::BEFORE_COMMIT.with(|h| *h.borrow_mut() = None);
    assert_eq!(f.read(&page["id"])["markdown"], "Before\n");
    f.w.set_access(
        &f.w.member(&f.s, AGENT),
        None,
        json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "view" }),
    );
    let app = f.w.app.clone();
    let id = page["id"].clone();
    super::super::docs_node::BEFORE_COMMIT.with(|h| {
        *h.borrow_mut() = Some(Box::new(move |_| {
            super::super::docs_node::BEFORE_COMMIT.with(|h| *h.borrow_mut() = None);
            write_document(
                &ActionCtx::new(&app, Some(&app.identity)),
                json!({ "docId": id, "markdown": "Concurrent", "expectedRevision": 1 }),
            )
            .unwrap();
        }))
    });
    assert!(matches!(
        f.call("doc_write", json!({ "id": page["id"], "markdown": "Stale", "expectedRevision": 1 })),
        Reply::Refused { status: 409, .. }
    ));
    super::super::docs_node::BEFORE_COMMIT.with(|h| *h.borrow_mut() = None);
    assert_eq!(f.read(&page["id"])["markdown"], "Concurrent\n");
}

#[test]
fn final_member_removal_and_creation_permission_are_rechecked() {
    let f = Fx::new("write-current-member");
    let page = f.create("Page", "Before");
    let member = f.w.member(&f.s, AGENT);
    let app = f.w.app.clone();
    let member_id = member.clone();
    super::super::docs_node::BEFORE_COMMIT.with(|h| {
        *h.borrow_mut() = Some(Box::new(move |_| {
            app.store.write(|w| w.patch(Table::Members, &member_id, fields(json!({ "removed": true })))).unwrap();
        }))
    });
    refusal(
        f.call("doc_write", json!({ "id": page["id"], "markdown": "Denied", "expectedRevision": 1 })),
        403,
        "forbidden",
        "codex@rog was removed from this workspace",
    );
    super::super::docs_node::BEFORE_COMMIT.with(|h| *h.borrow_mut() = None);
    let live =
        read_document(&ActionCtx::new(&f.w.app, Some(&f.w.app.identity)), json!({ "docId": page["id"] })).unwrap();
    assert_eq!(live["markdown"], "Before\n");
    assert_eq!(live["revision"], 1);
    f.w.patch(Table::Members, &member, json!({ "removed": false }));
    let app = f.w.app.clone();
    BEFORE_CREATE.with(|h| *h.borrow_mut() = Some(Box::new(move |_| {
        app.store.write(|w| {
            let g = w.first(Table::Grants, &[("memberId", json!(member)), ("projectId", Value::Null)])?.unwrap();
            w.patch(Table::Grants, str_of(&g, "_id"), fields(json!({ "perms": { "chat": "edit", "issues": "edit", "docs": "view", "boards": "edit", "agents": "view" } })))
        }).unwrap();
    })));
    assert!(
        matches!(f.call("doc_write", json!({ "title": "Cannot create", "project": f.project, "markdown": "Denied" })), Reply::Refused { status: 403, code, .. } if code == "forbidden")
    );
    assert!(f.w.first(Table::Docs, &[("title", json!("Cannot create"))]).is_none());
}

#[test]
fn title_and_id_resolution_keep_existing_hidden_archived_and_project_rules() {
    let f = Fx::new("write-title-rules");
    let page = f.create("One title", "Before");
    let edited = result(f.call(
        "doc_write",
        json!({ "title": "one TITLE", "project": f.project, "markdown": "After", "expectedRevision": 1 }),
    ));
    assert_eq!(edited["id"], page["id"]);
    assert_eq!(edited["created"], false);
    let other = f.w.project(&f.s, "Other");
    error(
        f.internal(
            "doc_write",
            json!({ "id": page["id"], "project": other, "markdown": "Denied", "expectedRevision": edited["revision"] }),
        ),
        "bad_request",
        "That doc is not in Other",
    );
    f.w.ui("docs:update", json!({ "docId": page["id"], "archived": true }));
    error(
        f.internal("doc_write", json!({ "title": "One title", "project": f.project, "markdown": "Denied" })),
        "bad_request",
        "Cannot resolve this title safely; use a document ID from docs_page.",
    );
    assert_eq!(f.w.app.store.read(|r| r.count(Table::Docs, &[("title", json!("One title"))])).unwrap(), 1);
    let folder = f.w.ui("folders:create", json!({ "projectId": f.project, "name": "Hidden" }));
    result(f.call(
        "doc_write",
        json!({ "title": "Hidden title", "project": f.project, "folder": folder, "markdown": "Hidden" }),
    ));
    f.w.ui("folders:setAccess", json!({ "folderId": folder, "members": [f.s.owner] }));
    error(
        f.internal("doc_write", json!({ "title": "Hidden title", "project": f.project, "markdown": "Denied" })),
        "bad_request",
        "Cannot resolve this title safely; use a document ID from docs_page.",
    );
    let foreign = f.w.studio("Foreign");
    let foreign_doc = f.w.ui("docs:create", json!({ "workspaceId": foreign.ws, "title": "Foreign page" }));
    assert!(
        matches!(f.call("doc_write", json!({ "id": foreign_doc, "markdown": "Denied", "expectedRevision": 1 })), Reply::Refused { status: 404, code, .. } if code == "not_found")
    );
    assert_eq!(f.w.app.store.read(|r| r.count(Table::Docs, &[("title", json!("Foreign page"))])).unwrap(), 1);
}

/// A commit made for a revision the page has left behind.
fn commit_stale(c: &Ctx, w: &Write, id: &str, caller: &prosemirror::DocumentCaller) -> AppResult<Value> {
    let live = prosemirror::live_document(w, id)?;
    let edit = prosemirror::Edit::new(live, &blocks_node(&json!([]))?, false)?;
    let guard = prosemirror::Commit { expected_revision: Some(0.0), base_version: Some(1.0), ..Default::default() };
    prosemirror::commit_document(c, w, id, caller, &guard, edit, None)
}

#[test]
fn final_caller_effects_are_staged_in_the_same_write_and_roll_back_on_conflict() {
    let f = Fx::new("write-caller-rollback");
    let page = f.create("Page", "Before");
    let (run, token) = f.held_run(&f.w.app.identity);
    f.w.patch(Table::ApiKeys, &f.key_id, json!({ "lastUsedAt": 0 }));
    let nobody = prosemirror::nobody();
    let ctx = ActionCtx::new(&f.w.app, Some(&nobody));
    let caller = prosemirror::DocumentCaller {
        token_hash: Some(token.clone()),
        agent: Some(AGENT.into()),
        ..Default::default()
    };
    let failed = ctx.mutation(|c, w| {
        prosemirror::document_access(c, w, page["id"].as_str().unwrap(), true, &caller, Some(w))?;
        assert!(
            truthy(w.get(Table::Runs, &run)?.unwrap().get("actedAt")),
            "the real helper has staged actedAt before the later guard failure"
        );
        commit_stale(c, w, page["id"].as_str().unwrap(), &caller)
    });
    error(failed, "conflict", "Document changed; read it again before editing");
    assert!(f
        .w
        .app
        .store
        .read(|r| r.get(Table::Runs, &run))
        .unwrap()
        .unwrap()
        .get("actedAt")
        .is_none_or(|v| v.is_null()));
    let device_caller = prosemirror::DocumentCaller {
        token_hash: Some(f.key.clone()),
        agent: Some(AGENT.into()),
        ..Default::default()
    };
    let failed = ctx.mutation(|c, w| {
        prosemirror::document_access(c, w, page["id"].as_str().unwrap(), true, &device_caller, Some(w))?;
        assert!(
            w.get(Table::ApiKeys, &f.key_id)?.unwrap()["lastUsedAt"].as_f64().unwrap() > 0.0,
            "the actual helper has staged the heartbeat"
        );
        commit_stale(c, w, page["id"].as_str().unwrap(), &device_caller)
    });
    error(failed, "conflict", "Document changed; read it again before editing");
    assert_eq!(f.w.app.store.read(|r| r.get(Table::ApiKeys, &f.key_id)).unwrap().unwrap()["lastUsedAt"], 0);
    assert_eq!(f.read(&page["id"])["markdown"], "Before\n");
    let new_name = "claude-code@rog";
    let new_caller = prosemirror::DocumentCaller {
        token_hash: Some(f.key.clone()),
        agent: Some(new_name.into()),
        ..Default::default()
    };
    let staged = std::cell::RefCell::new(Value::Null);
    let failed = ctx.mutation(|c, w| {
        let allowed = prosemirror::document_access(c, w, page["id"].as_str().unwrap(), true, &new_caller, Some(w))?;
        assert_eq!(str_of(&allowed.me, "name"), new_name);
        assert!(w.first(Table::Members, &[("name", json!(new_name))])?.is_some(), "new membership is staged");
        assert!(
            w.first(Table::Grants, &[("memberId", allowed.me["_id"].clone())])?.is_some(),
            "its grant is staged in the same transaction"
        );
        staged.replace(allowed.me["_id"].clone());
        commit_stale(c, w, page["id"].as_str().unwrap(), &new_caller)
    });
    error(failed, "conflict", "Document changed; read it again before editing");
    assert!(f.w.first(Table::Members, &[("name", json!(new_name))]).is_none());
    // The grant staged for it went with the rollback too (m-doc-write-rollback-proof).
    assert!(staged.borrow().is_string());
    assert!(f.w.first(Table::Grants, &[("memberId", staged.borrow().clone())]).is_none());
    assert_eq!(f.w.app.store.read(|r| r.get(Table::ApiKeys, &f.key_id)).unwrap().unwrap()["lastUsedAt"], 0);
    let accepted = result(f.w.dispatch(
        &token,
        "",
        "doc_write",
        json!({ "id": page["id"], "markdown": "Accepted", "expectedRevision": 1 }),
    ));
    assert_eq!(accepted["created"], false);
    assert!(truthy(f.w.app.store.read(|r| r.get(Table::Runs, &run)).unwrap().unwrap().get("actedAt")));
}

#[test]
fn device_grant_and_caller_refusals_precede_missing_document_and_keep_oauth_boundary() {
    let f = Fx::new("write-grant-order");
    let page = f.create("Page", "Before");
    let nobody = prosemirror::nobody();
    let ask = |id: &str, caller: prosemirror::DocumentCaller| -> AppResult<Value> {
        ActionCtx::new(&f.w.app, Some(&nobody))
            .mutation(|c, w| prosemirror::document_access(c, w, id, true, &caller, Some(w)).map(|_| Value::Null))
    };
    error(
        ask(
            "missing",
            prosemirror::DocumentCaller {
                token_hash: Some(f.key.clone()),
                agent: Some(AGENT.into()),
                mcp_token_hash: Some("cloud".into()),
                grant_token_hash: Some("missing".into()),
            },
        ),
        "bad_request",
        "Use exactly one complete document caller",
    );
    error(
        ask(
            "missing",
            prosemirror::DocumentCaller {
                mcp_token_hash: Some("".into()),
                grant_token_hash: Some("missing".into()),
                ..Default::default()
            },
        ),
        "unauthenticated",
        "Invalid OAuth token",
    );
    for id in ["missing", page["id"].as_str().unwrap()] {
        error(
            ask(
                id,
                prosemirror::DocumentCaller {
                    token_hash: Some(f.key.clone()),
                    agent: Some(AGENT.into()),
                    grant_token_hash: Some("missing".into()),
                    ..Default::default()
                },
            ),
            "forbidden",
            REVOKED_CONNECTION,
        );
    }
    let grant = f.w.put(
        Table::McpGrants,
        json!({ "revokedAt": now_ms(), "resource": "https://unconfigured.invalid/api/mcp", "agentKeyId": f.key_id }),
    );
    f.w.put(
        Table::McpTokens,
        json!({ "grantId": grant, "tokenHash": "revoked-grant", "kind": "access", "expiresAt": now_ms() + 60_000.0 }),
    );
    error(
        ask(
            "missing",
            prosemirror::DocumentCaller {
                token_hash: Some(f.key.clone()),
                agent: Some(AGENT.into()),
                grant_token_hash: Some("revoked-grant".into()),
                ..Default::default()
            },
        ),
        "forbidden",
        REVOKED_CONNECTION,
    );
    // A token that is no live connection. TS: prosemirror.ts:48-52
    error(
        ask(
            page["id"].as_str().unwrap(),
            prosemirror::DocumentCaller { mcp_token_hash: Some("cloud".into()), ..Default::default() },
        ),
        "forbidden",
        "OAuth grant does not allow this document operation",
    );
    for action in ["doc_write", "doc_restore"] {
        let a = json!({ "id": page["id"], "markdown": "Denied", "revision": 1, "expectedRevision": 1 });
        let req = Request {
            token_hash: &f.key,
            agent: AGENT,
            action,
            args: &a,
            grant_token_hash: Some("revoked-grant"),
            mcp_token_hash: None,
        };
        error(call(&ActionCtx::new(&f.w.app, Some(&nobody)), &req), "forbidden", REVOKED_CONNECTION);
    }
}

#[test]
fn legacy_revision_markdown_restores_with_current_guard_and_restore_metadata() {
    let f = Fx::new("write-legacy-revision");
    let page = f.create("Page", "Current");
    f.w.put(Table::DocRevisions, json!({ "docId": page["id"], "workspaceId": f.s.ws, "revision": 77, "markdown": "Legacy body", "createdBy": f.s.owner, "createdAt": now_ms() }));
    let restored = result(
        f.call("doc_restore", json!({ "id": page["id"], "revision": 77, "expectedRevision": page["revision"] })),
    );
    assert_eq!(f.read(&page["id"])["markdown"], "Legacy body\n");
    let history =
        f.w.first(Table::DocRevisions, &[("docId", page["id"].clone()), ("revision", restored["revision"].clone())])
            .unwrap();
    assert_eq!(history["kind"], "restore");
    assert_eq!(history["restoredFrom"].as_f64(), Some(77.0));
    // The public tool excludes mode; the internal transport still validates it and forces replace.
    let again = f
        .internal(
            "doc_restore",
            json!({ "id": page["id"], "revision": 77, "mode": "append", "expectedRevision": restored["revision"] }),
        )
        .unwrap();
    assert_eq!(f.read(&page["id"])["markdown"], "Legacy body\n");
    assert_eq!(again["created"], false);
}

#[test]
fn knowledge_restore_public_dispatch_uses_restore_context_and_keeps_doc_read() {
    let w = World::new("restore-dispatch");
    let s = w.studio("Atlas");
    let project = w.project(&s, "Recovery");
    let (_, key) = w.key(&s, "Restore");
    let source = json!({ "_id": "archive", "title": "Recovered", "markdown": "Rich body" });
    let a = json!({ "document": source, "mode": "copy", "phase": "content", "workspaceId": s.ws, "project": project });
    let restored = match w.dispatch(&key, "recovery@rog", "knowledge_restore", a) {
        Reply::Result(v) => v,
        other => panic!("{other:?}"),
    };
    assert_eq!(restored.as_object().unwrap().len(), 3);
    let read = match w.dispatch(&key, "recovery@rog", "doc_read", json!({ "id": restored["documentId"] })) {
        Reply::Result(v) => v,
        other => panic!("{other:?}"),
    };
    assert_eq!(read["markdown"], "Rich body\n");
    assert_eq!(read["revision"], restored["revision"]);
    let nobody = super::super::prosemirror::nobody();
    let ctx = ActionCtx::new(&w.app, Some(&nobody));
    for (args, message) in [
        (json!({ "workspaceId": "other" }), "No such workspace"),
        (json!({ "project": 3 }), "Invalid project"),
        (json!([]), "args must be an object"),
    ] {
        let req = Request {
            token_hash: &key,
            agent: "recovery@rog",
            action: "knowledge_restore",
            args: &args,
            grant_token_hash: None,
            mcp_token_hash: None,
        };
        assert_eq!(call(&ctx, &req).unwrap_err().to_string(), message);
    }
    let args = json!({});
    let req = Request {
        token_hash: &key,
        agent: "recovery@rog",
        action: "knowledge_restore",
        args: &args,
        grant_token_hash: Some("revoked"),
        mcp_token_hash: None,
    };
    assert_eq!(call(&ctx, &req).unwrap_err().to_string(), REVOKED_CONNECTION);
}

impl Fx {
    fn import(&self, source: &str, markdown: &str) -> Value {
        result(self.call("knowledge_import", json!({ "project": self.project, "sourceId": source, "sourceHash": "v1", "title": "Imported page", "markdown": markdown })))
    }
    fn collect(&self, mut a: Value, max: usize) -> Vec<Value> {
        let mut docs = Vec::new();
        for _ in 0..max {
            let page = result(self.call("knowledge_export", a.clone()));
            assert_eq!(page["isDone"], page["nextCursor"].is_null());
            assert!(
                page["documents"].as_array().unwrap().len() <= export_limit(&object(&a).unwrap()).unwrap() as usize
            );
            docs.extend(page["documents"].as_array().unwrap().iter().cloned());
            if page["nextCursor"].is_null() {
                return docs;
            }
            a["cursor"] = page["nextCursor"].clone();
        }
        panic!("export did not terminate within {max} calls");
    }
}

// TS: hub/convex/knowledgeTransport.test.ts:123, the complete source import case.
#[test]
fn source_import_is_idempotent_and_requires_current_guards_after_manual_edits() {
    let f = Fx::new("transfer-source");
    let mut a = json!({ "project": f.project, "sourceId": "wiki:entry", "sourceHash": "hash-v1", "title": "Imported page", "blocks": [paragraph("source", "First source")] });
    let imported = result(f.call("knowledge_import", a.clone()));
    assert_eq!(imported.as_object().unwrap().len(), 6);
    assert_eq!(imported["docId"], imported["id"]);
    assert_eq!(imported["documentId"], imported["id"]);
    assert_eq!(imported["changed"], true);
    let repeated = result(f.call("knowledge_import", a.clone()));
    assert_eq!(
        repeated,
        json!({ "docId": imported["id"], "id": imported["id"], "documentId": imported["id"], "changed": false, "revision": imported["revision"], "baseVersion": imported["baseVersion"] })
    );
    let manual = write_document(&ActionCtx::new(&f.w.app, Some(&f.w.app.identity)), json!({ "docId": imported["id"], "markdown": "A person changed the source", "expectedRevision": imported["revision"] })).unwrap();
    refusal(
        f.call("knowledge_import", a.clone()),
        409,
        "conflict",
        "The imported document was edited; read it before replacing the source",
    );
    a["sourceHash"] = json!("hash-v2");
    a["blocks"] = json!([paragraph("source", "Second source")]);
    refusal(
        f.call("knowledge_import", a.clone()),
        409,
        "conflict",
        "The source already exists; read its current revision before replacing it",
    );
    a["expectedRevision"] = manual["revision"].clone();
    a["baseVersion"] = manual["baseVersion"].clone();
    let accepted = result(f.call("knowledge_import", a));
    assert_eq!(accepted["id"], imported["id"]);
    assert_eq!(accepted["changed"], true);
    assert_eq!(f.read(&imported["id"])["markdown"], "Second source\n");
}

// TS: hub/convex/knowledgeTransport.test.ts:400, including stale row caches and both scopes.
#[test]
fn paginated_exports_include_active_and_archived_live_pm_pages_and_folder_scope() {
    let f = Fx::new("transfer-live-pages");
    let folder = f.w.ui("folders:create", json!({ "projectId": f.project, "name": "Private" }));
    let mut made = Vec::new();
    for title in ["Active page", "Archived page"] {
        made.push(result(f.call(
            "doc_write",
            json!({ "title": title, "project": f.project, "folder": folder, "markdown": "Initial content" }),
        )));
    }
    let elsewhere = f.create("Elsewhere", "Elsewhere");
    f.w.ui("docs:update", json!({ "docId": made[1]["id"], "archived": true }));
    let live = result(f.call("doc_read", json!({ "id": made[0]["id"], "format": "blocks" })));
    f.w.patch(
        Table::Docs,
        made[0]["id"].as_str().unwrap(),
        json!({ "markdown": "Deliberately stale cache", "blocks": [paragraph("stale-cache", "Stale")] }),
    );
    let all = f.collect(json!({}), 20);
    assert_eq!(all.len(), 3);
    for id in [&made[0]["id"], &made[1]["id"], &elsewhere["id"]] {
        assert_eq!(all.iter().filter(|d| &d["_id"] == id).count(), 1);
    }
    let active = all.iter().find(|d| d["_id"] == made[0]["id"]).unwrap();
    for key in ["blocks", "revision", "baseVersion"] {
        assert_eq!(active[key], live[key]);
    }
    assert_eq!(active["markdown"], "Initial content\n");
    assert_eq!(all.iter().find(|d| d["_id"] == made[1]["id"]).unwrap()["archived"], true);
    let scoped = f.collect(json!({ "project": f.project, "folder": folder }), 20);
    assert_eq!(scoped.len(), 2);
    assert!(scoped.iter().all(|d| d["_id"] != elsewhere["id"]));
    let other_project = f.w.project(&f.s, "Other");
    result(
        f.call("doc_write", json!({ "project": other_project, "title": "Other project page", "markdown": "Other" })),
    );
    assert_eq!(f.collect(json!({ "project": f.project }), 20).len(), 3);
    assert_eq!(f.collect(json!({ "project": other_project }), 20).len(), 1);
}

// TS: hub/convex/knowledgeTransport.test.ts:440, every limit/default/clamp assertion.
#[test]
fn export_page_limits_default_to_one_and_clamp_large_integers_to_ten() {
    let f = Fx::new("transfer-limits");
    let made: Vec<Value> =
        ["One", "Two", "Three", "Four", "Five"].iter().map(|title| f.create(title, "Body")).collect();
    for doc in &made[3..] {
        f.w.ui("docs:update", json!({ "docId": doc["id"], "archived": true }));
    }
    let collect = |args: Value| -> Vec<usize> {
        let mut args = args;
        let mut ids = Vec::new();
        let mut sizes = Vec::new();
        for _ in 0..20 {
            let page = result(f.call("knowledge_export", args.clone()));
            let docs = page["documents"].as_array().unwrap();
            sizes.push(docs.len());
            ids.extend(docs.iter().map(|d| d["_id"].clone()));
            assert_eq!(page["isDone"], page["nextCursor"].is_null());
            if page["nextCursor"].is_null() {
                assert_eq!(ids.len(), 5);
                for doc in &made {
                    assert_eq!(ids.iter().filter(|id| **id == doc["id"]).count(), 1);
                }
                return sizes;
            }
            args["cursor"] = page["nextCursor"].clone();
        }
        panic!("pagination did not terminate");
    };
    let one = collect(json!({}));
    assert_eq!(one.iter().max(), Some(&1));
    let null = collect(json!({ "limit": null }));
    assert_eq!(null, one);
    let two = collect(json!({ "limit": 2 }));
    assert_eq!(two.iter().max(), Some(&2));
    assert!(two.len() < one.len());
    collect(json!({ "limit": 10 }));
    for limit in [json!(0), json!(1.5), json!(-1), json!("2"), json!(true)] {
        refusal(
            f.call("knowledge_export", json!({ "limit": limit })),
            400,
            "bad_request",
            "limit must be a whole number, 1 or more",
        );
    }
    for n in 0..9 {
        f.create(&format!("More {n}"), "Body");
    }
    let many = result(f.call("knowledge_export", json!({ "limit": 50 })));
    assert_eq!(many["documents"].as_array().unwrap().len(), 10);
    assert_eq!(many["isDone"], false);
    // Integer rather than safe-integer: TS accepts a finite integer above 2^53, then clamps it.
    assert_eq!(export_limit(&object(&json!({ "limit": 1e30 })).unwrap()).unwrap(), 10.0);
}

fn stored_attachment(f: &Fx, page: &Value, bytes: &[u8], name: &str) -> String {
    use crate::storage::{self, UploadRecord};
    let path = format!("transport-{}", krnl_core::new_id(Table::Storage));
    let id =
        f.w.app
            .store
            .write(|w| {
                storage::put_bytes(w, &path, bytes)?;
                storage::record_upload(
                    w,
                    &UploadRecord {
                        path: path.clone(),
                        store: "postgres".into(),
                        key: path.clone(),
                        workspace_id: f.s.ws.clone(),
                        owner: f.s.owner.clone(),
                        size: bytes.len() as u64,
                        sha256: storage::digest(bytes),
                        content_type: Some("image/png".into()),
                        grant: None,
                    },
                )
            })
            .unwrap();
    f.w.put(Table::DocMedia, json!({ "docId": page["id"], "workspaceId": f.s.ws, "storageId": id, "createdBy": f.s.owner, "name": name, "size": bytes.len(), "contentType": "image/png" }));
    id
}

// TS: hub/convex/knowledgeTransport.test.ts:484. Native storage bytes and DocMedia are seeded
// through existing helpers; the broken public upload route is not exercised or claimed.
#[test]
fn exports_include_owned_metadata_and_only_canonicalize_media_and_link_destinations() {
    let f = Fx::new("transfer-attachments");
    let page = f.create("Attachment page", "Before");
    let id = stored_attachment(&f, &page, b"png", "image.png");
    let info = ActionCtx::new(&f.w.app, Some(&prosemirror::nobody()))
        .query(|c, r| {
            file_info(
                c,
                r,
                &Request {
                    token_hash: &f.key,
                    agent: AGENT,
                    action: "knowledge_export",
                    args: &json!({}),
                    grant_token_hash: None,
                    mcp_token_hash: None,
                },
                AGENT,
                &id,
            )
        })
        .unwrap();
    let url = url::Url::parse(info["url"].as_str().unwrap()).unwrap();
    let old = format!("{}{}?storageId={id}&token=expired-token", url.origin().ascii_serialization(), url.path());
    let link = |href: &str| json!({ "type": "link", "href": href, "content": [{ "type": "text", "text": "Download", "styles": {} }] });
    let blocks = json!([
        { "id": "image", "type": "image", "props": { "url": old, "caption": format!("Literal {old}") } },
        { "id": "download", "type": "paragraph", "content": [link(&old), { "type": "text", "text": format!("Literal {old}"), "styles": {} }] },
        { "id": "external", "type": "video", "props": { "url": "https://example.com/video", "caption": "External media" } },
        { "id": "table", "type": "table", "content": { "type": "tableContent", "rows": [{ "cells": [[link(&old)], [{ "type": "text", "text": old, "styles": {} }]] }] } },
        { "id": "parent", "type": "paragraph", "content": [], "children": [{ "id": "child", "type": "file", "props": { "url": format!("{}?storageId={id}&token=old", url.path()), "caption": old } }] }
    ]);
    result(f.call("doc_write", json!({ "id": page["id"], "blocks": blocks, "expectedRevision": page["revision"] })));
    f.w.ui("docs:update", json!({ "docId": page["id"], "archived": true }));
    let live = result(f.call("doc_read", json!({ "id": page["id"], "format": "blocks" })));
    let exported = f.collect(json!({}), 6);
    assert_eq!(exported.len(), 1);
    let doc = &exported[0];
    assert_eq!(doc["_id"], page["id"]);
    assert_eq!(doc["archived"], true);
    assert_eq!(doc["revision"], live["revision"]);
    assert_eq!(doc["baseVersion"], live["baseVersion"]);
    let stable = format!("atlas://file/{id}");
    assert_eq!(
        doc["attachments"],
        json!([{ "storageId": id, "name": "image.png", "contentType": "image/png", "size": 3, "url": stable }])
    );
    assert_eq!(doc["blocks"][0]["props"]["url"], stable);
    assert_eq!(doc["blocks"][0]["props"]["caption"], format!("Literal {old}"));
    assert_eq!(doc["blocks"][1]["content"][0]["href"], stable);
    assert_eq!(doc["blocks"][1]["content"][1]["text"], format!("Literal {old}"));
    assert_eq!(doc["blocks"][2]["props"]["url"], "https://example.com/video");
    assert_eq!(doc["blocks"][2]["props"]["caption"], "External media");
    assert_eq!(doc["blocks"][3]["content"]["rows"][0]["cells"][0]["content"][0]["href"], stable);
    assert_eq!(doc["blocks"][3]["content"]["rows"][0]["cells"][1]["content"][0]["text"], old);
    assert_eq!(doc["blocks"][4]["children"][0]["props"]["url"], stable);
    assert_eq!(doc["blocks"][4]["children"][0]["props"]["caption"], old);
    assert!(doc["markdown"].as_str().unwrap().contains(&stable));
    assert_eq!(f.w.app.store.read(|r| r.get(Table::ApiKeys, &f.key_id)).unwrap().unwrap()["revoked"], false);
    let local = format!("{}?storageId={id}", url.path());
    let raw = json!([{ "type": "audio", "props": { "url": local }, "content": [link(&local)] }]);
    let canonical = json!([{ "type": "audio", "props": { "url": stable }, "content": [link(&stable)] }]);
    assert_eq!(archive_blocks(&raw, std::slice::from_ref(&info)).unwrap(), canonical);
    // Archive traversal preserves every unrecognised URL, property, literal and caption.
    let others = [
        format!("https://foreign.invalid{}?storageId={id}", url.path()),
        format!("//foreign.invalid{}?storageId={id}", url.path()),
        format!("//archive.invalid{}?storageId={id}", url.path()),
        format!("/\t\\archive.invalid{}?storageId={id}", url.path()),
        format!("/\\foreign.invalid{}?storageId={id}", url.path()),
        format!("{}/other?storageId={id}", url.origin().ascii_serialization()),
        format!("{}?storageId=unknown", url.path()),
        "http://[invalid".into(),
    ];
    for other in others {
        let raw = json!([{ "type": "audio", "props": { "url": other, "caption": old, "custom": 7 }, "content": [link(&other)], "other": old }]);
        assert_eq!(archive_blocks(&raw, std::slice::from_ref(&info)).unwrap(), raw);
    }
    let raw = json!([{ "type": "paragraph", "props": { "url": old }, "other": old, "content": [{ "type": "text", "text": old, "href": old }] }]);
    assert_eq!(archive_blocks(&raw, &[info]).unwrap(), raw);
}

#[test]
fn final_public_import_rechecks_device_member_and_access_after_preparation() {
    for cause in ["device", "member", "access"] {
        let f = Fx::new(&format!("transfer-final-{cause}"));
        let imported = f.import("guarded-source", "Before");
        let app = f.w.app.clone();
        let key = f.key_id.clone();
        let member = f.w.member(&f.s, AGENT);
        super::super::docs_node::AFTER_PREPARE.with(|h| *h.borrow_mut() = Some(Box::new(move || {
            app.store.write(|w| match cause {
                "device" => w.patch(Table::ApiKeys, &key, fields(json!({ "revoked": true }))),
                "member" => w.patch(Table::Members, &member, fields(json!({ "removed": true }))),
                _ => {
                    let grant = w.first(Table::Grants, &[("memberId", json!(member)), ("projectId", Value::Null)])?.unwrap();
                    w.patch(Table::Grants, str_of(&grant, "_id"), fields(json!({ "perms": { "chat": "edit", "issues": "edit", "docs": "view", "boards": "edit", "agents": "view" } })))
                }
            }).unwrap();
        })));
        let reply = f.call("knowledge_import", json!({ "sourceId": "guarded-source", "sourceHash": "v2", "title": "Pending", "markdown": "Denied", "expectedRevision": imported["revision"], "baseVersion": imported["baseVersion"] }));
        match cause {
            "device" => refusal(reply, 401, "unauthorized", "That key is not valid"),
            "member" => refusal(reply, 403, "forbidden", "codex@rog was removed from this workspace"),
            _ => assert!(matches!(reply, Reply::Refused { status: 403, code, .. } if code == "forbidden")),
        }
        let live =
            read_document(&ActionCtx::new(&f.w.app, Some(&f.w.app.identity)), json!({ "docId": imported["id"] }))
                .unwrap();
        assert_eq!(live["markdown"], "Before\n");
        assert_eq!(live["revision"], imported["revision"]);
        assert_eq!(live["baseVersion"], imported["baseVersion"]);
        assert_eq!(live["doc"]["sourceHash"], "v1");
    }
}

#[test]
fn public_final_import_stages_run_and_heartbeat_effects_then_rolls_them_back_on_conflict() {
    let f = Fx::new("transfer-final-rollback");
    let imported = f.import("source", "Before");
    let (run, token) = f.held_run(&f.w.app.identity);
    let run_id = run.clone();
    AFTER_IMPORT_MEMBER.with(|h| {
        *h.borrow_mut() = Some(Box::new(move |_, w, me| {
            assert_eq!(str_of(me, "name"), AGENT);
            assert!(
                truthy(w.get(Table::Runs, &run_id)?.unwrap().get("actedAt")),
                "the final import Write staged actedAt"
            );
            Ok(())
        }))
    });
    refusal(f.w.dispatch(&token, "", "knowledge_import", json!({ "sourceId": "source", "sourceHash": "changed", "title": "Pending", "markdown": "After", "expectedRevision": 0 })), 409, "conflict", "Document changed; read it again before editing");
    assert!(f
        .w
        .app
        .store
        .read(|r| r.get(Table::Runs, &run))
        .unwrap()
        .unwrap()
        .get("actedAt")
        .is_none_or(|v| v.is_null()));
    f.w.patch(Table::ApiKeys, &f.key_id, json!({ "lastUsedAt": 0 }));
    let key_id = f.key_id.clone();
    AFTER_IMPORT_MEMBER.with(|h| {
        *h.borrow_mut() = Some(Box::new(move |_, w, _| {
            assert!(
                w.get(Table::ApiKeys, &key_id)?.unwrap()["lastUsedAt"].as_f64().unwrap() > 0.0,
                "heartbeat staged in final Write"
            );
            Ok(())
        }))
    });
    refusal(f.call("knowledge_import", json!({ "sourceId": "source", "sourceHash": "changed", "title": "Pending", "markdown": "After", "expectedRevision": 0 })), 409, "conflict", "Document changed; read it again before editing");
    assert_eq!(f.w.app.store.read(|r| r.get(Table::ApiKeys, &f.key_id)).unwrap().unwrap()["lastUsedAt"], 0);
    let live = f.read(&imported["id"]);
    assert_eq!(live["markdown"], "Before\n");
    assert_eq!(live["revision"], imported["revision"]);
    assert_eq!(live["baseVersion"], imported["baseVersion"]);
    // Existing caller initialisation and earlier committed reads are outside this rollback claim.
    let nobody = prosemirror::nobody();
    let action = ActionCtx::new(&f.w.app, Some(&nobody));
    let stale_me = f.w.first(Table::Members, &[("name", json!(AGENT))]).unwrap();
    let fresh = "claude-code@rog";
    let grants_before = f.w.app.store.read(|r| r.count(Table::Grants, &[])).unwrap();
    AFTER_IMPORT_MEMBER.with(|h| {
        *h.borrow_mut() = Some(Box::new(move |_, w, me| {
            assert_eq!(str_of(me, "name"), fresh);
            assert!(w.first(Table::Members, &[("name", json!(fresh))])?.is_some());
            assert!(w.first(Table::Grants, &[("memberId", me["_id"].clone())])?.is_some());
            Ok(())
        }))
    });
    let a: ImportArgs = super::super::args::args(json!({ "workspaceId": f.s.ws, "sourceId": "source", "sourceHash": "changed", "title": "Pending", "markdown": "After", "expectedRevision": 0 })).unwrap();
    error(
        import_document_for(
            &action,
            &stale_me,
            a,
            &KnowledgeCaller { token_hash: Some(f.key.clone()), agent: Some(fresh.into()), ..Default::default() },
        ),
        "conflict",
        "Document changed; read it again before editing",
    );
    assert!(f.w.first(Table::Members, &[("name", json!(fresh))]).is_none());
    assert_eq!(f.w.app.store.read(|r| r.count(Table::Grants, &[])).unwrap(), grants_before);
    assert_eq!(f.w.app.store.read(|r| r.get(Table::ApiKeys, &f.key_id)).unwrap().unwrap()["lastUsedAt"], 0);
    assert_eq!(f.read(&imported["id"])["markdown"], "Before\n");
    let accepted = result(f.w.dispatch(&token, "", "knowledge_import", json!({ "sourceId": "source", "sourceHash": "changed", "title": "Accepted", "markdown": "After", "expectedRevision": imported["revision"], "baseVersion": imported["baseVersion"] })));
    assert_eq!(accepted["changed"], true);
    assert!(truthy(f.w.app.store.read(|r| r.get(Table::Runs, &run)).unwrap().unwrap().get("actedAt")));
}

#[test]
fn import_validation_order_raw_sources_heading_and_review_reset_match_ts() {
    let f = Fx::new("transfer-import-refusals");
    let base = json!({ "project": f.project, "sourceId": " raw-source ", "sourceHash": " hash ", "title": " Heading ", "markdown": "# Heading\n\nBody", "sourceUrl": "https://source.test/entry" });
    let made = result(f.call("knowledge_import", base.clone()));
    assert_eq!(f.read(&made["id"])["markdown"], "Body\n");
    let row = f.w.app.store.read(|r| r.get(Table::Docs, made["id"].as_str().unwrap())).unwrap().unwrap();
    assert_eq!(row["sourceId"], " raw-source ");
    assert_eq!(row["sourceHash"], " hash ");
    assert_eq!(row["title"], "Heading");
    assert_eq!(row["sourceUrl"], "https://source.test/entry");
    f.w.patch(
        Table::Docs,
        made["id"].as_str().unwrap(),
        json!({ "status": "approved", "reviewedAt": now_ms(), "reviewedBy": f.s.owner, "supersededBy": made["id"] }),
    );
    let mut replace = base.clone();
    replace["sourceHash"] = json!("new");
    replace["expectedRevision"] = made["revision"].clone();
    result(f.call("knowledge_import", replace));
    let row = f.w.app.store.read(|r| r.get(Table::Docs, made["id"].as_str().unwrap())).unwrap().unwrap();
    assert_eq!(row["status"], "draft");
    for field in ["reviewedAt", "reviewedBy", "supersededBy"] {
        assert!(row.get(field).is_none());
    }
    for (patch, message) in [
        (json!({ "sourceId": "" }), "sourceId, sourceHash and title are required"),
        (json!({ "sourceHash": "" }), "sourceId, sourceHash and title are required"),
        (json!({ "title": "" }), "sourceId, sourceHash and title are required"),
        (json!({ "sourceId": false }), "Invalid sourceId"),
        (json!({ "sourceHash": "x".repeat(501) }), "Invalid sourceHash"),
        (json!({ "title": 3 }), "Invalid title"),
        (json!({ "markdown": null }), "Invalid markdown"),
        (json!({ "blocks": [] }), "Provide exactly one of markdown or blocks"),
        (json!({ "sourceId": " " }), "Invalid import source"),
        (json!({ "title": " " }), "Use a nonempty title of at most 200 characters"),
        (json!({ "sourceUrl": false, "expectedRevision": -1 }), "Invalid sourceUrl"),
        (json!({ "sourceUrl": "x".repeat(4001) }), "Invalid sourceUrl"),
        (json!({ "expectedRevision": -1 }), "Invalid expectedRevision"),
        (json!({ "baseVersion": 0.5 }), "Invalid baseVersion"),
    ] {
        let mut a = base.clone();
        for (key, value) in patch.as_object().unwrap() {
            a[key] = value.clone();
        }
        error(f.internal("knowledge_import", a), "bad_request", message);
    }
    let huge = json!({ "sourceId": "huge", "sourceHash": "v1", "title": "Huge", "blocks": [paragraph("huge", &"x".repeat(900_000))] });
    error(f.internal("knowledge_import", huge), "bad_request", "Imported document exceeds 900,000 characters");
    refusal(f.call("knowledge_import", json!({ "sourceId": "gone", "sourceHash": "hash", "title": "Missing", "markdown": "Body", "expectedRevision": 0 })), 409, "conflict", "The source no longer exists; import it as a new document");
    // A colliding hidden source must not leak its id/title/revision.
    let folder = f.w.ui("folders:create", json!({ "projectId": f.project, "name": "Hidden" }));
    let hidden = result(f.call("knowledge_import", json!({ "project": f.project, "folder": folder, "sourceId": "hidden", "sourceHash": "v1", "title": "Hidden title", "markdown": "Private" })));
    f.w.ui("folders:setAccess", json!({ "folderId": folder, "members": [f.s.owner] }));
    refusal(
        f.call(
            "knowledge_import",
            json!({ "sourceId": "hidden", "sourceHash": "v2", "title": "Pending", "markdown": "Denied" }),
        ),
        404,
        "not_found",
        "No such document",
    );
    assert_eq!(
        f.w.app.store.read(|r| r.get(Table::Docs, hidden["id"].as_str().unwrap())).unwrap().unwrap()["sourceHash"],
        "v1"
    );
}

#[test]
fn export_cursor_validation_scope_stage_and_empty_pagination_are_bounded() {
    let f = Fx::new("transfer-cursors");
    let first = result(f.call("knowledge_export", json!({ "project": f.project, "limit": 10 })));
    assert_eq!(first["documents"], json!([]));
    assert_eq!(first["isDone"], false);
    let boundary: Value = serde_json::from_str(first["nextCursor"].as_str().unwrap()).unwrap();
    assert_eq!(boundary, json!({ "version": 1, "stage": 1, "cursor": null }));
    let end = result(f.call("knowledge_export", json!({ "project": f.project, "cursor": first["nextCursor"] })));
    assert_eq!(end, json!({ "documents": [], "isDone": true, "nextCursor": null }));
    for cursor in [
        "broken",
        "null",
        "[]",
        "{}",
        "{\"version\":2,\"stage\":0,\"cursor\":null}",
        "{\"version\":1,\"stage\":2,\"cursor\":null}",
        "{\"version\":1,\"stage\":0}",
        "{\"version\":1,\"stage\":0,\"cursor\":false}",
    ] {
        error(
            f.internal("knowledge_export", json!({ "cursor": cursor, "limit": 0 })),
            "bad_request",
            "Invalid export cursor",
        );
    }
    error(f.internal("knowledge_export", json!({ "cursor": null })), "bad_request", "Invalid cursor");
    error(f.internal("knowledge_export", json!({ "cursor": "x".repeat(36_001) })), "bad_request", "Invalid cursor");
    let page = f.create("A", "A");
    f.create("B", "B");
    let start = result(f.call("knowledge_export", json!({ "project": f.project })));
    let mut outer: Value = serde_json::from_str(start["nextCursor"].as_str().unwrap()).unwrap();
    assert_eq!(outer["stage"], 0);
    let other = f.w.project(&f.s, "Other");
    error(
        f.internal("knowledge_export", json!({ "project": other, "cursor": start["nextCursor"] })),
        "bad_request",
        "Invalid knowledge cursor",
    );
    let folder = f.w.ui("folders:create", json!({ "projectId": f.project, "name": "Scope" }));
    error(
        f.internal(
            "knowledge_export",
            json!({ "project": f.project, "folder": folder, "cursor": start["nextCursor"] }),
        ),
        "bad_request",
        "Invalid knowledge cursor",
    );
    outer["stage"] = json!(1);
    error(
        f.internal("knowledge_export", json!({ "project": f.project, "cursor": outer.to_string() })),
        "bad_request",
        "Invalid knowledge cursor",
    );
    outer["stage"] = json!(0);
    let mut inner: Value = serde_json::from_str(outer["cursor"].as_str().unwrap()).unwrap();
    inner["version"] = json!(0);
    outer["cursor"] = json!(inner.to_string());
    error(
        f.internal("knowledge_export", json!({ "project": f.project, "cursor": outer.to_string() })),
        "bad_request",
        "Invalid knowledge cursor",
    );
    // Another currently resolved member cannot replay the scoped inner cursor.
    let (_, key) = f.w.key(&f.s, "Another agent");
    refusal(
        f.w.dispatch(
            &key,
            "cursor-other@rog",
            "knowledge_export",
            json!({ "project": f.project, "cursor": start["nextCursor"] }),
        ),
        400,
        "bad_request",
        "Invalid knowledge cursor",
    );
    f.w.ui("docs:update", json!({ "docId": page["id"], "archived": true }));
    let all = f.collect(json!({ "project": f.project }), 10);
    assert_eq!(all.len(), 2);
}

#[test]
fn exports_filter_hidden_foreign_archived_links_and_refuse_attachment_and_link_overflow() {
    let f = Fx::new("transfer-export-access");
    let page = f.create("Page", "Body");
    let target = f.create("Target", "Visible target");
    let archived = f.create("Archived target", "Archived");
    f.w.ui("docs:update", json!({ "docId": archived["id"], "archived": true }));
    let folder = f.w.ui("folders:create", json!({ "projectId": f.project, "name": "Hidden" }));
    let hidden = result(f.call(
        "doc_write",
        json!({ "project": f.project, "folder": folder, "title": "Secret title", "markdown": "Hidden" }),
    ));
    f.w.ui("folders:setAccess", json!({ "folderId": folder, "members": [f.s.owner] }));
    let foreign = f.w.studio("Foreign");
    let foreign_doc = f.w.ui("docs:create", json!({ "workspaceId": foreign.ws, "title": "Foreign secret" }));
    for id in [&target["id"], &hidden["id"], &foreign_doc, &archived["id"]] {
        f.w.put(Table::DocLinks, json!({ "workspaceId": f.s.ws, "fromId": page["id"], "toId": id }));
    }
    let all = f.collect(json!({ "project": f.project, "limit": 10 }), 10);
    assert_eq!(all.len(), 3);
    assert!(all.iter().all(|d| d["_id"] != hidden["id"] && d["_id"] != foreign_doc));
    let exported = all.iter().find(|d| d["_id"] == page["id"]).unwrap();
    assert_eq!(exported["links"], json!([{ "id": target["id"] }]));
    assert!(!serde_json::to_string(&all).unwrap().contains("Secret title"));
    let me = f.w.first(Table::Members, &[("name", json!(AGENT))]).unwrap();
    let nobody = prosemirror::nobody();
    let action = ActionCtx::new(&f.w.app, Some(&nobody));
    let exported = export_page_for(
        &action,
        &me,
        page["id"].as_str().unwrap(),
        &caller(
            &Request {
                token_hash: &f.key,
                agent: AGENT,
                action: "knowledge_export",
                args: &json!({}),
                grant_token_hash: None,
                mcp_token_hash: None,
            },
            &me,
        ),
    )
    .unwrap();
    assert_eq!(exported["linksComplete"], true);
    assert_eq!(exported["attachmentCoverage"], json!({ "binaryFilesIncluded": false, "referencesComplete": true }));
    assert_eq!(exported["relationships"]["childrenComplete"], true);
    assert_eq!(exported["relationships"]["backlinksComplete"], true);
    f.w.app
        .store
        .write(|w| {
            for _ in 0..497 {
                w.insert(
                    Table::DocLinks,
                    fields(json!({ "workspaceId": f.s.ws, "fromId": page["id"], "toId": target["id"] })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    error(
        f.internal("knowledge_export", json!({ "project": f.project, "limit": 10 })),
        "bad_request",
        "Too many document links to export safely",
    );
    // A separate page reaches the attachment cap before any per-file metadata lookup.
    let other = f.w.project(&f.s, "Attachments");
    let attached =
        result(f.call("doc_write", json!({ "project": other, "title": "Many attachments", "markdown": "Body" })));
    f.w.app.store.write(|w| {
        for _ in 0..501 { w.insert(Table::DocMedia, fields(json!({ "workspaceId": f.s.ws, "docId": attached["id"], "storageId": krnl_core::new_id(Table::Storage), "createdBy": f.s.owner, "name": "f" })))?; }
        Ok(())
    }).unwrap();
    error(
        f.internal("knowledge_export", json!({ "project": other })),
        "bad_request",
        "Too many attachments to export safely",
    );
}

async fn download_bytes(f: &Fx, url: &str) -> (axum::http::StatusCode, Vec<u8>) {
    use axum::{body::Body, extract::State, http::Request as HttpRequest};
    let at = url.find("/api/").map_or(url, |i| &url[i..]);
    let response =
        crate::storage::serve_file(State(f.w.app.clone()), HttpRequest::builder().uri(at).body(Body::empty()).unwrap())
            .await;
    let status = response.status();
    (status, axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap().to_vec())
}

// TS: hub/convex/knowledgeTransport.test.ts:568 archive round trip.
#[tokio::test]
async fn archive_round_trip_preserves_foreign_destinations_and_remaps_local_references() {
    use axum::http::StatusCode;

    let f = Fx::new("transfer-archive-origin");
    let page = f.create("Foreign destinations", "Before");
    let other = f.create("Linked document", "Before");
    let project = f.w.project(&f.s, "Restored");
    let bytes = b"archive attachment";
    let old_file = stored_attachment(&f, &page, bytes, "attachment.png");
    let file_read = |page: &Value, id: &str| {
        result(f.call("file_read", json!({ "docId": page, "storageId": id })))["url"].as_str().unwrap().to_owned()
    };
    let file_url = file_read(&page["id"], &old_file);
    let origin = url::Url::parse(&file_url).unwrap();
    let local = format!("{}?storageId={old_file}", origin.path());
    let encoded = local.replace("/api/storage/", "/%61PI/StOrAgE/");
    let doc = format!("/w/{}/p/{}/docs/{}#section", f.s.ws, f.project, other["id"].as_str().unwrap());
    let mut foreign = Vec::new();
    for host in [
        "//archive.invalid".to_owned(),
        "/\\archive.invalid".into(),
        "/\t\\archive.invalid".into(),
        "///archive.invalid".into(),
        "https://other.invalid".into(),
        origin.origin().ascii_serialization().replace("http:", "https:"),
        format!("http://{}:9", origin.host_str().unwrap()),
    ] {
        foreign.extend([
            format!("{host}{local}"),
            format!("{host}{encoded}"),
            format!("{host}{}", doc.replace("/docs/", "/%64OCS/")),
            format!("{host}/atlas://doc/{}", other["id"].as_str().unwrap()),
        ]);
    }
    foreign.push("//other.invalid/api/storage/someone-elses-file".into());
    foreign.push("https://other.invalid/api/storage/foreign-blob?storageId=foreign-file".into());
    let source_url = &foreign[2];
    let destinations =
        [local, encoded, doc.replace("/docs/", "/%64OCS/"), format!("atlas://doc/{}", other["id"].as_str().unwrap())]
            .into_iter()
            .chain(foreign.iter().cloned())
            .collect::<Vec<_>>();
    let links = destinations.iter().enumerate().flat_map(|(i, href)| {
        [
            json!({ "type": "link", "href": href, "content": [{"type": "text", "text": format!("Link {i}"), "styles": {}}] }),
            json!({ "type": "text", "text": " ", "styles": {} }),
        ]
    }).collect::<Vec<_>>();
    let mut blocks = vec![json!({ "id": "links", "type": "paragraph", "content": links })];
    let media = ["image", "video", "audio", "file"];
    for (i, value) in destinations.iter().enumerate() {
        for kind in media {
            blocks.push(json!({ "id": format!("{kind}-{i}"), "type": kind, "props": { "url": value } }));
        }
    }
    result(f.call("doc_write", json!({ "id": page["id"], "blocks": blocks, "expectedRevision": page["revision"] })));
    f.w.ui("knowledge:updateMetadata", json!({ "docId": page["id"], "sourceUrl": source_url }));
    let archive = f.collect(json!({ "project": f.project, "limit": 10 }), 6);
    let archived_page = archive.iter().find(|doc| doc["_id"] == page["id"]).unwrap();
    let archived_other = archive.iter().find(|doc| doc["_id"] == other["id"]).unwrap();
    assert_eq!(archived_page["attachments"][0]["storageId"], old_file);
    let (status, archived_bytes) = download_bytes(&f, &file_url).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(archived_bytes, bytes);
    let hrefs = |doc: &Value| {
        doc["blocks"][0]["content"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|link| link["href"].as_str().map(str::to_owned))
            .collect::<Vec<_>>()
    };
    let expected =
        [format!("atlas://file/{old_file}")].into_iter().chain(destinations.into_iter().skip(1)).collect::<Vec<_>>();
    assert_eq!(hrefs(archived_page), expected);
    let copy = |doc: &Value| {
        result(f.call(
            "knowledge_restore",
            json!({
                "document": doc, "mode": "copy", "phase": "content", "project": project
            }),
        ))
    };
    let copied = copy(archived_page);
    let linked = copy(archived_other);
    let read = || {
        let ctx = ActionCtx::new(&f.w.app, Some(&f.w.app.identity));
        read_document(&ctx, json!({ "docId": copied["documentId"] })).unwrap()
    };
    let content = read();
    let new_file = stored_attachment(&f, &json!({ "id": copied["documentId"] }), &archived_bytes, "attachment.png");
    let new_url = file_read(&copied["documentId"], &new_file);
    let new_doc = linked["documentId"].as_str().unwrap();
    let mut restore_links = json!({
        "document": archived_page, "mode": "copy", "phase": "links", "project": project,
        "idMap": { (page["id"].as_str().unwrap()): copied["documentId"], (other["id"].as_str().unwrap()): new_doc },
        "storageMap": { (&old_file): { "storageId": new_file, "url": new_url } },
        "expectedRevision": copied["revision"], "baseVersion": copied["baseVersion"]
    });
    let applied = result(f.call("knowledge_restore", restore_links.clone()));
    let restored = read();
    let stable = format!("atlas://file/{new_file}");
    let expected = [
        stable.clone(),
        stable,
        format!("/w/{}/p/{project}/docs/{new_doc}#section", f.s.ws),
        format!("atlas://doc/{new_doc}"),
    ]
    .into_iter()
    .chain(foreign.iter().cloned())
    .collect::<Vec<_>>();
    assert_ne!(new_file, old_file);
    assert_eq!(restored["doc"]["projectId"], project);
    assert_eq!(hrefs(&restored), expected);
    assert_eq!(hrefs(&content)[4..], expected[4..]);
    assert_eq!(content["doc"]["sourceUrl"], *source_url);
    assert_eq!(restored["doc"]["sourceUrl"], *source_url);
    let media_blocks = &restored["blocks"].as_array().unwrap()[1..];
    assert_eq!(media_blocks.len(), expected.len() * media.len());
    for (blocks, url) in media_blocks.chunks_exact(media.len()).zip(&expected) {
        assert!(blocks.iter().all(|node| node["props"]["url"] == *url));
    }
    assert_eq!(download_bytes(&f, &new_url).await, (StatusCode::OK, bytes.to_vec()));

    // An exact match in an old attachment inventory still needs the app origin.
    restore_links["document"]["attachments"][0]["url"] = json!(expected[4]);
    let content_only = copy(&restore_links["document"]);
    let ctx = ActionCtx::new(&f.w.app, Some(&f.w.app.identity));
    let content_only = read_document(&ctx, json!({ "docId": content_only["documentId"] })).unwrap();
    assert_eq!(hrefs(&content_only)[4..], foreign);
    restore_links["expectedRevision"] = applied["revision"].clone();
    restore_links["baseVersion"] = applied["baseVersion"].clone();
    result(f.call("knowledge_restore", restore_links));
    assert_eq!(hrefs(&read()), expected);
}

// TS: hub/convex/knowledgeTransport.ts:397-406 fileInfo and :375, its one caller. No TS test calls it alone.
#[tokio::test]
async fn private_file_info_signs_actual_device_and_run_context_and_downloads_reauthorise() {
    use axum::http::StatusCode;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let f = Fx::new("transfer-file-context");
    let page = f.create("Attachment", "Body");
    let id = stored_attachment(&f, &page, b"actual native attachment bytes", "image.png");
    let nobody = prosemirror::nobody();
    let action = ActionCtx::new(&f.w.app, Some(&nobody));
    let info = |token: &str, agent: &str, grant: Option<&str>, id: &str| -> AppResult<Value> {
        action.query(|c, r| {
            file_info(
                c,
                r,
                &Request {
                    token_hash: token,
                    agent,
                    action: "knowledge_export",
                    args: &json!({}),
                    grant_token_hash: grant,
                    mcp_token_hash: None,
                },
                agent,
                id,
            )
        })
    };
    let device = info(&f.key, AGENT, None, &id).unwrap();
    assert_eq!(device["name"], "image.png");
    assert_eq!(device["contentType"], "image/png");
    assert_eq!(device["size"], b"actual native attachment bytes".len());
    let signed = device["url"].as_str().unwrap();
    let url = url::Url::parse(signed).unwrap();
    let token = url.query_pairs().find(|(k, _)| k == "token").unwrap().1.into_owned();
    let payload: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(token.split('.').next().unwrap()).unwrap()).unwrap();
    assert_eq!(payload["credential"]["tokenHash"], f.key);
    assert_eq!(payload["credential"]["agent"], AGENT);
    assert!(payload.get("identity").is_none_or(Value::is_null), "rich calls do not sign as the owner");
    assert_eq!(download_bytes(&f, signed).await, (StatusCode::OK, b"actual native attachment bytes".to_vec()));
    let app_file = f.w.ui("filesAccess:read", json!({ "storageId": id }));
    assert_eq!(download_bytes(&f, app_file["url"].as_str().unwrap()).await.0, StatusCode::OK);
    let (run, run_token) = f.held_run(&f.w.app.identity);
    let run_info = info(&run_token, "", None, &id).unwrap();
    assert_eq!(download_bytes(&f, run_info["url"].as_str().unwrap()).await.0, StatusCode::OK);
    assert!(f
        .w
        .app
        .store
        .read(|r| r.get(Table::Runs, &run))
        .unwrap()
        .unwrap()
        .get("actedAt")
        .is_none_or(|v| v.is_null()));
    let member = f.w.member(&f.s, AGENT);
    f.w.patch(Table::Members, &member, json!({ "removed": true }));
    assert!(info(&f.key, AGENT, None, &id).is_err());
    assert_eq!(download_bytes(&f, signed).await.0, StatusCode::FORBIDDEN);
    f.w.patch(Table::Members, &member, json!({ "removed": false }));
    f.w.patch(Table::ApiKeys, &f.key_id, json!({ "revoked": true }));
    assert!(info(&f.key, AGENT, None, &id).is_err());
    assert_eq!(download_bytes(&f, signed).await.0, StatusCode::FORBIDDEN);
    assert_eq!(download_bytes(&f, run_info["url"].as_str().unwrap()).await.0, StatusCode::FORBIDDEN);
    // App links have their own signed identity, independently of the revoked device key.
    assert_eq!(download_bytes(&f, app_file["url"].as_str().unwrap()).await.0, StatusCode::OK);
    f.w.patch(Table::ApiKeys, &f.key_id, json!({ "revoked": false }));
    let grant = f.w.put(
        Table::McpGrants,
        json!({ "revokedAt": now_ms(), "resource": "https://unconfigured.invalid/api/mcp", "agentKeyId": f.key_id }),
    );
    f.w.put(
        Table::McpTokens,
        json!({ "grantId": grant, "tokenHash": "revoked-grant", "kind": "access", "expiresAt": now_ms() + 60_000.0 }),
    );
    // fileInfo takes only the caller's arguments (knowledgeTransport.ts:399), so a revoked grant is not
    // refused here. The file's own link carries the grant, and reading through it is refused.
    let granted = info(&f.key, AGENT, Some("revoked-grant"), &id).unwrap();
    assert_eq!(download_bytes(&f, granted["url"].as_str().unwrap()).await.0, StatusCode::FORBIDDEN);
    let path = url.path().strip_prefix("/api/storage/").unwrap();
    let grant_url = crate::storage::public_url(
        &f.w.app,
        path,
        Some(&id),
        Some(&crate::storage::StorageContext {
            credential: Some(StorageCredential {
                token_hash: f.key.clone(),
                agent: AGENT.into(),
                mcp: false,
                grant: Some("revoked-grant".into()),
            }),
            ..Default::default()
        }),
    );
    assert_eq!(download_bytes(&f, &grant_url).await.0, StatusCode::FORBIDDEN);
    let foreign = f.w.studio("Foreign");
    let foreign_doc = f.w.ui("docs:create", json!({ "workspaceId": foreign.ws, "title": "Foreign" }));
    let foreign_file = stored_attachment(&f, &json!({ "id": foreign_doc }), b"foreign", "foreign.png");
    let claim = f.w.first(Table::DocMedia, &[("storageId", json!(foreign_file))]).unwrap();
    f.w.patch(Table::DocMedia, str_of(&claim, "_id"), json!({ "workspaceId": foreign.ws }));
    f.w.patch(Table::Storage, &foreign_file, json!({ "workspaceId": foreign.ws, "owner": foreign.owner }));
    error(info(&f.key, AGENT, None, &foreign_file), "forbidden", "No access to that file");
    let exported = f.collect(json!({ "project": f.project, "limit": 10 }), 5);
    assert_eq!(exported[0]["attachments"][0]["url"], format!("atlas://file/{id}"));
    // The final atlas reference is a snapshot address, not a signed HTTP download capability.
    assert!(!exported[0]["attachments"][0]["url"].as_str().unwrap().contains("token="));
    let narrow = Fx::new("transfer-file-run-scope");
    let folder = narrow.w.ui("folders:create", json!({ "projectId": narrow.project, "name": "Private" }));
    let private = result(narrow.call(
        "doc_write",
        json!({ "project": narrow.project, "folder": folder, "title": "Private file", "markdown": "Private" }),
    ));
    let private_id = stored_attachment(&narrow, &private, b"private bytes", "private.png");
    let agent_id = narrow.w.member(&narrow.s, AGENT);
    narrow.w.ui("folders:setAccess", json!({ "folderId": folder, "members": [agent_id] }));
    let query = |token: &str, agent: &str| {
        ActionCtx::new(&narrow.w.app, Some(&nobody)).query(|c, r| {
            file_info(
                c,
                r,
                &Request {
                    token_hash: token,
                    agent,
                    action: "knowledge_export",
                    args: &json!({}),
                    grant_token_hash: None,
                    mcp_token_hash: None,
                },
                agent,
                &private_id,
            )
        })
    };
    let before_run = query(&narrow.key, AGENT).unwrap();
    assert_eq!(download_bytes(&narrow, before_run["url"].as_str().unwrap()).await.0, StatusCode::OK);
    let sam = Identity { token_identifier: "local|file-sam".into(), name: "Sam".into(), email: String::new() };
    let user = narrow.w.put(Table::Users, json!({ "tokenIdentifier": sam.token_identifier, "name": "Sam" }));
    let sam_id = narrow.w.put(
        Table::Members,
        json!({ "workspaceId": narrow.s.ws, "userId": user, "kind": "human", "name": "Sam", "role": "member" }),
    );
    narrow.w.set_access(
        &sam_id,
        None,
        json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "edit" }),
    );
    narrow.w.ui(
        "runLimits:update",
        json!({ "keyId": narrow.key_id, "settings": { "allowed": [sam_id], "dailyLimit": 20, "overrides": [] } }),
    );
    let (_, scoped_token) = narrow.held_run(&sam);
    error(query(&scoped_token, ""), "forbidden", "No access to that file");
    assert_eq!(download_bytes(&narrow, before_run["url"].as_str().unwrap()).await.0, StatusCode::FORBIDDEN);
}

#[test]
fn export_metadata_rechecks_actual_caller_after_live_read() {
    for revoke in ["device", "member", "access"] {
        let f = Fx::new(&format!("transfer-metadata-{revoke}"));
        f.create("Page", "Body");
        let key = f.key_id.clone();
        let member = f.w.member(&f.s, AGENT);
        AFTER_EXPORT_LIVE.with(|h| *h.borrow_mut() = Some(Box::new(move |action| {
            action.mutation(|_, w| {
                match revoke {
                    "device" => { w.patch(Table::ApiKeys, &key, fields(json!({ "revoked": true })))?; },
                    "member" => { w.patch(Table::Members, &member, fields(json!({ "removed": true })))?; },
                    _ => {
                        let grant = w.first(Table::Grants, &[("memberId", json!(member)), ("projectId", Value::Null)])?.unwrap();
                        w.patch(Table::Grants, str_of(&grant, "_id"), fields(json!({ "perms": { "chat": "edit", "issues": "edit", "docs": "none", "boards": "edit", "agents": "view" } })))?;
                    }
                }
                Ok(())
            })
        })));
        match revoke {
            "device" => refusal(
                f.call("knowledge_export", json!({ "project": f.project })),
                401,
                "unauthorized",
                "That key is not valid",
            ),
            "member" => refusal(
                f.call("knowledge_export", json!({ "project": f.project })),
                403,
                "forbidden",
                "codex@rog was removed from this workspace",
            ),
            _ => refusal(
                f.call("knowledge_export", json!({ "project": f.project })),
                404,
                "not_found",
                "No such document",
            ),
        }
    }
}

#[test]
fn transfer_caller_exclusivity_oauth_boundary_and_current_workspace_are_preserved() {
    let f = Fx::new("transfer-caller-shapes");
    let imported = f.import("source", "Before");
    let me = f.w.first(Table::Members, &[("name", json!(AGENT))]).unwrap();
    let nobody = prosemirror::nobody();
    let action = ActionCtx::new(&f.w.app, Some(&nobody));
    let make_args = || {
        super::super::args::args::<ImportArgs>(json!({ "workspaceId": f.s.ws, "sourceId": "source", "sourceHash": "v2", "title": "Pending", "markdown": "After", "expectedRevision": imported["revision"] })).unwrap()
    };
    for caller in [
        KnowledgeCaller { token_hash: Some(f.key.clone()), ..Default::default() },
        KnowledgeCaller { agent: Some(AGENT.into()), ..Default::default() },
        KnowledgeCaller { token_hash: Some("".into()), agent: Some(AGENT.into()), ..Default::default() },
        KnowledgeCaller {
            token_hash: Some(f.key.clone()),
            agent: Some(AGENT.into()),
            mcp_token_hash: Some("cloud".into()),
        },
    ] {
        error(
            import_document_for(&action, &me, make_args(), &caller),
            "bad_request",
            "Use exactly one complete knowledge caller",
        );
    }
    error(
        import_document_for(
            &action,
            &me,
            make_args(),
            &KnowledgeCaller { mcp_token_hash: Some("".into()), ..Default::default() },
        ),
        "unauthorized",
        "Invalid OAuth token",
    );
    // A token that is no live connection. TS: knowledge.ts:105-110
    error(
        import_document_for(
            &action,
            &me,
            make_args(),
            &KnowledgeCaller { mcp_token_hash: Some("cloud".into()), ..Default::default() },
        ),
        "forbidden",
        "OAuth grant does not allow this knowledge operation",
    );
    let foreign = f.w.studio("Other");
    let (_, foreign_key) = f.w.key(&foreign, "Foreign key");
    error(
        import_document_for(
            &action,
            &me,
            make_args(),
            &KnowledgeCaller {
                token_hash: Some(foreign_key),
                agent: Some("foreign-transfer@rog".into()),
                ..Default::default()
            },
        ),
        "forbidden",
        "You are not in this workspace",
    );
    assert!(
        f.w.first(Table::Members, &[("name", json!("foreign-transfer@rog"))]).is_none(),
        "foreign caller effects roll back with the final refusal"
    );
    assert_eq!(f.read(&imported["id"])["markdown"], "Before\n");
}

#[test]
fn sparse_export_pages_keep_scanning_after_an_empty_bounded_active_page() {
    let f = Fx::new("transfer-bounded-empty");
    let visible = f.create("Visible older page", "Current live body");
    let folder = f.w.ui("folders:create", json!({ "projectId": f.project, "name": "Hidden" }));
    f.w.ui("folders:setAccess", json!({ "folderId": folder, "members": [f.s.owner] }));
    f.w.app.store.write(|w| {
        for n in 0..1001 {
            w.insert(Table::Docs, fields(json!({ "workspaceId": f.s.ws, "projectId": f.project, "folderId": folder, "title": format!("Hidden {n}"), "createdBy": f.s.owner, "updatedBy": f.s.owner })))?;
        }
        Ok(())
    }).unwrap();
    let first = result(f.call("knowledge_export", json!({ "project": f.project, "limit": 10 })));
    assert_eq!(first["documents"], json!([]));
    assert_eq!(first["isDone"], false);
    let outer: Value = serde_json::from_str(first["nextCursor"].as_str().unwrap()).unwrap();
    assert_eq!(outer["stage"], 0);
    assert!(outer["cursor"].is_string());
    let remaining = f.collect(json!({ "project": f.project, "limit": 10, "cursor": first["nextCursor"] }), 5);
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0]["_id"], visible["id"]);
    assert_eq!(remaining[0]["markdown"], "Current live body\n");
}

// TS: hub/convex/knowledge.test.ts:1275
#[test]
fn a_knowledge_export_keeps_content_and_hides_an_inaccessible_successor() {
    let f = Fx::new("hidden-successor-export");
    let visible = f.create("Old plan", "A visible plan");
    let successor = f.create("New plan", "Private context");
    let folder = f.w.ui("folders:create", json!({ "projectId": f.project, "name": "Private" }));
    f.w.patch(Table::Docs, successor["id"].as_str().unwrap(), json!({ "folderId": folder }));
    f.w.ui("knowledge:updateMetadata", json!({ "docId": visible["id"], "supersededBy": successor["id"] }));
    f.w.ui("folders:setAccess", json!({ "folderId": folder, "members": [] }));
    let exported = result(f.call("knowledge_export", json!({ "project": f.project, "limit": 10 })));
    let rows = exported["documents"].as_array().unwrap();
    let doc = rows.iter().find(|row| row["id"] == visible["id"]).unwrap();
    assert!(doc["markdown"].as_str().unwrap().contains("A visible plan"));
    assert!(doc.get("supersededBy").is_none());
}

/// A table whose second row spans `width` grid columns, as a stored page can hold one: the editor and
/// today's backend never checked a table's width, and the core's blocks check came later (#551).
fn spanned_table(width: u64) -> krnl_docs::pm::model::Node {
    let narrow = blocks_node(&json!([{ "id": "wide", "type": "table", "content": { "type": "tableContent",
        "rows": [{ "cells": ["first"] }, { "cells": ["left", "right"] }] } }]))
    .unwrap();
    let mut doc: Value = serde_json::from_str(&narrow.to_json_string()).unwrap();
    fn widen(node: &mut Value, width: u64, rows: &mut usize) {
        if node["type"] == "tableRow" {
            *rows += 1;
            if *rows == 2 {
                for cell in node["content"].as_array_mut().unwrap() {
                    cell["attrs"]["colspan"] = json!(width / 2);
                    cell["attrs"]["colwidth"] = Value::Null;
                }
            }
        }
        for child in node.get_mut("content").and_then(Value::as_array_mut).into_iter().flatten() {
            widen(child, width, rows);
        }
    }
    let mut rows = 0;
    widen(&mut doc, width, &mut rows);
    assert_eq!(rows, 2);
    krnl_docs::document::parse_document(&doc.to_string()).unwrap()
}

/// A table `columns` cells wide in every row, as the editor makes one: read back, it has a width for each
/// column, which today's checks of new blocks refuse past 1,000 before the core's own width limit is met.
fn even_table(columns: usize) -> krnl_docs::pm::model::Node {
    let narrow = blocks_node(&json!([{ "id": "wide", "type": "table", "content": { "type": "tableContent",
        "rows": [{ "cells": ["a", "b"] }, { "cells": ["c", "d"] }] } }]))
    .unwrap();
    let mut doc: Value = serde_json::from_str(&narrow.to_json_string()).unwrap();
    fn widen(node: &mut Value, columns: usize) {
        if node["type"] == "tableRow" {
            let cell = node["content"][0].clone();
            node["content"] = json!(vec![cell; columns]);
            return;
        }
        for child in node.get_mut("content").and_then(Value::as_array_mut).into_iter().flatten() {
            widen(child, columns);
        }
    }
    widen(&mut doc, columns);
    krnl_docs::document::parse_document(&doc.to_string()).unwrap()
}

/// Only a table too large to lay out is let through: a stored page today's checks refuse for anything
/// else still fails the export, as it does today, so no archive holds a page that stops a restore.
#[test]
fn only_a_table_too_large_to_lay_out_is_exported_past_todays_checks() {
    let mut nested = json!([{ "type": "paragraph", "content": "deepest" }]);
    for _ in 0..40 {
        nested = json!([{ "type": "paragraph", "content": "level", "children": nested }]);
    }
    assert!(blocks_node(&nested).is_err());
    assert!(super::export_markdown(&nested).is_err());
    let wide = json!([{ "type": "table", "content": { "type": "tableContent", "columnWidths": vec![Value::Null; 1001],
        "rows": vec![json!({ "cells": vec![json!("x"); 1001] }); 2] } }]);
    assert!(blocks_node(&wide).is_err());
    assert!(super::export_markdown(&wide).unwrap().contains("atlas-block"));
}

#[test]
fn a_stored_table_too_wide_to_lay_out_exports_whole_and_restoring_it_writes_nothing() {
    // Wide by its spans (the core's own limit), and wide as the editor makes a table (today's checks).
    for (name, table, colspan) in [("spanned", spanned_table(1200), 600), ("even", even_table(1001), 1)] {
        stored_wide_table(&format!("wide-table-export-{name}"), table, colspan);
    }
}

fn stored_wide_table(name: &str, table: krnl_docs::pm::model::Node, colspan: u64) {
    let f = Fx::new(name);
    let page = f.create("Wide sheet", "Before");
    let id = page["id"].as_str().unwrap();
    f.w.app
        .store
        .write(|wr| {
            let live = prosemirror::live_document(wr, id)?;
            super::super::doc_content::write_content(wr, id, &f.s.ws, Some(live), &table, 1)?;
            Ok(())
        })
        .unwrap();
    // The page still reads, and the export holds it whole: its blocks as stored, its Markdown made
    // from them without laying the table out.
    assert_eq!(f.read(&page["id"])["id"], page["id"]);
    let exported = result(f.call("knowledge_export", json!({ "project": f.project })));
    let doc = exported["documents"].as_array().unwrap().iter().find(|d| d["_id"] == page["id"]).unwrap().clone();
    let rows = &doc["blocks"][0]["content"]["rows"];
    assert_eq!(rows[1]["cells"][0]["props"]["colspan"].as_u64().unwrap_or(1), colspan, "{doc:.300}");
    let columns = |row: &Value| row["cells"].as_array().unwrap().len();
    assert!(columns(&rows[0]) as u64 * colspan > 1000 || columns(&rows[1]) as u64 * colspan > 1000);
    // The table goes whole into an atlas-block fence.
    let markdown = doc["markdown"].as_str().unwrap();
    assert!(markdown.contains("atlas-block"), "{markdown:.300}");

    // Restoring it is refused before the page is made, so no half restored page is left behind.
    let docs = |f: &Fx| -> i64 {
        let sql = format!("select count(*) from {}", Table::Docs.name());
        f.w.app.store.read(|r| Ok(r.conn().query_row(&sql, [], |row| row.get(0))?)).unwrap()
    };
    let before = docs(&f);
    let page_before = f.read(&page["id"]);
    let mut archived = doc.clone();
    archived["_id"] = json!("archivedWide");
    archived["title"] = json!("Old wide sheet");
    let message = "\"Old wide sheet\" has a table with more than 1,000 columns, 1,000 rows or 10,000 cells, so it \
                   was not restored. Split the table into smaller ones where the archive came from, export again and \
                   restore the new archive";
    // Before the page is made (content), and before anything of an existing page changes (links, or
    // an update of the page itself).
    let id_map = json!({ "archivedWide": page["id"] });
    let revision = &page_before["revision"];
    assert!(revision.is_number(), "{page_before}");
    let mut update = archived.clone();
    update["_id"] = page["id"].clone();
    for a in [
        json!({ "document": archived, "mode": "copy", "phase": "content" }),
        json!({ "document": archived, "mode": "copy", "phase": "links", "idMap": id_map, "expectedRevision": revision }),
        json!({ "document": update, "mode": "update", "phase": "content", "expectedRevision": revision }),
    ] {
        let message = message.replace("Old wide sheet", a["document"]["title"].as_str().unwrap());
        refusal(f.call("knowledge_restore", a), 400, "bad_request", &message);
    }
    assert_eq!(docs(&f), before);
    assert_eq!(f.read(&page["id"]), page_before);
    // An old revision holding such a table says what to do instead, and leaves the page as it is.
    f.w.put(Table::DocRevisions, json!({ "docId": page["id"], "workspaceId": f.s.ws, "revision": 90, "blocks": doc["blocks"], "createdBy": f.s.owner, "createdAt": now_ms() }));
    refusal(
        f.call("doc_restore", json!({ "id": page["id"], "revision": 90, "expectedRevision": revision })),
        400,
        "bad_request",
        "This revision of \"Wide sheet\" has a table with more than 1,000 columns, 1,000 rows or 10,000 cells, so it \
         cannot be restored as it is. Copy what you need from it into the page instead",
    );
    assert_eq!(f.read(&page["id"]), page_before);
    // A thousand columns, spans counted, still restores.
    let cells = |n: u64| -> Vec<Value> {
        (0..2).map(|_| json!({ "type": "tableCell", "content": [], "props": { "colspan": n } })).collect()
    };
    let narrow = json!({ "_id": "archivedNarrow", "title": "Narrow sheet", "blocks": [{ "id": "t", "type": "table",
        "content": { "type": "tableContent", "rows": [{ "cells": ["first"] }, { "cells": cells(500) }] } }] });
    let restored =
        result(f.call("knowledge_restore", json!({ "document": narrow, "mode": "copy", "phase": "content" })));
    assert!(restored["documentId"].is_string());
    assert_eq!(docs(&f), before + 1);
}

#[test]
fn doc_write_counts_the_final_newline_in_the_markdown_limit() {
    let f = Fx::new("doc-write-limit");
    let text = "a".repeat(900_000);
    assert_eq!(f.create("At the limit", &text)["created"], true);
    refusal(
        f.call("doc_write", json!({"title": "Over", "project": f.project, "markdown": format!("{text}\n")})),
        400,
        "bad_request",
        "Invalid markdown",
    );
}
