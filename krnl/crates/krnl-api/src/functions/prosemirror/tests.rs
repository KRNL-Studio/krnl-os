//! The editor's sync API and typing batches.
//!
//! documentTyping.test.ts: 4 of 4 tests ported. One leaves out an assertion, said at the test:
//! knowledge.updateMetadata is not ported yet, so the status change guarded by a revision is a
//! guarded docs:write here.
//!
//! The tests docs/tests.rs left for this port:
//! - documentEditing.test.ts, 4: human steps refresh content and revisions; snapshot uploads;
//!   steps past the retention window; one person's typing keeps one revision per session.
//! - documentRevisions.test.ts, 1: a human editor and the human write API share a session. Its
//!   world reads through agent keys; these read as the person, through docsNode readDocument.
//!
//! Also here: who may call each function, the version checks and needs-rebase answers of
//! submitSteps, and which snapshot getSnapshot gives while typing waits to settle.

use krnl_core::{AppError, AppResult, Table};
use krnl_docs::document::{blocks_node, document_blocks, parse_document};
use krnl_docs::pm::model::Node;
use krnl_docs::pm::step::Step;
use krnl_docs::pm::transform::Transform;
use krnl_docs::revisions::EDIT_SESSION_MS;
use serde_json::{json, Value};

use super::*;
use crate::functions::docs_node;
use crate::functions::js::js_number;
use crate::functions::world::{person, World};
use crate::rpc::{ActionCtx, Identity};

const DAY: f64 = 24.0 * 3_600_000.0;

thread_local! {
    /// How many times `Shown::of` worked out what a page shows on this thread.
    pub(super) static SHOWN: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn synced() -> Value {
    json!({ "status": "synced" })
}

/// Runs every job due by `at`, as the scheduler does.
fn due(w: &World, at: f64) {
    for job in crate::scheduler::run_due(&w.app, at).unwrap().actions {
        job.join().unwrap();
    }
}

/// As `t.finishAllScheduledFunctions`: the typing's settle job, set for SETTLE_MS later, runs too.
fn finish(w: &World) {
    due(w, now_ms() + SETTLE_MS + 1.0);
}

fn create(w: &World, title: &str) -> String {
    let id = w.ok(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "title": title }));
    due(w, now_ms() + 1.0);
    id.as_str().unwrap().to_owned()
}

/// documentTyping.test.ts:10 world: a page with its seeded first revision.
fn typing(name: &str) -> (World, String) {
    let w = World::new(name);
    let id = create(&w, "Notes");
    (w, id)
}

/// documentEditing.test.ts:19 world: the page has a baseline written and its session closed.
fn editing(name: &str) -> (World, String) {
    let (w, id) = typing(name);
    let first = read(&w, &id);
    write(&w, &id, json!({ "markdown": "Starting text", "expectedRevision": first["revision"] })).unwrap();
    close_session(&w, &id, EDIT_SESSION_MS);
    (w, id)
}

fn close_session(w: &World, id: &str, age: f64) {
    let latest = history(w, id).remove(0);
    w.patch(Table::DocRevisions, latest["_id"].as_str().unwrap(), json!({ "createdAt": js_number(now_ms() - age) }));
}

fn row(w: &World, id: &str) -> Value {
    w.ok(&w.owner, "docs:get", json!({ "docId": id }))["doc"].clone()
}

/// docsNode readDocument as the person: it records typing first, so its revision covers it.
fn read(w: &World, id: &str) -> Value {
    docs_node::read_document(&ActionCtx::new(&w.app, Some(&w.owner)), json!({ "docId": id })).unwrap()
}

fn write(w: &World, id: &str, mut a: Value) -> AppResult<Value> {
    a["docId"] = json!(id);
    docs_node::write_document(&ActionCtx::new(&w.app, Some(&w.owner)), a)
}

fn history(w: &World, id: &str) -> Vec<Value> {
    w.ok(&w.owner, "docs:revisions", json!({ "docId": id })).as_array().unwrap().clone()
}

fn revision(v: &Value) -> i64 {
    v["revision"].as_i64().unwrap()
}

fn assert_error(result: AppResult<Value>, code: &str, message: &str) {
    match result.unwrap_err() {
        AppError::App { code: actual, message: text } => assert_eq!((actual, text.as_str()), (code, message)),
        other => panic!("expected {code}: {message}, got {other}"),
    }
}

fn apply(doc: Node, steps: &[Value]) -> Node {
    let mut transform = Transform::new(doc);
    for step in steps {
        let json: Value = serde_json::from_str(step.as_str().unwrap()).unwrap();
        transform.step(&Step::from_json(&json).unwrap()).unwrap();
    }
    transform.doc
}

/// documentTyping.test.ts:22 live: the page as an editor would hold it, read without recording
/// anything.
fn live(w: &World, who: &Identity, id: &str) -> (Node, i64) {
    let snapshot = w.ok(who, "prosemirror:getSnapshot", json!({ "id": id }));
    let doc = parse_document(snapshot["content"].as_str().expect("a snapshot")).unwrap();
    let next = w.ok(who, "prosemirror:getSteps", json!({ "id": id, "version": snapshot["version"] }));
    let steps = next["steps"].as_array().unwrap();
    (apply(doc, steps), snapshot["version"].as_i64().unwrap() + steps.len() as i64)
}

/// The step that makes the page's blocks `blocks` (Transform.replaceWith over the blockGroup).
fn replacement(doc: &Node, blocks: Value) -> String {
    replace_step(doc, &blocks_node(&blocks).unwrap(), false).unwrap().0
}

/// documentTyping.test.ts:30 type: one keystroke batch from `who`; the page's text becomes `text`.
fn type_as(w: &World, who: &Identity, id: &str, text: &str, more: &[Value]) -> AppResult<Value> {
    let (doc, version) = live(w, who, id);
    let mut blocks = vec![json!({ "id": "typed", "type": "paragraph", "content": text })];
    blocks.extend_from_slice(more);
    let step = replacement(&doc, json!(blocks));
    w.call(
        who,
        "prosemirror:submitSteps",
        json!({ "id": id, "version": version, "clientId": "editor", "steps": [step] }),
    )
}

/// documentEditing.test.ts:36 replacement: the first block keeps its id and gets `text`.
fn replace_text(content: &str, text: &str) -> String {
    let doc = parse_document(content).unwrap();
    let first = document_blocks(&doc).unwrap()[0]["id"].clone();
    let blocks =
        json!([{ "id": first, "type": "paragraph", "content": [{ "type": "text", "text": text, "styles": {} }] }]);
    replacement(&doc, blocks)
}

fn snapshot(w: &World, id: &str) -> Value {
    w.ok(&w.owner, "prosemirror:getSnapshot", json!({ "id": id }))
}

fn shared(name: &str) -> (World, String) {
    let w = World::new(name);
    w.app.store.write(|wr| doc_content::tests::activate_shared_baseline(wr, &w.ws, None, [], [1; 32])).unwrap();
    let id = create(&w, "Shared page");
    (w, id)
}

fn native_read_at(w: &World, id: &str, base: Option<&Value>) -> Value {
    let mut args = json!({ "id": id });
    if let Some(base) = base {
        args["baseToken"] = base.clone();
    }
    w.ok(&w.owner, "prosemirror:nativeRead", args)
}

fn native_request(id: &str, base: &Value, nonce: u8, step: &str) -> Value {
    json!({
        "id": id, "baseToken": base["baseToken"], "requestId": format!("{nonce:032x}"),
        "steps": [step], "clientId": "native",
    })
}

