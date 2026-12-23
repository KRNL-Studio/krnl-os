//! knowledgeRestore.test.ts: 7 of 7 cases. Fixtures seed the existing local store instead of
//! hosted sign-in/upload provisioning. Native restore tests also inspect the committed bytes.
use super::*;
use crate::functions::agent_api::tests::{Studio, World};
use crate::functions::docs_node::{read_document, write_document};
use crate::functions::{find, job, Run};

struct RestoreWorld {
    w: World,
    s: Studio,
    project: String,
    folder: String,
    key_id: String,
    key: String,
}
impl RestoreWorld {
    fn new(name: &str) -> Self {
        let w = World::new(name);
        let s = w.studio("Atlas");
        let project = w.project(&s, "Knowledge");
        let folder =
            w.ui("folders:create", json!({ "projectId": project, "name": "Recovery" })).as_str().unwrap().to_owned();
        let (key_id, key) = w.key(&s, "Recovery device");
        Self { w, s, project, folder, key_id, key }
    }
    fn actx(&self) -> ActionCtx<'_> {
        ActionCtx::new(&self.w.app, Some(&self.w.app.identity))
    }
    fn input(&self, mut a: Value) -> Value {
        a["tokenHash"] = json!(self.key);
        a["agent"] = json!("recovery@rog");
        if a.get("project").is_none() {
            a["project"] = json!("Knowledge");
        }
        if a.get("folder").is_none() {
            a["folder"] = json!("Recovery");
        }
        a
    }
    fn restore(&self, a: Value) -> AppResult<Value> {
        call(&self.actx(), self.input(a))
    }
    fn copy(&self, document: Value) -> Value {
        self.restore(json!({ "document": document, "mode": "copy", "phase": "content" })).unwrap()
    }
    fn read(&self, id: &Value) -> Value {
        read_document(&self.actx(), json!({ "docId": id })).unwrap()
    }
    fn create(&self, title: &str) -> Value {
        let id = self.w.ui(
            "docs:create",
            json!({ "workspaceId": self.s.ws, "projectId": self.project, "folderId": self.folder, "title": title }),
        );
        for job in crate::scheduler::run_due(&self.w.app, now_ms() + 1.0).unwrap().actions {
            job.join().unwrap();
        }
        id
    }
    fn patch(&self, table: Table, id: &Value, value: Value) {
        self.w.patch(table, id.as_str().unwrap(), value);
    }
}
fn text_blocks(value: &str) -> Value {
    json!([{ "type": "text", "text": value, "styles": {} }])
}
fn paragraph(id: &str, value: &str) -> Value {
    json!({ "id": id, "type": "paragraph", "content": text_blocks(value) })
}
fn error(result: AppResult<Value>, code: &str, message: &str) {
    match result.unwrap_err() {
        AppError::App { code: c, message: m } => assert_eq!((c, m.as_str()), (code, message)),
        other => panic!("{other:?}"),
    }
}
fn unchanged(f: &RestoreWorld, id: &Value, before: &Value) {
    assert_eq!(f.read(id), *before);
}

// TS: hub/convex/knowledgeRestore.test.ts:31 copy parent-first rich drafts
#[test]
fn copy_parent_first_rich_drafts() {
    let f = RestoreWorld::new("restore-copy");
    let parent = f.copy(json!({ "_id": "archiveParent", "title": "Parent", "markdown": "Parent text" }));
    let blocks = json!([
        { "id": "toggle", "type": "toggleListItem", "content": text_blocks("Details"), "children": [paragraph("nested", "Nested text")] },
        { "id": "table", "type": "table", "content": { "type": "tableContent", "headerRows": 1, "rows": [{ "cells": [text_blocks("Header"), text_blocks("Value")] }, { "cells": [text_blocks("Item"), text_blocks("Two")] }] } },
        { "id": "media", "type": "audio", "props": { "url": "https://example.com/audio", "name": "Recording", "caption": "Audio caption" } }
    ]);
    let copied = f.copy(json!({ "_id": "archiveChild", "workspaceId": "oldWorkspace", "title": "Rich child", "parentId": parent["documentId"], "blocks": blocks,
        "status": "approved", "reviewedBy": "oldReviewer", "reviewedAt": 1, "sourceId": "wiki:entry", "sourceHash": "oldhash", "docType": "procedure", "tags": ["recovery"], "reviewDueAt": 123 }));
    let current = f.read(&copied["documentId"]);
    for (key, value) in [
        ("workspaceId", json!(f.s.ws)),
        ("title", json!("Rich child")),
        ("parentId", parent["documentId"].clone()),
        ("status", json!("draft")),
        ("docType", json!("procedure")),
        ("tags", json!(["recovery"])),
        ("reviewDueAt", json!(123)),
    ] {
        assert_eq!(current["doc"][key], value);
    }
    for key in ["reviewedBy", "reviewedAt", "sourceId", "sourceHash"] {
        assert!(current["doc"].get(key).is_none());
    }
    for (key, value) in [
        ("documentId", "archiveChild"),
        ("workspaceId", "oldWorkspace"),
        ("sourceId", "wiki:entry"),
        ("sourceHash", "oldhash"),
    ] {
        assert_eq!(current["doc"]["restoreProvenance"][key], value);
    }
    assert_eq!(current["blocks"], json!(document_blocks(&blocks_node(&blocks).unwrap()).unwrap()));
    assert_eq!((&current["revision"], &current["baseVersion"]), (&copied["revision"], &copied["baseVersion"]));
    let revisions = f.w.ui("docs:revisions", json!({ "docId": copied["documentId"] }));
    assert_eq!(revisions.as_array().unwrap().len(), 1);
    assert_eq!(revisions[0]["blocks"], current["blocks"]);
    error(f.restore(json!({ "document": { "_id": "orphan", "title": "Orphan", "parentId": "missingParent", "markdown": "Missing parent" }, "mode": "copy", "phase": "content" })), "not_found", "No such restore document");
}

