//! Imported editor content rebuilt as hub/convex/prosemirror.ts `liveDocument` reads it, then
//! stored as `docUpdates`. Pages and imported rows are made directly, without the docs API.

use krnl_core::{AppError, Table};
use krnl_docs::blocknote::markdown_to_blocks;
use krnl_docs::document::{blocks_node, check_document, document_markdown, parse_document};
use krnl_docs::pm::model::Node;
use krnl_docs::pm::step::Step;
use krnl_docs::pm::transform::Transform;
use krnl_store::rusqlite::params;
use serde_json::{json, Value};

use super::{check_rows, doc_content, get_steps, live_document, move_in, move_in_page, DELTAS, SNAPSHOTS};
use crate::functions::now_ms;
use crate::functions::world::World;

fn page(w: &World) -> String {
    w.put(
        Table::Docs,
        json!({ "workspaceId": w.ws, "title": "Page", "markdown": "", "archived": false,
                "createdBy": w.me, "updatedBy": w.me, "updatedAt": 0 }),
    )
}

fn content(md: &str) -> String {
    blocks_node(&json!(markdown_to_blocks(md).unwrap())).unwrap().to_json_string()
}

fn imported(w: &World, table: &str, doc: Value) {
    let id = format!("move-in-{}", rand::random::<u64>());
    w.app
        .store
        .write(|t| {
            Ok(t.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, ?3, ?4, ?5)",
                params![id, table, 0.0, doc.to_string(), w.ws],
            )?)
        })
        .unwrap();
}

fn snapshot(w: &World, page: &str, version: i64, content: &str) {
    imported(w, SNAPSHOTS, json!({ "id": page, "version": version, "content": content }));
}

#[test]
fn moving_one_page_does_not_scan_other_pages_editor_rows() {
    use krnl_store::rusqlite::ffi::sqlite3_progress_handler;
    use std::cell::Cell;
    use std::ffi::{c_int, c_void};

    thread_local! { static HUNDREDS_OF_STEPS: Cell<u32> = const { Cell::new(0) }; }
    unsafe extern "C" fn count_steps(_: *mut c_void) -> c_int {
        HUNDREDS_OF_STEPS.with(|count| count.set(count.get() + 1));
        0
    }

    let w = World::new("doc-move-in-index");
    let id = page(&w);
    let original = content("Imported");
    snapshot(&w, &id, 1, &original);
    let edit = insertion(3, "New ");
    delta(&w, &id, 2, std::slice::from_ref(&edit), json!("test"));
    w.app
        .store
        .write(|t| {
            t.conn().execute(
                "with recursive filler(n) as (select 1 union all select n + 1 from filler where n < 2000)
                 insert into importedRows (id, tbl, created, doc, workspaceId)
                 select tbl || n, tbl, n, json_object('id', 'other-' || n), ?3
                 from filler cross join (select ?1 as tbl union all select ?2)",
                params![SNAPSHOTS, DELTAS, w.ws],
            )?;
            HUNDREDS_OF_STEPS.set(0);
            // The writer owns the connection here and the callback uses only thread-local state.
            let conn = unsafe { t.conn().handle() };
            unsafe { sqlite3_progress_handler(conn, 100, Some(count_steps), std::ptr::null_mut()) };
            let moved = move_in_page(t, &id);
            unsafe { sqlite3_progress_handler(conn, 0, None, std::ptr::null_mut()) };
            Ok(moved?)
        })
        .unwrap();

    let (moved, version) = live(&w, &id);
    assert_eq!(moved.to_json_string(), apply(&original, &[edit]).to_json_string());
    assert_eq!(version, 2);
    assert!(held(&w, &id).is_empty());
    let steps = HUNDREDS_OF_STEPS.get() * 100;
    assert!(steps < 10_000, "moving one page took at least {steps} SQLite VM steps");
}

fn delta(w: &World, page: &str, version: i64, steps: &[String], client_id: Value) {
    imported(w, DELTAS, json!({ "id": page, "version": version, "steps": steps, "clientId": client_id }));
}

fn insertion(at: i64, text: &str) -> String {
    json!({ "stepType": "replace", "from": at, "to": at,
            "slice": { "content": [{ "type": "text", "text": text }] } })
    .to_string()
}

fn apply(content: &str, steps: &[String]) -> Node {
    let mut transform = Transform::new(parse_document(content).unwrap());
    for step in steps {
        transform.step(&Step::from_json(&serde_json::from_str(step).unwrap()).unwrap()).unwrap();
    }
    transform.doc
}

fn run(w: &World) {
    let result = w.app.store.write(|t| move_in(&w.app, t, json!({})).map_err(anyhow::Error::from)).unwrap();
    assert_eq!(result, Value::Null);
}

fn live(w: &World, page: &str) -> (Node, i64) {
    w.app
        .store
        .read(|r| {
            let live = doc_content::live_content(r, page)?.expect("the page has content");
            assert_eq!(doc_content::latest_version(r, page)?, Some(live.version));
            Ok((live.doc, live.version))
        })
        .unwrap()
}

