use super::*;
use crate::functions::agent_api::tests::{Studio, World};
use crate::functions::agent_dispatch::Reply;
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
            &Request { token_hash: &self.key, agent: AGENT, action, args: &a, grant_token_hash: None },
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

// TS: hub/convex/knowledgeTransport.test.ts:163, unchanged read behaviour used as a control.
#[test]
fn first_read_initialises_once_and_repeated_reads_do_not_touch_the_key() {
    let f = Fx::new("read-heartbeat");
    let id = f.w.ui("docs:create", json!({ "workspaceId": f.s.ws, "title": "Pre-existing page" }));
    let nobody = prosemirror::nobody();
    let action = ActionCtx::new(&f.w.app, Some(&nobody));
    super::super::docs_node::seed(&action, json!({ "docId": id, "markdown": "Existing" })).unwrap();
    assert!(f.w.first(Table::Members, &[("name", json!(AGENT))]).is_none());
    assert_eq!(f.read(&id)["markdown"], "Existing\n");
    f.w.patch(Table::ApiKeys, &f.key_id, json!({ "lastUsedAt": 0 }));
    assert_eq!(f.read(&id)["markdown"], "Existing\n");
    assert_eq!(f.w.first(Table::ApiKeys, &[("tokenHash", json!(f.key))]).unwrap()["lastUsedAt"], 0);
}

// TS: hub/convex/knowledgeTransport.test.ts:177, partial: all rich read/write seal assertions.
// knowledge_export and archive knowledge_restore assertions belong to other units.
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
        Reply::Refused { status: 403, .. }
    ));
    assert!(f.w.first(Table::Runs, &[("tokenHash", json!(token))]).unwrap().get("actedAt").is_none_or(|v| v.is_null()));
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

// TS: hub/convex/knowledgeTransport.test.ts:259, partial: doc_read/doc_write/doc_restore only.
// knowledge_import, knowledge_export and knowledge_restore additions are excluded.
#[test]
fn public_metadata_workspace_and_edit_refusals_preserve_the_page() {
    let f = Fx::new("write-metadata");
    let page = f.create("Scoped page", "Before");
    for action in ["doc_read", "doc_write", "doc_restore"] {
        let mut a = json!({ "workspaceId": "other", "id": page["id"] });
        if action == "doc_write" {
            a["markdown"] = json!("Denied");
        }
        if action != "doc_read" {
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
        assert!(truthy(w.get(Table::Runs, &run)?.unwrap().get("actedAt")), "the real helper has staged actedAt before the later guard failure");
        prosemirror::commit_document(c, w, json!({ "docId": page["id"], "tokenHash": token, "agent": AGENT, "expectedRevision": 0, "baseVersion": 1, "steps": [], "content": "{}" }))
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
        assert!(w.get(Table::ApiKeys, &f.key_id)?.unwrap()["lastUsedAt"].as_f64().unwrap() > 0.0, "the actual helper has staged the heartbeat");
        prosemirror::commit_document(c, w, json!({ "docId": page["id"], "tokenHash": f.key, "agent": AGENT, "expectedRevision": 0, "baseVersion": 1, "steps": [], "content": "{}" }))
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
    let failed = ctx.mutation(|c, w| {
        let allowed = prosemirror::document_access(c, w, page["id"].as_str().unwrap(), true, &new_caller, Some(w))?;
        assert_eq!(str_of(&allowed.me, "name"), new_name);
        assert!(w.first(Table::Members, &[("name", json!(new_name))])?.is_some(), "new membership is staged");
        assert!(w.first(Table::Grants, &[("memberId", allowed.me["_id"].clone())])?.is_some(), "its grant is staged in the same transaction");
        prosemirror::commit_document(c, w, json!({ "docId": page["id"], "tokenHash": f.key, "agent": new_name, "expectedRevision": 0, "baseVersion": 1, "steps": [], "content": "{}" }))
    });
    error(failed, "conflict", "Document changed; read it again before editing");
    assert!(f.w.first(Table::Members, &[("name", json!(new_name))]).is_none());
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
    assert!(matches!(
        ask(
            page["id"].as_str().unwrap(),
            prosemirror::DocumentCaller { mcp_token_hash: Some("cloud".into()), ..Default::default() }
        ),
        Err(AppError::Unported("documentAccess with an OAuth token"))
    ));
    for action in ["doc_write", "doc_restore"] {
        let a = json!({ "id": page["id"], "markdown": "Denied", "revision": 1, "expectedRevision": 1 });
        let req =
            Request { token_hash: &f.key, agent: AGENT, action, args: &a, grant_token_hash: Some("revoked-grant") };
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
    };
    assert_eq!(call(&ctx, &req).unwrap_err().to_string(), REVOKED_CONNECTION);
}
