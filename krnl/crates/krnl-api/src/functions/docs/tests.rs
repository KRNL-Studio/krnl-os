//! Docs API regressions, ported from documentEditing.test.ts where the required APIs are in scope.
//!
//! documentEditing.test.ts: 9 of 19 tests ported here, and 4 in prosemirror/tests.rs (human
//! steps, snapshot uploads, steps past the retention window, one person's typing session). Skipped:
//! - the final commit rechecks device revocation and rolls back content and revisions: agent keys.
//! - human edit permission is checked again in the final commit: direct internal commit and access
//!   administration. An additional test below checks the transaction functions with raw fixtures.
//! - archived documents remain readable and exportable while edits stay closed: knowledge.exportPage.
//!   An additional test below checks the docs-only archive behaviour.
//! - device document reads do not touch activity state: agent keys.
//! - block validation accepts zero-prototype objects and rejects inherited schema names: JavaScript
//!   object prototypes and the pure document library, outside the docs API.
//! - edits and historical restores reset superseded pages to draft without stale review authority:
//!   knowledge.updateMetadata. An additional test below checks seeded review metadata.
//!
//! documentRevisions.test.ts: 0 of 6 whole tests ported here, and 1 in prosemirror/tests.rs (a
//! human editor and the human write API share a session). Its world requires agent keys and transport:
//! - legacy Markdown-only snapshots remain listed and restorable through human and agent APIs:
//!   agent APIs and knowledge.revisions.
//! - 51 growing agent appends keep storage bounded while every accepted guard advances: agent APIs.
//! - session starts stay fixed, reasons do not fragment history, and documents are independent:
//!   agent creation and reads. Additional human-only session coverage is below.
//! - two agents reject each other's stale tokens, keep author boundaries, and merge unguarded appends:
//!   agent keys. Additional human concurrency coverage is below.
//! - restores, status transitions and the edit after each have separate retained checkpoints:
//!   agent APIs and knowledge.updateMetadata.

use std::cell::Cell;
use std::rc::Rc;

use krnl_docs::document::{blocks_node, document_blocks};
use krnl_docs::revisions::{RevisionKind, EDIT_SESSION_MS, RECENT_HISTORY_MS};

use super::*;
use crate::functions::doc_content;
use crate::functions::docs_node::{self, BEFORE_COMMIT};
use crate::functions::prosemirror::{self, Commit, Edit, RecordOptions};
use crate::functions::world::{person, World};
use crate::rpc::Identity;

fn due(w: &World) {
    for job in crate::scheduler::run_due(&w.app, now_ms() + 1.0).unwrap().actions {
        job.join().unwrap();
    }
}

fn create_page(w: &World, title: &str) -> String {
    let id = w.ok(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "title": title }));
    due(w);
    id.as_str().unwrap().to_owned()
}

fn read(w: &World, id: &str) -> Value {
    docs_node::read_document(&ActionCtx::new(&w.app, Some(&w.owner)), json!({ "docId": id })).unwrap()
}

fn history(w: &World, id: &str) -> Vec<Value> {
    w.ok(&w.owner, "docs:revisions", json!({ "docId": id })).as_array().unwrap().clone()
}

fn close_session(w: &World, id: &str) {
    let latest = history(w, id).remove(0);
    w.patch(
        Table::DocRevisions,
        latest["_id"].as_str().unwrap(),
        json!({ "createdAt": js_number(now_ms() - EDIT_SESSION_MS - 1.0) }),
    );
}

fn world(name: &str) -> (World, String) {
    let w = World::new(name);
    let id = create_page(&w, "Editing regression");
    let first = read(&w, &id);
    w.ok(
        &w.owner,
        "docs:write",
        json!({ "docId": id, "markdown": "Starting text", "expectedRevision": first["revision"] }),
    );
    close_session(&w, &id);
    (w, id)
}

fn assert_error(result: AppResult<Value>, code: &str, message: &str) {
    match result.unwrap_err() {
        AppError::App { code: actual, message: text } => assert_eq!((actual, text.as_str()), (code, message)),
        other => panic!("expected {code}: {message}, got {other}"),
    }
}

#[test]
fn a_created_and_seeded_page_reads_back_with_its_first_revision() {
    let w = World::new("docs-seed");
    let id = w.ok(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "title": "  Seeded  " }));
    let before = w.ok(&w.owner, "docs:get", json!({ "docId": id }));
    assert_eq!(before["doc"]["title"], "Seeded");
    assert!(before["doc"].get("revision").is_none());
    assert_error(
        docs_node::read_document(&ActionCtx::new(&w.app, Some(&w.owner)), json!({ "docId": id })),
        "conflict",
        "Document is being initialized; try again",
    );
    due(&w);
    let got = w.ok(&w.owner, "docs:get", json!({ "docId": id }));
    assert_eq!(got["doc"]["revision"], 1);
    let stored = w.stored(Table::Docs, id.as_str().unwrap());
    assert_eq!(stored["markdown"], "\n");
    assert_eq!(stored["blocks"].as_array().unwrap().len(), 1);
    assert_eq!(got["canEdit"], true);
    assert_eq!(got["canComment"], true);
    let first = w.ok(&w.owner, "docs:revision", json!({ "docId": id, "revision": 1 }));
    assert_eq!(first["revision"], 1);
    assert_eq!(first["kind"], "created");
    assert_eq!(first["blocks"], stored["blocks"]);
    assert!(first.get("reason").is_some());
    let live = read(&w, id.as_str().unwrap());
    assert_eq!(live["baseVersion"], 1);
    assert!(live.get("content").is_none());
    assert_eq!(live["blocks"], live["doc"]["blocks"]);
    assert_eq!(live["markdown"], live["doc"]["markdown"]);
}

/// A page's text is as long as the page, and the editor asks for it by itself. A gallery asks for the facts of every card.
#[test]
fn a_page_is_sent_without_its_text_and_with_the_address_of_its_first_picture() {
    let w = World::new("docs-facts");
    let id = create_page(&w, "Long page");
    let line = "The launch plan says who does what, and by when.";
    let markdown = vec![line; 10_000 / (line.len() + 2)].join("\n\n");
    let picture = |url: &str| json!({ "type": "image", "props": { "url": url } });
    let get = || w.ok(&w.owner, "docs:get", json!({ "docId": id }))["doc"].clone();

    w.ok(
        &w.owner,
        "docs:write",
        json!({ "docId": id, "mode": "append", "markdown": format!("{markdown}\n\n![Map](atlas://file/f1)") }),
    );
    w.patch(Table::Docs, &id, json!({ "searchTail": line }));
    let got = get();
    for text in ["blocks", "markdown", "searchTail"] {
        assert!(got.get(text).is_none(), "{text} was sent");
    }
    assert_eq!(got["cover"], "atlas://file/f1");
    assert_eq!((&got["title"], &got["revision"]), (&json!("Long page"), &read(&w, &id)["revision"]));
    let size = got.to_string().len();
    assert!(size < 1_000, "{size} bytes for a page of 10 KB");

    // In the order it is read. A picture whose file has yet to be chosen has no address.
    let mut above = picture("atlas://file/above");
    above["children"] = json!([picture("atlas://file/below")]);
    for (blocks, cover) in [
        (
            json!([picture(""), { "type": "bulletListItem", "children": [{ "type": "paragraph", "children": [picture("atlas://file/in")] }] }, picture("atlas://file/after")]),
            json!("atlas://file/in"),
        ),
        (json!([above]), json!("atlas://file/above")),
        (json!([{ "type": "video", "props": { "url": "atlas://file/film" } }, { "type": "image" }]), Value::Null),
    ] {
        w.patch(Table::Docs, &id, json!({ "blocks": blocks }));
        assert_eq!(get().get("cover"), Some(&cover).filter(|c| !c.is_null()), "{blocks}");
    }
}