// TS: hub/convex/knowledgeRestore.test.ts:115 links, paths, parent, successor, text and block IDs
#[test]
fn links_remap_paths_parent_successor_and_preserve_text_and_ids() {
    let f = RestoreWorld::new("restore-links");
    let parent = f.copy(json!({ "_id": "oldParent", "title": "Parent", "markdown": "Parent" }));
    let next = f.copy(json!({ "_id": "oldNext", "title": "Next", "markdown": "Next" }));
    let old_url = "/w/oldWorkspace/p/oldProject/docs/oldNext?tab=history#note";
    let source_url = format!("{}/docs/oldNext#source", storage::public_origin(&f.w.app));
    let source = json!({ "_id": "oldChild", "title": "Child", "parentId": "oldParent", "supersededBy": "oldNext", "links": [{ "id": "oldNext" }], "sourceUrl": source_url, "blocks": [
        { "id": "plain", "type": "paragraph", "content": [{ "type": "text", "text": format!("Keep literal {old_url}"), "styles": {} }, { "type": "link", "href": old_url, "content": text_blocks("Read next") }] },
        { "id": "tableLink", "type": "table", "content": { "type": "tableContent", "rows": [{ "cells": [[{ "type": "link", "href": "atlas://doc/oldNext", "content": text_blocks("Next") }]] }] } },
        { "id": "parentBlock", "type": "paragraph", "content": text_blocks("Parent"), "children": [{ "id": "nestedLink", "type": "paragraph", "content": [{ "type": "link", "href": "/docs/oldNext", "content": text_blocks("Next") }] }] }
    ] });
    let mut copy = source.clone();
    copy["parentId"] = parent["documentId"].clone();
    let child = f.copy(copy);
    f.restore(json!({ "document": source, "mode": "copy", "phase": "links", "idMap": { "oldParent": parent["documentId"], "oldNext": next["documentId"], "oldChild": child["documentId"] }, "expectedRevision": child["revision"], "baseVersion": child["baseVersion"] })).unwrap();
    let current = f.read(&child["documentId"]);
    assert_eq!(current["doc"]["parentId"], parent["documentId"]);
    assert_eq!(current["doc"]["supersededBy"], next["documentId"]);
    assert_eq!(current["doc"]["status"], "draft");
    let path = format!("/w/{}/p/{}/docs/{}", f.s.ws, f.project, next["documentId"].as_str().unwrap());
    assert_eq!(current["doc"]["sourceUrl"], format!("{path}#source"));
    assert_eq!(current["blocks"][0]["id"], "plain");
    assert_eq!(current["blocks"][0]["content"][0]["text"], format!("Keep literal {old_url}"));
    assert_eq!(current["blocks"][0]["content"][1]["href"], format!("{path}?tab=history#note"));
    assert_eq!(current["blocks"][1]["id"], "tableLink");
    assert_eq!(
        current["blocks"][1]["content"]["rows"][0]["cells"][0]["content"][0]["href"],
        format!("atlas://doc/{}", next["documentId"].as_str().unwrap())
    );
    assert_eq!(current["blocks"][2]["children"][0]["id"], "nestedLink");
    assert_eq!(current["blocks"][2]["children"][0]["content"][0]["href"], path);
    let details = f.w.ui("knowledge:details", json!({ "docId": child["documentId"] }));
    assert!(details["links"].as_array().unwrap().iter().any(|link| link["_id"] == next["documentId"]));
}

// TS: hub/convex/knowledgeRestore.test.ts:184 missing mappings and stale links leave content/hierarchy
#[test]
fn missing_mappings_and_stale_links_leave_content_and_hierarchy() {
    let f = RestoreWorld::new("restore-missing");
    let source = json!({ "_id": "oldPage", "title": "Page", "blocks": [{ "id": "link", "type": "paragraph", "content": [{ "type": "link", "href": "/docs/oldOther", "content": text_blocks("Other") }] }] });
    let copied = f.copy(source.clone());
    let before = f.read(&copied["documentId"]);
    let mut links = json!({ "document": source, "mode": "copy", "phase": "links", "idMap": { "oldPage": copied["documentId"] }, "expectedRevision": copied["revision"] });
    error(f.restore(links.clone()), "bad_request", "Missing document mapping for oldOther");
    unchanged(&f, &copied["documentId"], &before);
    let edited = write_document(&f.actx(), json!({ "docId": copied["documentId"], "markdown": "Later human edit", "expectedRevision": before["revision"] })).unwrap();
    let after = f.read(&copied["documentId"]);
    links["idMap"]["oldOther"] = copied["documentId"].clone();
    links["baseVersion"] = copied["baseVersion"].clone();
    let refused = f.restore(links).unwrap_err();
    assert!(refused.to_string().contains("Document changed"));
    unchanged(&f, &copied["documentId"], &after);
    assert_eq!(after["revision"], edited["revision"]);
}

// TS: hub/convex/knowledgeRestore.test.ts:229 current guards, scope and final revocation
#[test]
fn update_requires_current_guard_selected_scope_and_final_key_recheck() {
    let f = RestoreWorld::new("restore-revoke");
    let id = f.create("Existing");
    let before = f.read(&id);
    let mut document = before["doc"].clone();
    document["blocks"] = json!([paragraph("replacement", "Restored")]);
    let mut a = json!({ "document": document, "mode": "update", "phase": "content" });
    error(f.restore(a.clone()), "bad_request", "Archive replacement requires expectedRevision or baseVersion");
    let other = f.w.ui("folders:create", json!({ "projectId": f.project, "name": "Elsewhere" }));
    a["expectedRevision"] = before["revision"].clone();
    a["folder"] = other;
    error(f.restore(a.clone()), "not_found", "The restore target is outside the selected project or folder");
    a["folder"] = json!("Recovery");
    let input = f.input(a.clone());
    f.actx().write(|w| authorize(&Ctx::new(&f.w.app, &super::super::prosemirror::nobody()), w, input.clone())).unwrap();
    let prepared = prepare_document(json!({ "blocks": document["blocks"] })).unwrap();
    f.w.patch(Table::ApiKeys, &f.key_id, json!({ "revoked": true }));
    let mut input = input;
    input["content"] = prepared["content"].clone();
    let refused =
        f.actx().write(|w| commit(&Ctx::new(&f.w.app, &super::super::prosemirror::nobody()), w, input)).unwrap_err();
    assert!(refused.to_string().to_lowercase().contains("key"), "{refused}");
    unchanged(&f, &id, &before);
}