#[test]
fn native_linear_continuation_and_lost_reply_are_exact() {
    let (w, id) = shared("native-linear");
    let start = native_read_at(&w, &id, None);
    assert_eq!(start["kind"], "snapshot");
    let step = replace_text(start["content"].as_str().unwrap(), "First");
    let request = native_request(&id, &start, 1, &step);
    let first = w.ok(&w.owner, "prosemirror:nativeSubmit", request.clone());
    let next = native_read_at(&w, &id, Some(&start["baseToken"]));
    assert_eq!(
        next,
        json!({
            "kind": "steps", "version": 2, "baseToken": first["baseToken"], "steps": [step], "clientIds": ["native"],
        })
    );
    assert_eq!(native_read_at(&w, &id, Some(&first["baseToken"]))["steps"], json!([]));

    let current = native_read_at(&w, &id, None);
    let step2 = replace_text(current["content"].as_str().unwrap(), "Second");
    let request2 = native_request(&id, &current, 2, &step2);
    assert_eq!(w.ok(&w.owner, "prosemirror:nativeSubmit", request2)["kind"], "accepted");
    assert_eq!(w.ok(&w.owner, "prosemirror:nativeSubmit", request.clone()), first);
    assert_eq!(native_read_at(&w, &id, Some(&start["baseToken"]))["steps"], json!([step, step2]));
    assert_eq!(native_read_at(&w, &id, None)["version"], 3);
    let mut reused = request;
    reused["steps"] = json!([step2]);
    assert_error(
        w.call(&w.owner, "prosemirror:nativeSubmit", reused),
        "conflict",
        "Document step request was already used",
    );

    assert_error(
        w.call(&w.owner, "prosemirror:submitSteps", json!({"id": id, "version": 3, "clientId": "old", "steps": []})),
        "conflict",
        "This document requires a native editor base token",
    );
}

#[test]
fn native_same_count_forks_and_late_branch_require_a_snapshot() {
    let (w, id) = shared("native-forks");
    let initial = native_read_at(&w, &id, None);
    let step = replace_text(initial["content"].as_str().unwrap(), "Left");
    let left_req = native_request(&id, &initial, 1, &step);
    let mut offline = None;
    let aborted: anyhow::Result<()> = w.app.store.write(|wr| {
        let ctx = Ctx::new(&w.app, &w.owner);
        let left = native_submit(&ctx, wr, left_req)?;
        let remote = wr
            .sync_outbox_v2(0, 100)?
            .into_values()
            .flatten()
            .find(|entry| {
                entry.mutation.row.table() == Table::DocUpdates
                    && entry.after.as_ref().is_some_and(|row| row.contains_key("syncStep"))
            })
            .unwrap()
            .mutation;
        offline = Some((left, remote));
        anyhow::bail!("roll back the simulated offline peer's step");
    });
    assert_eq!(aborted.unwrap_err().to_string(), "roll back the simulated offline peer's step");
    let (left, remote) = offline.unwrap();
    let step = replace_text(initial["content"].as_str().unwrap(), "Right");
    let right = w.ok(&w.owner, "prosemirror:nativeSubmit", native_request(&id, &initial, 2, &step));
    assert_ne!(left["baseToken"], right["baseToken"]);
    let wrong = native_read_at(&w, &id, Some(&left["baseToken"]));
    assert_eq!(wrong["kind"], "snapshot");
    assert_eq!(wrong["version"], 2);
    let pending = replace_text(wrong["content"].as_str().unwrap(), "Pending");
    let stale = w.ok(&w.owner, "prosemirror:nativeSubmit", native_request(&id, &left, 3, &pending));
    assert_eq!(stale, wrong);

    w.app.store.write(|wr| wr.apply_v2(&remote)).unwrap();
    let stale = w.ok(&w.owner, "prosemirror:nativeSubmit", native_request(&id, &right, 4, &pending));
    assert_eq!(stale["kind"], "snapshot");
    assert_eq!(stale["version"], 3);
    assert!(!stale["content"].as_str().unwrap().contains("Pending"));
    assert_eq!(native_read_at(&w, &id, Some(&initial["baseToken"])), stale);
}

#[test]
fn native_document_write_and_restore_require_the_exact_read_base_at_the_same_count() {
    let (w, id) = shared("native-write-same-count");
    let initial = native_read_at(&w, &id, None);
    let first = replace_text(initial["content"].as_str().unwrap(), "First branch");
    w.ok(&w.owner, "prosemirror:nativeSubmit", native_request(&id, &initial, 1, &first));
    let previous = read(&w, &id);
    assert_eq!(native_read_at(&w, &id, None)["version"], 2);
    let base = parse_document(initial["content"].as_str().unwrap()).unwrap();
    let other = replace_text(&base.to_json_string(), "New admitted branch");
    w.app
        .store
        .write(|wr| {
            let range = Index::get(Table::DocUpdates, "by_docId")?.eq("docId", id.as_str());
            let admitted = take_rows(wr.walk(&range, Order::Desc, None)?, 1).pop().unwrap();
            wr.delete(Table::DocUpdates, str_of(&admitted, "_id"))?;
            let ctx = Ctx::new(&w.app, &w.owner);
            native_submit(&ctx, wr, native_request(&id, &initial, 2, &other))?;
            Ok(())
        })
        .unwrap();
    let current = read(&w, &id);
    assert_eq!(native_read_at(&w, &id, None)["version"], 2);
    assert_ne!(current["baseVersion"], previous["baseVersion"]);
    assert_ne!(current["baseToken"], previous["baseToken"]);
    let write = |base: &Value| json!({"docId":id,"baseVersion":base,"markdown":"Replacement"});
    let restore = |base: &Value| json!({"docId":id,"baseVersion":base,"revision":1});
    for (action, args) in [
        ("docs:write", write(&previous["baseVersion"])),
        ("docs:write", write(&json!(2))),
        ("docs:restore", restore(&previous["baseVersion"])),
        ("docs:write", json!({"docId":id,"expectedRevision":current["revision"],"markdown":"No verified base"})),
    ] {
        assert_error(w.call(&w.owner, action, args), "conflict", "Document changed; read it again before editing");
    }
    let written = w.ok(&w.owner, "docs:write", write(&current["baseVersion"]));
    assert!(written["markdown"].as_str().unwrap().contains("Replacement"));
    assert_ne!(written["baseToken"], current["baseToken"]);
    let restored = w.ok(&w.owner, "docs:restore", restore(&written["baseVersion"]));
    assert_ne!(restored["baseToken"], written["baseToken"]);
    let appended = w.ok(&w.owner, "docs:write", json!({"docId":id,"mode":"append","markdown":"Append safely"}));
    assert!(appended["markdown"].as_str().unwrap().contains("Append safely"));
}

#[test]
fn native_read_waits_for_a_missing_yjs_dependency_and_recovers() {
    use base64::Engine;
    use krnl_docs::yjs::{Mapping, YDoc};

    let (w, original) = shared("native-missing-yjs-dependency");
    let page = w.ok(&w.owner, "docs:create", json!({ "workspaceId":w.ws,"title":"Dependency" }));
    let id = page.as_str().unwrap();
    let initial = native_read_at(&w, id, None);
    let original = native_read_at(&w, &original, None);
    let first = parse_document(original["content"].as_str().unwrap()).unwrap();
    let next = transform_steps(&first, &[replace_text(&first.to_json_string(), "Dependent")]).unwrap();
    let ydoc = YDoc::new(42);
    let mut mapping = Mapping::default();
    let prerequisite = ydoc.write(&first, &mut mapping);
    let dependent = ydoc.write(&next, &mut mapping);
    let add = |bytes: &[u8]| {
        w.put(
            Table::DocUpdates,
            json!({
                "docId":id, "workspaceId":w.ws, "steps":1,
                "update":base64::engine::general_purpose::STANDARD.encode(bytes),
            }),
        )
    };
    // The update row exists, but the Yjs state is incomplete until the prerequisite arrives.
    add(&dependent);
    let waiting = native_read_at(&w, id, Some(&initial["baseToken"]));
    assert_eq!(waiting["kind"], "waiting");
    let step = replace_text(&first.to_json_string(), "Kept locally");
    let mut pending = native_request(id, &initial, 3, &step);
    pending["baseToken"] = waiting["baseToken"].clone();
    assert_eq!(w.ok(&w.owner, "prosemirror:nativeSubmit", pending), waiting);
    add(&prerequisite);
    let ready = native_read_at(&w, id, Some(&initial["baseToken"]));
    assert_eq!(ready["kind"], "snapshot");
    assert!(ready["content"].as_str().unwrap().contains("Dependent"));
}