// TS: hub/convex/documentEditing.test.ts:87
#[test]
fn replacement_and_restore_require_a_guard_while_append_merges_the_live_page() {
    let (w, id) = world("docs-guards");
    let initial = read(&w, &id);
    for a in [
        json!({ "docId": id, "markdown": "Unguarded replacement" }),
        json!({ "docId": id, "revision": initial["revision"] }),
    ] {
        let path = if a.get("revision").is_some() { "docs:restore" } else { "docs:write" };
        assert_error(w.call(&w.owner, path, a), "bad_request", "Replacement requires expectedRevision or baseVersion");
    }
    let appended = w.ok(&w.owner, "docs:write", json!({ "docId": id, "markdown": "Appended text", "mode": "append" }));
    assert_eq!(appended["markdown"], "Starting text\n\nAppended text\n");
    let restored = w.ok(
        &w.owner,
        "docs:restore",
        json!({ "docId": id, "revision": initial["revision"], "expectedRevision": appended["revision"] }),
    );
    assert_eq!(restored["markdown"], initial["markdown"]);
    assert_eq!(restored["blocks"], initial["blocks"]);
    assert_eq!(restored["revision"].as_i64().unwrap(), appended["revision"].as_i64().unwrap() + 1);
}

#[test]
fn stale_revisions_and_base_versions_have_the_exact_conflict() {
    let (w, id) = world("docs-stale");
    let before = read(&w, &id);
    let changed = w.ok(&w.owner, "docs:write", json!({ "docId": id, "markdown": "New", "mode": "append" }));
    for guard in ["expectedRevision", "baseVersion"] {
        let mut a = json!({ "docId": id, "markdown": "Stale" });
        a[guard] = before[if guard == "expectedRevision" { "revision" } else { "baseVersion" }].clone();
        assert_error(w.call(&w.owner, "docs:write", a), "conflict", "Document changed; read it again before editing");
    }
    assert_eq!(read(&w, &id)["revision"], changed["revision"]);
    for n in [-1.0, 0.5, 9_007_199_254_740_992.0] {
        assert_error(
            w.call(&w.owner, "docs:write", json!({ "docId": id, "markdown": "Invalid", "expectedRevision": n })),
            "bad_request",
            "Invalid document revision or version",
        );
    }
}

// TS: hub/convex/documentEditing.test.ts:137
#[test]
fn rich_blocks_keep_stable_ids_and_exact_media_table_and_toggle_kinds() {
    let (w, id) = world("docs-rich");
    let before = read(&w, &id);
    let text = |s: &str| json!([{ "type": "text", "text": s, "styles": {} }]);
    let mut blocks = vec![
        json!({ "id": "toggle", "type": "toggleListItem", "content": text("Details"), "children": [{ "id": "child", "type": "paragraph", "content": text("Nested content") }] }),
        json!({ "id": "table", "type": "table", "content": { "type": "tableContent", "headerRows": 1, "rows": [{ "cells": [text("Header"), text("Value")] }, { "cells": [text("Item"), text("Two")] }] } }),
    ];
    for kind in ["file", "audio", "video", "image"] {
        blocks.push(json!({ "id": kind, "type": kind, "props": { "url": format!("https://example.com/{kind}"), "name": kind, "caption": "Caption" } }));
    }
    let normalised = json!(document_blocks(&blocks_node(&json!(blocks)).unwrap()).unwrap());
    let written =
        w.ok(&w.owner, "docs:write", json!({ "docId": id, "blocks": blocks, "expectedRevision": before["revision"] }));
    assert_eq!(written["blocks"], normalised);
    assert_eq!(read(&w, &id)["blocks"], normalised);
    close_session(&w, &id);
    let mut markdown_copy = w.ok(
        &w.owner,
        "docs:write",
        json!({ "docId": id, "markdown": written["markdown"], "expectedRevision": written["revision"] }),
    );
    assert!(written["markdown"].as_str().unwrap().contains("| Header | Value |"));
    for block in markdown_copy["blocks"].as_array_mut().unwrap() {
        if block["type"] == "table" {
            block["id"] = json!("table");
        }
    }
    assert_eq!(markdown_copy["blocks"], normalised);
    let changed = w.ok(
        &w.owner,
        "docs:write",
        json!({ "docId": id, "markdown": "Replacement", "expectedRevision": markdown_copy["revision"] }),
    );
    let restored = w.ok(
        &w.owner,
        "docs:restore",
        json!({ "docId": id, "revision": written["revision"], "expectedRevision": changed["revision"] }),
    );
    assert_eq!(restored["blocks"], normalised);
}

// TS: hub/convex/documentEditing.test.ts:196
#[test]
fn a_delayed_seed_cannot_overwrite_imported_rich_content() {
    let (w, id) = world("docs-delayed-seed");
    let before = read(&w, &id);
    let written = w.ok(&w.owner, "docs:write", json!({ "docId": id, "blocks": [{ "id": "import-file", "type": "file", "props": { "url": "https://example.com/reference.pdf", "name": "reference.pdf" } }], "expectedRevision": before["revision"] }));
    docs_node::seed(&ActionCtx::new(&w.app, None), json!({ "docId": id, "markdown": "Delayed empty seed" })).unwrap();
    let after = read(&w, &id);
    for key in ["revision", "baseVersion", "blocks"] {
        assert_eq!(after[key], written[key]);
    }
}

// TS: hub/convex/documentEditing.test.ts:233
#[test]
fn unsupported_rich_fields_and_duplicate_ids_do_not_change_a_page() {
    let (w, id) = world("docs-invalid-blocks");
    let before = read(&w, &id);
    for (blocks, message) in [
        (json!([{ "type": "paragraph", "props": { "silentlyDropped": true } }]), "Invalid paragraph property"),
        (json!([{ "id": "duplicate", "type": "paragraph" }, { "id": "duplicate", "type": "paragraph" }]), "unique"),
        (
            json!([{ "type": "table", "content": { "type": "tableContent", "rows": [{ "cells": [{ "type": "tableCell", "props": { "silentlyDropped": true }, "content": [] }] }] } }]),
            "Unknown document content field",
        ),
    ] {
        assert!(w
            .refused(
                &w.owner,
                "docs:write",
                json!({ "docId": id, "blocks": blocks, "expectedRevision": before["revision"] })
            )
            .contains(message));
    }
    assert_eq!(read(&w, &id)["revision"], before["revision"]);
}

// TS: hub/convex/documentEditing.test.ts:297
#[test]
fn creation_validates_full_ancestry_and_allows_exactly_32_levels() {
    let (w, id) = world("docs-ancestry");
    let chain = w
        .app
        .store
        .write(|wr| {
            let me = wr.get(Table::Members, &w.me)?.unwrap();
            let ctx = Ctx::new(&w.app, &w.owner);
            let mut parent = id.clone();
            for depth in 2..=32 {
                parent = create_doc(
                    &ctx,
                    wr,
                    &me,
                    CreateDocArgs {
                        title: Some(format!("Level {depth}")),
                        parent_id: Some(parent),
                        ..Default::default()
                    },
                    false,
                )?;
            }
            Ok(parent)
        })
        .unwrap();
    assert!(w
        .refused(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "parentId": chain, "title": "Level 33" }))
        .contains("nesting limit"));
    w.patch(Table::Docs, &id, json!({ "archived": true }));
    assert!(w.refused(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "parentId": id })).contains("archived"));
    assert!(w.refused(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "parentId": chain })).contains("ancestor"));
    w.patch(Table::Docs, &id, json!({ "archived": false, "parentId": chain }));
    assert!(w.refused(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "parentId": id })).contains("cycle"));
}