// TS: hub/convex/knowledgeRestore.test.ts:272 guarded update clears approvals and baselines
#[test]
fn guarded_update_clears_approvals_and_source_baselines() {
    let f = RestoreWorld::new("restore-update");
    let id = f.create("Existing");
    f.patch(Table::Docs, &id, json!({ "status": "approved", "reviewedAt": 1, "reviewedBy": f.s.owner, "sourceId": "wiki:existing", "sourceHash": "sourceHash", "sourceRevision": 1, "sourceBaseVersion": 1 }));
    let before = f.read(&id);
    let mut document = before["doc"].clone();
    document["title"] = json!("Restored title");
    document["blocks"] = json!([paragraph("restored", "Archive version")]);
    let a = json!({ "document": document, "mode": "update", "phase": "content", "expectedRevision": before["revision"], "baseVersion": before["baseVersion"] });
    let written = f.restore(a.clone()).unwrap();
    let current = f.read(&id);
    assert_eq!(written["documentId"], id);
    assert_eq!((&current["revision"], &current["baseVersion"]), (&written["revision"], &written["baseVersion"]));
    assert_eq!(current["markdown"], "Archive version\n");
    assert_eq!(current["doc"]["title"], "Restored title");
    assert_eq!(current["doc"]["status"], "draft");
    assert_eq!(current["doc"]["sourceId"], "wiki:existing");
    assert_eq!(current["doc"]["createdBy"], before["doc"]["createdBy"]);
    for key in ["reviewedAt", "reviewedBy", "sourceHash", "sourceRevision", "sourceBaseVersion"] {
        assert!(current["doc"].get(key).is_none(), "{key}");
    }
    assert_eq!(current["doc"]["restoreProvenance"]["documentId"], id);
    assert_eq!(current["doc"]["restoreProvenance"]["sourceId"], "wiki:existing");
    assert_eq!(current["doc"]["restoreProvenance"]["sourceHash"], "sourceHash");
    assert!(f.restore(a).unwrap_err().to_string().contains("Document changed"));
    unchanged(&f, &id, &current);
}

// TS: hub/convex/knowledgeRestore.test.ts:334 OAuth and other-current-workspace refusals
#[test]
fn refuses_oauth_and_another_current_workspace() {
    let f = RestoreWorld::new("restore-foreign");
    error(f.restore(json!({ "document": { "_id": "archived", "title": "Page", "markdown": "Content" }, "mode": "copy", "phase": "content", "mcpTokenHash": "oauth" })), "forbidden", "Archive restore requires a local device caller");
    let workspace = f.w.ui("workspaces:create", json!({ "name": "Elsewhere" }));
    let id = f.w.ui("docs:create", json!({ "workspaceId": workspace, "title": "Foreign" }));
    for job in crate::scheduler::run_due(&f.w.app, now_ms() + 1.0).unwrap().actions {
        job.join().unwrap();
    }
    let before = f.read(&id);
    let document = before["doc"].clone();
    error(f.restore(json!({ "document": document, "mode": "update", "phase": "content", "expectedRevision": before["revision"] })), "not_found", "No such restore document");
    unchanged(&f, &id, &before);
}