#[test]
fn native_drafts_survive_a_core_restart_and_are_scoped_to_user_page_and_session() {
    use std::sync::Arc;

    let (mut w, id) = shared("native-profile-draft");
    let other = create(&w, "Another page");
    let path = w.app.store.path().to_owned();
    let a = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let b = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let raw = json!({"format":1, "draftContent":"unsaved", "request":{"requestId":"same after restart"}}).to_string();
    for session in [a, b] {
        w.ok(&w.owner, "prosemirror:nativeSaveDraft", json!({"id":id,"session":session,"draft":raw}));
    }
    w.ok(&w.owner, "prosemirror:nativeSaveDraft", json!({"id":id,"session":a,"draft":null}));
    assert!(w
        .app
        .store
        .read(|r| r.sync_outbox_v2(0, 100))
        .unwrap()
        .values()
        .flatten()
        .all(|e| { e.mutation.operations.iter().all(|op| !serde_json::to_string(op).unwrap().contains("unsaved")) }));
    drop(w.app);
    w.app =
        Arc::new(crate::App::new(krnl_store::Store::open_for_test(&path, &[6; 32]).unwrap(), w.owner.clone(), None));
    let reopened = w.ok(&w.owner, "prosemirror:nativeDrafts", json!({"id":id,"session":b}));
    assert_eq!(reopened["draft"], raw);
    assert_eq!(w.ok(&w.owner, "prosemirror:nativeDrafts", json!({"id":id}))["sessions"], json!([b]));
    assert!(w.ok(&w.owner, "prosemirror:nativeDrafts", json!({"id":other,"session":b}))["draft"].is_null());
    let (peer, _) = w.join("owner");
    assert!(w.ok(&peer, "prosemirror:nativeDrafts", json!({"id":id,"session":b}))["draft"].is_null());
}

#[test]
fn native_history_respects_retention_and_never_fills_a_legacy_gap() {
    let (w, id) = shared("native-retention");
    let first = native_read_at(&w, &id, None);
    let step = replace_text(first["content"].as_str().unwrap(), "One");
    w.ok(&w.owner, "prosemirror:nativeSubmit", native_request(&id, &first, 1, &step));
    let second = native_read_at(&w, &id, None);
    let step = replace_text(second["content"].as_str().unwrap(), "Two");
    w.ok(&w.owner, "prosemirror:nativeSubmit", native_request(&id, &second, 2, &step));
    let last = native_read_at(&w, &id, None);
    let oldest = w
        .app
        .store
        .read(|r| {
            let range = Index::get(Table::DocUpdates, "by_docId")?.eq("docId", id.as_str());
            Ok(take_rows(r.walk(&range, Order::Asc, None)?, 10)
                .into_iter()
                .find(|r| r.get("syncStep").is_some())
                .unwrap())
        })
        .unwrap();
    w.backdate(Table::DocUpdates, str_of(&oldest, "_id"), doc_content::STEP_RETENTION_MS + DAY);
    assert_eq!(native_read_at(&w, &id, Some(&first["baseToken"])), last);
    assert_eq!(native_read_at(&w, &id, Some(&second["baseToken"]))["kind"], "steps");
    w.patch(Table::DocUpdates, str_of(&oldest, "_id"), json!({ "syncStep": null }));
    assert_eq!(native_read_at(&w, &id, Some(&second["baseToken"]))["kind"], "snapshot");
}

#[test]
fn native_first_snapshot_cannot_be_replaced_with_numbered_steps() {
    let (w, _) = shared("native-first-snapshot");
    let page = w.ok(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "title": "Initialising" }));
    let id = page.as_str().unwrap();
    let empty = native_read_at(&w, id, None);
    assert!(empty["content"].is_null());
    assert_eq!(empty["version"], 0);
    due(&w, now_ms() + 1.0);
    let first = native_read_at(&w, id, None);
    assert_eq!(first["version"], 1);
    assert_eq!(native_read_at(&w, id, Some(&empty["baseToken"])), first);
}

#[test]
fn native_probe_preserves_standalone_replies() {
    let (w, id) = typing("native-standalone");
    assert_eq!(native_read_at(&w, &id, None), json!({"kind": "standalone"}));
    assert_eq!(type_as(&w, &w.owner, &id, "Still standalone", &[]).unwrap(), synced());
}

// TS: documentTyping.test.ts:49. t.notices has no counterpart, so "nothing that lists or opens
// pages is woken" is checked as the page row staying exactly as it was.
#[test]
fn typing_stores_steps_at_once_but_writes_the_page_row_once_it_settles_not_per_batch() {
    let (w, id) = typing("typing-settles");
    let before = row(&w, &id);
    for text in ["H", "He", "Hel", "Hell", "Hello"] {
        assert_eq!(type_as(&w, &w.owner, &id, text, &[]).unwrap(), synced());
    }
    assert_eq!(row(&w, &id), before);
    // Every batch is stored: another editor loading the page sees it all.
    let steps = w.ok(&w.owner, "prosemirror:getSteps", json!({ "id": id, "version": 1 }));
    assert!(!steps["steps"].as_array().unwrap().is_empty());
    finish(&w);
    let after = row(&w, &id);
    assert_eq!(after["markdown"], "Hello\n");
    assert_eq!(revision(&after), revision(&before) + 1);
    assert_ne!(after, before);
    let latest = history(&w, &id).remove(0);
    assert_eq!(
        (&latest["revision"], &latest["reason"], &latest["markdown"]),
        (&after["revision"], &json!("human edit"), &json!("Hello\n"))
    );
}

// TS: documentTyping.test.ts:68
#[test]
fn a_guard_taken_before_typing_still_fails_while_the_typing_waits_to_settle() {
    let (w, id) = typing("typing-guard");
    let before = row(&w, &id);
    type_as(&w, &w.owner, &id, "Typed by a person", &[]).unwrap();
    assert_error(
        write(&w, &id, json!({ "markdown": "Stale agent text", "expectedRevision": before["revision"] })),
        "conflict",
        "Document changed; read it again before editing",
    );
    // A read records the typing, so its revision covers what it returns.
    let read = read(&w, &id);
    assert_eq!(read["markdown"], "Typed by a person\n");
    assert_eq!(revision(&read), revision(&before) + 1);
    finish(&w);
    assert_eq!(revision(&row(&w, &id)), revision(&read));
}