// TS: hub/convex/documentEditing.test.ts:325
#[test]
fn a_title_edit_keeps_approval_but_ends_the_imported_source_baseline() {
    let (w, id) = world("docs-title");
    let revision = read(&w, &id)["revision"].clone();
    w.patch(Table::Docs, &id, json!({ "status": "approved", "reviewedAt": js_number(now_ms()), "reviewedBy": w.me, "sourceId": "source", "sourceHash": "hash", "sourceRevision": revision, "sourceBaseVersion": 2 }));
    w.ok(&w.owner, "docs:update", json!({ "docId": id, "title": "Renamed by a human" }));
    let result = w.ok(&w.owner, "docs:get", json!({ "docId": id }));
    assert_eq!(result["doc"]["title"], "Renamed by a human");
    assert_eq!(result["doc"]["status"], "approved");
    assert!(result["doc"].get("reviewedAt").is_some());
    assert!(result["doc"].get("reviewedBy").is_some());
    assert!(result["doc"].get("sourceRevision").is_none());
    assert!(result["doc"].get("sourceBaseVersion").is_none());
    assert_eq!(result["doc"]["revision"], revision);
}

// TS: hub/convex/documentEditing.test.ts:360
#[test]
fn concurrent_appends_merge_and_guarded_replacements_accept_one_writer() {
    let (w, id) = world("docs-concurrent");
    let before = read(&w, &id);
    std::thread::scope(|s| {
        let (w, id) = (&w, &id);
        let jobs: Vec<_> = ["One", "Two"]
            .into_iter()
            .map(|markdown| {
                s.spawn(move || {
                    w.ok(&w.owner, "docs:write", json!({ "docId": id, "markdown": markdown, "mode": "append" }))
                })
            })
            .collect();
        for job in jobs {
            job.join().unwrap();
        }
    });
    let appended = read(&w, &id);
    assert_eq!(appended["revision"].as_i64().unwrap(), before["revision"].as_i64().unwrap() + 2);
    let markdown = appended["markdown"].as_str().unwrap();
    assert!(markdown.contains("Starting text"));
    assert_eq!(markdown.matches("One").count(), 1);
    assert_eq!(markdown.matches("Two").count(), 1);
    let results = std::thread::scope(|s| {
        let (w, id, revision) = (&w, &id, &appended["revision"]);
        let jobs: Vec<_> = ["First winner", "Second winner"]
            .into_iter()
            .map(|markdown| {
                s.spawn(move || {
                    w.call(
                        &w.owner,
                        "docs:write",
                        json!({ "docId": id, "markdown": markdown, "expectedRevision": revision }),
                    )
                })
            })
            .collect();
        jobs.into_iter().map(|j| j.join().unwrap()).collect::<Vec<_>>()
    });
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(results.iter().filter(|r| r.is_err()).count(), 1);
    assert_eq!(read(&w, &id)["revision"].as_i64().unwrap(), appended["revision"].as_i64().unwrap() + 1);
}

// TS: hub/convex/documentEditing.test.ts:381
#[test]
fn standard_markdown_types_and_formatting_use_the_real_editor_schema() {
    let (w, id) = world("docs-markdown");
    let before = read(&w, &id);
    let markdown = "#### Heading\n\n**bold**, *italic*, ~~strike~~ and `code`.\n\n- [x] done\n\n> quote\n\n```ts\nconst x = 1;\n```\n\n---\n";
    let result = w.ok(
        &w.owner,
        "docs:write",
        json!({ "docId": id, "markdown": markdown, "expectedRevision": before["revision"] }),
    );
    assert_eq!(result["markdown"], markdown);
    assert_eq!(
        result["blocks"].as_array().unwrap().iter().map(|b| b["type"].as_str().unwrap()).collect::<Vec<_>>(),
        ["heading", "paragraph", "checkListItem", "quote", "codeBlock", "divider"]
    );
}

// TS: hub/convex/documentEditing.test.ts:555
#[test]
fn the_first_tracked_edit_of_a_legacy_page_keeps_its_prior_content() {
    let (w, id) = world("docs-legacy-page");
    let legacy = read(&w, &id);
    w.app
        .store
        .write(|wr| {
            let range = Index::get(Table::DocRevisions, "by_docId_and_revision")?.eq("docId", id.clone());
            for row in take_rows(wr.walk(&range, Order::Asc, None)?, 100) {
                wr.delete(Table::DocRevisions, str_of(&row, "_id"))?;
            }
            wr.patch(Table::Docs, &id, fields(json!({ "revision": null })))?;
            Ok(())
        })
        .unwrap();
    w.ok(&w.owner, "docs:write", json!({ "docId": id, "markdown": "First tracked", "expectedRevision": 0 }));
    let rows = history(&w, &id);
    assert_eq!(rows.len(), 2);
    assert_eq!((rows[0]["revision"].as_i64(), rows[0]["markdown"].as_str()), (Some(2), Some("First tracked\n")));
    assert_eq!(rows[1]["revision"], 1);
    assert_eq!(rows[1]["markdown"], legacy["markdown"]);
}

#[test]
fn a_revision_too_wide_to_lay_out_says_what_to_do_and_writes_nothing() {
    let (w, id) = world("docs-restore-wide");
    let before = read(&w, &id);
    let cells: Vec<Value> =
        (0..2).map(|_| json!({ "type": "tableCell", "content": [], "props": { "colspan": 600 } })).collect();
    let spanned = json!([{ "id": "t", "type": "table",
        "content": { "type": "tableContent", "rows": [{ "cells": ["first"] }, { "cells": cells }] } }]);
    // As the editor makes a wide table: every row as wide, with a width for each column.
    let even = json!([{ "id": "t", "type": "table", "content": { "type": "tableContent",
        "columnWidths": vec![Value::Null; 1001], "rows": vec![json!({ "cells": vec![json!("x"); 1001] }); 2] } }]);
    // A pipe table 1,001 columns wide, as Markdown written by hand can hold one.
    let pipe = |columns: usize| {
        let row = |cell: &str| format!("|{}", format!(" {cell} |").repeat(columns));
        format!("{}\n{}\n{}\n", row("a"), row("---"), row("x"))
    };
    // Revisions kept only as Markdown: the table in an atlas-block fence, as an export writes it, and a
    // pipe table.
    let fenced = json!(krnl_docs::blocknote::blocks_to_markdown(even.as_array().unwrap()));
    assert!(fenced.as_str().unwrap().contains("atlas-block"));
    let revisions =
        [(90, "blocks", spanned), (91, "blocks", even), (92, "markdown", fenced), (93, "markdown", json!(pipe(1001)))];
    for (revision, field, content) in revisions {
        w.put(Table::DocRevisions, json!({ "docId": id, "workspaceId": w.ws, "revision": revision, field: content, "createdBy": w.me, "createdAt": now_ms() }));
        assert_error(
            w.call(&w.owner, "docs:restore", json!({ "docId": id, "revision": revision, "expectedRevision": before["revision"], "baseVersion": before["baseVersion"] })),
            "bad_request",
            "This revision of \"Editing regression\" has a table with more than 1,000 columns, 1,000 rows or 10,000 \
             cells, so it cannot be restored as it is. Copy what you need from it into the page instead",
        );
        assert_eq!(read(&w, &id), before);
    }
    // A refusal from another step keeps its own words.
    let stale = w.call(&w.owner, "docs:restore", json!({ "docId": id, "revision": 91 }));
    assert_error(stale, "bad_request", "Replacement requires expectedRevision or baseVersion");
    assert_eq!(read(&w, &id), before);
}