// TS: hub/convex/knowledgeRestore.test.ts:356 exclusive attachment ownership and object URL.
// Existing exportPage supplies the final archived/attachment assertions too.
#[test]
fn attachments_require_exclusive_ownership_metadata_and_object_url() {
    let f = RestoreWorld::new("restore-files");
    let old_url = format!("{}/api/storage/oldBlob", storage::public_origin(&f.w.app));
    let source = json!({ "_id": "oldMediaPage", "title": "Media", "archived": true,
        "attachments": [{ "storageId": "oldStorage", "size": 3, "contentType": "image/png", "url": old_url }],
        "blocks": [{ "id": "image", "type": "image", "props": { "url": old_url, "caption": format!("Literal {old_url}") } },
            { "id": "download", "type": "paragraph", "content": [{ "type": "link", "href": "atlas://file/%6FldStorage", "content": text_blocks("Download") }] }] });
    let target = f.copy(source.clone());
    let id = &target["documentId"];
    assert_eq!(f.read(id)["doc"]["archived"], false);
    let other = f.create("Other page");
    let storage_id =
        f.w.app
            .store
            .write(|w| {
                storage::put_bytes(w, "restored-image", b"abc")?;
                storage::record_upload(
                    w,
                    &storage::UploadRecord {
                        path: "restored-image".into(),
                        store: "postgres".into(),
                        key: "restored-image".into(),
                        workspace_id: f.s.ws.clone(),
                        owner: "unused-owner".into(),
                        size: 3,
                        content_type: Some("image/png".into()),
                        sha256: STANDARD.encode(Sha256::digest(b"abc")),
                        grant: None,
                    },
                )
            })
            .unwrap();
    let media = f.w.put(Table::DocMedia, json!({ "workspaceId": f.s.ws, "docId": other, "storageId": storage_id, "createdBy": f.s.owner, "name": "image.png", "size": 3, "contentType": "image/png" }));
    let valid_url = format!("http://127.0.0.1:0/api/storage/restored-image?storageId={storage_id}");
    let mut links = json!({ "document": source, "mode": "copy", "phase": "links", "idMap": { "oldMediaPage": id }, "expectedRevision": target["revision"], "baseVersion": target["baseVersion"], "storageMap": {} });
    let before = f.read(id);
    error(f.restore(links.clone()), "bad_request", "Missing attachment mapping for oldStorage");
    links["storageMap"]["oldStorage"] = json!({ "storageId": storage_id, "url": valid_url });
    error(f.restore(links.clone()), "forbidden", "Mapped attachment does not belong to the restored document");
    f.w.patch(Table::DocMedia, &media, json!({ "docId": id }));
    let duplicate = f.w.put(Table::DocMedia, json!({ "workspaceId": f.s.ws, "docId": id, "storageId": storage_id }));
    error(f.restore(links.clone()), "forbidden", "Mapped attachment does not belong to the restored document");
    f.w.app.store.write(|w| w.delete(Table::DocMedia, &duplicate)).unwrap();
    let board =
        f.w.put(Table::BoardMedia, json!({ "workspaceId": f.s.ws, "boardId": "board", "storageId": storage_id }));
    error(f.restore(links.clone()), "forbidden", "Mapped attachment does not belong to the restored document");
    f.w.app.store.write(|w| w.delete(Table::BoardMedia, &board)).unwrap();
    f.w.patch(Table::DocMedia, &media, json!({ "workspaceId": "foreign" }));
    error(f.restore(links.clone()), "forbidden", "Mapped attachment does not belong to the restored document");
    f.w.patch(Table::DocMedia, &media, json!({ "workspaceId": f.s.ws }));
    f.w.patch(Table::DocMedia, &media, json!({ "removedAt": 123 }));
    error(f.restore(links.clone()), "forbidden", "Mapped attachment does not belong to the restored document");
    f.w.patch(Table::DocMedia, &media, json!({ "removedAt": null }));
    for metadata in [json!({ "size": 4 }), json!({ "contentType": "audio/ogg" }), json!({"sha256":"00".repeat(32)})] {
        let mut changed = links.clone();
        for (key, value) in metadata.as_object().unwrap() {
            changed["document"]["attachments"][0][key] = value.clone();
        }
        error(f.restore(changed), "bad_request", "Mapped attachment metadata differs from the archive");
    }
    let mut invalid = links.clone();
    invalid["storageMap"]["oldStorage"]["storageId"] = json!("invalid");
    error(f.restore(invalid), "forbidden", "Mapped attachment does not belong to the restored document");
    for url in [
        "not a URL".to_owned(),
        "https://example.com/unrelated".into(),
        valid_url.replace("127.0.0.1", "localhost"),
        valid_url.replace("restored-image", "other-path"),
        valid_url.replace("http://", "http://name:password@"),
    ] {
        let mut invalid = links.clone();
        invalid["storageMap"]["oldStorage"]["url"] = json!(url);
        error(
            f.restore(invalid),
            "bad_request",
            if url == "not a URL" {
                "Invalid mapped attachment URL"
            } else {
                "Mapped attachment URL does not address the uploaded file"
            },
        );
    }
    unchanged(&f, id, &before);
    f.w.app
        .store
        .write(|w| {
            w.conn().execute("update fileChunks set bytes = ?1 where id = 'restored-image'", [b"bad".as_slice()])?;
            Ok(())
        })
        .unwrap();
    error(f.restore(links.clone()), "bad_request", "Mapped attachment bytes do not match their checksum");
    unchanged(&f, id, &before);
    f.w.app
        .store
        .write(|w| {
            w.conn().execute("delete from fileChunks where id = 'restored-image'", [])?;
            Ok(())
        })
        .unwrap();
    error(f.restore(links.clone()), "bad_request", "Mapped attachment bytes do not match their checksum");
    f.w.app.store.write(|w| storage::put_bytes(w, "restored-image", b"abc")).unwrap();
    let restored = f.restore(links).unwrap();
    let current = f.read(id);
    assert_eq!(current["blocks"][0]["props"]["url"], format!("atlas://file/{storage_id}"));
    assert_eq!(current["blocks"][0]["props"]["caption"], format!("Literal {old_url}"));
    assert_eq!(current["blocks"][1]["content"][0]["href"], format!("atlas://file/{storage_id}"));
    assert!(restored["revision"].as_f64().unwrap() > target["revision"].as_f64().unwrap());
    assert_eq!(current["doc"]["archived"], true);
    let exported = f.w.ui("knowledge:exportPage", json!({ "docId": id }));
    assert_eq!(exported["doc"]["archived"], true);
    assert_eq!(exported["attachments"][0]["storageId"], storage_id);
    assert_eq!(exported["attachments"][0]["docId"], *id);
    let claim = f.w.first(Table::DocMedia, &[("storageId", json!(storage_id))]).unwrap();
    assert_eq!(claim.get("docId"), Some(id));
    assert!(f.w.app.store.read(|r| r.get(Table::Storage, &storage_id)).unwrap().is_some());
}

