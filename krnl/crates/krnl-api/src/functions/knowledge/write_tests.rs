//! knowledge.test.ts's details, metadata, review, move, revisions, import and export tests, on a
//! real store, with pages made by importDocument as today's tests make them.
//!
//! Ported (TS: hub/convex/knowledge.test.ts): 112's details and exportPage parts, 235 rich
//! import/export, 349's doc_revisions and doc_metadata parts, 685 source baselines, 718 concurrent
//! imports (one after the other: the store runs one write at a time, so the second sees the
//! first), 760 hidden source collisions, 774 link limit rollback, 787 readable backlinks, 807 review
//! transitions, 865 successor cycles, 887 hierarchy reads and moves, 1098 stale details saves and
//! 1243 identical reimports.
//! Other coverage: 300's attached file reads in `agent_api/files_tests.rs`, OAuth grant checks and
//! 647's final create-access check in `knowledge_transport/tests.rs`, and 1112's listing case in
//! `search_tests.rs`. Live board search (153) is still pending.

use krnl_core::sync_types::{Feature, Place, Scope, TypedRowId};
use krnl_core::{AppError, Table};
use krnl_store::sync_authority_store::AuthorityPin;
use serde_json::{json, Value};

use super::agent;
use super::tests::{apply_docs, pair, AUTHORITY_DEVICE};
use crate::functions::agent_api::{tests::World as Agents, Args, Verified};
use crate::functions::docs_node;
use crate::functions::now_ms;
use crate::functions::world::World;
use crate::rpc::{ActionCtx, Ctx};
use crate::Identity;

struct Library {
    w: World,
    project: String,
    folder: String,
    priya: (Identity, String),
    sam: (Identity, String),
}

/// TS: knowledge.test.ts:14 world(): Rohan's workspace with a project, Priya and Sam in it, and a
/// folder only Priya (and Rohan, its owner) can open.
fn library(name: &str) -> Library {
    let w = World::new(name);
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Research" }));
    let project = project.as_str().unwrap().to_owned();
    let priya = w.join("priya");
    let sam = w.join("sam");
    let folder = w.ok(&w.owner, "folders:create", json!({ "projectId": project, "name": "Private" }));
    let folder = folder.as_str().unwrap().to_owned();
    w.ok(&w.owner, "folders:setAccess", json!({ "folderId": folder, "members": [priya.1] }));
    Library { w, project, folder, priya, sam }
}

impl Library {
    /// TS: knowledge.test.ts:28 importDoc.
    fn import_as(&self, who: &Identity, source_id: &str, extra: Value) -> Result<Value, AppError> {
        let mut a = json!({
            "workspaceId": self.w.ws, "projectId": self.project, "title": "Knowledge page",
            "markdown": "Initial content", "sourceId": source_id, "sourceHash": "v1",
        });
        for (k, v) in extra.as_object().unwrap() {
            if v.is_null() {
                a.as_object_mut().unwrap().remove(k);
            } else {
                a[k] = v.clone();
            }
        }
        self.w.call(who, "knowledge:importDocument", a)
    }

    fn import(&self, source_id: &str, extra: Value) -> Result<Value, AppError> {
        self.import_as(&self.w.owner, source_id, extra)
    }

    fn imported(&self, source_id: &str, extra: Value) -> Value {
        self.import(source_id, extra).unwrap_or_else(|e| panic!("import {source_id}: {e}"))
    }

    fn export(&self, who: &Identity, doc: &Value) -> Result<Value, AppError> {
        self.w.call(who, "knowledge:exportPage", json!({ "docId": doc }))
    }

    fn details(&self, who: &Identity, doc: &Value) -> Value {
        self.w.ok(who, "knowledge:details", json!({ "docId": doc }))
    }

    fn metadata(&self, args: Value) -> Result<Value, AppError> {
        self.w.call(&self.w.owner, "knowledge:updateMetadata", args)
    }

    fn revisions(&self, doc: &Value) -> Vec<Value> {
        let got = self.w.ok(
            &self.w.owner,
            "knowledge:revisions",
            json!({ "docId": doc, "paginationOpts": { "numItems": 20, "cursor": null } }),
        );
        got["page"].as_array().unwrap().clone()
    }

    /// `internal.docsNode.writeDocument` as Rohan.
    fn write(&self, a: Value) -> Value {
        docs_node::write_document(&ActionCtx::new(&self.w.app, Some(&self.w.owner)), a).unwrap()
    }

    fn revision_of(&self, doc: &Value) -> Value {
        self.w.ok(&self.w.owner, "docs:get", json!({ "docId": doc }))["doc"]["revision"].clone()
    }
}

fn says(result: Result<Value, AppError>, text: &str) -> String {
    let e = result.unwrap_err().to_string();
    assert!(e.contains(text), "{e:?} does not say {text:?}");
    e
}

fn enable_source_authority(w: &World) {
    let pin = AuthorityPin { workspace: [31; 32], device: AUTHORITY_DEVICE, epoch: 1 };
    w.app.store.write(|w| w.activate_authority(pin, pin.device)).unwrap();
}

fn replicate_source_docs(w: &World, peer: &World, after: i64) -> i64 {
    let outbox = w.app.store.read(|r| r.sync_outbox_v2(after, 20)).unwrap();
    for (sequence, records) in &outbox {
        let mutations = records.iter().map(|r| r.mutation.clone()).collect::<Vec<_>>();
        let scope = Scope {
            workspace: TypedRowId::new(Table::Workspaces, w.ws.clone()).unwrap(),
            place: Place::Workspace,
            feature: Feature::Docs,
            epoch: 1,
        };
        apply_docs(peer, scope, *sequence as u64, &mutations);
    }
    *outbox.last_key_value().unwrap().0
}

fn stored_source_count(w: &World, source: &str) -> u64 {
    w.app.store.read(|r| r.count(Table::Docs, &[("workspaceId", json!(w.ws)), ("sourceId", json!(source))])).unwrap()
}