fn unconverted(w: &World, page: &str) {
    w.app
        .store
        .read(|r| {
            assert!(doc_content::live_content(r, page)?.is_none());
            assert_eq!(doc_content::latest_version(r, page)?, None);
            Ok(())
        })
        .unwrap();
}

fn held(w: &World, page: &str) -> Vec<(String, String, String)> {
    w.app
        .store
        .read(|r| {
            let mut stmt = r
                .conn()
                .prepare("select id, tbl, doc from importedRows where json_extract(doc, '$.id') = ?1 order by id")?;
            let rows = stmt.query_map([page], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
        .unwrap()
}

fn updates(w: &World, page: &str) -> Vec<(String, String)> {
    w.app
        .store
        .read(|r| {
            let mut stmt = r
                .conn()
                .prepare("select id, doc from docUpdates where json_extract(doc, '$.docId') = ?1 order by id")?;
            let rows = stmt.query_map([page], |row| Ok((row.get(0)?, row.get(1)?)))?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
        .unwrap()
}

fn follow_ups(w: &World) -> Vec<Value> {
    w.app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare(
                "select doc from _scheduled_functions where json_extract(doc, '$.name') = 'docContent:moveIn' order by id",
            )?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
        })
        .unwrap()
}

fn failure(w: &World, page: &str) -> AppError {
    w.app
        .store
        .read(|r| match live_document(r, page, &w.ws) {
            Err(error) => Ok(error),
            Ok(_) => panic!("rebuilding should fail"),
        })
        .unwrap()
}

fn conflict(error: AppError, expected: &str) {
    match error {
        AppError::App { code, message } => {
            assert_eq!(code, "conflict");
            assert_eq!(message, expected);
        }
        other => panic!("Expected a conflict, got {other:?}"),
    }
}

#[test]
fn a_snapshot_moves_in_at_its_version_and_a_second_run_changes_nothing() {
    let w = World::new("move-in-snapshot");
    let page = page(&w);
    let saved = content("Hello, world!");
    snapshot(&w, &page, 9, &saved);
    snapshot(&w, &page, 1, &content("Older content"));
    imported(&w, "boards", json!({ "id": page, "title": "Keep this board", "workspaceId": w.ws }));
    let boards: Vec<_> = held(&w, &page).into_iter().filter(|(_, table, _)| table == "boards").collect();

    run(&w);

    let (doc, version) = live(&w, &page);
    assert_eq!(doc.to_json(), parse_document(&saved).unwrap().to_json());
    // TS: hub/convex/lib/blocknote.ts:307 escapeText also escapes exclamation marks.
    assert_eq!(document_markdown(&doc).unwrap(), "Hello, world\\!\n");
    assert_eq!(version, 9);
    assert_eq!(held(&w, &page), boards);
    let before = updates(&w, &page);
    assert_eq!(before.len(), 1);
    let stored: Value = serde_json::from_str(&before[0].1).unwrap();
    assert_eq!(stored["workspaceId"], w.ws);
    assert_eq!(stored["steps"], 9);
    assert!(follow_ups(&w).is_empty());

    run(&w);

    assert_eq!(updates(&w, &page), before);
    assert_eq!(held(&w, &page), boards);
    assert!(follow_ups(&w).is_empty());
}

#[test]
fn an_overlapping_delta_is_cut_after_the_snapshot_and_the_remaining_steps_keep_their_order() {
    let w = World::new("move-in-overlap");
    let page = page(&w);
    let saved = content("a23");
    snapshot(&w, &page, 3, &saved);
    snapshot(&w, &page, 1, &content("a"));
    let steps: Vec<_> = (2..=7).map(|version| insertion(version + 2, &version.to_string())).collect();
    // Stored out of order. Versions 2 and 3 are already in the snapshot.
    delta(&w, &page, 7, &steps[4..], json!(0));
    delta(&w, &page, 5, &steps[..4], json!("earlier"));
    let expected = apply(&saved, &steps[2..]);
    let (fetched, clients, version) = w.app.store.read(|r| get_steps(r, &page, &w.ws, 3)).unwrap();
    assert_eq!(fetched, steps[2..]);
    assert_eq!(clients, vec![json!("earlier"), json!("earlier"), json!(0), json!(0)]);
    assert_eq!(version, 7);

    run(&w);

    let (doc, version) = live(&w, &page);
    assert_eq!(doc.to_json(), expected.to_json());
    assert_eq!(document_markdown(&doc).unwrap(), "a234567\n");
    assert_eq!(version, 7);
    assert!(held(&w, &page).is_empty());
}

#[test]
fn existing_doc_updates_and_their_imported_rows_are_kept_even_at_version_zero() {
    let w = World::new("move-in-existing");
    for version in [0, 4] {
        let page = page(&w);
        let current = parse_document(&content("Current content")).unwrap();
        w.app.store.write(|t| Ok(doc_content::write_content(t, &page, &w.ws, None, &current, version)?)).unwrap();
        snapshot(&w, &page, 8, &content("Imported content"));
        delta(&w, &page, 9, &[insertion(3, "x")], json!("client"));
        let before = (updates(&w, &page), held(&w, &page));

        run(&w);

        let (doc, latest) = live(&w, &page);
        assert_eq!(doc.to_json(), current.to_json());
        assert_eq!(latest, version);
        assert_eq!((updates(&w, &page), held(&w, &page)), before);
    }
}

#[test]
fn missing_steps_leave_the_page_for_a_retry_and_do_not_stop_another_page() {
    let w = World::new("move-in-missing-steps");
    let broken = page(&w);
    let saved = content("broken");
    snapshot(&w, &broken, 1, &saved);
    delta(&w, &broken, 4, &[insertion(5, "D")], json!("client"));
    let before = held(&w, &broken);
    let other = page(&w);
    snapshot(&w, &other, 2, &content("Healthy"));
    let error = failure(&w, &broken);
    assert!(matches!(&error, AppError::Internal(_)));
    assert_eq!(error.to_string(), "Missing steps 2...3");

    run(&w);

    unconverted(&w, &broken);
    assert_eq!(held(&w, &broken), before);
    assert_eq!(live(&w, &other).1, 2);
    assert!(held(&w, &other).is_empty());

    let missing = [insertion(3, "B"), insertion(4, "C")];
    delta(&w, &broken, 3, &missing, json!("client"));
    run(&w);

    let expected = apply(&saved, &[missing[0].clone(), missing[1].clone(), insertion(5, "D")]);
    let (doc, version) = live(&w, &broken);
    assert_eq!(doc.to_json(), expected.to_json());
    assert_eq!(version, 4);
    assert!(held(&w, &broken).is_empty());
}

#[test]
fn a_missing_docs_row_and_deltas_without_a_snapshot_are_left_alone() {
    let w = World::new("move-in-no-page");
    let missing = krnl_core::new_id(Table::Docs);
    snapshot(&w, &missing, 1, &content("No page"));
    delta(&w, &missing, 2, &[insertion(3, "x")], json!("client"));
    let no_snapshot = page(&w);
    delta(&w, &no_snapshot, 2, &[insertion(3, "x")], json!("client"));
    conflict(failure(&w, &no_snapshot), "Document is being initialized; try again");
    let before = (held(&w, &missing), held(&w, &no_snapshot));

    run(&w);
    run(&w);

    unconverted(&w, &missing);
    unconverted(&w, &no_snapshot);
    assert_eq!((held(&w, &missing), held(&w, &no_snapshot)), before);
    assert!(follow_ups(&w).is_empty());
}

#[test]
fn an_older_delta_is_inconsistent_even_when_the_snapshot_has_a_newer_version() {
    let w = World::new("move-in-inconsistent");
    let page = page(&w);
    snapshot(&w, &page, 3, &content("Snapshot"));
    delta(&w, &page, 0, &[], json!("client"));
    conflict(failure(&w, &page), "Document version is inconsistent");
    let before = held(&w, &page);

    run(&w);

    unconverted(&w, &page);
    assert_eq!(held(&w, &page), before);
}

#[test]
fn steps_that_advance_past_latest_fail_with_todays_conflict() {
    let w = World::new("move-in-incomplete");
    let page = page(&w);
    snapshot(&w, &page, 1, &content("Snapshot"));
    delta(&w, &page, 2, &[insertion(3, "a")], json!("client"));
    delta(&w, &page, 3, &[insertion(3, "b"), insertion(3, "c")], json!("client"));
    conflict(failure(&w, &page), "Document steps are incomplete");
    let before = held(&w, &page);

    run(&w);

    unconverted(&w, &page);
    assert_eq!(held(&w, &page), before);
}

#[test]
fn invalid_snapshot_json_steps_transforms_and_final_documents_are_all_kept() {
    let w = World::new("move-in-invalid");
    let bad_snapshot = page(&w);
    snapshot(&w, &bad_snapshot, 1, "");
    let mut broken = vec![bad_snapshot.clone()];
    for step in [
        "{".to_owned(),
        json!({ "stepType": "unknown" }).to_string(),
        insertion(100_000, "outside"),
        json!({ "stepType": "attr", "pos": 1, "attr": "id", "value": "" }).to_string(),
    ] {
        let page = page(&w);
        snapshot(&w, &page, 1, &content("Valid snapshot"));
        delta(&w, &page, 2, &[step], json!("client"));
        broken.push(page);
    }
    let before: Vec<_> = broken.iter().map(|page| held(&w, page)).collect();
    match failure(&w, &bad_snapshot) {
        AppError::App { code, message } => {
            assert_eq!(code, "bad_request");
            assert_eq!(message, "Invalid document content");
        }
        error => panic!("Expected invalid snapshot content, got {error:?}"),
    }
    for page in &broken[1..4] {
        assert!(matches!(failure(&w, page), AppError::Internal(_)));
    }
    match failure(&w, &broken[4]) {
        AppError::App { code, message } => {
            assert_eq!(code, "bad_request");
            assert_eq!(message, "Block IDs must be nonempty and unique");
        }
        error => panic!("Expected an invalid final document, got {error:?}"),
    }
    let other = page(&w);
    snapshot(&w, &other, 1, &content("Healthy"));

    run(&w);

    for (page, before) in broken.iter().zip(before) {
        unconverted(&w, page);
        assert_eq!(held(&w, page), before);
    }
    assert_eq!(document_markdown(&live(&w, &other).0).unwrap(), "Healthy\n");
    assert!(held(&w, &other).is_empty());
}

#[test]
fn every_delta_is_replayed_without_the_live_read_page_or_edit_batch_limits() {
    let w = World::new("move-in-all-deltas");
    let page = page(&w);
    let saved = content("a😀b");
    snapshot(&w, &page, 1, &saved);
    let mut steps = Vec::new();
    for batch in (0..110).rev() {
        let batch_steps: Vec<_> = (0..10).map(|_| insertion(6, "x")).collect();
        delta(&w, &page, 1 + (batch + 1) * 10, &batch_steps, json!(batch));
        steps.extend(batch_steps);
    }
    let expected = apply(&saved, &steps);

    run(&w);

    let (doc, version) = live(&w, &page);
    assert_eq!(doc.to_json(), expected.to_json());
    assert_eq!(document_markdown(&doc).unwrap(), format!("a😀{}b\n", "x".repeat(1100)));
    assert_eq!(version, 1101);
    assert!(held(&w, &page).is_empty());
}

#[test]
fn writing_content_and_removing_imported_rows_roll_back_together() {
    let w = World::new("move-in-atomic");
    let page = page(&w);
    snapshot(&w, &page, 1, &content("Atomic"));
    let before = held(&w, &page);

    let result: anyhow::Result<()> = w.app.store.write(|t| {
        move_in(&w.app, t, json!({}))?;
        anyhow::bail!("Roll back this write");
    });

    assert!(result.is_err());
    unconverted(&w, &page);
    assert_eq!(held(&w, &page), before);
    run(&w);
    assert_eq!(live(&w, &page).1, 1);
    assert!(held(&w, &page).is_empty());
}

#[test]
fn fifty_one_pages_schedule_a_follow_up_that_moves_the_last_page() {
    let w = World::new("move-in-batches");
    let saved = content("Batch");
    let pages: Vec<_> = (0..51)
        .map(|_| {
            let page = page(&w);
            snapshot(&w, &page, 1, &saved);
            snapshot(&w, &page, 2, &saved);
            page
        })
        .collect();
    let before = now_ms();

    run(&w);

    let after = now_ms();
    let converted = pages.iter().filter(|page| !updates(&w, page).is_empty()).count();
    assert_eq!(converted, 50);
    // In page id order: the run hands on after the last page it looked at.
    let mut sorted = pages.clone();
    sorted.sort();
    let left: Vec<_> = pages.iter().filter(|page| !held(&w, page).is_empty()).collect();
    assert_eq!(left, vec![&sorted[50]]);
    assert_eq!(held(&w, left[0]).len(), 2);
    unconverted(&w, left[0]);
    let jobs = follow_ups(&w);
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0]["name"], "docContent:moveIn");
    assert_eq!(jobs[0]["args"], json!([{ "after": sorted[49] }]));
    assert_eq!(jobs[0]["state"], json!({ "kind": "pending" }));
    let scheduled = jobs[0]["scheduledTime"].as_f64().unwrap();
    assert!(scheduled >= before && scheduled <= after);

    w.app.store.write(|t| move_in(&w.app, t, jobs[0]["args"][0].clone()).map_err(anyhow::Error::from)).unwrap();

    for page in &pages {
        let (doc, version) = live(&w, page);
        assert_eq!(doc.to_json(), parse_document(&saved).unwrap().to_json());
        assert_eq!(version, 2);
        assert_eq!(updates(&w, page).len(), 1);
        assert!(held(&w, page).is_empty());
    }
    assert_eq!(follow_ups(&w), jobs);
}

#[test]
fn a_whole_batch_of_skipped_pages_does_not_hold_up_the_pages_after_it() {
    let w = World::new("move-in-skipped");
    let saved = content("After the skipped");
    // Fifty pages with no `docs` row, whose ids come before any real id ('!' sorts before every
    // letter and digit), and one real page after them.
    for n in 0..50 {
        snapshot(&w, &format!("!skipped{n:02}"), 1, &saved);
    }
    let real = page(&w);
    snapshot(&w, &real, 1, &saved);

    run(&w);

    unconverted(&w, &real);
    let jobs = follow_ups(&w);
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0]["args"], json!([{ "after": "!skipped49" }]));

    w.app.store.write(|t| move_in(&w.app, t, jobs[0]["args"][0].clone()).map_err(anyhow::Error::from)).unwrap();

    assert_eq!(live(&w, &real).1, 1);
    assert!(held(&w, &real).is_empty());
    // The skipped pages keep their rows for the next run from the start, and nothing more is
    // scheduled: that run found less than a batch.
    assert_eq!(held(&w, "!skipped00").len(), 1);
    assert_eq!(follow_ups(&w), jobs);
}