#[test]
fn archive_validators_follow_source_order_utf16_and_safe_integers() {
    let base = json!({ "document": { "_id": "old", "title": "Valid", "markdown": "Body" }, "mode": "copy", "phase": "content" });
    let cases = [
        (json!(null), "Invalid or oversized archive document"),
        (json!([]), "Invalid or oversized archive document"),
        (json!({ "_id": "", "title": "Valid", "markdown": "Body" }), "Invalid archive document ID"),
        (
            json!({ "_id": "old", "workspaceId": 12, "title": "Valid", "markdown": "Body" }),
            "Invalid archive document ID",
        ),
        (
            json!({ "_id": "old", "title": "  ", "markdown": "Body" }),
            "Use a nonempty archive title of at most 200 characters",
        ),
        (
            json!({ "_id": "old", "title": "😀".repeat(101), "markdown": "Body" }),
            "Use a nonempty archive title of at most 200 characters",
        ),
        (json!({ "_id": "old", "title": "Valid", "markdown": "Body", "archived": 1 }), "Invalid archive state"),
        (json!({ "_id": "old", "title": "Valid", "blocks": {} }), "Invalid archive blocks"),
        (json!({ "_id": "old", "title": "Valid" }), "Archive content is missing"),
        (
            json!({ "_id": "old", "title": "Valid", "markdown": "Body", "icon": "😀".repeat(101) }),
            "Invalid archive icon",
        ),
        (json!({ "_id": "old", "title": "Valid", "markdown": "Body", "sourceUrl": 0 }), "Invalid archive source URL"),
        (
            json!({ "_id": "old", "title": "Valid", "markdown": "Body", "sourceId": null }),
            "Invalid archive source provenance",
        ),
        (
            json!({ "_id": "old", "title": "Valid", "markdown": "Body", "restoreProvenance": { "documentId": "a", "sourceHash": "x".repeat(501) } }),
            "Invalid archive source provenance",
        ),
        (
            json!({ "_id": "old", "title": "Valid", "markdown": "Body", "restoreProvenance": null }),
            "Invalid archive restore provenance",
        ),
        (
            json!({ "_id": "old", "title": "Valid", "markdown": "Body", "restoreProvenance": { "documentId": "" } }),
            "Invalid archive restore provenance",
        ),
        (
            json!({ "_id": "old", "title": "Valid", "markdown": "Body", "docType": "book" }),
            "Invalid archive document type",
        ),
        (json!({ "_id": "old", "title": "Valid", "markdown": "Body", "tags": [5] }), "Invalid archive tags"),
        (
            json!({ "_id": "old", "title": "Valid", "markdown": "Body", "tags": [" "] }),
            "Use at most 50 nonempty tags, each at most 100 characters",
        ),
        (json!({ "_id": "old", "title": "Valid", "markdown": "Body", "reviewDueAt": -1 }), "Invalid review date"),
        (
            json!({ "_id": "old", "title": "Valid", "markdown": "Body", "links": [{ "id": 5 }] }),
            "Invalid archive links",
        ),
        (
            json!({ "_id": "old", "title": "Valid", "markdown": "Body", "attachments": [{ "storageId": "a", "size": 9007199254740992.0 }] }),
            "Invalid archive attachments",
        ),
        (
            json!({ "_id": "old", "title": "Valid", "markdown": "Body", "attachments": [{ "storageId": "" }] }),
            "Invalid archive attachments",
        ),
        (
            json!({ "_id": "old", "title": "Valid", "markdown": "x".repeat(2_000_000) }),
            "Invalid or oversized archive document",
        ),
    ];
    for (document, message) in cases {
        let mut a = base.clone();
        a["document"] = document;
        let parsed: RestoreArgs = args(a).unwrap();
        match archive(&parsed).unwrap_err() {
            AppError::App { code, message: m } => assert_eq!((code, m.as_str()), ("bad_request", message)),
            e => panic!("{e:?}"),
        }
    }
    for version in [-1.0, 0.5, 9_007_199_254_740_992.0] {
        let mut a = base.clone();
        a["expectedRevision"] = json!(version);
        assert_eq!(archive(&args(a).unwrap()).unwrap_err().to_string(), "Invalid restore version");
    }
    let mut a = base.clone();
    a["baseVersion"] = json!(0);
    assert_eq!(archive(&args(a).unwrap()).unwrap_err().to_string(), "A new archive copy has no current revision");
    let mut a = base.clone();
    a["idMap"] = json!((0..10_001).map(|i| (i.to_string(), "mapped")).collect::<BTreeMap<_, _>>());
    assert_eq!(archive(&args(a).unwrap()).unwrap_err().to_string(), "Archive mapping is too large");
    let mut good = base;
    good["document"]["title"] = json!("😀".repeat(100));
    good["document"]["tags"] = json!([" a ", "a"]);
    good["document"]["reviewDueAt"] = Value::Null;
    let parsed: RestoreArgs = args(good).unwrap();
    archive(&parsed).unwrap();
    assert_eq!(archive_tags(&parsed.document).unwrap(), Some(vec!["a".into()]));
}

#[test]
fn exact_internal_validators_and_rpc_visibility() {
    let base = json!({ "document": { "_id": "old", "title": "Page", "markdown": "Body" }, "mode": "copy", "phase": "content" });
    for (key, value) in [
        ("extra", json!(true)),
        ("mode", json!("replace")),
        ("phase", json!("body")),
        ("expectedRevision", Value::Null),
        ("project", json!(12)),
        ("idMap", json!({ "old": 1 })),
        ("storageMap", json!({ "file": { "storageId": "id", "url": "url", "extra": 1 } })),
    ] {
        let mut invalid = base.clone();
        invalid[key] = value;
        assert!(matches!(args::<RestoreArgs>(invalid), Err(AppError::BadArgs(_))));
    }
    let mut missing = base;
    missing.as_object_mut().unwrap().remove("document");
    assert!(matches!(args::<RestoreArgs>(missing), Err(AppError::BadArgs(_))));
    // Internal functions that knowledgeTransport.call runs directly (knowledgeRestore.ts:475, :456;
    // knowledgeTransport.ts:296): nothing schedules them, so they are no scheduler job either.
    for (name, kind) in [("authorize", "mutation"), ("commit", "mutation"), ("call", "action")] {
        let path = format!("knowledgeRestore:{name}");
        assert!(find(&path, kind).is_none());
        assert!(job(&path).is_none());
    }
}