// TS: documentTyping.test.ts:86. knowledge.updateMetadata is not ported yet: Priya's stale status
// change is a docs:write with the same guard, and the owner's own one is left out.
#[test]
fn two_people_typing_within_one_window_get_a_revision_each_and_only_the_typist_skips_the_guard() {
    let (w, id) = typing("typing-two-people");
    let (priya, _) = w.join("priya");
    let before = row(&w, &id);
    type_as(&w, &w.owner, &id, "Rohan wrote this", &[]).unwrap();
    type_as(&w, &priya, &id, "Priya rewrote this", &[]).unwrap();
    // Priya's view predates Rohan's recorded typing, so her guarded change is refused.
    let stale = docs_node::write_document(
        &ActionCtx::new(&w.app, Some(&priya)),
        json!({ "docId": id, "markdown": "Stale", "expectedRevision": before["revision"] }),
    );
    assert_error(stale, "conflict", "Document changed; read it again before editing");
    finish(&w);
    let rows = history(&w, &id);
    let (latest, previous) = (&rows[0], &rows[1]);
    assert_eq!((&previous["markdown"], &previous["reason"]), (&json!("Rohan wrote this\n"), &json!("human edit")));
    assert_eq!((&latest["markdown"], &latest["reason"]), (&json!("Priya rewrote this\n"), &json!("human edit")));
    assert_ne!(latest["createdBy"], previous["createdBy"]);
    type_as(&w, &w.owner, &id, "Rohan again", &[]).unwrap();
    finish(&w);
    assert_eq!(row(&w, &id)["markdown"], "Rohan again\n");
}

/// The rows of the page `id` in `table`, oldest first.
fn rows_of(w: &World, table: Table, id: &str) -> Vec<Doc> {
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let rows = w.app.store.read(|r| {
        let rows = r.scan(table, &[("docId", json!(id))], Order::Asc, None)?;
        Ok(rows.visible_take(&anyone, &|_: &Viewer, _: &Doc| true, usize::MAX))
    });
    rows.unwrap().into_iter().map(Visible::into_inner).collect()
}

/// The newest `n` history entries, newest first: who made each and what the page said.
fn entries(w: &World, id: &str, n: usize) -> Vec<(String, String)> {
    let text = |row: &Value, name: &str| row[name].as_str().unwrap().to_owned();
    history(w, id).iter().take(n).map(|row| (text(row, "createdBy"), text(row, "markdown"))).collect()
}

fn entry(member: &str, text: &str) -> (String, String) {
    (member.to_owned(), format!("{text}\n"))
}

/// A paragraph that names `member`.
fn naming(member: &str) -> Value {
    json!({ "id": "named", "type": "paragraph",
            "content": [{ "type": "mention", "props": { "memberId": member, "name": "Tara" } }] })
}

/// Who named someone on the page, for each notice of it.
fn named_by(w: &World, id: &str) -> Vec<String> {
    rows_of(w, Table::Notifications, id).iter().map(|n| str_of(n, "actorId").to_owned()).collect()
}

#[test]
fn people_taking_turns_in_one_wait_get_one_entry_each_with_the_page_as_they_left_it() {
    let (w, id) = typing("typing-turns");
    let (priya, member) = w.join("priya");
    let (before, stored) = (row(&w, &id), history(&w, &id).len());
    for (who, text) in [(&w.owner, "R1"), (&priya, "R1 P1"), (&w.owner, "R2 P1"), (&priya, "R2 P2")] {
        assert_eq!(type_as(&w, who, &id, text, &[]).unwrap(), synced());
        assert_eq!((row(&w, &id), history(&w, &id).len()), (before.clone(), stored), "{text} saved the page");
    }
    finish(&w);
    assert_eq!(history(&w, &id).len(), stored + 2);
    assert_eq!(entries(&w, &id, 2), [entry(&member, "R2 P2"), entry(&w.me, "R2 P1")]);
    let after = row(&w, &id);
    assert_eq!((&after["markdown"], &after["updatedBy"]), (&json!("R2 P2\n"), &json!(member)));
    assert!(rows_of(&w, Table::DocEdits, &id).is_empty());
    // The next wait is recorded in its own time.
    type_as(&w, &w.owner, &id, "R3 P2", &[]).unwrap();
    finish(&w);
    assert_eq!(entries(&w, &id, 1), [entry(&w.me, "R3 P2")]);
}

#[test]
fn many_changes_of_typist_in_one_wait_lose_nobody() {
    let (w, id) = typing("typing-many-turns");
    let ((priya, p), (sam, s)) = (w.join("priya"), w.join("sam"));
    let stored = history(&w, &id).len();
    type_as(&w, &sam, &id, "Sam once", &[]).unwrap();
    for n in 0..8 {
        type_as(&w, &w.owner, &id, &format!("Rohan {n}"), &[]).unwrap();
        type_as(&w, &priya, &id, &format!("Priya {n}"), &[]).unwrap();
    }
    finish(&w);
    assert_eq!(history(&w, &id).len(), stored + 3);
    assert_eq!(entries(&w, &id, 3), [entry(&p, "Priya 7"), entry(&w.me, "Rohan 7"), entry(&s, "Sam once")]);
    assert!(rows_of(&w, Table::DocEdits, &id).is_empty());
}

#[test]
fn a_read_while_two_people_type_records_them_both() {
    let (w, id) = typing("typing-turns-read");
    let (priya, member) = w.join("priya");
    let before = row(&w, &id);
    type_as(&w, &w.owner, &id, "Rohan", &[]).unwrap();
    type_as(&w, &priya, &id, "Rohan and Priya", &[]).unwrap();
    let read = read(&w, &id);
    assert_eq!((&read["markdown"], revision(&read)), (&json!("Rohan and Priya\n"), revision(&before) + 2));
    assert_eq!(entries(&w, &id, 2), [entry(&member, "Rohan and Priya"), entry(&w.me, "Rohan")]);
    finish(&w);
    assert_eq!(revision(&row(&w, &id)), revision(&read));
}

// A person's own waiting typing does not make their view of the page old. Someone else's does.
#[test]
fn a_details_save_from_before_the_typing_is_refused_when_someone_else_typed_too() {
    let (w, id) = typing("typing-turns-details");
    let (priya, _) = w.join("priya");
    let save = |who: &Identity, seen: &Value| {
        let a = json!({ "docId": id, "status": "in_review", "expectedRevision": seen["revision"] });
        w.call(who, "knowledge:updateMetadata", a)
    };
    let seen = row(&w, &id);
    type_as(&w, &w.owner, &id, "Rohan", &[]).unwrap();
    save(&w.owner, &seen).unwrap();
    let seen = row(&w, &id);
    type_as(&w, &priya, &id, "Priya", &[]).unwrap();
    type_as(&w, &w.owner, &id, "Rohan again", &[]).unwrap();
    for who in [&w.owner, &priya] {
        let refused = "Document changed; review its current content before updating metadata";
        assert_error(save(who, &seen), "conflict", refused);
    }
}

#[test]
fn someone_named_while_two_people_type_is_told_by_the_one_who_named_them() {
    let (w, id) = typing("typing-turns-named");
    let ((priya, member), (_, tara)) = (w.join("priya"), w.join("tara"));
    let name = [naming(&tara)];
    // Priya names her between two of the owner's turns.
    type_as(&w, &w.owner, &id, "One", &[]).unwrap();
    type_as(&w, &priya, &id, "One", &name).unwrap();
    type_as(&w, &w.owner, &id, "One two", &name).unwrap();
    finish(&w);
    assert_eq!(named_by(&w, &id), [member.as_str()]);
    // Priya takes the name out, the owner puts it back, and Priya types on.
    type_as(&w, &priya, &id, "One two", &[]).unwrap();
    type_as(&w, &w.owner, &id, "One two", &name).unwrap();
    type_as(&w, &priya, &id, "One two three", &name).unwrap();
    finish(&w);
    assert_eq!(named_by(&w, &id), [member.as_str(), w.me.as_str()]);
    // The owner names her once more, Priya takes that out, and the owner types on.
    let mut again = naming(&tara);
    again["id"] = json!("again");
    type_as(&w, &w.owner, &id, "Four", &[name[0].clone(), again]).unwrap();
    type_as(&w, &priya, &id, "Four", &name).unwrap();
    type_as(&w, &w.owner, &id, "Four five", &name).unwrap();
    finish(&w);
    assert_eq!(named_by(&w, &id), [member.as_str(), w.me.as_str(), w.me.as_str()]);
}