/// A row another workspace's import holds under the page's id.
fn foreign(w: &World, workspace: &str, table: &str, doc: Value) -> (String, String, String) {
    let id = format!("foreign-{}", rand::random::<u64>());
    let text = doc.to_string();
    w.app
        .store
        .write(|t| {
            Ok(t.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, ?3, ?4, ?5)",
                params![id, table, 0.0, text, workspace],
            )?)
        })
        .unwrap();
    (id, table.to_owned(), text)
}

#[test]
fn another_workspaces_rows_under_the_pages_id_are_never_replayed_or_removed() {
    let w = World::new("move-in-foreign-workspace");
    let other_workspace = w.put(Table::Workspaces, json!({ "name": "Other" }));
    // A delta of the other workspace's that would follow the page's own.
    let page = page(&w);
    let saved = content("Owned page");
    snapshot(&w, &page, 1, &saved);
    let y = insertion(3, "y");
    delta(&w, &page, 2, std::slice::from_ref(&y), json!("client"));
    let stray_delta = foreign(
        &w,
        &other_workspace,
        DELTAS,
        json!({ "id": page, "version": 3, "steps": [insertion(3, "x")], "clientId": "client" }),
    );
    // An orphan snapshot of the other workspace's, newer than the page's own, and invalid there.
    let second = self::page(&w);
    snapshot(&w, &second, 1, &content("Second page"));
    let stray_snapshot =
        foreign(&w, &other_workspace, SNAPSHOTS, json!({ "id": second, "version": 5, "content": "not a document" }));
    w.app.store.read(|r| check_rows(r, &page, &w.ws).and(check_rows(r, &second, &w.ws))).unwrap();

    run(&w);

    let (doc, version) = live(&w, &page);
    assert_eq!(doc.to_json(), apply(&saved, &[y]).to_json());
    assert_eq!(version, 2);
    assert_eq!(held(&w, &page), vec![stray_delta]);
    let (doc, version) = live(&w, &second);
    assert_eq!(document_markdown(&doc).unwrap(), "Second page\n");
    assert_eq!(version, 1);
    assert_eq!(held(&w, &second), vec![stray_snapshot]);
}