#[test]
fn authorization_precedes_preparation_and_remains_its_own_transaction() {
    let f = RestoreWorld::new("restore-boundary");
    // Invalid markdown reaches preparation only after authorisation has registered the member.
    let bad_markdown = "x".repeat(900_001);
    let a = json!({ "document": { "_id": "old", "title": "Page", "markdown": bad_markdown }, "mode": "copy", "phase": "content" });
    assert!(f.w.first(Table::Members, &[("name", json!("recovery@rog"))]).is_none());
    error(f.restore(a.clone()), "bad_request", "Document is too large");
    assert!(f.w.first(Table::Members, &[("name", json!("recovery@rog"))]).is_some());
    assert!(f.w.first(Table::Docs, &[("title", json!("Page"))]).is_none());
    f.w.patch(Table::ApiKeys, &f.key_id, json!({ "revoked": true }));
    error(f.restore(a), "unauthorized", "That key is not valid");
}

// knowledgeRestore.ts:192: a copy into a place where the device can only view pages is refused at the
// destination, before any page is made.
#[test]
fn copy_needs_edit_access_at_the_restore_destination() {
    let f = RestoreWorld::new("restore-destination");
    f.w.patch(
        Table::ApiKeys,
        &f.key_id,
        json!({ "perms": { "chat": "edit", "issues": "edit", "docs": "view", "boards": "edit", "agents": "edit" } }),
    );
    let a = json!({ "document": { "_id": "old", "title": "Viewed only", "markdown": "Body" }, "mode": "copy", "phase": "content" });
    error(f.restore(a), "forbidden", "You need edit access to docs here");
    assert!(f.w.first(Table::Docs, &[("title", json!("Viewed only"))]).is_none());
}

// TS: hub/convex/knowledgeRestore.test.ts:462. Line terminators in a query or fragment do not hide a
// managed destination from the restore checks.
#[test]
fn managed_links_with_line_terminators_in_their_suffix_still_require_mappings() {
    let f = RestoreWorld::new("restore-line-terminator");
    for (i, (href, placeholder, message)) in [
        ("/docs/oldOther?x\ry", "#document-unavailable", "Missing document mapping for oldOther"),
        ("atlas://doc/oldOther#a\u{2028}b", "#document-unavailable", "Missing document mapping for oldOther"),
        ("atlas://file/oldFile?\u{2029}", UNAVAILABLE_ATTACHMENT, "Missing attachment mapping for oldFile"),
    ]
    .into_iter()
    .enumerate()
    {
        let source = json!({ "_id": "oldPage", "title": format!("Page {i}"), "blocks": [{ "id": "link", "type": "paragraph", "content": [{ "type": "link", "href": href, "content": text_blocks("Other") }] }] });
        let copied = f.copy(source.clone());
        let id = &copied["documentId"];
        let before = f.read(id);
        assert_eq!(before["blocks"][0]["content"][0]["href"], placeholder);
        error(f.restore(json!({ "document": source, "mode": "copy", "phase": "links", "idMap": { "oldPage": id }, "expectedRevision": copied["revision"] })), "bad_request", message);
        unchanged(&f, id, &before);
    }
}

#[test]
fn final_commit_rechecks_scope_versions_and_rolls_back_after_content_and_move() {
    let f = RestoreWorld::new("restore-final");
    let parent = f.copy(json!({ "_id": "oldParent", "title": "Parent", "markdown": "Parent" }));
    let target = f.copy(json!({ "_id": "old", "title": "Page", "markdown": "Before" }));
    let id = &target["documentId"];
    let before = f.read(id);
    let links = json!({ "document": { "_id": "old", "title": "Page", "parentId": "oldParent", "supersededBy": "old", "blocks": [paragraph("new", "After")] }, "mode": "copy", "phase": "links", "expectedRevision": target["revision"], "baseVersion": target["baseVersion"], "idMap": { "old": id, "oldParent": parent["documentId"] } });
    // Self-successor fails in updateMetadataFor, after commitPreparedDocument and moveFor wrote.
    error(f.restore(links), "bad_request", "Invalid successor document");
    unchanged(&f, id, &before);
    let history = f.w.ui("docs:revisions", json!({ "docId": id }));
    assert_eq!(history.as_array().unwrap().len(), 1);
    let folder = f.w.ui("folders:create", json!({ "projectId": f.project, "name": "Moved" }));
    let id_for_hook = id.as_str().unwrap().to_owned();
    let folder_for_hook = folder.clone();
    BEFORE_COMMIT.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move |ctx| {
            ctx.write(|w| {
                w.patch(Table::Docs, &id_for_hook, fields(json!({ "folderId": folder_for_hook })))?;
                Ok(())
            })
            .unwrap();
        }))
    });
    let a = json!({ "document": { "_id": id, "title": "Page", "markdown": "After" }, "mode": "update", "phase": "content", "expectedRevision": target["revision"], "baseVersion": target["baseVersion"] });
    error(f.restore(a.clone()), "not_found", "The restore target is outside the selected project or folder");
    assert_eq!(f.read(id)["blocks"], before["blocks"]);
    f.patch(Table::Docs, id, json!({ "folderId": f.folder }));
    let id_for_hook = id.clone();
    BEFORE_COMMIT.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move |ctx| {
            write_document(ctx, json!({ "docId": id_for_hook, "markdown": "Concurrent edit", "expectedRevision": 1 }))
                .unwrap();
        }))
    });
    assert!(f.restore(a).unwrap_err().to_string().contains("Document changed"));
    assert_eq!(f.read(id)["markdown"], "Concurrent edit\n");
}