#[test]
fn restore_records_its_kind_and_protects_its_source_from_session_joining() {
    let (w, id) = world("docs-restore-source");
    let source = read(&w, &id);
    let changed = w.ok(&w.owner, "docs:write", json!({ "docId": id, "markdown": "Later", "mode": "append" }));
    let restored = w.ok(&w.owner, "docs:restore", json!({ "docId": id, "revision": source["revision"], "expectedRevision": changed["revision"], "baseVersion": changed["baseVersion"] }));
    let rows = history(&w, &id);
    assert_eq!(rows[0]["kind"], "restore");
    assert_eq!(rows[0]["restoredFrom"], source["revision"]);
    assert_eq!(rows[0]["reason"], format!("restore revision {}", source["revision"]));
    assert_eq!(rows.iter().find(|r| r["revision"] == source["revision"]).unwrap()["protected"], true);
    assert_eq!(restored["blocks"], source["blocks"]);
    let edited = w.ok(&w.owner, "docs:write", json!({ "docId": id, "markdown": "After restore", "mode": "append" }));
    assert_eq!(history(&w, &id).len(), rows.len() + 1);
    assert_eq!(edited["revision"].as_i64().unwrap(), restored["revision"].as_i64().unwrap() + 1);
    assert_error(
        w.call(
            &w.owner,
            "docs:restore",
            json!({ "docId": id, "revision": 999, "expectedRevision": edited["revision"] }),
        ),
        "not_found",
        "No such revision",
    );
}

#[test]
fn legacy_markdown_only_snapshots_are_listed_and_restored_by_humans() {
    let (w, id) = world("docs-legacy-snapshot");
    let rows = history(&w, &id);
    let original = rows.last().unwrap();
    w.patch(
        Table::DocRevisions,
        original["_id"].as_str().unwrap(),
        json!({ "blocks": null, "markdown": "# Legacy\n\nKept text\n" }),
    );
    assert_eq!(history(&w, &id).last().unwrap()["markdown"], "# Legacy\n\nKept text\n");
    let changed = w.ok(&w.owner, "docs:write", json!({ "docId": id, "markdown": "New", "mode": "append" }));
    let restored = w.ok(
        &w.owner,
        "docs:restore",
        json!({ "docId": id, "revision": original["revision"], "expectedRevision": changed["revision"] }),
    );
    assert_eq!(restored["markdown"], "# Legacy\n\nKept text\n");
    assert!(w.ok(&w.owner, "docs:revision", json!({ "docId": id, "revision": 777 })).is_null());
}

#[test]
fn human_sessions_keep_their_start_and_reason_changes_do_not_fragment_history() {
    let (w, id) = world("docs-sessions");
    let first =
        w.ok(&w.owner, "docs:write", json!({ "docId": id, "mode": "append", "markdown": "one", "reason": "one" }));
    let row = history(&w, &id).remove(0);
    let first_at = row["createdAt"].clone();
    let second = w.ok(
        &w.owner,
        "docs:write",
        json!({ "docId": id, "mode": "append", "markdown": "two", "reason": "different reason" }),
    );
    let rows = history(&w, &id);
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["createdAt"], first_at);
    assert_eq!(rows[0]["reason"], "different reason");
    assert_eq!(second["revision"].as_i64().unwrap(), first["revision"].as_i64().unwrap() + 1);
    assert!(rows[0]["updatedAt"].as_f64().unwrap() >= first_at.as_f64().unwrap());
    let other = create_page(&w, "Other");
    w.ok(&w.owner, "docs:write", json!({ "docId": other, "mode": "append", "markdown": "Elsewhere" }));
    assert_eq!(history(&w, &id).len(), 3);
    close_session(&w, &id);
    w.ok(&w.owner, "docs:write", json!({ "docId": id, "mode": "append", "markdown": "New session" }));
    assert_eq!(history(&w, &id).len(), 4);
    assert!(w.ok(&w.owner, "docs:revision", json!({ "docId": id, "revision": first["revision"] })).is_null());
}

fn interfering_append(w: Rc<World>, id: String, every: bool, attempts: Rc<Cell<usize>>) {
    BEFORE_COMMIT.with(|h| {
        *h.borrow_mut() = Some(Box::new(move |attempt| {
            attempts.set(attempts.get() + 1);
            if every || attempt == 0 {
                w.ok(
                    &w.owner,
                    "docs:write",
                    json!({ "docId": id, "mode": "append", "markdown": format!("Other {attempt}") }),
                );
            }
        }))
    });
}

#[test]
fn append_retries_conflicts_from_a_fresh_live_page_and_stops_at_three_attempts() {
    let (world, id) = world("docs-retry");
    let w = Rc::new(world);
    let attempts = Rc::new(Cell::new(0));
    interfering_append(w.clone(), id.clone(), false, attempts.clone());
    let result = w.call(&w.owner, "docs:write", json!({ "docId": id, "mode": "append", "markdown": "Mine" }));
    BEFORE_COMMIT.with(|h| h.borrow_mut().take());
    let result = result.unwrap();
    assert_eq!(attempts.get(), 2);
    let markdown = result["markdown"].as_str().unwrap();
    assert_eq!(markdown.matches("Mine").count(), 1);
    assert_eq!(markdown.matches("Other 0").count(), 1);
    attempts.set(0);
    interfering_append(w.clone(), id.clone(), true, attempts.clone());
    let result = w.call(&w.owner, "docs:write", json!({ "docId": id, "mode": "append", "markdown": "Exhausted" }));
    BEFORE_COMMIT.with(|h| h.borrow_mut().take());
    assert_error(result, "conflict", "Document changed; read it again before editing");
    assert_eq!(attempts.get(), 3);
    assert!(!read(&w, &id)["markdown"].as_str().unwrap().contains("Exhausted"));
}

#[test]
fn guarded_appends_and_non_conflict_failures_never_retry() {
    let (world, id) = world("docs-no-retry");
    let w = Rc::new(world);
    let before = read(&w, &id);
    for guard in ["expectedRevision", "baseVersion"] {
        let fresh = read(&w, &id);
        let attempts = Rc::new(Cell::new(0));
        interfering_append(w.clone(), id.clone(), true, attempts.clone());
        let mut a = json!({ "docId": id, "mode": "append", "markdown": "Guarded" });
        a[guard] = fresh[if guard == "expectedRevision" { "revision" } else { "baseVersion" }].clone();
        let result = w.call(&w.owner, "docs:write", a);
        BEFORE_COMMIT.with(|h| h.borrow_mut().take());
        assert_error(result, "conflict", "Document changed; read it again before editing");
        assert_eq!(attempts.get(), 1);
    }
    let attempts = Rc::new(Cell::new(0));
    let calls = attempts.clone();
    let other = w.clone();
    let doc_id = id.clone();
    BEFORE_COMMIT.with(|h| {
        *h.borrow_mut() = Some(Box::new(move |_| {
            calls.set(calls.get() + 1);
            other.ok(&other.owner, "docs:update", json!({ "docId": doc_id, "archived": true }));
        }))
    });
    let result = w.call(&w.owner, "docs:write", json!({ "docId": id, "mode": "append", "markdown": "Archived" }));
    BEFORE_COMMIT.with(|h| h.borrow_mut().take());
    assert_error(result, "not_found", "No such doc");
    assert_eq!(attempts.get(), 1);
    assert!(read(&w, &id)["revision"].as_i64().unwrap() > before["revision"].as_i64().unwrap());
}