// Another device's rows can move the versions of a shared page, so there each turn is still recorded at once.
#[test]
fn a_change_of_typist_in_a_shared_workspace_is_recorded_at_once() {
    let (w, id) = shared("typing-turns-shared");
    let (priya, member) = w.join("priya");
    let turn = |who: &Identity, nonce: u8, text: &str| {
        let base = native_read_at(&w, &id, None);
        let step = replace_text(base["content"].as_str().unwrap(), text);
        assert_eq!(w.ok(who, "prosemirror:nativeSubmit", native_request(&id, &base, nonce, &step))["kind"], "accepted");
    };
    turn(&w.owner, 1, "Rohan");
    turn(&priya, 2, "Priya");
    assert_eq!(entries(&w, &id, 1), [entry(&w.me, "Rohan")]);
    turn(&w.owner, 3, "Rohan again");
    assert_eq!(entries(&w, &id, 2), [entry(&member, "Priya"), entry(&w.me, "Rohan")]);
    assert_eq!(rows_of(&w, Table::DocEdits, &id).len(), 1);
}

// TS: documentTyping.test.ts:111. The claims are docMedia rows, as filesAccess's check reads them;
// the file's bytes play no part in it.
#[test]
fn typing_cannot_paste_in_a_file_another_page_holds_only_one_of_its_own() {
    let (w, id) = typing("typing-files");
    let other = create(&w, "Other");
    let claimed = |page: &str| {
        let storage = krnl_core::new_id(Table::Storage);
        w.put(
            Table::DocMedia,
            json!({ "workspaceId": w.ws, "docId": page, "storageId": storage, "name": "Image", "size": 3,
                    "contentType": "image/png", "createdBy": w.me }),
        );
        storage
    };
    let image = |storage: &str| json!({ "id": "pasted", "type": "image", "props": { "url": format!("atlas://file/{storage}") } });
    let theirs = claimed(&other);
    assert_error(
        type_as(&w, &w.owner, &id, "Pasted", &[image(&theirs)]),
        "forbidden",
        "That file is attached to another page. Upload it to this page instead.",
    );
    let ours = claimed(&id);
    assert_eq!(type_as(&w, &w.owner, &id, "Pasted", &[image(&ours)]).unwrap(), synced());
}

// TS: documentEditing.test.ts:44
#[test]
fn human_steps_atomically_refresh_content_create_revisions_and_invalidate_stale_agent_writes() {
    let (w, id) = editing("editing-human-steps");
    let before = read(&w, &id);
    let snapshot = snapshot(&w, &id);
    let human = replace_text(snapshot["content"].as_str().expect("a seeded page"), "Human edited the live page");
    let sent = w.call(
        &w.owner,
        "prosemirror:submitSteps",
        json!({ "id": id, "version": before["baseVersion"], "clientId": "human-editor", "steps": [human] }),
    );
    assert_eq!(sent.unwrap(), synced());
    let current = read(&w, &id);
    assert_eq!(revision(&current), revision(&before) + 1);
    assert_eq!(current["baseVersion"].as_i64().unwrap(), before["baseVersion"].as_i64().unwrap() + 1);
    assert_eq!(current["markdown"], "Human edited the live page\n");
    assert_eq!(row(&w, &id)["markdown"], current["markdown"]);
    let latest = history(&w, &id).remove(0);
    assert_eq!(
        (&latest["revision"], &latest["markdown"], &latest["reason"], &latest["blocks"]),
        (&current["revision"], &current["markdown"], &json!("human edit"), &current["blocks"])
    );
    for guard in [json!({ "expectedRevision": before["revision"] }), json!({ "baseVersion": before["baseVersion"] })] {
        let mut a = json!({ "markdown": "Stale replacement" });
        a.as_object_mut().unwrap().extend(guard.as_object().unwrap().clone());
        assert_error(write(&w, &id, a), "conflict", "Document changed; read it again before editing");
    }
    assert_eq!(read(&w, &id)["markdown"], current["markdown"]);
}

// TS: documentEditing.test.ts:213
#[test]
fn snapshot_uploads_cannot_replace_accepted_content_or_advance_the_live_version() {
    let (w, id) = editing("editing-snapshot-upload");
    let before = read(&w, &id);
    let unrelated =
        blocks_node(&json!([{ "id": "unaccepted", "type": "paragraph", "content": "Unaccepted snapshot" }]))
            .unwrap()
            .to_json_string();
    let base = before["baseVersion"].as_i64().unwrap();
    for version in [base, base + 1] {
        assert_error(
            w.call(
                &w.owner,
                "prosemirror:submitSnapshot",
                json!({ "id": id, "version": version, "content": unrelated }),
            ),
            "conflict",
            "Snapshot does not match the live document",
        );
    }
    let after = read(&w, &id);
    assert_eq!(
        (&after["revision"], &after["baseVersion"], &after["blocks"]),
        (&before["revision"], &before["baseVersion"], &before["blocks"])
    );
    // The live page itself, at its own version, is accepted and changes nothing.
    let live = snapshot(&w, &id);
    let same = json!({ "id": id, "version": live["version"], "content": live["content"] });
    assert_eq!(w.ok(&w.owner, "prosemirror:submitSnapshot", same), Value::Null);
    assert_eq!(read(&w, &id), after);
}

fn backdate_content(w: &World, id: &str, age: f64) {
    w.app
        .store
        .write(|t| {
            let range = Index::get(Table::DocUpdates, "by_docId")?.eq("docId", id);
            for update in take_rows(t.walk(&range, Order::Asc, None)?, usize::MAX) {
                let sql = "update docUpdates set created = created - ?1 where id = ?2";
                t.conn().execute(sql, krnl_store::rusqlite::params![age, str_of(&update, "_id")])?;
            }
            Ok(())
        })
        .unwrap();
}

fn missing_steps(result: AppResult<Value>) -> bool {
    matches!(result, Err(AppError::Internal(e)) if e.to_string().starts_with("Missing steps"))
}

// TS: documentEditing.test.ts:487. Today's test moves the clock 15 days on before the last write;
// here the page's rows are moved 15 days back, which is the same to the retention rule.
#[test]
fn steps_past_the_retention_window_are_dropped_once_a_newer_edit_lands() {
    let (w, id) = editing("editing-retention");
    for markdown in ["Edit one", "Edit two"] {
        let current = read(&w, &id);
        write(&w, &id, json!({ "markdown": markdown, "expectedRevision": current["revision"] })).unwrap();
    }
    let steps = w.ok(&w.owner, "prosemirror:getSteps", json!({ "id": id, "version": 1 }));
    assert!(steps["steps"].is_array());
    backdate_content(&w, &id, 15.0 * DAY);
    // Steps are kept until a newer change lands, however old they are.
    assert!(w.call(&w.owner, "prosemirror:getSteps", json!({ "id": id, "version": 1 })).is_ok());
    let current = read(&w, &id);
    write(&w, &id, json!({ "markdown": "Much later", "expectedRevision": current["revision"] })).unwrap();
    assert!(missing_steps(w.call(&w.owner, "prosemirror:getSteps", json!({ "id": id, "version": 1 }))));
    assert!(read(&w, &id)["markdown"].as_str().unwrap().contains("Much later"));
    // The newest change's own steps are still there.
    let latest = read(&w, &id)["baseVersion"].as_i64().unwrap();
    let last = w.ok(&w.owner, "prosemirror:getSteps", json!({ "id": id, "version": latest - 1 }));
    // It says who made it, so an open page can name the caret.
    let writer = format!("person:{}:api", row(&w, &id)["updatedBy"].as_str().unwrap());
    assert_eq!((last["steps"].as_array().unwrap().len(), &last["clientIds"]), (1, &json!([writer])));
}