// TS: hub/convex/knowledgeRestore.test.ts:271
#[test]
fn archive_replacement_rolls_back_when_metadata_changes_during_preparation() {
    let f = RestoreWorld::new("restore-metadata");
    let target = f.copy(json!({ "_id": "old", "title": "Live", "markdown": "Before" }));
    let id = target["documentId"].as_str().unwrap().to_owned();
    let before = f.read(&json!(id));
    let request = json!({
        "document": { "_id": id, "title": "Archive", "markdown": "Restored body", "tags": ["archive"] },
        "mode": "update", "phase": "content", "expectedRevision": before["revision"],
    });
    let edited_id = id.clone();
    BEFORE_COMMIT.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move |ctx| {
            ctx.write(|w| {
                w.patch(Table::Docs, &edited_id, fields(json!({ "tags": ["live"], "metadataVersion": 1 })))?;
                Ok(())
            })
            .unwrap();
        }));
    });
    error(
        f.restore(request.clone()),
        "conflict",
        "These details changed since you opened them; review the current details before saving",
    );
    let edited = f.read(&json!(id));
    assert_eq!(edited["revision"], before["revision"]);
    assert_eq!(edited["doc"]["tags"], json!(["live"]));
    f.restore(request).unwrap();
    let restored = f.read(&json!(id));
    assert_eq!(restored["doc"]["metadataVersion"], 2);
    assert_eq!(restored["doc"]["tags"], json!(["archive"]));
}

// TS: hub/convex/knowledgeRestore.test.ts, concurrent page editor change.
#[test]
fn archive_replacement_preserves_a_concurrent_page_editor_change() {
    let f = RestoreWorld::new("restore-editor-metadata");
    for (field, value) in [("title", "Renamed"), ("icon", "★")] {
        let target = f.copy(json!({"_id": format!("old-{field}"), "title": "Live", "markdown": "Before"}));
        let id = target["documentId"].clone();
        let before = f.read(&id);
        let edited_id = id.clone();
        BEFORE_COMMIT.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move |ctx| {
                let mut args = json!({ "docId": edited_id });
                args[field] = json!(value);
                let Run::Mutation(update) = find("docs:update", "mutation").unwrap() else { panic!("not a mutation") };
                let actor = Ctx::new(ctx.app, &ctx.app.identity);
                ctx.write(|w| update(&actor, w, args)).unwrap();
            }));
        });
        error(
            f.restore(json!({
                "document": { "_id": id, "title": "Archive", "icon": "○", "markdown": "Restored body" },
                "mode": "update", "phase": "content", "expectedRevision": before["revision"],
            })),
            "conflict",
            "These details changed since you opened them; review the current details before saving",
        );
        let edited = f.read(&id);
        assert_eq!(edited["revision"], before["revision"]);
        assert_eq!(edited["doc"][field], value);
        assert_eq!(edited["doc"]["metadataVersion"], 1);
    }
}

// TS: hub/convex/knowledgeRestore.test.ts, concurrent row page rename.
#[test]
fn archive_replacement_preserves_a_concurrent_row_page_rename() {
    let f = RestoreWorld::new("restore-row-title");
    let database = f.w.ui(
        "databases:create",
        json!({
            "workspaceId": f.s.ws, "projectId": f.project, "folderId": f.folder, "name": "Rows",
        }),
    );
    let rows = f.w.ui("databases:rowsAdd", json!({ "databaseId": database, "rows": [{ "title": "Before" }] }));
    let id = f.w.ui("databases:ensurePage", json!({ "databaseId": database, "rowId": rows["ids"][0] }));
    let revision = f.read(&id)["revision"].clone();
    let edited_id = id.clone();
    BEFORE_COMMIT.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move |ctx| {
            let Run::Mutation(update) = find("docs:update", "mutation").unwrap() else { panic!("not a mutation") };
            let actor = Ctx::new(ctx.app, &ctx.app.identity);
            ctx.write(|w| update(&actor, w, json!({ "docId": edited_id, "title": "Renamed row" }))).unwrap();
        }));
    });
    error(
        f.restore(json!({
            "document": { "_id": id, "title": "Archive", "markdown": "Restored body" },
            "mode": "update", "phase": "content", "expectedRevision": revision,
        })),
        "conflict",
        "These details changed since you opened them; review the current details before saving",
    );
    let edited = f.read(&id);
    assert_eq!(edited["revision"], revision);
    assert_eq!(edited["doc"]["title"], "Renamed row");
    assert_eq!(edited["doc"]["metadataVersion"], 1);
}

#[test]
fn parent_mapping_scope_cycle_and_missing_target_refusals() {
    let f = RestoreWorld::new("restore-hierarchy");
    let parent = f.copy(json!({ "_id": "parent", "title": "Parent", "markdown": "Parent" }));
    let target = f.copy(json!({ "_id": "old", "title": "Page", "markdown": "Page" }));
    let mut a = json!({ "document": { "_id": "old", "parentId": "parent", "title": "Page", "markdown": "Page" }, "mode": "copy", "phase": "links", "expectedRevision": target["revision"] });
    error(f.restore(a.clone()), "bad_request", "Map the restored document ID");
    a["idMap"] = json!({ "old": target["documentId"] });
    error(f.restore(a.clone()), "bad_request", "Missing parent document mapping");
    a["idMap"]["parent"] = parent["documentId"].clone();
    f.patch(Table::Docs, &parent["documentId"], json!({ "parentId": target["documentId"] }));
    error(f.restore(a.clone()), "bad_request", "Invalid restored document hierarchy");
    f.patch(Table::Docs, &parent["documentId"], json!({ "parentId": null }));
    let other = f.w.ui("folders:create", json!({ "projectId": f.project, "name": "Other" }));
    f.patch(Table::Docs, &parent["documentId"], json!({ "folderId": other }));
    error(f.restore(a), "bad_request", "The restored parent is outside the selected project or folder");
}

#[test]
fn final_commit_rechecks_current_edit_permissions() {
    let f = RestoreWorld::new("restore-permission");
    let target = f.copy(json!({ "_id": "old", "title": "Page", "markdown": "Before" }));
    let before = f.read(&target["documentId"]);
    let key_id = f.key_id.clone();
    BEFORE_COMMIT.with(|hook| *hook.borrow_mut() = Some(Box::new(move |ctx| {
        ctx.write(|w| {
            w.patch(Table::ApiKeys, &key_id, fields(json!({ "perms": { "chat": "edit", "issues": "edit", "docs": "view", "boards": "edit", "agents": "edit" } })))?;
            Ok(())
        }).unwrap();
    })));
    error(f.restore(json!({ "document": { "_id": "old", "title": "Page", "markdown": "After" }, "mode": "update", "phase": "content", "idMap": { "old": target["documentId"] }, "expectedRevision": target["revision"] })), "not_found", "No such restore document");
    unchanged(&f, &target["documentId"], &before);
}