#[test]
fn a_page_whose_doc_updates_row_cannot_be_loaded_is_not_converted_again() {
    let w = World::new("move-in-unloadable-updates");
    let page = page(&w);
    let current = parse_document(&content("Converted before")).unwrap();
    w.app.store.write(|t| Ok(doc_content::write_content(t, &page, &w.ws, None, &current, 1)?)).unwrap();
    // A damaged row: the store's walk stops at it, and the read fails rather than saying the page
    // has no content (KOB-382).
    w.app.store.write(|t| Ok(t.conn().execute("update docUpdates set created = 'broken'", [])?)).unwrap();
    let latest = w.app.store.read(|r| Ok(doc_content::latest_version(r, &page)?));
    assert!(format!("{:#}", latest.expect_err("read as no content")).contains("reading docUpdates"));
    let live = w.app.store.read(|r| Ok(doc_content::live_content(r, &page)?.is_some()));
    assert!(format!("{:#}", live.expect_err("read as no content")).contains("reading docUpdates"));
    snapshot(&w, &page, 1, &content("Imported again"));
    let before = (updates(&w, &page), held(&w, &page));

    run(&w);

    assert_eq!((updates(&w, &page), held(&w, &page)), before);
}

#[test]
fn whole_number_versions_written_with_a_fraction_part_move_in() {
    let w = World::new("move-in-whole-versions");
    // An obsolete snapshot at 1.0 beside the newest at 2.
    let page = page(&w);
    imported(&w, SNAPSHOTS, json!({ "id": page, "version": 1.0, "content": content("Old") }));
    snapshot(&w, &page, 2, &content("New"));
    // Only a snapshot at 2.0, then a delta at 3.0.
    let second = self::page(&w);
    let saved = content("Base");
    imported(&w, SNAPSHOTS, json!({ "id": second, "version": 2.0, "content": saved }));
    let z = insertion(3, "z");
    imported(&w, DELTAS, json!({ "id": second, "version": 3.0, "steps": [z], "clientId": "client" }));

    run(&w);

    let (doc, version) = live(&w, &page);
    assert_eq!(document_markdown(&doc).unwrap(), "New\n");
    assert_eq!(version, 2);
    assert!(held(&w, &page).is_empty());
    let (doc, version) = live(&w, &second);
    assert_eq!(doc.to_json(), apply(&saved, &[z]).to_json());
    assert_eq!(version, 3);
    assert!(held(&w, &second).is_empty());
}