#[test]
fn archive_and_restore_follow_subpages_without_reviving_independently_archived_pages() {
    let (w, id) = world("docs-archive");
    let child = w.ok(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "parentId": id }));
    let grandchild = w.ok(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "parentId": child }));
    let alone = w.ok(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "parentId": id }));
    w.ok(&w.owner, "docs:update", json!({ "docId": alone, "archived": true }));
    let before = read(&w, &id);
    w.ok(&w.owner, "docs:update", json!({ "docId": id, "archived": true }));
    for doc_id in [&child, &grandchild] {
        let got = w.ok(&w.owner, "docs:get", json!({ "docId": doc_id }));
        assert_eq!(got["doc"]["archived"], true);
        assert_eq!(got["doc"]["archivedWith"], id);
    }
    assert_eq!(read(&w, &id)["markdown"], before["markdown"]);
    assert_error(
        w.call(
            &w.owner,
            "docs:write",
            json!({ "docId": id, "markdown": "Archived edit", "expectedRevision": before["revision"] }),
        ),
        "not_found",
        "No such doc",
    );
    w.ok(&w.owner, "docs:update", json!({ "docId": child, "archived": false }));
    let child_doc = w.ok(&w.owner, "docs:get", json!({ "docId": child }));
    assert!(child_doc["doc"].get("parentId").is_none());
    assert_eq!(w.ok(&w.owner, "docs:get", json!({ "docId": grandchild }))["doc"]["archived"], false);
    w.ok(&w.owner, "docs:update", json!({ "docId": id, "archived": false }));
    assert_eq!(w.ok(&w.owner, "docs:get", json!({ "docId": alone }))["doc"]["archived"], true);
}

#[test]
fn validators_reject_null_optional_fields_wrong_ids_and_unknown_arguments() {
    let (w, id) = world("docs-validators");
    for (path, a) in [
        ("docs:get", json!({ "docId": w.ws })),
        ("docs:get", json!({ "docId": id, "extra": true })),
        ("docs:create", json!({ "workspaceId": w.ws, "title": null })),
        ("docs:list", json!({ "workspaceId": w.ws, "projectId": null })),
        ("docs:update", json!({ "docId": id, "font": "monospace" })),
        ("docs:update", json!({ "docId": id, "title": null })),
        ("docs:write", json!({ "docId": id, "mode": "append", "markdown": null })),
        ("docs:write", json!({ "docId": id, "mode": "append", "markdown": "x", "expectedRevision": null })),
        ("docs:write", json!({ "docId": id, "mode": "append", "markdown": "x", "tokenHash": "no" })),
        ("docs:restore", json!({ "docId": id, "revision": "1" })),
    ] {
        assert!(matches!(w.call(&w.owner, path, a.clone()), Err(AppError::BadArgs(_))), "{path} {a}");
    }
    assert_error(
        w.call(&w.owner, "docs:write", json!({ "docId": id, "mode": "append" })),
        "bad_request",
        "Provide exactly one of markdown or blocks",
    );
    assert_error(
        w.call(&w.owner, "docs:write", json!({ "docId": id, "mode": "append", "markdown": "x", "blocks": [] })),
        "bad_request",
        "Provide exactly one of markdown or blocks",
    );
    assert_error(
        docs_node::prepare_document(json!({ "markdown": "😀".repeat(450_001) })),
        "bad_request",
        "Document is too large",
    );
}

#[test]
fn document_caller_checks_keep_their_order_before_lookup_and_unported_paths() {
    let (w, id) = world("docs-callers");
    let ask = |id: &str, caller: DocumentCaller| {
        w.app
            .store
            .read(|r| {
                Ok(prosemirror::document_access(&Ctx::new(&w.app, &w.owner), r, id, false, &caller, None)
                    .map(|_| Value::Null))
            })
            .unwrap()
    };
    assert_error(
        ask("invalid", DocumentCaller { token_hash: Some("".into()), agent: Some("a".into()), ..Default::default() }),
        "bad_request",
        "Use exactly one complete document caller",
    );
    assert_error(
        ask("invalid", DocumentCaller { mcp_token_hash: Some("".into()), ..Default::default() }),
        "unauthenticated",
        "Invalid OAuth token",
    );
    assert_error(
        ask("invalid", DocumentCaller { grant_token_hash: Some("".into()), ..Default::default() }),
        "forbidden",
        crate::access::REVOKED_CONNECTION,
    );
    assert_error(
        ask("invalid", DocumentCaller { token_hash: Some("t".into()), agent: Some("a".into()), ..Default::default() }),
        "not_found",
        "No such doc",
    );
    // An agent key is read as readAgentMember reads it: a key nobody made is not valid.
    assert_error(
        ask(&id, DocumentCaller { token_hash: Some("t".into()), agent: Some("a".into()), ..Default::default() }),
        "unauthorized",
        "That key is not valid",
    );
    // A token that is no live connection. TS: prosemirror.ts:48-52
    assert_error(
        ask(&id, DocumentCaller { mcp_token_hash: Some("m".into()), ..Default::default() }),
        "forbidden",
        "OAuth grant does not allow this document operation",
    );
    assert_error(
        ask(
            "invalid",
            DocumentCaller {
                token_hash: Some("t".into()),
                agent: Some("a".into()),
                grant_token_hash: Some("g".into()),
                ..Default::default()
            },
        ),
        "forbidden",
        crate::access::REVOKED_CONNECTION,
    );
}