fn content_attachment_placeholder(markdown: bool) {
    use crate::App;
    use krnl_store::Store;
    use std::sync::Arc;

    let mut f = RestoreWorld::new("restore-source-detach");
    let source = f.create("Source attachment");
    let source_id =
        f.w.app
            .store
            .write(|w| {
                storage::put_bytes(w, "source-file", b"abc")?;
                storage::record_upload(
                    w,
                    &storage::UploadRecord {
                        path: "source-file".into(),
                        store: "postgres".into(),
                        key: "source-file".into(),
                        workspace_id: f.s.ws.clone(),
                        owner: f.s.owner.clone(),
                        size: 3,
                        content_type: Some("image/png".into()),
                        sha256: STANDARD.encode(Sha256::digest(b"abc")),
                        grant: None,
                    },
                )
            })
            .unwrap();
    f.w.put(
        Table::DocMedia,
        json!({
            "workspaceId":f.s.ws,"docId":source,"storageId":source_id,"createdBy":f.s.owner,
            "name":"source.png","size":3,"contentType":"image/png"
        }),
    );
    let original = format!("/api/%2e/storage/blob?%73torageId=%{:02X}{}", source_id.as_bytes()[0], &source_id[1..]);
    let mut document = json!({
        "_id":source,"title":"Restored attachment",
        "attachments":[{"storageId":source_id,"size":3,"contentType":"image/png","sha256":storage::digest(b"abc")}]
    });
    if markdown {
        document["markdown"] = json!(format!("[Source image]({original})"));
    } else {
        document["blocks"] = json!([{"type":"image","props":{"url":original,"caption":"Source image"}}]);
    }
    let copied = f.copy(document);
    let id = &copied["documentId"];
    let before = f.read(id);
    assert!(before["markdown"].as_str().unwrap().contains(UNAVAILABLE_ATTACHMENT));
    assert!(!before["blocks"].to_string().contains(&source_id));
    let history = f.w.ui("docs:revisions", json!({"docId":id}));
    assert!(!history.to_string().contains(&source_id));

    f.w.ui("filesAccess:detach", json!({"docId":source,"storageId":source_id}));
    assert!(f.w.app.store.read(|r| r.get(Table::Storage, &source_id)).unwrap().is_none());
    let path = f.w.app.store.path().to_owned();
    let identity = f.w.app.identity.clone();
    drop(f.w.app);
    f.w.app = Arc::new(App::new(Store::open_for_test(&path, &[5; 32]).unwrap(), identity, None));
    unchanged(&f, id, &before);
}

// TS: hub/convex/knowledgeRestore.test.ts:429 content and revision placeholders, with a native profile restart.
#[test]
fn content_blocks_and_revisions_keep_placeholders_after_source_detach_and_restart() {
    content_attachment_placeholder(false);
}

#[test]
fn content_markdown_and_revisions_keep_placeholders_after_source_detach_and_restart() {
    content_attachment_placeholder(true);
}

// TS: hub/convex/knowledgeRestore.test.ts:506 managed URLs are replaced in the committed revision.
#[test]
fn normalized_docs_index_survives_and_managed_page_links_are_inert() {
    let f = RestoreWorld::new("restore-normalized-routes");
    let copied = f.copy(json!({"_id":"source","title":"Routes",
        "markdown":"[Index](/w/old/docs/) [Page](/w/old/DoCs/sourcePage)"}));
    let live = f.read(&copied["documentId"]);
    let history = f.w.ui("docs:revisions", json!({"docId":copied["documentId"]}));
    for value in [live, history] {
        let saved = value.to_string();
        assert!(saved.contains("/w/old/docs/"), "{saved}");
        assert!(saved.contains("#document-unavailable"), "{saved}");
        assert!(!saved.contains("sourcePage"));
    }
}

// TS: hub/convex/knowledgeRestore.test.ts:545 archived mappings keep their archive provenance.
#[test]
fn a_copy_can_link_to_a_page_archived_by_the_same_restore() {
    let f = RestoreWorld::new("restore-archived-mapping");
    let first = json!({"_id":"first","workspaceId":"old","title":"First","markdown":"First","archived":true});
    let second = json!({"_id":"second","workspaceId":"old","title":"Second","markdown":"[First](atlas://doc/first)"});
    let a = f.copy(first.clone());
    let b = f.copy(second.clone());
    let map = json!({"first":a["documentId"],"second":b["documentId"]});
    for (doc, created) in [(first, a.clone()), (second, b.clone())] {
        f.restore(json!({"document":doc,"mode":"copy","phase":"links","expectedRevision":created["revision"],
            "idMap":map}))
            .unwrap();
    }
    assert!(f.read(&b["documentId"])["markdown"].as_str().unwrap().contains(a["documentId"].as_str().unwrap()));
}

// TS: hub/convex/knowledgeRestore.test.ts:525 mapping errors follow document order.
#[test]
fn inaccessible_mapping_precedes_a_later_missing_mapping() {
    let f = RestoreWorld::new("restore-mapping-order");
    let inaccessible = f.create("Inaccessible");
    f.patch(Table::Docs, &inaccessible, json!({"archived":true}));
    let doc = json!({"_id":"copy","title":"Link order",
        "markdown":"[First](atlas://doc/first) [Second](atlas://doc/second)"});
    let copy = f.copy(doc.clone());
    error(
        f.restore(json!({"document":doc,"mode":"copy","phase":"links",
        "expectedRevision":copy["revision"],
        "idMap":{"copy":copy["documentId"],"first":inaccessible}})),
        "not_found",
        "No such restore document",
    );
}