#[test]
fn overlapping_deltas_at_fetch_boundaries_replay_todays_steps_at_version_104() {
    let w = World::new("move-in-paged-overlap");
    let page = page(&w);
    let saved = content("base");
    snapshot(&w, &page, 1, &saved);
    let one = insertion(3, "a");
    for version in 2..=101 {
        delta(&w, &page, version, std::slice::from_ref(&one), json!("client"));
    }
    let x = insertion(3, "X");
    let y = insertion(3, "Y");
    let z = insertion(3, "Z");
    delta(&w, &page, 102, &[x, y.clone()], json!("client"));
    delta(&w, &page, 104, std::slice::from_ref(&z), json!("client"));

    // TS: hub/node_modules/@convex-dev/prosemirror-sync/src/component/lib.ts:169 fetchSteps.
    // The first fetch returns the 100 steps at versions 2 to 101, reaching version 101.
    // TS: hub/node_modules/@convex-dev/prosemirror-sync/src/component/lib.ts:178 fetchSteps.
    // The second fetch cuts X, then returns Y and Z, reaching version 103.
    // TS: hub/convex/prosemirror.ts:80 liveDocument. The third fetch returns Z again, reaching 104.
    let mut expected_steps = vec![one; 100];
    expected_steps.extend([y, z.clone(), z]);
    let expected = apply(&saved, &expected_steps);

    run(&w);

    let (doc, version) = live(&w, &page);
    assert_eq!(doc.to_json(), expected.to_json());
    assert_eq!(document_markdown(&doc).unwrap(), format!("ZZY{}base\n", "a".repeat(100)));
    assert_eq!(version, 104);
    assert!(held(&w, &page).is_empty());
}