#[test]
fn shared_source_imports_require_the_authority_and_keep_a_conflicting_candidate() {
    let w = World::new("knowledge-source-authority");
    let peer = pair(&w);
    assert!(peer.app.store.path().is_file());
    enable_source_authority(&w);
    let input = json!({"workspaceId": w.ws, "title": "Manual", "markdown": "One draft",
        "sourceId": "wiki:manual", "sourceHash": "one"});
    let import = |w: &World, input: &Value| w.call(&w.owner, "knowledge:importDocument", input.clone());
    let mut alternate = input.clone();
    alternate["markdown"] = json!("The other draft");
    alternate["sourceHash"] = json!("two");
    let error = import(&peer, &alternate).unwrap_err().to_result();
    assert_eq!(error["errorData"]["code"], "unavailable");
    assert_eq!(stored_source_count(&peer, "wiki:manual"), 0);
    assert_eq!(alternate["markdown"], "The other draft");

    // Both request deliveries reach the authority, even before the peer receives the page.
    let (first, retry) = std::thread::scope(|s| {
        let a = s.spawn(|| import(&w, &input).unwrap());
        let b = s.spawn(|| {
            super::transfer::import_document_from_signed_member(
                &ActionCtx::new(&w.app, Some(&w.owner)),
                serde_json::from_value(input.clone()).unwrap(),
                &peer.me,
            )
            .unwrap()
        });
        (a.join().unwrap(), b.join().unwrap())
    });
    let canonical = &first["docId"];
    assert_eq!(retry["docId"], *canonical);
    assert_ne!(first["changed"], retry["changed"]);
    let conflict = import(&w, &alternate).unwrap_err().to_result()["errorData"].clone();
    assert_eq!(conflict["code"], "conflict");
    assert_eq!(conflict["docId"], *canonical);
    let draft = &conflict["conflictDocId"];
    assert!(draft.is_string());
    assert_ne!(draft, canonical);
    let repeated = import(&w, &alternate).unwrap_err().to_result();
    assert_eq!(repeated["errorData"]["conflictDocId"], *draft);

    let read = |w: &World, doc: &Value| w.ok(&w.owner, "knowledge:exportPage", json!({"docId": doc}));
    let after = replicate_source_docs(&w, &peer, 0);
    for replica in [&w, &peer] {
        assert_eq!(stored_source_count(replica, "wiki:manual"), 1);
        assert!(read(replica, canonical)["markdown"].as_str().unwrap().contains("One draft"));
        assert!(read(replica, draft)["markdown"].as_str().unwrap().contains("The other draft"));
    }
    alternate["expectedRevision"] = first["revision"].clone();
    alternate["baseVersion"] = first["baseVersion"].clone();
    assert_eq!(import(&w, &alternate).unwrap()["docId"], *canonical);
    replicate_source_docs(&w, &peer, after);
    for replica in [&w, &peer] {
        assert_eq!(stored_source_count(replica, "wiki:manual"), 1);
        assert!(read(replica, canonical)["markdown"].as_str().unwrap().contains("The other draft"));
        assert!(read(replica, draft)["markdown"].as_str().unwrap().contains("The other draft"));
    }
}

#[test]
fn shared_source_imports_disclose_nothing_about_an_inaccessible_canonical_page() {
    let l = library("knowledge-source-private");
    let hidden = l.import("private-source", json!({"folderId": l.folder, "title": "Private manual"})).unwrap();
    let _peer = pair(&l.w);
    enable_source_authority(&l.w);
    let count = |w: &World| w.app.store.read(|r| r.count(Table::Docs, &[("workspaceId", json!(w.ws))])).unwrap();
    let before = count(&l.w);
    let error = l.import_as(&l.sam.0, "private-source", json!({"sourceHash": "two"})).unwrap_err().to_result();
    assert_eq!(error["errorData"], json!({"code": "not_found", "message": "No such document"}));
    assert_eq!(count(&l.w), before);
    assert_eq!(stored_source_count(&l.w, "private-source"), 1);
    assert!(l.export(&l.sam.0, &hidden["docId"]).is_err());
}

#[test]
fn shared_source_imports_keep_legacy_duplicate_pages_and_their_content() {
    let w = World::new("knowledge-source-duplicates");
    let input = |source, text| {
        json!({"workspaceId": w.ws, "title": "Manual", "markdown": text,
        "sourceId": source, "sourceHash": "one"})
    };
    let import = |value| w.ok(&w.owner, "knowledge:importDocument", value);
    let older = import(input("wiki:manual", "Original text"));
    let older_id = older["docId"].as_str().unwrap();
    let newer = import(input("previous-device", "Independent edits"));
    let newer_id = newer["docId"].as_str().unwrap();
    w.backdate(Table::Docs, older_id, 60_000.0);
    w.patch(Table::Docs, newer_id, json!({"sourceId": "wiki:manual"}));
    let peer = pair(&w);
    enable_source_authority(&w);
    let retry = import(input("wiki:manual", "Original text"));
    assert_eq!(retry["docId"], older_id);
    assert_eq!(retry["changed"], false);
    replicate_source_docs(&w, &peer, 0);
    for replica in [&w, &peer] {
        assert_eq!(stored_source_count(replica, "wiki:manual"), 1);
        let saved = replica.ok(&replica.owner, "knowledge:exportPage", json!({"docId": newer_id}));
        assert!(saved["markdown"].as_str().unwrap().contains("Independent edits"));
        assert_eq!(saved["doc"]["syncSourceConflictV1"]["sourceId"], "wiki:manual");
    }
}

fn ids(v: &Value) -> Vec<Value> {
    v.as_array().unwrap().iter().map(|d| d["_id"].clone()).collect()
}

/// New page in the app makes its page through importDocument with a `template:` source. Its first
/// revision said "Source import" although nothing was imported (feature walk, 2026-12-04).
#[test]
fn a_page_made_from_a_template_starts_as_created_and_a_real_import_as_source_import() {
    let l = library("knowledge-new-page-reason");
    let made = l.imported("template:7f9c1d2e-0000-4000-8000-000000000001", json!({ "title": "Untitled" }));
    let first = l.revisions(&made["docId"]);
    assert_eq!((&first[0]["revision"], &first[0]["reason"]), (&json!(1), &json!("created")));
    let imported = l.imported("file:notes.md", json!({}));
    let first = l.revisions(&imported["docId"]);
    assert_eq!((&first[0]["revision"], &first[0]["reason"]), (&json!(1), &json!("Source import")));
}