/// A page as it is written now, with one paragraph of it changed by an AI, leaves the other paragraphs' steps
/// alone: someone typing in one of them still sends to the place they typed in.
#[test]
fn an_edit_through_the_api_touches_only_what_it_changed() {
    let (w, id) = editing("editing-smallest");
    let write_markdown = |markdown: &str| {
        let current = read(&w, &id);
        write(&w, &id, json!({ "markdown": markdown, "expectedRevision": current["revision"] })).unwrap();
    };
    write_markdown("The first line\n\nThe price is seven pounds\n\nThe last line");
    let before = read(&w, &id);
    write_markdown("The first line\n\nThe price is eight pounds\n\nThe last line");
    let after = read(&w, &id);
    let ids = |page: &Value| page["blocks"].as_array().unwrap().iter().map(|b| b["id"].clone()).collect::<Vec<_>>();
    assert_eq!(ids(&after), ids(&before), "every block is still the block it was");
    let sent = w.ok(&w.owner, "prosemirror:getSteps", json!({ "id": id, "version": before["baseVersion"] }));
    let sent = sent["steps"].as_array().unwrap();
    assert_eq!(sent.len(), 1);
    assert!(sent[0].as_str().unwrap().contains(r#""text":"eight""#), "{sent:?}");
    // The same words again are kept in the history and change nothing.
    write_markdown("The first line\n\nThe price is eight pounds\n\nThe last line");
    assert_eq!(read(&w, &id)["markdown"], after["markdown"]);
    assert_eq!(read(&w, &id)["revision"], json!(after["revision"].as_i64().unwrap() + 1));
}

#[test]
fn a_client_id_never_names_someone_else() {
    let (w, id) = editing("editing-client-id");
    let step = replace_text(snapshot(&w, &id)["content"].as_str().unwrap(), "Typed");
    let send = |client: String| {
        let version = read(&w, &id)["baseVersion"].clone();
        w.call(
            &w.owner,
            "prosemirror:submitSteps",
            json!({ "id": id, "version": version, "clientId": client, "steps": [step] }),
        )
    };
    for client in ["agent:someone", "person:someone:1", "person:"] {
        assert_error(send(client.into()), "bad_request", "clientId names someone else");
    }
    let mine = format!("person:{}:1", w.me);
    let version = read(&w, &id)["baseVersion"].clone();
    send(mine.clone()).unwrap();
    let steps = w.ok(&w.owner, "prosemirror:getSteps", json!({ "id": id, "version": version }));
    assert_eq!(steps["clientIds"], json!([mine]));
}

// review-330 finding 4: typing is snapshotted once it settles, and only then does today's
// deleteSteps run, so old steps stay readable while it waits.
#[test]
fn old_steps_go_only_once_newer_typing_settles() {
    let (w, id) = editing("editing-retention-typing");
    backdate_content(&w, &id, 15.0 * DAY);
    type_as(&w, &w.owner, &id, "Typed much later", &[]).unwrap();
    let pending = w.ok(&w.owner, "prosemirror:getSteps", json!({ "id": id, "version": 1 }));
    assert_eq!(pending["steps"].as_array().unwrap().len(), 2);
    finish(&w);
    assert!(missing_steps(w.call(&w.owner, "prosemirror:getSteps", json!({ "id": id, "version": 1 }))));
    let version = read(&w, &id)["baseVersion"].as_i64().unwrap();
    let typed = w.ok(&w.owner, "prosemirror:getSteps", json!({ "id": id, "version": version - 1 }));
    assert_eq!(typed["clientIds"], json!(["editor"]));
}

#[test]
fn typing_a_bold_mention_stores_and_reads_back_its_mark() {
    let (w, id) = typing("typing-bold-mention");
    let (_, version) = live(&w, &w.owner, &id);
    let mention =
        json!({ "type": "mention", "attrs": { "memberId": w.me, "name": "Rohan" }, "marks": [{ "type": "bold" }] });
    let block = json!({ "type": "blockContainer", "attrs": { "id": "bold" },
                        "content": [{ "type": "paragraph", "content": [mention] }] });
    let step = json!({ "stepType": "replace", "from": 1, "to": 1, "slice": { "content": [block] } }).to_string();
    let a = json!({ "id": id, "version": version, "clientId": "editor", "steps": [step] });
    assert_eq!(w.ok(&w.owner, "prosemirror:submitSteps", a), synced());
    assert_eq!(w.ok(&w.owner, "prosemirror:latestVersion", json!({ "id": id })), json!(version + 1));
    let stored = w.app.store.read(|r| Ok(doc_content::live_content(r, &id)?.unwrap())).unwrap();
    assert_eq!(stored.doc.child(0).child(0).child(0).child(0).to_json(), mention);
}

// TS: documentEditing.test.ts:502
#[test]
fn one_person_typing_keeps_one_revision_per_editing_session_while_guards_still_advance() {
    let (w, id) = editing("editing-typing-session");
    let before = read(&w, &id);
    let type_text = |text: &str| {
        let live = read(&w, &id);
        let edit = replace_text(snapshot(&w, &id)["content"].as_str().unwrap(), text);
        let a = json!({ "id": id, "version": live["baseVersion"], "clientId": 4242, "steps": [edit] });
        w.ok(&w.owner, "prosemirror:submitSteps", a);
    };
    let stored = history(&w, &id).len();
    for text in ["H", "He", "Hel", "Hell", "Hello"] {
        type_text(text);
    }
    let after = read(&w, &id);
    // Every batch advances the revision, so a stale expectedRevision is still refused.
    assert_eq!(revision(&after), revision(&before) + 5);
    let rows = history(&w, &id);
    assert_eq!(rows.len(), stored + 1);
    assert_eq!(
        (&rows[0]["revision"], &rows[0]["markdown"], &rows[0]["reason"]),
        (&after["revision"], &json!("Hello\n"), &json!("human edit"))
    );
    assert_error(
        write(&w, &id, json!({ "markdown": "Stale", "expectedRevision": revision(&before) + 1 })),
        "conflict",
        "Document changed; read it again before editing",
    );
    // The write API has the same human caller, so it shares the editor's session.
    let agent = write(&w, &id, json!({ "markdown": "Agent line", "expectedRevision": after["revision"] })).unwrap();
    type_text("Person again");
    assert_eq!(history(&w, &id).len(), stored + 1);
    // After the session window, the same person's edits are a new snapshot too.
    close_session(&w, &id, 11.0 * 60_000.0);
    type_text("Much later");
    assert_eq!(history(&w, &id).len(), stored + 2);
    assert_eq!(revision(&read(&w, &id)), revision(&agent) + 2);
    // A number clientId is kept as one.
    let version = read(&w, &id)["baseVersion"].as_i64().unwrap();
    let last = w.ok(&w.owner, "prosemirror:getSteps", json!({ "id": id, "version": version - 1 }));
    assert_eq!(last["clientIds"], json!([4242]));
}

// TS: documentRevisions.test.ts:255
#[test]
fn a_human_editor_and_human_write_api_share_a_session_and_empty_step_batches_do_not_advance_guards() {
    let (w, id) = typing("revisions-shared-session");
    let before = read(&w, &id);
    let empty = json!({ "id": id, "version": before["baseVersion"], "clientId": "human", "steps": [] });
    assert_eq!(w.ok(&w.owner, "prosemirror:submitSteps", empty), synced());
    assert_eq!(revision(&read(&w, &id)), revision(&before));
    for text in ["H", "He", "Hello"] {
        let current = read(&w, &id);
        let live = parse_document(snapshot(&w, &id)["content"].as_str().unwrap()).unwrap();
        let step = replacement(&live, json!([{ "id": "human", "type": "paragraph", "content": text }]));
        let a = json!({ "id": id, "version": current["baseVersion"], "clientId": "human", "steps": [step] });
        w.ok(&w.owner, "prosemirror:submitSteps", a);
    }
    let typed = read(&w, &id);
    w.ok(
        &w.owner,
        "docs:write",
        json!({ "docId": id, "mode": "append", "markdown": "API edit", "expectedRevision": typed["revision"] }),
    );
    assert_eq!(history(&w, &id).len(), 2);
    assert_eq!(revision(&read(&w, &id)), revision(&before) + 4);
}

// The desktop walk (KOB-187): a new page renamed, typed in, typed in again once the first typing had
// settled, then restored to revision 1 the way the Revisions tab does it. Today's backend, run on the
// same calls, lists 1, then 2 and 1, then 3 and 1 (the second typing joins the first's session row,
// prosemirror.ts:131-157, so revision 2 is no longer listed), then 4 and 3 and 1. The tab's count is
// the length of the same first page (DocContextRail.tsx:71).
#[test]
fn a_page_renamed_typed_in_twice_and_restored_lists_its_revisions_as_today() {
    let (w, id) = typing("revisions-walk");
    let listed = || {
        let opts = json!({ "numItems": 20, "cursor": null });
        let page = w.ok(&w.owner, "knowledge:revisions", json!({ "docId": id, "paginationOpts": opts }));
        let rows = page["page"].as_array().unwrap().iter();
        rows.map(|r| (revision(r), r["kind"].as_str().unwrap().to_owned())).collect::<Vec<_>>()
    };
    let kinds = |rows: &[(i64, &str)]| rows.iter().map(|(n, k)| (*n, (*k).to_owned())).collect::<Vec<_>>();
    assert_eq!(listed(), kinds(&[(1, "created")]));
    w.ok(&w.owner, "docs:update", json!({ "docId": id, "title": "Plan" }));
    assert_eq!(listed(), kinds(&[(1, "created")]));
    type_as(&w, &w.owner, &id, "Hello", &[]).unwrap();
    finish(&w);
    assert_eq!(listed(), kinds(&[(2, "edit"), (1, "created")]));
    type_as(&w, &w.owner, &id, "Hello world", &[]).unwrap();
    finish(&w);
    assert_eq!(listed(), kinds(&[(3, "edit"), (1, "created")]));
    let latest = w.ok(&w.owner, "knowledge:exportPage", json!({ "docId": id }));
    let a = json!({ "docId": id, "revision": 1, "expectedRevision": latest["revision"], "baseVersion": latest["baseVersion"] });
    assert_eq!(revision(&w.ok(&w.owner, "docs:restore", a)), 4);
    assert_eq!(listed(), kinds(&[(4, "restore"), (3, "edit"), (1, "created")]));
}

fn set_docs_access(w: &World, member: &str, level: &str) {
    w.app
        .store
        .write(|wr| {
            let eq = [("memberId", json!(member)), ("projectId", Value::Null)];
            let grant = crate::access::unique(wr, Table::Grants, &eq)?.unwrap();
            let perms = json!({ "docs": level, "chat": "edit", "issues": "edit", "boards": "edit", "agents": "view" });
            wr.patch(Table::Grants, str_of(&grant, "_id"), fields(json!({ "perms": perms })))?;
            Ok(())
        })
        .unwrap();
}

// TS: prosemirror.ts:455 checkRead and checkWrite, and folders.security.test.ts:102. Each refusal
// is documentAccess's.
#[test]
fn reads_need_view_access_and_writes_edit_access_with_documentaccess_refusals() {
    let (w, id) = typing("sync-access");
    let (priya, member) = w.join("priya");
    let sam = person("sam");
    w.ok(&sam, "users:ensure", json!({}));
    let (doc, version) = live(&w, &w.owner, &id);
    let step = replacement(&doc, json!([{ "id": "typed", "type": "paragraph", "content": "Hi" }]));
    let reads = [
        ("prosemirror:getSnapshot", json!({ "id": id })),
        ("prosemirror:latestVersion", json!({ "id": id })),
        ("prosemirror:getSteps", json!({ "id": id, "version": version })),
    ];
    let writes = [
        ("prosemirror:submitSnapshot", json!({ "id": id, "version": version, "content": doc.to_json_string() })),
        ("prosemirror:submitSteps", json!({ "id": id, "version": version, "clientId": "p", "steps": [step] })),
    ];
    for (path, a) in reads.iter().chain(&writes) {
        assert_error(w.call(&sam, path, a.clone()), "forbidden", "You are not in this workspace");
    }
    set_docs_access(&w, &member, "none");
    for (path, a) in &reads {
        assert_error(w.call(&priya, path, a.clone()), "forbidden", "You cannot read this doc");
    }
    set_docs_access(&w, &member, "view");
    for (path, a) in &reads {
        w.ok(&priya, path, a.clone());
    }
    for (path, a) in &writes {
        assert_error(w.call(&priya, path, a.clone()), "forbidden", "You cannot edit this doc");
    }
    set_docs_access(&w, &member, "edit");
    for (path, a) in &writes {
        w.ok(&priya, path, a.clone());
    }
    // An id of no page, or of another table, names no doc.
    for missing in [krnl_core::new_id(Table::Docs), w.ws.clone(), "not an id".into()] {
        let a = json!({ "id": missing });
        assert_error(w.call(&w.owner, "prosemirror:getSnapshot", a), "not_found", "No such doc");
    }
    // An archived page is read but not written.
    w.ok(&w.owner, "docs:update", json!({ "docId": id, "archived": true }));
    w.ok(&w.owner, "prosemirror:latestVersion", json!({ "id": id }));
    let (doc, version) = live(&w, &w.owner, &id);
    let a = json!({ "id": id, "version": version, "content": doc.to_json_string() });
    assert_error(w.call(&w.owner, "prosemirror:submitSnapshot", a), "not_found", "No such doc");
}

// TS: prosemirror.ts:493-499, and the component's getSteps (lib.ts:219) for the steps it hands out.
#[test]
fn submit_steps_checks_its_version_and_hands_back_newer_steps_to_rebase_on() {
    let (w, id) = typing("sync-versions");
    let (doc, version) = live(&w, &w.owner, &id);
    assert_eq!(version, 1);
    let step = |text: &str| replacement(&doc, json!([{ "id": "typed", "type": "paragraph", "content": text }]));
    let submit = |version: Value, step: String| {
        w.call(
            &w.owner,
            "prosemirror:submitSteps",
            json!({ "id": id, "version": version, "clientId": "a", "steps": [step] }),
        )
    };
    for bad in [json!(-1), json!(1.5)] {
        assert_error(submit(bad, step("x")), "bad_request", "Invalid document revision or version");
    }
    for bad in [json!(0), json!(2)] {
        assert_error(submit(bad, step("x")), "conflict", "Invalid document step version");
    }
    let first = step("First");
    assert_eq!(submit(json!(1), first.clone()).unwrap(), synced());
    assert_eq!(w.ok(&w.owner, "prosemirror:latestVersion", json!({ "id": id })), json!(2));
    // A batch built on version 1 gets the step it missed, and is not stored.
    let rebase = submit(json!(1), step("Second")).unwrap();
    assert_eq!(rebase, json!({ "status": "needs-rebase", "steps": [first], "clientIds": ["a"] }));
    assert_eq!(w.ok(&w.owner, "prosemirror:latestVersion", json!({ "id": id })), json!(2));
    let steps = w.ok(&w.owner, "prosemirror:getSteps", json!({ "id": id, "version": 1 }));
    assert_eq!(steps, json!({ "steps": [first], "clientIds": ["a"], "version": 2 }));
    let none = w.ok(&w.owner, "prosemirror:getSteps", json!({ "id": id, "version": 2 }));
    assert_eq!(none, json!({ "steps": [], "clientIds": [], "version": 2 }));
    // Version 1 is the page's first snapshot, not a step: asking from before it is today's error.
    let missing = w.call(&w.owner, "prosemirror:getSteps", json!({ "id": id, "version": 0 })).unwrap_err();
    assert_eq!(missing.to_string(), "Missing steps 1...1");
    // Steps that do not apply to the live page are refused and change nothing.
    let wrong = r#"{"stepType":"replace","from":9999,"to":9999}"#;
    assert_error(submit(json!(2), wrong.into()), "bad_request", "Invalid document steps");
    assert_error(submit(json!(2), "not json".into()), "bad_request", "Invalid document steps");
    assert_eq!(w.ok(&w.owner, "prosemirror:latestVersion", json!({ "id": id })), json!(2));
    // A block put in at the top, as the side-by-side script types, with only its id among its attrs.
    let insert = r#"{"stepType":"replace","from":1,"to":1,"slice":{"content":[{"type":"blockContainer","attrs":{"id":"top"},"content":[{"type":"paragraph","content":[{"type":"text","text":"On top"}]}]}]}}"#;
    assert_eq!(submit(json!(2), insert.into()).unwrap(), synced());
    let (doc, _) = live(&w, &w.owner, &id);
    assert_eq!(document_blocks(&doc).unwrap()[0]["id"], "top");
}

// TS: the component's getSnapshot (lib.ts:124) over the snapshots prosemirror.ts takes: the original,
// and the newest, which typing that waits to settle has not reached yet.
#[test]
fn get_snapshot_gives_the_newest_snapshot_which_waits_for_typing_to_settle() {
    let (w, id) = typing("sync-snapshots");
    let original = snapshot(&w, &id);
    assert_eq!(original["version"], 1);
    type_as(&w, &w.owner, &id, "Pending", &[]).unwrap();
    // The typing is stored as steps after the snapshot the page had.
    assert_eq!(snapshot(&w, &id), original);
    let (doc, version) = live(&w, &w.owner, &id);
    assert_eq!((document_blocks(&doc).unwrap()[0]["id"].clone(), version), (json!("typed"), 2));
    finish(&w);
    let settled = snapshot(&w, &id);
    assert_eq!(settled["version"], 2);
    assert_eq!(parse_document(settled["content"].as_str().unwrap()).unwrap().to_json_string(), doc.to_json_string());
    let at = |version: Value| w.ok(&w.owner, "prosemirror:getSnapshot", json!({ "id": id, "version": version }));
    assert_eq!(at(json!(5)), settled);
    assert_eq!(at(json!(2)), settled);
    // Older than the newest: today keeps only the original besides it.
    assert_eq!(at(json!(1.5)), original);
    assert_eq!(at(json!(1)), original);
    assert_eq!(at(json!(0)), json!({ "content": null }));
    // A page with no content yet has no snapshot and no version.
    let empty = w.ok(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "title": "Not seeded yet" }));
    let empty = empty.as_str().unwrap();
    assert_eq!(w.ok(&w.owner, "prosemirror:getSnapshot", json!({ "id": empty })), json!({ "content": null }));
    assert_eq!(w.ok(&w.owner, "prosemirror:latestVersion", json!({ "id": empty })), Value::Null);
}