fn invalid_version_keeps_imported_rows(name: &str, table: &str, version: Value) {
    let w = World::new(name);
    let page = page(&w);
    let saved = content("Version");
    let row = if table == DELTAS {
        snapshot(&w, &page, 1, &saved);
        json!({ "id": page, "version": version, "steps": [insertion(3, "x")], "clientId": "client" })
    } else {
        json!({ "id": page, "version": version, "content": saved })
    };
    imported(&w, table, row);
    let before = held(&w, &page);

    run(&w);

    unconverted(&w, &page);
    assert_eq!(held(&w, &page), before);
}

#[test]
fn a_boolean_delta_version_keeps_the_pages_imported_rows() {
    invalid_version_keeps_imported_rows("move-in-boolean-version", DELTAS, json!(true));
}

#[test]
fn a_negative_snapshot_version_keeps_the_pages_imported_rows() {
    invalid_version_keeps_imported_rows("move-in-negative-version", SNAPSHOTS, json!(-1));
}

#[test]
fn a_fractional_snapshot_version_keeps_the_pages_imported_rows() {
    invalid_version_keeps_imported_rows("move-in-fractional-version", SNAPSHOTS, json!(1.5));
}

#[test]
fn doc_updates_without_steps_are_kept_and_do_not_stop_another_page() {
    let w = World::new("move-in-broken-updates");
    let broken = page(&w);
    snapshot(&w, &broken, 1, &content("Imported"));
    w.app
        .store
        .write(|t| {
            Ok(t.conn().execute(
                "insert into docUpdates (id, created, doc) values (?1, ?2, ?3)",
                params![
                    krnl_core::new_id(Table::DocUpdates),
                    0.0,
                    json!({ "docId": broken, "workspaceId": w.ws, "update": "" }).to_string()
                ],
            )?)
        })
        .unwrap();
    assert!(w.app.store.read(|r| Ok(doc_content::latest_version(r, &broken).is_err())).unwrap());
    let before = (held(&w, &broken), updates(&w, &broken));
    let other = page(&w);
    let saved = content("Healthy");
    snapshot(&w, &other, 1, &saved);

    run(&w);

    assert_eq!((held(&w, &broken), updates(&w, &broken)), before);
    let (doc, version) = live(&w, &other);
    assert_eq!(doc.to_json(), parse_document(&saved).unwrap().to_json());
    assert_eq!(version, 1);
    assert!(held(&w, &other).is_empty());
}

#[test]
fn an_ordinary_document_round_trips_through_yjs() {
    let doc = parse_document(&content("An **ordinary** document")).unwrap();
    assert!(doc_content::round_trips(&doc));
}

#[test]
fn a_bold_mention_round_trips_and_moves_in() {
    let w = World::new("move-in-marked-mention");
    let page = page(&w);
    let mut value = parse_document(&content("Mention")).unwrap().to_json();
    value["content"][0]["content"][0]["content"][0]["content"] = json!([
        { "type": "mention", "attrs": { "memberId": w.me, "name": "Rohit" }, "marks": [{ "type": "bold" }] }
    ]);
    let doc = Node::from_json(&value).unwrap();
    assert!(check_document(doc.clone()).is_ok());
    assert!(doc_content::round_trips(&doc));
    snapshot(&w, &page, 1, &doc.to_json_string());

    run(&w);

    let (stored, version) = live(&w, &page);
    assert_eq!(stored.to_json_string(), doc.to_json_string());
    assert_eq!(version, 1);
    assert!(held(&w, &page).is_empty());
}