// TS: hub/convex/knowledge.test.ts:112, its details and exportPage parts. The search parts are in
// search_tests.rs.
#[test]
fn details_and_export_hide_a_page_in_a_folder_the_member_cannot_open() {
    let l = library("knowledge-hidden-details");
    let parent = l.import_as(&l.priya.0, "hidden", json!({ "folderId": l.folder, "title": "Cobalt private" })).unwrap();
    assert_eq!(l.details(&l.sam.0, &parent["docId"]), Value::Null);
    let refused = l.export(&l.sam.0, &parent["docId"]).unwrap_err().to_string();
    assert!(refused.contains("cannot read") || refused.contains("No such"), "{refused}");
    // Priya, in the folder, reads both.
    assert_eq!(l.details(&l.priya.0, &parent["docId"])["doc"]["_id"], parent["docId"]);
    assert!(l.export(&l.priya.0, &parent["docId"]).is_ok());
}

// TS: hub/convex/knowledge.test.ts:235
#[test]
fn rich_import_and_export_use_the_live_page_record_atomic_revisions_and_never_schedule_a_seed() {
    let l = library("knowledge-rich");
    let blocks = json!([
        { "id": "heading-id", "type": "heading", "props": { "level": 2 },
          "content": [{ "type": "text", "text": "Exact heading", "styles": { "bold": true } }] },
        { "id": "table-id", "type": "table", "content": { "type": "tableContent", "rows": [
            { "cells": [[{ "type": "text", "text": "Exact cell", "styles": {} }], [{ "type": "text", "text": "Other", "styles": {} }]] }
        ] } },
    ]);
    let first = l.imported("rich", json!({ "markdown": null, "blocks": blocks }));
    // Nothing was scheduled: a seed would overwrite the import.
    let seed = l.w.app.store.read(|r| r.first(Table::ScheduledFunctions, &[("name", json!("docsNode:seed"))])).unwrap();
    assert!(seed.is_none());
    let exported = l.export(&l.w.owner, &first["docId"]).unwrap();
    assert_eq!((&exported["revision"], &exported["baseVersion"]), (&json!(1), &json!(1)));
    let heading = &exported["blocks"][0];
    assert_eq!(
        (&heading["id"], &heading["type"], &heading["props"]["level"]),
        (&blocks[0]["id"], &json!("heading"), &json!(2))
    );
    assert_eq!(heading["content"], blocks[0]["content"]);
    let table = &exported["blocks"][1];
    assert_eq!((&table["id"], &table["type"]), (&json!("table-id"), &json!("table")));
    // toMatchObject: each cell is a tableCell with this content, whatever props it has.
    let cells: Vec<(&Value, &Value)> =
        table["content"]["rows"][0]["cells"].as_array().unwrap().iter().map(|c| (&c["type"], &c["content"])).collect();
    assert_eq!(
        cells,
        [
            (&json!("tableCell"), &json!([{ "type": "text", "text": "Exact cell", "styles": {} }])),
            (&json!("tableCell"), &json!([{ "type": "text", "text": "Other", "styles": {} }])),
        ]
    );
    assert_eq!(exported["doc"]["blocks"], exported["blocks"]);
    let live =
        docs_node::read_document(&ActionCtx::new(&l.w.app, Some(&l.w.owner)), json!({ "docId": first["docId"] }))
            .unwrap();
    assert_eq!(live["blocks"], exported["blocks"]);
    let repeated = l.imported("rich", json!({ "markdown": null, "blocks": blocks }));
    let mut same = first.clone();
    same["changed"] = json!(false);
    assert_eq!(repeated, same);
    let history = l.revisions(&first["docId"]);
    assert_eq!(history.iter().map(|r| r["revision"].clone()).collect::<Vec<_>>(), [json!(1)]);
    assert!(history[0].get("blocks").is_none() && history[0].get("markdown").is_none());
    assert!(history[0]["excerpt"].as_str().unwrap().contains("Exact cell"));
    assert_eq!((&history[0]["blockCount"], &history[0]["createdByLabel"]), (&json!(2), &json!("Rohan")));
    let exact = l.w.ok(
        &l.w.owner,
        "knowledge:revisions",
        json!({ "docId": first["docId"], "revision": 1, "paginationOpts": { "numItems": 1, "cursor": null } }),
    );
    assert_eq!(exact["page"][0]["blocks"], exported["blocks"]);
    assert!(exact["page"][0]["markdown"].as_str().unwrap().contains("Exact cell"));
    assert_eq!((&exact["isDone"], &exact["continueCursor"]), (&json!(true), &json!("")));
}

// TS: hub/convex/knowledge.test.ts:685
#[test]
fn source_reimports_need_a_live_baseline_and_repeated_hashes_cannot_bless_human_edits() {
    let l = library("knowledge-baselines");
    let first = l.imported("source", json!({}));
    says(l.import("source", json!({ "sourceHash": "v2", "markdown": "Source change" })), "read its current revision");
    says(l.import("source", json!({ "sourceHash": "v2", "expectedRevision": 0 })), "Document changed");
    let human = l.write(json!({
        "docId": first["docId"], "markdown": "Human addition", "mode": "append", "expectedRevision": first["revision"],
    }));
    says(l.import("source", json!({})), "was edited");
    assert!(l.export(&l.w.owner, &first["docId"]).unwrap()["markdown"].as_str().unwrap().contains("Human addition"));
    says(
        l.import(
            "source",
            json!({ "sourceHash": "v2", "expectedRevision": first["revision"], "baseVersion": first["baseVersion"] }),
        ),
        "Document changed",
    );
    let changed = l.imported(
        "source",
        json!({ "sourceHash": "v2", "markdown": "Source change", "expectedRevision": human["revision"],
                "baseVersion": human["baseVersion"] }),
    );
    assert_eq!(changed["revision"], human["revision"].as_i64().unwrap() + 1);
    let exported = l.export(&l.w.owner, &first["docId"]).unwrap();
    let markdown = exported["markdown"].as_str().unwrap();
    assert!(markdown.contains("Source change") && !markdown.contains("Human addition"));
    assert_eq!(exported["doc"]["sourceRevision"], changed["revision"]);
    let repeated = l.imported("source", json!({ "sourceHash": "v2", "markdown": "Source change" }));
    assert_eq!(repeated["changed"], false);
}