/// Every change to a page is a row, and a long page has thousands. The editor asks for these at every key that
/// someone else types, and when it opens a page.
#[test]
fn get_steps_and_get_snapshot_read_each_row_of_the_page_once() {
    let (w, id) = typing("sync-reads-once");
    for n in 0..40 {
        type_as(&w, &w.owner, &id, &format!("Typed {n}"), &[]).unwrap();
    }
    finish(&w);
    let sql = "select count(*), sum(length(cast(doc as blob))) from docUpdates where json_extract(doc, '$.docId') = ?1";
    let (rows, held): (usize, usize) =
        w.app.store.read(|r| Ok(r.conn().query_row(sql, [&id], |row| Ok((row.get(0)?, row.get(1)?)))?)).unwrap();
    assert_eq!(rows, 41);
    for (path, version, answered) in [
        ("prosemirror:getSteps", json!(1), 41),
        ("prosemirror:getSteps", json!(40), 41),
        ("prosemirror:getSnapshot", json!(41), 41),
        ("prosemirror:getSnapshot", json!(1), 1),
    ] {
        let ask = json!({ "id": id, "version": version });
        let (got, read) = krnl_store::test_support::decoded(|| w.ok(&w.owner, path, ask));
        assert_eq!(got["version"], json!(answered), "{path} at {version}");
        // The rest is the page's own row and who is asking, which are far smaller than its changes.
        assert!((held..held * 3 / 2).contains(&read), "{path} at {version} read {read} bytes for rows of {held}");
    }
}