#[test]
fn lists_filter_before_the_visible_limit_and_sort_updates_stably() {
    let w = World::new("docs-list-limit");
    let (sam, sam_id) = w.join("sam");
    let project = w.put(Table::Projects, json!({ "workspaceId": w.ws, "name": "Project", "key": "P" }));
    let folder = w.put(
        Table::Folders,
        json!({ "workspaceId": w.ws, "projectId": project, "name": "Private", "order": 0, "restrictedTo": [w.me] }),
    );
    let old = w.put(Table::Docs, json!({ "workspaceId": w.ws, "projectId": project, "title": "Old", "markdown": "", "archived": false, "updatedBy": w.me, "createdBy": w.me, "updatedAt": 0 }));
    w.backdate(Table::Docs, &old, 10_000.0);
    let newest = w.app.store.write(|wr| {
        for i in 0..1000 {
            wr.insert(Table::Docs, fields(json!({ "workspaceId": w.ws, "projectId": project, "title": format!("Visible {i}"), "markdown": "", "archived": false, "updatedBy": sam_id, "createdBy": w.me, "updatedAt": i })))?;
        }
        for i in 0..1005 {
            let mut row = json!({ "workspaceId": w.ws, "projectId": project, "title": "Filtered", "markdown": "", "archived": false, "updatedBy": w.me, "createdBy": w.me, "updatedAt": i });
            match i % 4 {
                0 => row["databaseRowId"] = json!("row"),
                1 => row["databaseTemplateId"] = json!("template"),
                2 => row["archived"] = json!(true),
                _ => row["folderId"] = json!(folder),
            }
            wr.insert(Table::Docs, fields(row))?;
        }
        wr.insert(Table::Docs, fields(json!({ "workspaceId": w.ws, "projectId": project, "title": "Newest", "markdown": "# Heading\u{feff}\n> **words**\u{85}!", "archived": false, "updatedBy": w.me, "createdBy": w.me, "updatedAt": 5000 })))
    }).unwrap();
    let got = w.ok(&sam, "docs:list", json!({ "workspaceId": w.ws, "projectId": project }));
    let rows = got["docs"].as_array().unwrap();
    assert_eq!(rows.len(), 1000);
    assert_eq!(rows[0]["_id"], newest);
    assert_eq!(rows[0]["updatedBy"], json!({ "name": "Rohan", "kind": "human" }));
    assert!(rows.iter().all(|r| r["_id"] != old && r["title"] != "Filtered"));
    assert_eq!(got["canEdit"], true);
    let tied = [rows[0]["_id"].as_str().unwrap(), rows[1]["_id"].as_str().unwrap()];
    for id in tied {
        w.patch(Table::Docs, id, json!({ "updatedAt": 9000 }));
    }
    let range = Index::get(Table::Docs, "by_workspaceId_and_projectId")
        .unwrap()
        .eq("workspaceId", w.ws.clone())
        .eq("projectId", project.clone());
    let expected = w
        .app
        .store
        .read(|r| {
            Ok(take_rows(r.walk(&range, Order::Desc, None)?, usize::MAX)
                .into_iter()
                .filter(|d| tied.contains(&str_of(d, "_id")))
                .map(|d| d["_id"].clone())
                .collect::<Vec<_>>())
        })
        .unwrap();
    let stable = w.ok(&sam, "docs:list", json!({ "workspaceId": w.ws, "projectId": project }));
    assert_eq!(stable["docs"].as_array().unwrap()[..2].iter().map(|d| d["_id"].clone()).collect::<Vec<_>>(), expected);
    let archived = w.ok(&sam, "docs:list", json!({ "workspaceId": w.ws, "projectId": project, "archived": true }));
    assert_eq!(archived["docs"].as_array().unwrap().len(), 251);
}

/// The list says what each page is called. It once read all of their words to do it, and kept two copies.
#[test]
fn a_list_of_pages_does_not_read_their_words() {
    let w = World::new("docs-list-words");
    let ids: Vec<String> = (0..4).map(|n| create_page(&w, &format!("Page {n}"))).collect();
    let list = || {
        let ask = json!({ "workspaceId": w.ws });
        let (got, read) = krnl_store::test_support::decoded(|| w.ok(&w.owner, "docs:list", ask));
        assert_eq!(got["docs"].as_array().unwrap().len(), ids.len());
        read
    };
    let short = list();
    for id in &ids {
        w.patch(Table::Docs, id, json!({ "markdown": "word ".repeat(50_000), "searchTail": "tail ".repeat(10_000) }));
    }
    let long = list();
    assert!(long < short + 2_000, "{long} bytes for long pages, {short} for short ones");
}

#[test]
fn titles_icons_and_fonts_keep_javascript_string_semantics() {
    let w = World::new("docs-strings");
    let id = w.ok(
        &w.owner,
        "docs:create",
        json!({ "workspaceId": w.ws, "title": format!("\u{feff}{}😀z ", "x".repeat(198)) }),
    );
    let got = w.ok(&w.owner, "docs:get", json!({ "docId": id }));
    assert_eq!(got["doc"]["title"], format!("{}😀", "x".repeat(198)));
    w.ok(
        &w.owner,
        "docs:update",
        json!({ "docId": id, "title": "\u{feff}  ", "icon": "😀".repeat(16), "font": "serif" }),
    );
    let got = w.ok(&w.owner, "docs:get", json!({ "docId": id }));
    assert_eq!(got["doc"]["title"], "Untitled");
    assert_eq!(got["doc"]["font"], "serif");
    assert_error(
        w.call(&w.owner, "docs:update", json!({ "docId": id, "icon": "😀".repeat(17) })),
        "bad_request",
        "An icon is at most 32 characters",
    );
    w.ok(&w.owner, "docs:update", json!({ "docId": id, "icon": null, "font": "default" }));
    let got = w.ok(&w.owner, "docs:get", json!({ "docId": id }));
    assert!(got["doc"].get("icon").is_none());
    assert!(got["doc"].get("font").is_none());
}

#[test]
fn reads_are_hidden_from_outsiders_and_mention_choices_require_edit_access() {
    let (w, id) = world("docs-access");
    let outsider = person("outsider");
    for (path, a) in [("docs:get", json!({ "docId": id })), ("docs:list", json!({ "workspaceId": w.ws }))] {
        assert!(w.ok(&outsider, path, a).is_null());
    }
    assert_eq!(w.ok(&outsider, "docs:mentionable", json!({ "docId": id })), json!([]));
    assert_error(
        w.call(&outsider, "docs:revisions", json!({ "docId": id })),
        "forbidden",
        "You are not in this workspace",
    );
    let (sam, sam_id) = w.join("sam");
    let choices = w.ok(&w.owner, "docs:mentionable", json!({ "docId": id }));
    assert!(choices.as_array().unwrap().iter().any(|m| m["id"] == sam_id));
    set_docs_access(&w, &sam_id, "view");
    let got = w.ok(&sam, "docs:get", json!({ "docId": id }));
    assert_eq!(got["canEdit"], false);
    assert_eq!(got["canComment"], false);
    assert_eq!(w.ok(&sam, "docs:mentionable", json!({ "docId": id })), json!([]));
    assert!(w
        .refused(&sam, "docs:write", json!({ "docId": id, "mode": "append", "markdown": "No" }))
        .contains("You cannot edit this doc"));
}

fn set_docs_access(w: &World, member: &str, level: &str) {
    w.app.store.write(|wr| {
        let grant = crate::access::unique(wr, Table::Grants, &[("memberId", json!(member)), ("projectId", Value::Null)])?.unwrap();
        wr.patch(Table::Grants, str_of(&grant, "_id"), fields(json!({ "perms": { "docs": level, "chat": "edit", "issues": "edit", "boards": "edit", "agents": "view" } })))?;
        Ok(())
    }).unwrap();
}

/// A replacement of the page as it is now, not yet committed.
fn edit_to(w: &World, id: &str, markdown: &str) -> Edit {
    let live = w.app.store.read(|r| Ok(prosemirror::live_document(r, id)?)).unwrap();
    let blocks = krnl_docs::blocknote::markdown_to_blocks(markdown).unwrap();
    Edit::new(live, &blocks_node(&json!(blocks)).unwrap(), false).unwrap()
}

fn commit_as(w: &World, who: &Identity, id: &str, guard: &Commit, edit: Edit) -> AppResult<Value> {
    w.app
        .store
        .write(|wr| {
            let ctx = Ctx::new(&w.app, who);
            Ok(prosemirror::commit_document(&ctx, wr, id, &Default::default(), guard, edit, None)?)
        })
        .map_err(crate::rpc::app_error)
}