// TS: hub/convex/knowledge.test.ts:718. Today's two imports race; here the second runs after the
// first has committed, which is what the race's loser sees once it retries.
#[test]
fn repeated_source_imports_create_one_page_and_only_one_replacement_consumes_a_baseline() {
    let l = library("knowledge-concurrent");
    let creates = [l.imported("concurrent", json!({})), l.imported("concurrent", json!({}))];
    assert_eq!(creates[0]["docId"], creates[1]["docId"]);
    assert_eq!((&creates[0]["changed"], &creates[1]["changed"]), (&json!(true), &json!(false)));
    let first = &creates[0];
    let guard = json!({ "expectedRevision": first["revision"], "baseVersion": first["baseVersion"] });
    let mut a = guard.clone();
    a["sourceHash"] = json!("v2-a");
    a["markdown"] = json!("First replacement");
    let mut b = guard;
    b["sourceHash"] = json!("v2-b");
    b["markdown"] = json!("Second replacement");
    let updates = [l.import("concurrent", a), l.import("concurrent", b)];
    assert_eq!(updates.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(l.export(&l.w.owner, &first["docId"]).unwrap()["revision"], 2);
    let history = l.revisions(&first["docId"]);
    assert_eq!(history.iter().map(|r| r["revision"].clone()).collect::<Vec<_>>(), [json!(2), json!(1)]);
}

// TS: hub/convex/knowledge.test.ts:760
#[test]
fn hidden_source_collisions_fail_without_exposing_the_page() {
    let l = library("knowledge-collisions");
    let hidden =
        l.import_as(&l.priya.0, "same-source", json!({ "folderId": l.folder, "title": "Sensitive identity" })).unwrap();
    let error = l.import_as(&l.sam.0, "same-source", json!({ "sourceHash": "v2", "expectedRevision": 1 })).unwrap_err();
    assert!(matches!(&error, AppError::App { code: "not_found", message } if message == "No such document"));
    let reply = error.to_result().to_string();
    assert!(!reply.contains(hidden["docId"].as_str().unwrap()) && !reply.contains("Sensitive identity"));
}

// TS: hub/convex/knowledge.ts:1146 importConflict: the conflict names the page and its revision.
#[test]
fn an_import_conflict_names_the_page_and_its_revision_for_the_reader() {
    let l = library("knowledge-conflict-data");
    let first = l.imported("named", json!({}));
    let error = l.import("named", json!({ "sourceHash": "v2" })).unwrap_err();
    let reply = error.to_result();
    assert_eq!(
        reply["errorData"],
        json!({ "code": "conflict", "message": "The source already exists; read its current revision before replacing it",
                "docId": first["docId"], "revision": 1 })
    );
    assert!(reply["errorMessage"].as_str().unwrap().starts_with(r#"{"code":"conflict","message":"#));
}

// TS: hub/convex/knowledge.test.ts:774
#[test]
fn a_link_limit_failure_rolls_back_page_creation_source_metadata_content_and_history() {
    let l = library("knowledge-import-links");
    let markdown = (0..501).map(|i| format!("[{i}](atlas://doc/target{i})")).collect::<Vec<_>>().join("\n");
    says(l.import("too-many-links", json!({ "markdown": markdown })), "at most 500");
    let rows = l.w.app.store.read(|r| r.first(Table::Docs, &[("sourceId", json!("too-many-links"))])).unwrap();
    assert!(rows.is_none());
    let revisions = l.w.app.store.read(|r| r.first(Table::DocRevisions, &[("workspaceId", json!(l.w.ws))])).unwrap();
    assert!(revisions.is_none());
}

// TS: hub/convex/knowledge.test.ts:787
#[test]
fn link_indexes_follow_accepted_edits_and_backlinks_show_only_readable_pages() {
    let l = library("knowledge-backlinks");
    let target = l.imported("target", json!({ "title": "Target" }));
    let linking = l.imported(
        "linking",
        json!({ "title": "Linking", "markdown": format!("[Target](atlas://doc/{})", target["docId"].as_str().unwrap()) }),
    );
    let private_link = l
        .import_as(
            &l.priya.0,
            "private-link",
            json!({ "folderId": l.folder, "title": "Private linker",
                    "markdown": format!("[Target](/w/example/docs/{})", target["docId"].as_str().unwrap()) }),
        )
        .unwrap();
    let seen = l.details(&l.sam.0, &target["docId"]);
    assert_eq!(ids(&seen["backlinks"]), [linking["docId"].clone()]);
    assert!(!ids(&seen["backlinks"]).contains(&private_link["docId"]));
    // Priya sees both, and the link from the linking page's side too.
    assert_eq!(ids(&l.details(&l.priya.0, &target["docId"])["backlinks"]).len(), 2);
    assert_eq!(ids(&l.details(&l.sam.0, &linking["docId"])["links"]), [target["docId"].clone()]);
    l.write(json!({ "docId": linking["docId"], "markdown": "Removed link", "expectedRevision": linking["revision"] }));
    assert_eq!(l.details(&l.sam.0, &target["docId"])["backlinks"], json!([]));
}

// TS: hub/convex/knowledge.test.ts:807
#[test]
fn review_transitions_need_a_human_editor_keep_history_and_accepted_edits_end_approval() {
    let l = library("knowledge-review");
    let doc = l.imported("review", json!({}));
    let id = &doc["docId"];
    says(l.metadata(json!({ "docId": id, "status": "approved" })), "Invalid review transition");
    l.metadata(json!({ "docId": id, "status": "in_review", "tags": [" clean ", "clean"] })).unwrap();
    // An agent's approval is refused: agent_revisions_and_metadata_wrappers_... below, with a real
    // agent key, as this test's checked-in agent has.
    l.metadata(json!({ "docId": id, "status": "approved", "expectedRevision": l.revision_of(id) })).unwrap();
    let approved = l.details(&l.w.owner, id);
    assert!(approved["doc"].get("reviewedBy").is_some());
    assert_eq!(approved["doc"]["tags"], json!(["clean"]));
    l.write(
        json!({ "docId": id, "markdown": "Edited approved content", "expectedRevision": approved["doc"]["revision"] }),
    );
    let draft = l.details(&l.w.owner, id);
    assert_eq!(draft["doc"]["status"], "draft");
    assert!(draft["doc"].get("reviewedBy").is_none() && draft["doc"].get("reviewedAt").is_none());
    says(
        l.metadata(json!({ "docId": id, "status": "in_review", "expectedRevision": doc["revision"] })),
        "Document changed",
    );
    l.metadata(json!({ "docId": id, "status": "in_review", "expectedRevision": draft["doc"]["revision"] })).unwrap();
    assert_eq!(l.revisions(id).len(), 5);
}

// TS: hub/convex/knowledge.test.ts:865
#[test]
fn successor_metadata_refuses_cycles_and_a_superseded_page_keeps_its_successor() {
    let l = library("knowledge-successors");
    let a = l.imported("a", json!({}))["docId"].clone();
    let b = l.imported("b", json!({}))["docId"].clone();
    l.metadata(json!({ "docId": a, "supersededBy": b })).unwrap();
    says(l.metadata(json!({ "docId": b, "supersededBy": a })), "cycle");
    l.metadata(json!({ "docId": a, "status": "in_review" })).unwrap();
    l.metadata(json!({ "docId": a, "status": "approved", "expectedRevision": l.revision_of(&a) })).unwrap();
    l.metadata(json!({ "docId": a, "status": "superseded" })).unwrap();
    says(l.metadata(json!({ "docId": a, "supersededBy": null })), "Choose a successor");
    l.metadata(json!({ "docId": a, "status": "draft", "supersededBy": null })).unwrap();
    assert_eq!(l.details(&l.w.owner, &a)["successor"], Value::Null);
}

// TS: hub/convex/knowledge.test.ts:887
#[test]
fn hierarchy_reads_use_the_child_index_and_move_refuses_cycles_depth_and_audience_changes() {
    let l = library("knowledge-hierarchy");
    let priya = &l.priya.0;
    let parent = l.import_as(priya, "parent", json!({ "folderId": l.folder })).unwrap()["docId"].clone();
    let child = l.import_as(priya, "child", json!({ "parentId": parent })).unwrap()["docId"].clone();
    for i in 0..130 {
        l.w.put(
            Table::Docs,
            json!({ "workspaceId": l.w.ws, "projectId": l.project, "title": format!("Other {i}"), "markdown": "",
                    "archived": false, "createdBy": l.w.me, "updatedBy": l.w.me, "updatedAt": now_ms() }),
        );
    }
    assert_eq!(ids(&l.details(priya, &parent)["children"]), std::slice::from_ref(&child));
    let moved = |who: &Identity, a: Value| l.w.call(who, "knowledge:move", a);
    says(moved(priya, json!({ "docId": parent, "parentId": child })), "inside itself");
    says(moved(priya, json!({ "docId": child, "parentId": null })), "different audiences");
    moved(&l.w.owner, json!({ "docId": child, "parentId": null })).unwrap();
    assert_eq!(l.details(&l.w.owner, &child)["parent"], Value::Null);
    moved(&l.w.owner, json!({ "docId": child, "parentId": parent })).unwrap();
    let mut deep: Option<String> = None;
    for i in 0..31 {
        let mut row = json!({ "workspaceId": l.w.ws, "projectId": l.project, "title": format!("Depth {i}"),
                              "markdown": "", "archived": false, "createdBy": l.w.me, "updatedBy": l.w.me,
                              "updatedAt": now_ms() });
        if let Some(p) = &deep {
            row["parentId"] = json!(p);
        }
        deep = Some(l.w.put(Table::Docs, row));
    }
    says(moved(&l.w.owner, json!({ "docId": parent, "parentId": deep })), "nesting limit");
    assert_eq!(l.details(&l.w.owner, &parent)["parent"], Value::Null);
}

#[test]
fn a_move_checks_its_destination_folder_and_files_a_top_page_there() {
    let l = library("knowledge-move-folder");
    let page = l.imported("page", json!({}))["docId"].clone();
    let other = l.w.ok(&l.w.owner, "folders:create", json!({ "projectId": l.project, "name": "Open" }));
    let moved = |a: Value| l.w.call(&l.w.owner, "knowledge:move", a);
    moved(json!({ "docId": page, "parentId": null, "folderId": other })).unwrap();
    let doc = l.details(&l.w.owner, &page)["doc"].clone();
    assert_eq!(doc["folderId"], other);
    // A child takes its parent's folder.
    let parent = l.imported("parent", json!({}))["docId"].clone();
    says(moved(json!({ "docId": page, "parentId": parent, "folderId": other })), "A child inherits its parent folder");
    moved(json!({ "docId": page, "parentId": parent })).unwrap();
    let doc = l.details(&l.w.owner, &page)["doc"].clone();
    assert_eq!((doc.get("folderId"), &doc["parentId"]), (None, &parent));
    let elsewhere = l.w.ok(&l.w.owner, "projects:create", json!({ "workspaceId": l.w.ws, "name": "Elsewhere" }));
    let foreign = l.w.ok(&l.w.owner, "folders:create", json!({ "projectId": elsewhere, "name": "There" }));
    says(moved(json!({ "docId": page, "parentId": null, "folderId": foreign })), "Invalid folder");
}

// TS: hub/convex/knowledge.test.ts:1098
#[test]
fn a_details_save_from_a_form_loaded_before_another_save_is_refused_and_changes_nothing() {
    let l = library("knowledge-details-version");
    let id = l.imported("details-version", json!({ "title": "Details" }))["docId"].clone();
    let first = l.metadata(json!({ "docId": id, "expectedMetadataVersion": 0, "tags": ["a"] })).unwrap();
    assert_eq!(first["metadataVersion"], 1);
    says(
        l.metadata(json!({ "docId": id, "expectedMetadataVersion": 0, "tags": ["stale"], "status": "in_review" })),
        "These details changed",
    );
    let doc = l.w.ok(&l.w.owner, "docs:get", json!({ "docId": id }))["doc"].clone();
    assert_eq!((&doc["tags"], &doc["status"], &doc["metadataVersion"]), (&json!(["a"]), &json!("draft"), &json!(1)));
}

// TS: hub/convex/knowledge.test.ts:1243
#[test]
fn an_identical_reimport_replaces_an_edited_page_once_it_carries_the_current_revision_and_baseline() {
    let l = library("knowledge-same-file");
    let first = l.imported("same-file", json!({}));
    let human = l.write(json!({
        "docId": first["docId"], "markdown": "Human addition", "mode": "append", "expectedRevision": first["revision"],
    }));
    says(l.import("same-file", json!({})), "was edited");
    let replaced =
        l.imported("same-file", json!({ "expectedRevision": human["revision"], "baseVersion": human["baseVersion"] }));
    assert_eq!(replaced["changed"], true);
    assert!(replaced["revision"].as_i64() > human["revision"].as_i64());
    let markdown = l.export(&l.w.owner, &first["docId"]).unwrap()["markdown"].as_str().unwrap().to_owned();
    assert!(markdown.contains("Initial content") && !markdown.contains("Human addition"));
    assert_eq!(l.imported("same-file", json!({}))["changed"], false);
}

#[test]
fn import_arguments_are_checked_before_anything_is_written() {
    let l = library("knowledge-import-args");
    says(l.import(" ", json!({})), "Invalid import source");
    says(l.import("x", json!({ "blocks": [] })), "Provide exactly one of markdown or blocks");
    says(l.import("x", json!({ "title": "  " })), "Use a nonempty title of at most 200 characters");
    says(l.import("x", json!({ "sourceUrl": "u".repeat(4001) })), "Source URL is too long");
    says(l.import("x", json!({ "expectedRevision": 1.5 })), "Invalid document version");
    says(l.import("x", json!({ "tags": [""] })), "Use at most 50 nonempty tags");
    says(l.import("x", json!({ "expectedRevision": 1 })), "The source no longer exists");
    assert!(l.w.app.store.read(|r| r.first(Table::Docs, &[("sourceId", json!("x"))])).unwrap().is_none());
}

#[test]
fn revisions_page_newest_first_with_a_cursor_and_refuse_bad_pages() {
    let l = library("knowledge-revision-pages");
    let doc = l.imported("paged", json!({}));
    let id = doc["docId"].clone();
    assert_eq!(doc["revision"], 1);
    for tag in ["a", "b"] {
        l.metadata(json!({ "docId": id, "status": "in_review", "tags": [tag] })).unwrap();
        l.metadata(json!({ "docId": id, "status": "draft" })).unwrap();
    }
    let revision = l.revision_of(&id);
    assert_eq!(revision, 5);
    let page = |cursor: Value| {
        l.w.ok(
            &l.w.owner,
            "knowledge:revisions",
            json!({ "docId": id, "paginationOpts": { "numItems": 2, "cursor": cursor } }),
        )
    };
    let first = page(Value::Null);
    assert_eq!(
        first["page"].as_array().unwrap().iter().map(|r| r["revision"].clone()).collect::<Vec<_>>(),
        [revision.clone(), json!(4)]
    );
    assert_eq!(first["isDone"], false);
    // TS: hub/server/engine/floatDigits.test.ts:277 an end cursor ignores keys beyond the index.
    let mut end_keys: Vec<Value> = serde_json::from_str(first["continueCursor"].as_str().unwrap()).unwrap();
    end_keys.push(json!(json!("unused\0").to_string()));
    let end = json!(end_keys).to_string();
    let bounded = l.w.ok(
        &l.w.owner,
        "knowledge:revisions",
        json!({ "docId": id, "paginationOpts": { "numItems": 1, "cursor": null, "endCursor": end } }),
    );
    assert_eq!(bounded["page"], first["page"]);
    let second = page(first["continueCursor"].clone());
    let third = page(second["continueCursor"].clone());
    assert_eq!(second["page"].as_array().unwrap().len(), 2);
    assert_eq!(third["page"].as_array().unwrap().iter().map(|r| r["revision"].clone()).collect::<Vec<_>>(), [json!(1)]);
    assert_eq!((&third["isDone"], &third["continueCursor"]), (&json!(true), &json!("_end_cursor")));
    assert_eq!(first["page"][0]["reason"], "Status: in_review → draft");
    let bad = |a: Value| l.w.call(&l.w.owner, "knowledge:revisions", a);
    says(bad(json!({ "docId": id, "paginationOpts": { "numItems": 101, "cursor": null } })), "Page size");
    says(
        bad(json!({ "docId": id, "revision": 0, "paginationOpts": { "numItems": 1, "cursor": null } })),
        "Invalid revision",
    );
    says(
        bad(json!({ "docId": id, "revision": 99, "paginationOpts": { "numItems": 1, "cursor": null } })),
        "No such revision",
    );
    let outsider = l.w.call(&l.sam.0, "knowledge:revisions", json!({ "docId": l.import_as(&l.priya.0, "hidden", json!({ "folderId": l.folder })).unwrap()["docId"], "paginationOpts": { "numItems": 1, "cursor": null } }));
    says(outsider, "No such document");
}

/// The list read 64 whole copies of the page at a time, however few of them it showed.
#[test]
fn a_page_of_revisions_reads_about_as_many_as_it_shows() {
    const SIZE: usize = 40_000;
    let l = library("knowledge-revision-reads");
    let doc = l.imported("long-lived", json!({}))["docId"].clone();
    let text = "x".repeat(SIZE);
    let mut added = Vec::new();
    for n in 2..=100 {
        added.push(l.w.put(
            Table::DocRevisions,
            json!({ "workspaceId": l.w.ws, "docId": doc, "revision": n, "createdBy": l.w.me, "createdAt": n, "kind": "edit", "markdown": text }),
        ));
    }
    let list = |opts: Value| {
        let args = json!({ "docId": doc, "paginationOpts": opts });
        krnl_store::test_support::decoded(|| l.w.ok(&l.w.owner, "knowledge:revisions", args))
    };
    let numbers = |page: &Value| {
        page["page"].as_array().unwrap().iter().map(|r| r["revision"].as_i64().unwrap()).collect::<Vec<_>>()
    };
    for shown in [12, 20] {
        let (first, read) = list(json!({ "numItems": shown, "cursor": null }));
        assert_eq!(numbers(&first), (0..shown).map(|n| 100 - n).collect::<Vec<_>>());
        assert_eq!(first["isDone"], false);
        // One more is read, to say whether there are more.
        let whole = read / SIZE;
        assert!(whole <= shown as usize + 1, "showed {shown} revisions and read {whole}");
    }

    // Rows the viewer may not see take up the first read, so the list has to go back for more.
    for id in &added[79..] {
        l.w.patch(Table::DocRevisions, id, json!({ "workspaceId": krnl_core::new_id(Table::Workspaces) }));
    }
    let mut cursor = Value::Null;
    let mut listed = Vec::new();
    loop {
        let (page, _) = list(json!({ "numItems": 12, "cursor": cursor }));
        listed.extend(numbers(&page));
        if page["isDone"] == true {
            break;
        }
        assert_eq!(numbers(&page).len(), 12);
        let (bounded, _) = list(json!({ "numItems": 1, "cursor": cursor, "endCursor": page["continueCursor"] }));
        assert_eq!(bounded["page"], page["page"], "reading up to the end cursor gives the same page");
        cursor = page["continueCursor"].clone();
    }
    assert_eq!(listed, (1..=80).rev().collect::<Vec<_>>());
}

#[test]
fn revisions_end_cursor_refuses_a_nul_after_document_access() {
    let l = library("revision-end-cursor-nul");
    let page = l.import_as(&l.priya.0, "hidden", json!({ "folderId": l.folder })).unwrap();
    let end = json!([json!("doc\0").to_string(), "1", "0", "\"row\""]).to_string();
    let args = json!({ "docId": page["docId"], "paginationOpts": { "numItems": 1, "cursor": null, "endCursor": end } });
    says(l.w.call(&l.sam.0, "knowledge:revisions", args.clone()), "No such document");
    let err = l.w.call(&l.priya.0, "knowledge:revisions", args).unwrap_err();
    assert!(matches!(err, AppError::Internal(cause) if cause.to_string() == "U+0000 in a JSON value"));
}

// ------------------------------------------------------------------ the agent API's actions

/// An agent with a workspace key that edits everything, checked in, and its member row.
struct Writer {
    w: Agents,
    project: String,
    me: krnl_store::Doc,
}

fn writer(name: &str) -> Writer {
    let w = Agents::new(name);
    let s = w.studio("Knowledge");
    let project = w.project(&s, "Research");
    let (_, key) = w.key(&s, "Wrapper test");
    w.ok(&key, "reader", "checkin", json!({}));
    let me = w.first(Table::Members, &[("workspaceId", json!(s.ws)), ("name", json!("reader"))]).unwrap();
    Writer { w, project, me }
}

type Read =
    fn(&Ctx, &krnl_store::Read, &krnl_store::Doc, &Args) -> krnl_core::AppResult<krnl_core::access::Visible<Value>>;
type Write = fn(
    &Ctx,
    &krnl_store::Write,
    &krnl_store::Doc,
    &Args,
    &Verified,
) -> krnl_core::AppResult<krnl_core::access::Visible<Value>>;

impl Writer {
    fn nobody() -> Identity {
        Identity { token_identifier: String::new(), name: String::new(), email: String::new() }
    }

    fn read(&self, tool: Read, args: Value) -> Result<Value, String> {
        let nobody = Writer::nobody();
        let ctx = Ctx::new(&self.w.app, &nobody);
        let args = args.as_object().unwrap().clone();
        self.w
            .app
            .store
            .read(|r| Ok(tool(&ctx, r, &self.me, &args).map(|v| v.into_inner())))
            .unwrap()
            .map_err(|e| e.to_string())
    }

    fn write(&self, tool: Write, args: Value) -> Result<Value, String> {
        let nobody = Writer::nobody();
        let ctx = Ctx::new(&self.w.app, &nobody);
        let args = args.as_object().unwrap().clone();
        let verified = Verified { run: None, session: None };
        self.w
            .app
            .store
            .write(|w| tool(&ctx, w, &self.me, &args, &verified).map(|v| v.into_inner()).map_err(anyhow::Error::from))
            .map_err(|e| e.to_string())
    }

    fn import(&self, source_id: &str, title: &str) -> String {
        let got = self.w.ui(
            "knowledge:importDocument",
            json!({ "workspaceId": self.me["workspaceId"], "projectId": self.project, "title": title,
                    "markdown": "A cobalt manual", "sourceId": source_id, "sourceHash": "v1" }),
        );
        got["docId"].as_str().unwrap().to_owned()
    }
}

// TS: hub/convex/knowledgeReview.test.ts:34 (agent tag edits check the metadata version).
#[test]
fn an_agent_cannot_replace_tags_using_a_stale_metadata_version() {
    let a = writer("knowledge-agent-metadata-version");
    let doc = a.import("agent-page", "Agent manual");
    let get = || a.read(agent::doc_details, json!({ "id": doc })).unwrap();
    let version = get()["doc"]["metadataVersion"].as_u64().unwrap_or(0);
    let set = |tag| {
        a.write(
            agent::doc_metadata,
            json!({
                "id": doc, "tags": [tag], "expectedMetadataVersion": version,
            }),
        )
    };
    set("first").unwrap();
    assert_eq!(
        set("stale").unwrap_err(),
        "These details changed since you opened them; review the current details before saving",
    );
    assert_eq!(
        a.write(agent::doc_metadata, json!({ "id": doc, "tags": ["versionless"] })).unwrap_err(),
        "expectedMetadataVersion is required when replacing tags",
    );
    let details = get();
    assert_eq!(details["doc"]["tags"], json!(["first"]));
    assert_eq!(details["doc"]["metadataVersion"], version + 1);
}

// TS: hub/convex/knowledge.test.ts:349, its doc_revisions and doc_metadata parts. The search,
// fetch and docs_page parts are in search_tests.rs.
#[test]
fn agent_revisions_and_metadata_wrappers_alias_their_cursor_and_validate_untyped_input() {
    let a = writer("knowledge-agent-writes");
    let doc = a.import("agent-page", "Agent manual");
    let revisions = a.read(agent::doc_revisions, json!({ "id": doc })).unwrap();
    assert_eq!(revisions["revisions"].as_array().unwrap().len(), 1);
    assert_eq!((&revisions["isDone"], &revisions["nextCursor"]), (&json!(true), &Value::Null));
    let one = a.read(agent::doc_revisions, json!({ "id": doc, "revision": 1 })).unwrap();
    assert_eq!(one["revisions"][0]["markdown"], "A cobalt manual\n");
    assert!(a
        .read(agent::doc_revisions, json!({ "id": doc, "revision": "1" }))
        .unwrap_err()
        .contains("Invalid revision"));
    let refused = a.write(agent::doc_metadata, json!({ "id": doc, "tags": ["good", 42] })).unwrap_err();
    assert!(refused.contains("tags must be an array"), "{refused}");
    for (args, text) in [
        (json!({ "id": doc, "expectedRevision": -1 }), "Invalid expectedRevision"),
        (json!({ "id": doc, "reviewDueAt": "soon" }), "Invalid reviewDueAt"),
        (json!({ "id": doc, "sourceUrl": 7 }), "Invalid sourceUrl"),
        (json!({ "id": doc, "status": "published" }), "Invalid status"),
    ] {
        assert!(a.write(agent::doc_metadata, args).unwrap_err().contains(text), "{text}");
    }
    let saved = a
        .write(
            agent::doc_metadata,
            json!({ "id": doc, "tags": ["agent"], "status": "in_review", "expectedMetadataVersion": 0 }),
        )
        .unwrap();
    assert_eq!(saved, json!({ "ok": true, "docId": doc }));
    // An agent cannot approve, even of the revision it read (TS: knowledge.test.ts:828). Moving to
    // review recorded revision 2.
    let approve = a.write(agent::doc_metadata, json!({ "id": doc, "status": "approved", "expectedRevision": 2 }));
    assert!(approve.unwrap_err().contains("A person must approve a document"));
    let details = a.read(agent::doc_details, json!({ "id": doc })).unwrap();
    assert_eq!((&details["doc"]["tags"], &details["doc"]["status"]), (&json!(["agent"]), &json!("in_review")));
    assert!(details["doc"].get("markdown").is_none() && details["doc"].get("blocks").is_none());
    // A successor by title, in the project the call names.
    let next = a.import("agent-next", "Agent manual two");
    a.write(agent::doc_metadata, json!({ "id": doc, "supersededBy": "Agent manual two", "project": a.project }))
        .unwrap();
    assert_eq!(a.read(agent::doc_details, json!({ "id": doc })).unwrap()["successor"]["_id"], next);
}

#[test]
fn agent_moves_need_a_parent_or_null_and_answer_where_the_page_went() {
    let a = writer("knowledge-agent-moves");
    let parent = a.import("agent-parent", "Parent page");
    let child = a.import("agent-child", "Child page");
    let refused = a.write(agent::doc_move, json!({ "id": child })).unwrap_err();
    assert!(refused.contains("parentId is required; use null for a top page"));
    let moved = a.write(agent::doc_move, json!({ "id": child, "parentId": "Parent page" })).unwrap();
    assert_eq!(moved, json!({ "ok": true, "docId": child, "parentId": parent }));
    let details = a.read(agent::doc_details, json!({ "id": parent })).unwrap();
    assert_eq!(ids(&details["children"]), [json!(child)]);
    let top = a.write(agent::doc_move, json!({ "id": child, "parentId": null })).unwrap();
    assert_eq!(top, json!({ "ok": true, "docId": child, "parentId": null }));
}

// TS: hub/convex/knowledge.test.ts:1275
#[test]
fn person_document_reads_and_export_keep_content_and_hide_an_inaccessible_successor() {
    let l = library("hidden-successor-reads");
    let doc = l.imported("visible-predecessor", json!({ "markdown": "A visible plan" }))["docId"].clone();
    let successor = l.imported("private-successor", json!({ "folderId": l.folder }))["docId"].clone();
    l.metadata(json!({ "docId": doc, "supersededBy": successor })).unwrap();
    let get = l.w.ok(&l.sam.0, "docs:get", json!({ "docId": doc }));
    let details = l.details(&l.sam.0, &doc);
    let page = l.w.ok(
        &l.sam.0,
        "knowledge:page",
        json!({
            "workspaceId": l.w.ws, "projectId": l.project, "paginationOpts": { "numItems": 10, "cursor": null }
        }),
    );
    let archive = l.export(&l.sam.0, &doc).unwrap();
    let listed = page["page"].as_array().unwrap().iter().find(|row| row["_id"] == doc).unwrap();
    assert_eq!(l.details(&l.w.owner, &doc)["doc"]["supersededBy"], successor);
    let written = l.w.ok(&l.sam.0, "docs:revisions", json!({ "docId": doc }));
    assert!(written[0]["blocks"].is_array());
    assert_eq!(details["successor"], Value::Null);
    assert!(archive["markdown"].as_str().unwrap().contains("A visible plan"));
    for row in [&get["doc"], &details["doc"], listed, &archive["doc"]] {
        assert!(row.get("supersededBy").is_none());
    }
}

// TS: hub/convex/knowledge.test.ts:1304
#[test]
fn superseding_an_approved_page_treats_its_hidden_saved_successor_as_absent() {
    let l = library("hidden-saved-successor");
    let doc = l.imported("approved-predecessor", json!({}))["docId"].clone();
    let successor = l.imported("inaccessible-successor", json!({ "folderId": l.folder }))["docId"].clone();
    l.metadata(json!({ "docId": doc, "supersededBy": successor, "status": "in_review" })).unwrap();
    l.metadata(json!({ "docId": doc, "status": "approved", "expectedRevision": l.revision_of(&doc) })).unwrap();
    says(
        l.w.call(&l.sam.0, "knowledge:updateMetadata", json!({ "docId": doc, "status": "superseded" })),
        "Choose a successor document",
    );
    assert_eq!(l.details(&l.w.owner, &doc)["doc"]["supersededBy"], successor);
}

#[test]
fn the_import_limit_counts_the_final_markdown_newline() {
    let l = library("markdown-newline");
    let text = "a".repeat(900_000);
    assert_eq!(l.imported("limit", json!({"markdown":format!("{}\n", &text[1..])}))["changed"], true);
    says(l.import("over", json!({"markdown":format!("{text}\n")})), "900,000");
}
