//! Imported editor content rebuilt as hub/convex/prosemirror.ts `liveDocument` reads it, then
//! stored as `docUpdates`. Pages and imported rows are made directly, without the docs API.

use krnl_core::{AppError, Table};
use krnl_docs::blocknote::markdown_to_blocks;
use krnl_docs::document::{blocks_node, document_markdown, parse_document};
use krnl_docs::pm::model::Node;
use krnl_docs::pm::step::Step;
use krnl_docs::pm::transform::Transform;
use krnl_store::rusqlite::params;
use serde_json::{json, Value};

use super::{doc_content, get_steps, live_document, move_in, DELTAS, SNAPSHOTS};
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
        .read(|r| match live_document(r, page) {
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
    let (fetched, clients, version) = w.app.store.read(|r| get_steps(r, &page, 3)).unwrap();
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