#[test]
fn a_null_attribute_round_trips_and_moves_in() {
    let w = World::new("move-in-null-attribute");
    let page = page(&w);
    let mut value = parse_document(&content("Aligned")).unwrap().to_json();
    value["content"][0]["content"][0]["content"][0]["attrs"]["textAlignment"] = Value::Null;
    let doc = Node::from_json(&value).unwrap();
    assert!(check_document(doc.clone()).is_ok());
    assert!(doc_content::round_trips(&doc));
    snapshot(&w, &page, 1, &doc.to_json_string());

    run(&w);

    let (stored, version) = live(&w, &page);
    assert_eq!(stored.to_json_string(), doc.to_json_string());
    assert_eq!(version, 1);
    assert!(held(&w, &page).is_empty());
}

#[test]
fn unsettled_export_typing_updates_editor_search_and_backlinks_in_one_write() {
    let w = World::new("move-in-projection");
    let target = page(&w);
    let id = page(&w);
    let saved = content(&format!("Before [Target](atlas://doc/{target})"));
    let typing = insertion(3, " discovery ");
    snapshot(&w, &id, 1, &saved);
    delta(&w, &id, 2, std::slice::from_ref(&typing), json!("typing"));
    let final_doc = apply(&saved, &[typing]);

    run(&w);
    let snap = w.ok(&w.owner, "prosemirror:getSnapshot", json!({"id": id}));
    assert_eq!(parse_document(snap["content"].as_str().unwrap()).unwrap().to_json(), final_doc.to_json());
    let shown = w.ok(&w.owner, "docs:get", json!({"docId": id}));
    assert_eq!(shown["doc"]["markdown"], document_markdown(&final_doc).unwrap());
    assert_eq!(shown["doc"]["blocks"], json!(krnl_docs::document::document_blocks(&final_doc).unwrap()));
    let hits = w.ok(
        &w.owner,
        "knowledge:search",
        json!({
            "workspaceId": w.ws, "workspace": true, "q": "discovery", "type": "doc",
            "paginationOpts": {"numItems": 10, "cursor": null},
        }),
    );
    assert_eq!(hits["page"].as_array().unwrap().len(), 1);
    let linked = w.ok(&w.owner, "knowledge:details", json!({"docId": target}));
    assert_eq!(linked["backlinks"][0]["_id"], id);
    assert!(held(&w, &id).is_empty());
}

#[test]
fn a_failed_projection_leaves_the_seed_and_kept_rows_available_for_retry() {
    let w = World::new("move-in-projection-failure");
    let id = page(&w);
    snapshot(&w, &id, 1, &content("Atomic projection"));
    let kept = held(&w, &id);
    let next = page(&w);
    snapshot(&w, &next, 1, &content("Other page succeeds"));
    w.app
        .store
        .write(|tx| {
            tx.conn().execute_batch(&format!(
                "create trigger fail_projection before update on docs
                    when new.id = '{id}' begin select raise(abort, 'projection fixture'); end;"
            ))?;
            Ok(())
        })
        .unwrap();
    run(&w);
    assert_eq!(updates(&w, &next).len(), 1);
    assert!(held(&w, &next).is_empty());
    assert!(updates(&w, &id).is_empty());
    assert_eq!(held(&w, &id), kept);
    w.app.store.write(|tx| Ok(tx.conn().execute_batch("drop trigger fail_projection")?)).unwrap();
    run(&w);
    assert_eq!(updates(&w, &id).len(), 1);
    assert!(held(&w, &id).is_empty());
}

#[test]
fn a_standalone_promotion_is_verified_from_the_baseline_before_consuming_replica_kept_rows() {
    use krnl_core::sync_types::{ImportOrigin, TypedRowId};
    use krnl_store::sync_seed::{BaselineManifestV2, BaselineOriginV2, BaselinePageV2, BaselineTargetV2};
    use sha2::{Digest, Sha256};

    let source = World::new("standalone-seeded-source");
    let mut replica = World::new("standalone-seeded-replica");
    replica.ws = source.ws.clone();
    let id = page(&source);
    let saved = content("Imported before enrollment");
    snapshot(&source, &id, 1, &saved);
    snapshot(&replica, &id, 1, &saved);
    run(&source);
    let origin = ImportOrigin { archive_sha256: [8; 32], importer_plan: 5 };
    let workspace = TypedRowId::new(Table::Workspaces, source.ws.clone()).unwrap();
    let update = updates(&source, &id)[0].0.clone();
    assert_ne!(update, super::Seed::new(origin.clone(), &id).unwrap().id);
    let baseline = source
        .app
        .store
        .read(|r| {
            let mut rows = [
                workspace.clone(),
                TypedRowId::new(Table::Docs, id.clone())?,
                TypedRowId::new(Table::DocUpdates, update.clone())?,
            ]
            .into_iter()
            .map(|row| r.baseline_row_v2(row, BaselineOriginV2::Imported, |_| true).map(Option::unwrap))
            .collect::<anyhow::Result<Vec<_>>>()?;
            rows.sort_by(|a, b| a.row.cmp(&b.row));
            Ok(BaselinePageV2::new(0, rows))
        })
        .unwrap();
    let hash = |bytes: &[u8]| Sha256::digest(bytes).into();
    let manifest = BaselineManifestV2::new(workspace, Some(origin), vec![baseline.digest(hash).unwrap()]);
    let pin = manifest.digest(hash).unwrap();
    replica
        .app
        .store
        .write(|w| {
            w.begin_baseline_v2(pin, &manifest, BaselineTargetV2::Replica, hash)?;
            w.install_baseline_page_v2(pin, &baseline, hash)?;
            w.activate_baseline_v2(pin, [4; 32])
        })
        .unwrap();
    run(&replica);
    assert!(held(&replica, &id).is_empty());
    assert_eq!(updates(&source, &id), updates(&replica, &id));
    assert_eq!(live(&replica, &id).0.to_json_string(), parse_document(&saved).unwrap().to_json_string());
}