#[test]
fn final_commit_rechecks_human_permission_and_that_the_page_is_the_one_read() {
    let (w, id) = world("docs-final-commit");
    let (sam, sam_id) = w.join("sam");
    let before = read(&w, &id);
    let guard = Commit { expected_revision: before["revision"].as_f64(), ..Default::default() };
    let edit = edit_to(&w, &id, "Should not commit");
    set_docs_access(&w, &sam_id, "view");
    assert_error(commit_as(&w, &sam, &id, &guard, edit), "forbidden", "You cannot edit this doc");
    assert_eq!(read(&w, &id)["revision"], before["revision"]);

    // The page changes without a new revision, and to the same version as before.
    let edit = edit_to(&w, &id, "Written for a page that is gone");
    w.app
        .store
        .write(|wr| {
            let range = Index::get(Table::DocUpdates, "by_docId")?.eq("docId", id.as_str());
            let row = prosemirror::take_rows(wr.walk(&range, Order::Asc, None)?, 1).pop().unwrap();
            wr.delete(Table::DocUpdates, str_of(&row, "_id"))?;
            let copy = row.into_iter().filter(|(key, _)| !key.starts_with('_')).collect();
            wr.insert(Table::DocUpdates, copy)
        })
        .unwrap();
    assert_eq!(read(&w, &id)["baseVersion"], before["baseVersion"]);
    let stale = commit_as(&w, &w.owner, &id, &guard, edit);
    assert_error(stale, "conflict", "Document changed; read it again before editing");
    assert_eq!(read(&w, &id)["markdown"], before["markdown"]);

    let edit = edit_to(&w, &id, "Lands");
    assert_eq!(commit_as(&w, &w.owner, &id, &guard, edit).unwrap()["markdown"], "Lands\n");
}

#[test]
fn edits_and_restores_reset_review_authority_while_status_checkpoints_preserve_it() {
    let (w, id) = world("docs-review");
    let source = read(&w, &id);
    let successor = create_page(&w, "Successor");
    let supersede = || {
        w.patch(Table::Docs, &id, json!({ "status": "superseded", "reviewedBy": w.me, "reviewedAt": js_number(now_ms()), "supersededBy": successor }))
    };
    let draft = || {
        let doc = w.ok(&w.owner, "docs:get", json!({ "docId": id }));
        assert_eq!(doc["doc"]["status"], "draft");
        for name in ["reviewedBy", "reviewedAt", "supersededBy"] {
            assert!(doc["doc"].get(name).is_none());
        }
    };
    supersede();
    w.app
        .store
        .write(|wr| {
            prosemirror::record_document(
                &Ctx::new(&w.app, &w.owner),
                wr,
                &id,
                &w.me,
                Some("status"),
                None,
                RecordOptions { kind: Some(RevisionKind::Status), ..Default::default() },
            )?;
            Ok(())
        })
        .unwrap();
    assert_eq!(w.ok(&w.owner, "docs:get", json!({ "docId": id }))["doc"]["status"], "superseded");
    assert_eq!(history(&w, &id)[0]["kind"], "status");
    w.ok(&w.owner, "docs:write", json!({ "docId": id, "mode": "append", "markdown": "New draft" }));
    draft();
    supersede();
    let before = read(&w, &id);
    w.ok(
        &w.owner,
        "docs:restore",
        json!({ "docId": id, "revision": source["revision"], "expectedRevision": before["revision"] }),
    );
    draft();
}

#[test]
fn record_document_schedules_hourly_maintenance_and_omits_undefined_insert_fields() {
    let (w, id) = world("docs-record");
    for row in history(&w, &id) {
        w.patch(
            Table::DocRevisions,
            row["_id"].as_str().unwrap(),
            json!({ "createdAt": js_number(now_ms() - RECENT_HISTORY_MS - 1000.0) }),
        );
    }
    w.patch(Table::Docs, &id, json!({ "revisionMaintenanceAt": 0 }));
    let reason = "😀".repeat(300);
    w.ok(&w.owner, "docs:write", json!({ "docId": id, "mode": "append", "markdown": "New session", "reason": reason }));
    let latest = history(&w, &id).remove(0);
    assert_eq!(js_len(latest["reason"].as_str().unwrap()), 500);
    assert!(latest.get("restoredFrom").is_none());
    let maintenance = || {
        w.app
            .store
            .read(|r| {
                Ok(take_rows(r.scan(Table::ScheduledFunctions, &[], Order::Asc, None)?, usize::MAX)
                    .into_iter()
                    .filter(|j| j.get("name").and_then(Value::as_str) == Some("revisionMaintenance:compact"))
                    .count())
            })
            .unwrap()
    };
    assert_eq!(maintenance(), 1);
    close_session(&w, &id);
    w.ok(&w.owner, "docs:write", json!({ "docId": id, "mode": "append", "markdown": "Another session" }));
    assert_eq!(maintenance(), 1);
    let other = w
        .app
        .store
        .write(|wr| {
            let me = wr.get(Table::Members, &w.me)?.unwrap();
            let ctx = Ctx::new(&w.app, &w.owner);
            let other = create_doc(&ctx, wr, &me, CreateDocArgs::default(), false)?;
            let prepared = docs_node::prepare_document(json!({ "markdown": "Created" }))?;
            prosemirror::initialize_document(
                &ctx,
                wr,
                &other,
                &w.me,
                prepared["content"].as_str().unwrap(),
                "created",
                RevisionKind::Created,
            )?;
            prosemirror::record_document(
                &ctx,
                wr,
                &other,
                &w.me,
                None,
                None,
                RecordOptions { kind: Some(RevisionKind::Edit), ..Default::default() },
            )?;
            Ok(other)
        })
        .unwrap();
    let latest = history(&w, &other).remove(0);
    assert!(latest.get("reason").is_none());
    assert!(latest.get("markdown").is_some());
    let raw = w.app.store.read(|r| r.get(Table::DocRevisions, latest["_id"].as_str().unwrap())).unwrap().unwrap();
    assert!(!raw.contains_key("markdown"));
}

fn pending_edit(w: &World, id: &str, markdown: &str) -> String {
    w.app
        .store
        .write(|wr| {
            let live = prosemirror::live_document(wr, id)?;
            let from = live.version;
            let prepared = docs_node::prepare_document(json!({ "markdown": markdown }))?;
            let doc = krnl_docs::document::parse_document(prepared["content"].as_str().unwrap())?;
            doc_content::write_content(wr, id, &w.ws, Some(live), &doc, 1)?;
            wr.insert(
                Table::DocEdits,
                fields(json!({ "workspaceId": w.ws, "docId": id, "memberId": w.me, "fromVersion": from })),
            )
        })
        .unwrap()
}

#[test]
fn authorised_reads_and_the_settle_job_record_pending_edits_once() {
    let (w, id) = world("docs-settle");
    let before = read(&w, &id);
    let edit = pending_edit(&w, &id, "Pending typing");
    let authorised = read(&w, &id);
    assert_eq!(authorised["revision"].as_i64().unwrap(), before["revision"].as_i64().unwrap() + 1);
    assert_eq!(authorised["baseVersion"].as_i64().unwrap(), before["baseVersion"].as_i64().unwrap() + 1);
    assert_eq!(authorised["markdown"], "Pending typing\n");
    assert!(w.app.store.read(|r| r.get(Table::DocEdits, &edit)).unwrap().is_none());
    assert_eq!(history(&w, &id)[0]["reason"], "human edit");
    let next = pending_edit(&w, &id, "From job");
    w.app
        .store
        .write(|wr| {
            crate::scheduler::run_after(wr, 0.0, "prosemirror:settle", json!({ "docId": id, "editId": next }))
                .map_err(anyhow::Error::from)
        })
        .unwrap();
    due(&w);
    assert_eq!(w.stored(Table::Docs, &id)["markdown"], "From job\n");
    let no_change = w.put(
        Table::DocEdits,
        json!({ "docId": id, "workspaceId": w.ws, "memberId": w.me, "fromVersion": read(&w, &id)["baseVersion"] }),
    );
    let settled = w.app.store.write(|wr| Ok(prosemirror::settle_edits(&Ctx::new(&w.app, &w.owner), wr, &id)?)).unwrap();
    assert!(settled.is_none());
    assert!(w.app.store.read(|r| r.get(Table::DocEdits, &no_change)).unwrap().is_none());
}