#[test]
fn recording_several_people_reads_each_row_of_the_page_once() {
    let (w, id) = typing("typing-turns-reads-once");
    let ((priya, _), (sam, _)) = (w.join("priya"), w.join("sam"));
    for n in 0..40 {
        type_as(&w, &w.owner, &id, &format!("Typed {n}"), &[]).unwrap();
    }
    finish(&w);
    let stored = history(&w, &id).len();
    for who in [&sam, &priya, &w.owner] {
        type_as(&w, who, &id, &format!("Typed by {}", who.name), &[]).unwrap();
    }
    let sql = "select sum(length(cast(doc as blob))) from docUpdates where json_extract(doc, '$.docId') = ?1";
    let held: usize = w.app.store.read(|r| Ok(r.conn().query_row(sql, [&id], |row| row.get(0))?)).unwrap();
    let settle = || w.app.store.write(|wr| Ok(settle_edits(&Ctx::new(&w.app, &w.owner), wr, &id)?));
    let (settled, read) = krnl_store::test_support::decoded(settle);
    assert!(settled.unwrap().unwrap().by.is_none());
    assert_eq!(history(&w, &id).len(), stored + 3);
    assert!((held..held * 3 / 2).contains(&read), "read {read} bytes for rows of {held}");
}

/// Saving a large page was slow because each save made and read whole copies of it many times, and read up to 64
/// old versions to find the newest.
#[test]
fn a_save_shows_the_page_once_and_reads_no_more_when_the_history_is_long() {
    let (w, id) = typing("prosemirror-save-work");
    let rows: String = (0..200).map(|n| format!("| name {n} | value {n} |\n")).collect();
    let save = |n: usize| {
        let markdown = format!("Save {n}\n\n| a | b |\n| --- | --- |\n{rows}");
        let expected = revision(&read(&w, &id));
        SHOWN.with(|n| n.set(0));
        let arguments = json!({ "markdown": markdown, "expectedRevision": expected });
        let (saved, decoded) = krnl_store::test_support::decoded(|| write(&w, &id, arguments));
        assert_eq!(saved.unwrap()["markdown"].as_str().unwrap().trim_end(), markdown.trim_end());
        assert_eq!(SHOWN.with(std::cell::Cell::get), 1);
        close_session(&w, &id, EDIT_SESSION_MS);
        decoded
    };
    save(0);
    let page = row(&w, &id).to_string().len();
    let early = save(1);
    for n in 2..30 {
        save(n);
    }
    let late = save(30);
    assert_eq!(history(&w, &id).len(), 32);
    assert!(early < 6 * page, "a save read {early} bytes for a page of {page}");
    assert!(late < early + page, "a save read {late} bytes with a long history and {early} with a short one");
}