#[test]
fn two_imported_cores_retry_against_one_verified_seed() {
    use krnl_core::sync_types::{BatchProvenance, Feature, ImportOrigin, Place, Scope, TypedRowId};
    use krnl_store::sync_seed::{BaselineManifestV2, BaselineOriginV2, BaselinePageV2, BaselineTargetV2};
    use sha2::{Digest, Sha256};

    let a = World::new("seed-source");
    let mut b = World::new("seed-replica");
    let id = page(&a);
    let saved = content("**Original** [link](https://example.test)");
    let steps = [insertion(3, "Pending ")];
    b.ws = a.ws.clone();
    let origin = ImportOrigin { archive_sha256: [42; 32], importer_plan: 5 };
    let hash = |bytes: &[u8]| Sha256::digest(bytes).into();
    let ws = TypedRowId::new(Table::Workspaces, a.ws.clone()).unwrap();
    let doc = TypedRowId::new(Table::Docs, id.clone()).unwrap();
    let baseline = a
        .app
        .store
        .read(|r| {
            let rows = r
                .baseline_workspace_rows_v2(&ws)?
                .into_iter()
                .map(|row| {
                    let origin =
                        if row == ws || row == doc { BaselineOriginV2::Imported } else { BaselineOriginV2::Legacy };
                    Ok(r.baseline_row_v2(row, origin, |_| true)?.unwrap())
                })
                .collect::<anyhow::Result<_>>()?;
            Ok(BaselinePageV2::new(0, rows))
        })
        .unwrap();
    let manifest = BaselineManifestV2::new(ws.clone(), Some(origin), vec![baseline.digest(hash).unwrap()]);
    let pin = manifest.digest(hash).unwrap();
    for (device, source, core) in [([1; 32], true, &a), ([2; 32], false, &b)] {
        snapshot(core, &id, 1, &saved);
        delta(core, &id, 2, &steps, json!("kept typing"));
        core.app
            .store
            .write(|w| {
                let target = if source {
                    BaselineTargetV2::Source { legacy_head: w.baseline_legacy_head_v2()? }
                } else {
                    BaselineTargetV2::Replica
                };
                w.begin_baseline_v2(pin, &manifest, target, hash)?;
                w.install_baseline_page_v2(pin, &baseline, hash)?;
                w.activate_baseline_v2(pin, device)
            })
            .unwrap();
    }
    run(&b);
    assert!(updates(&b, &id).is_empty());
    assert_eq!(held(&b, &id).len(), 2);
    run(&a);
    run(&a);
    let outbound =
        a.app.store.read(|r| Ok(r.sync_outbox_v2(0, 10)?.into_values().flatten().collect::<Vec<_>>())).unwrap();
    assert_eq!(outbound.len(), 1, "only the initial shared update is captured");
    let mutation = &outbound[0].mutation;
    assert_eq!(mutation.row.table(), Table::DocUpdates);
    b.app
        .store
        .write(|w| {
            let batch = BatchProvenance {
                scope: Scope { workspace: ws.clone(), place: Place::Workspace, feature: Feature::Docs, epoch: 1 },
                author: [1; 32],
                sequence: 1,
                batch_hash: [9; 32],
            };
            let first = w.apply_batch_v2(&batch, std::slice::from_ref(mutation))?;
            assert_eq!(w.apply_batch_v2(&batch, std::slice::from_ref(mutation))?, first);
            Ok(())
        })
        .unwrap();
    run(&b);
    run(&b);
    assert_eq!(updates(&a, &id), updates(&b, &id));
    assert_eq!(updates(&b, &id).len(), 1);
    assert_eq!(live(&b, &id).0.to_json(), apply(&saved, &steps).to_json());
    assert!(held(&a, &id).is_empty() && held(&b, &id).is_empty());
    assert!(b.app.store.read(|r| Ok(r.sync_outbox_v2(0, 10)?.is_empty())).unwrap());
}