#[test]
fn settling_returns_the_previous_revision_and_refuses_a_guard_from_before_pending_edits() {
    let (w, id) = world("docs-settle-guard");
    let before = read(&w, &id);
    pending_edit(&w, &id, "Pending");
    w.app
        .store
        .write(|wr| {
            let settled = prosemirror::settle_edits(&Ctx::new(&w.app, &w.owner), wr, &id)?.unwrap();
            assert_eq!(settled.before, before["revision"].as_i64().unwrap());
            assert_eq!(settled.by.as_ref(), Some(&w.me));
            Ok(())
        })
        .unwrap();
    assert_error(
        w.call(
            &w.owner,
            "docs:write",
            json!({ "docId": id, "markdown": "Stale", "expectedRevision": before["revision"] }),
        ),
        "conflict",
        "Document changed; read it again before editing",
    );
}

#[test]
fn prepared_document_commits_share_the_single_step_and_guard_rules() {
    let (w, id) = world("docs-prepared");
    let before = read(&w, &id);
    let prepared = docs_node::prepare_document(json!({ "blocks": [] })).unwrap();
    let result = w
        .app
        .store
        .write(|wr| {
            let me = wr.get(Table::Members, &w.me)?.unwrap();
            let ctx = Ctx::new(&w.app, &w.owner);
            prosemirror::commit_prepared_document(
                &ctx,
                wr,
                &me,
                json!({ "docId": id, "content": prepared["content"], "expectedRevision": before["revision"] }),
            )
            .map_err(anyhow::Error::from)
        })
        .unwrap();
    assert_eq!(result.revision, before["revision"].as_i64().unwrap() + 1);
    assert_eq!(result.base_version, before["baseVersion"].as_i64().unwrap() + 1);
    assert_eq!(result.blocks.len(), 1);
    assert_eq!(result.markdown, "\n");
}

// TS: hub/convex/databaseLinked.ts:84-114, nested refs, placeholder and kept-reference skips,
// and the source refusal; :145-160, the no-access description's names and URL.
#[test]
fn linked_database_placeholders_and_unchanged_references_keep_their_skips() {
    let (w, id) = world("docs-linked-skips");
    let before = read(&w, &id);
    let placeholder = w.ok(&w.owner, "docs:write", json!({ "docId": id, "blocks": [{ "id": "placeholder", "type": "databaseView" }], "expectedRevision": before["revision"] }));
    assert_eq!(w.stored(Table::Docs, &id)["blocks"], placeholder["blocks"]);
    let described = docs_node::read_document(&ActionCtx::new(&w.app, Some(&w.owner)), json!({ "docId": id })).unwrap();
    let props = &described["blocks"][0]["props"];
    assert_eq!(json!([props["databaseName"], props["viewName"], props["url"]]), json!(["No access", "", ""]));
    let linked = json!([{ "id": "linked", "type": "paragraph", "children": [{ "id": "nested-view", "type": "databaseView", "props": { "databaseId": "missing", "viewId": "view", "config": "{}" } }] }]);
    let refused = w
        .call(
            &w.owner,
            "docs:write",
            json!({ "docId": id, "blocks": linked, "expectedRevision": placeholder["revision"] }),
        )
        .unwrap_err();
    assert_eq!(
        refused.to_result()["errorData"],
        json!({ "code": "forbidden", "message": "You cannot link this database" })
    );
    w.app
        .store
        .write(|wr| {
            let live = prosemirror::live_document(wr, &id)?;
            let doc = blocks_node(&linked)?;
            doc_content::write_content(wr, &id, &w.ws, Some(live), &doc, 1)?;
            Ok(())
        })
        .unwrap();
    let appended =
        w.ok(&w.owner, "docs:write", json!({ "docId": id, "markdown": "Keep the reference", "mode": "append" }));
    assert_eq!(appended["blocks"][0]["children"][0]["id"], "nested-view");
    assert!(appended["markdown"].as_str().unwrap().contains("Keep the reference"));
}

#[test]
fn internal_document_validators_keep_flattened_caller_fields_strict() {
    let (w, id) = world("docs-internal-validators");
    for a in [
        json!({ "docId": id, "tokenHash": null }),
        json!({ "docId": id, "edit": null }),
        json!({ "docId": id, "extra": true }),
    ] {
        let result = ActionCtx::new(&w.app, Some(&w.owner)).mutation(|c, wr| prosemirror::authorize_document(c, wr, a));
        assert!(matches!(result, Err(AppError::BadArgs(_))));
    }
    let before = read(&w, &id);
    let result = docs_node::write_document(
        &ActionCtx::new(&w.app, Some(&w.owner)),
        json!({ "docId": id, "markdown": "Too much", "mode": "append", "extra": true }),
    );
    assert!(matches!(result, Err(AppError::BadArgs(_))));
    assert_eq!(read(&w, &id)["revision"], before["revision"]);
    w.patch(Table::Docs, &id, json!({ "revision": before["revision"].as_i64().unwrap() as f64 }));
    let changed = w.ok(
        &w.owner,
        "docs:write",
        json!({ "docId": id, "markdown": "JSON float revision", "expectedRevision": before["revision"] }),
    );
    assert_eq!(changed["revision"].as_i64().unwrap(), before["revision"].as_i64().unwrap() + 1);
}

// review-310 finding 2: once rows sync, one can arrive before the row it builds on.
#[test]
fn a_content_row_that_builds_on_a_missing_one_leaves_the_page_not_ready() {
    let (w, id) = world("docs-missing-row");
    w.ok(&w.owner, "docs:write", json!({ "docId": id, "markdown": "Second", "mode": "append" }));
    w.ok(&w.owner, "docs:write", json!({ "docId": id, "markdown": "Third", "mode": "append" }));
    let rows = w
        .app
        .store
        .read(|r| {
            let range = Index::get(Table::DocUpdates, "by_docId")?.eq("docId", id.clone());
            Ok(take_rows(r.walk(&range, Order::Asc, None)?, usize::MAX))
        })
        .unwrap();
    let held = rows[rows.len() - 2].clone();
    w.app.store.write(|wr| wr.delete(Table::DocUpdates, str_of(&held, "_id"))).unwrap();
    assert_error(
        docs_node::read_document(&ActionCtx::new(&w.app, Some(&w.owner)), json!({ "docId": id })),
        "conflict",
        "Document is being initialized; try again",
    );
    assert_error(
        w.call(&w.owner, "docs:write", json!({ "docId": id, "markdown": "Lost", "mode": "append" })),
        "conflict",
        "Document is being initialized; try again",
    );
    w.app
        .store
        .write(|wr| wr.insert(Table::DocUpdates, held.into_iter().filter(|(k, _)| !k.starts_with('_')).collect()))
        .unwrap();
    let markdown = read(&w, &id)["markdown"].as_str().unwrap().to_owned();
    assert!(markdown.contains("Second") && markdown.contains("Third"), "{markdown}");
}
