//! The maintenance assertions from hub/convex/revisionMaintenance.test.ts:10, plus job boundaries.
//! Its one test is ported at the job level. Automatic scheduling on docs.write, live PM reads and
//! docs.restore await their ports. Rows are seeded directly and compact runs through the real scheduler.

use super::*;
use crate::functions::world::{person, World};
use krnl_store::test_support::test_dir_in;

fn document(w: &World) -> String {
    w.put(Table::Docs, json!({ "workspaceId": w.ws, "createdBy": w.me, "title": "Diary", "revision": 1000 }))
}

fn revision(w: &World, doc: &str, revision: i64, at: f64, by: &str, extra: Value) -> String {
    let mut row = fields(
        json!({ "workspaceId": w.ws, "docId": doc, "revision": revision, "createdAt": js_number(at), "createdBy": by, "kind": "edit" }),
    );
    row.extend(fields(extra));
    w.put(Table::DocRevisions, Value::Object(row))
}

fn revisions(w: &World, doc: &str) -> Vec<Doc> {
    w.app
        .store
        .read(|r| {
            let index = Index::get(Table::DocRevisions, "by_docId_and_revision")?.eq("docId", doc);
            let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
            Ok(r.walk(&index, Order::Asc, None)?
                .visible_take(&anyone, &|_: &Viewer, _: &Doc| true, usize::MAX)
                .into_iter()
                .map(Visible::into_inner)
                .collect())
        })
        .unwrap()
}

fn jobs(w: &World) -> Vec<Doc> {
    w.app
        .store
        .read(|r| {
            let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
            Ok(r.scan(Table::ScheduledFunctions, &[("name", json!("revisionMaintenance:compact"))], Order::Asc, None)?
                .visible_take(&anyone, &|_: &Viewer, _: &Doc| true, usize::MAX)
                .into_iter()
                .map(Visible::into_inner)
                .collect())
        })
        .unwrap()
}

fn run(w: &World, a: Value) -> Result<Value, anyhow::Error> {
    w.app.store.write(|tx| compact(&w.app, tx, a).map_err(anyhow::Error::from))
}

fn drain(w: &World) {
    for _ in 0..100 {
        if jobs(w).iter().all(|job| job["state"]["kind"] != "pending") {
            assert!(jobs(w).iter().all(|job| job["state"]["kind"] == "success"), "{:?}", jobs(w));
            return;
        }
        assert!(crate::scheduler::run_due(&w.app, crate::functions::now_ms() + 60_000.0).unwrap().actions.is_empty());
    }
    panic!("compaction did not finish");
}

#[test]
fn protection_pages_by_revision_before_thinning_and_only_carries_arguments_within_a_phase() {
    let w = World::new("revision-protect-pages");
    let doc = document(&w);
    for n in 1..=122 {
        revision(
            &w,
            &doc,
            n,
            1000.0 + n as f64,
            &w.me,
            if n == 119 { json!({ "reason": "Restore revision 2" }) } else { json!({}) },
        );
    }
    let args = json!({ "docId": doc, "cutoff": 10_000_000, "hour": 3, "authors": ["old"], "oldBytes": 12 });
    assert_eq!(run(&w, args.clone()).unwrap(), Value::Null);
    let rows = revisions(&w, &doc);
    assert_eq!(rows.len(), 122, "protection deletes no snapshots");
    assert_eq!(rows[1]["protected"], true);
    let job = jobs(&w).pop().unwrap();
    let mut expected = args;
    let last = rows.iter().find(|row| row["revision"] == 73).unwrap();
    expected["cursor"] = json!(Index::get(Table::DocRevisions, "by_docId_and_revision").unwrap().cursor(last).encode());
    assert_eq!(job["args"][0], expected, "resume after row 50, rather than the look-ahead row");
    drain(&w);
    let jobs = jobs(&w);
    let thin = jobs.iter().find(|job| job["args"][0]["phase"] == "thin").unwrap();
    assert_eq!(thin["args"][0], json!({ "docId": doc, "cutoff": 10_000_000, "phase": "thin" }));
    let kept = revisions(&w, &doc).iter().map(|row| row["revision"].as_i64().unwrap()).collect::<Vec<_>>();
    assert_eq!(kept, [1, 2, 119, 121, 122]);
}

#[test]
fn legacy_sources_use_the_first_complete_ascii_match_and_safe_positive_numbers() {
    let w = World::new("revision-legacy");
    let doc = document(&w);
    for n in 1..=6 {
        revision(&w, &doc, n, 1000.0, &w.me, json!({}));
    }
    revision(&w, &doc, 9_007_199_254_740_992, 1000.0, &w.me, json!({}));
    let reasons = [
        json!({ "reason": "Before ReStOrE ReViSiOn 2 after" }),
        json!({ "reason": "restore revision nope then restore revision 3" }),
        json!({ "kind": "restore", "reason": "restore revision 5", "restoredFrom": 4 }),
        json!({ "kind": "restore", "reason": "restore revision 5", "restoredFrom": 0 }),
        json!({ "kind": "restore", "reason": "restore revision 5", "restoredFrom": false }),
        json!({ "kind": "restore", "reason": "restore revision 5", "restoredFrom": "5" }),
        json!({ "kind": "restore", "reason": "restore revision 4", "restoredFrom": null }),
        json!({ "reason": "restore revision 0" }),
        json!({ "reason": "restore revision 9007199254740993" }),
        json!({ "reason": "restore revision ９" }),
        json!({ "kind": "restore", "restoredFrom": 5.5 }),
        json!({ "kind": "restore" }),
        json!({ "kind": "restore", "reason": "restore revision 6", "restoredFrom": -1 }),
        json!({ "reason": format!("restore revision {}", "9".repeat(400)) }),
    ];
    for (i, extra) in reasons.into_iter().enumerate() {
        revision(&w, &doc, 100 + i as i64, 1000.0, &w.me, extra);
    }
    run(&w, json!({ "docId": doc, "cutoff": 0 })).unwrap();
    let kept = revisions(&w, &doc)
        .into_iter()
        .filter(|row| row.get("protected") == Some(&json!(true)))
        .map(|row| row["revision"].as_i64().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(kept, [2, 3, 4]);
    assert!(legacy_source(None).is_nan());
    assert!(legacy_source(Some("ordinary")).is_nan());
}

#[test]
fn thinning_resumes_after_a_deleted_boundary_row_and_keeps_author_state_across_ties() {
    let w = World::new("revision-thin-pages");
    let doc = document(&w);
    for n in 1..=137 {
        let at = match n {
            1 => 0.0,
            137 => 1500.0,
            _ => 1000.0,
        };
        revision(&w, &doc, n, at, "a", json!({}));
    }
    let mut ordinary = revisions(&w, &doc)
        .into_iter()
        .filter(|row| row["revision"] != 1 && row["revision"] != 137)
        .collect::<Vec<_>>();
    ordinary.sort_by(|a, b| str_of(a, "_id").cmp(str_of(b, "_id")));
    // Equal index and creation times force the id part of the cursor to break every tie.
    w.app
        .store
        .write(|tx| {
            // Both authors must occur near the start regardless of the randomly generated ids.
            for (i, row) in ordinary.iter().enumerate() {
                tx.patch(
                    Table::DocRevisions,
                    str_of(row, "_id"),
                    fields(json!({ "createdBy": if i % 2 == 0 { "a" } else { "b" } })),
                )?;
            }
            Ok(tx.conn().execute("update docRevisions set created = 1 where doc ->> '$.docId' = ?1", [&doc])?)
        })
        .unwrap();
    let (first_page, _, cursor) = w
        .app
        .store
        .read(|r| {
            let range = Index::get(Table::DocRevisions, "by_docId_and_createdAt")
                .unwrap()
                .eq("docId", doc.as_str())
                .lt("createdAt", 2000);
            page(r, &range, None).map_err(anyhow::Error::from)
        })
        .unwrap();
    let endpoints = revisions(&w, &doc);
    let first_id = str_of(&endpoints[0], "_id");
    let latest_id = str_of(endpoints.last().unwrap(), "_id");
    let mut expected = vec![first_id.to_owned(), latest_id.to_owned()];
    let mut authors = Vec::new();
    // Cursor order is by id here, so find the first ordinary row per author in that order.
    let mut ordered = endpoints.clone();
    ordered.sort_by(|a, b| str_of(b, "_id").cmp(str_of(a, "_id")));
    for row in &ordered {
        let id = str_of(row, "_id");
        if id == first_id || id == latest_id {
            continue;
        }
        let author = str_of(row, "createdBy");
        if !authors.contains(&author) {
            authors.push(author);
            expected.push(id.to_owned());
        }
    }
    let boundary = str_of(first_page.last().unwrap(), "_id").to_owned();
    run(&w, json!({ "docId": doc, "cutoff": 2000, "phase": "thin" })).unwrap();
    assert!(w.app.store.read(|r| r.get(Table::DocRevisions, &boundary)).unwrap().is_none());
    let job = jobs(&w).pop().unwrap();
    assert_eq!(job["args"][0]["cursor"], cursor);
    assert_eq!(job["args"][0]["authors"], json!(authors));
    assert_eq!(job["args"][0]["hour"], 0);
    drain(&w);
    let mut actual = revisions(&w, &doc).iter().map(|row| str_of(row, "_id").to_owned()).collect::<Vec<_>>();
    actual.sort();
    expected.sort();
    assert_eq!(actual, expected);
}

#[test]
fn exceptions_and_recently_updated_snapshots_do_not_use_the_ordinary_byte_budget() {
    let w = World::new("revision-exceptions");
    let doc = document(&w);
    for n in 1..=10 {
        let extra = match n {
            2 => json!({ "protected": true }),
            3 => json!({ "kind": "restore" }),
            4 => json!({ "kind": "status" }),
            5 => json!({ "updatedAt": 5000 }),
            6 => json!({ "updatedAt": 4999 }),
            _ => json!({}),
        };
        revision(
            &w,
            &doc,
            n,
            if n == 7 {
                5000.0
            } else if n == 8 {
                5001.0
            } else {
                1000.0
            },
            &w.me,
            extra,
        );
    }
    run(&w, json!({ "docId": doc, "cutoff": 5000, "phase": "thin", "oldBytes": OLD_HISTORY_BYTES })).unwrap();
    let got = revisions(&w, &doc).iter().map(|row| row["revision"].as_i64().unwrap()).collect::<Vec<_>>();
    assert_eq!(got, [1, 2, 3, 4, 5, 7, 8, 10]);
}

#[test]
fn an_exact_byte_fit_is_kept_and_the_budget_is_carried_between_hours() {
    let w = World::new("revision-exact-budget");
    let doc = document(&w);
    revision(&w, &doc, 1, -1.0, "first", json!({}));
    revision(&w, &doc, 2, 1000.0, "old-hour", json!({ "markdown": "é😀" }));
    let fit = revision(&w, &doc, 3, 3_601_000.0, "new-hour", json!({ "markdown": "é😀" }));
    revision(&w, &doc, 4, 4_000_000.0, "latest", json!({}));
    let row = w.app.store.read(|r| r.get(Table::DocRevisions, &fit)).unwrap().unwrap();
    run(&w, json!({ "docId": doc, "cutoff": 5_000_000, "phase": "thin", "oldBytes": OLD_HISTORY_BYTES - row_bytes(&row) as u64 })).unwrap();
    assert_eq!(revisions(&w, &doc).iter().map(|row| row["revision"].as_i64().unwrap()).collect::<Vec<_>>(), [1, 3, 4]);
}

#[test]
fn a_rejected_large_snapshot_still_uses_its_authors_hourly_place() {
    let w = World::new("revision-rejected-author");
    let doc = document(&w);
    revision(&w, &doc, 1, 0.0, "first", json!({}));
    revision(&w, &doc, 2, 1000.0, "other", json!({}));
    revision(&w, &doc, 3, 1001.0, "same", json!({}));
    revision(&w, &doc, 4, 1002.0, "same", json!({ "markdown": "x".repeat(2000) }));
    revision(&w, &doc, 5, 1003.0, "latest", json!({}));
    run(&w, json!({ "docId": doc, "cutoff": 2000, "phase": "thin", "oldBytes": OLD_HISTORY_BYTES - 1000 })).unwrap();
    assert_eq!(revisions(&w, &doc).iter().map(|row| row["revision"].as_i64().unwrap()).collect::<Vec<_>>(), [1, 2, 5]);
}

#[test]
fn row_bytes_uses_utf8_json_escapes_and_javascript_number_text() {
    let row = fields(
        json!({ "_id": "id", "_creationTime": 1.0, "a": -0.0, "b": 1e21, "c": 1e-6, "d": 1e-7, "e": "é😀\u{1}\n" }),
    );
    let expected =
        "{\"_id\":\"id\",\"_creationTime\":1,\"a\":0,\"b\":1e+21,\"c\":0.000001,\"d\":1e-7,\"e\":\"é😀\\u0001\\n\"}";
    // Node's JSON.stringify gives 89 UTF-8 bytes. Check each number separately too, since
    // differences between number formats can cancel out in the total for a mixed row.
    assert_eq!(row_bytes(&row), expected.len());
    for (number, text) in [
        (json!(1.0), "1"),
        (json!(-0.0), "0"),
        (json!(1e21), "1e+21"),
        (json!(1e-6), "0.000001"),
        (json!(1e-7), "1e-7"),
    ] {
        assert_eq!(row_bytes(&fields(json!({ "n": number }))), format!("{{\"n\":{text}}}").len());
    }
}

#[test]
fn missing_documents_end_the_job_and_arguments_and_cursors_are_validated() {
    let w = World::new("revision-arguments");
    let missing = krnl_core::new_id(Table::Docs);
    assert_eq!(run(&w, json!({ "docId": missing, "cutoff": 0 })).unwrap(), Value::Null);
    assert!(jobs(&w).is_empty());
    let doc = document(&w);
    for extra in [
        json!({ "phase": null }),
        json!({ "phase": "other" }),
        json!({ "cursor": null }),
        json!({ "hour": null }),
        json!({ "authors": [1] }),
        json!({ "oldBytes": "one" }),
        json!({ "extra": true }),
        json!({ "cutoff": "now" }),
        json!({ "docId": w.me }),
        json!({ "cursor": "broken" }),
    ] {
        let mut a = json!({ "docId": doc, "cutoff": 0 });
        a.as_object_mut().unwrap().extend(fields(extra));
        let error = run(&w, a).unwrap_err();
        assert!(matches!(error.downcast_ref::<AppError>(), Some(AppError::BadArgs(_))), "{error}");
    }
    run(&w, json!({ "docId": doc, "cutoff": 0, "cursor": "_end_cursor" })).unwrap();
    assert_eq!(jobs(&w).len(), 1, "an empty protection page still schedules thinning");
    drain(&w);
}

#[test]
fn a_duplicate_restore_source_fails_the_protect_transaction() {
    let w = World::new("revision-unique-source");
    let doc = document(&w);
    revision(&w, &doc, 1, 0.0, &w.me, json!({}));
    revision(&w, &doc, 1, 1.0, &w.me, json!({}));
    revision(&w, &doc, 2, 2.0, &w.me, json!({ "reason": "Restore revision 1" }));
    let error = run(&w, json!({ "docId": doc, "cutoff": 1000 })).unwrap_err();
    assert!(error.to_string().starts_with("unique() query returned more than one result from table docRevisions:"));
    assert!(jobs(&w).is_empty());
    assert!(revisions(&w, &doc).iter().all(|row| !row.contains_key("protected")));
}

/// Thinning keeps a page's first and latest snapshots. It read 64 whole ones to learn the id of each.
#[test]
fn thinning_reads_no_whole_snapshot_to_find_the_first_and_the_latest() {
    let w = World::new("revision-endpoint-reads");
    let doc = document(&w);
    let text = "x".repeat(40_000);
    for n in 1..=3 {
        revision(&w, &doc, n, 5000.0, &w.me, json!({ "markdown": text }));
    }
    // Nothing is older than the cutoff, so all that is left to read is the two ends.
    let args = json!({ "docId": doc, "cutoff": 1000, "phase": "thin" });
    let (result, read) = krnl_store::test_support::decoded(|| run(&w, args));
    result.unwrap();
    assert!(read < text.len(), "a step with nothing to thin read {read} bytes");
}

// TS: hub/convex/revisionMaintenance.test.ts:10
#[test]
fn a_week_long_200_kib_diary_stays_under_48_mib_and_protects_legacy_restore_sources() {
    use std::sync::Arc;

    // The wrapper's target directory is on the HDD. Keep this large fixture there too.
    let root = std::env::var_os("CARGO_TARGET_DIR").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir);
    let dir = test_dir_in("krnl-revision-diary-", &root);
    let owner = person("rohan");
    let store = krnl_store::Store::open_for_test(&dir.path().join("krnl.db"), &[6u8; 32]).unwrap();
    let mut w = World {
        _dir: Some(dir),
        app: Arc::new(App::new(store, owner.clone(), None)),
        owner,
        ws: String::new(),
        general: String::new(),
        me: String::new(),
    };
    w.ok(&w.owner, "users:ensure", json!({}));
    w.ws = w.ok(&w.owner, "workspaces:create", json!({ "name": "Atlas" })).as_str().unwrap().into();
    w.me = w.ok(&w.owner, "workspaces:get", json!({ "workspaceId": w.ws }))["me"]["_id"].as_str().unwrap().into();
    let doc = document(&w);
    let now = crate::functions::now_ms().floor();
    let body = "Ordinary diary lessons. ".repeat(10_000)[..200 * 1024].to_owned();
    let blocks = json!([{ "id": "long-diary", "type": "paragraph", "content": [{ "type": "text", "text": body, "styles": {} }] }]);
    let base = json!({ "docId": doc, "workspaceId": w.ws, "blocks": blocks, "createdBy": w.me }).to_string();
    // As the hub fixture does, seed the repeated payload directly. Maintenance uses normal writes.
    w.app
        .store
        .write(|tx| {
            let mut insert =
                tx.conn().prepare("insert into docRevisions (id, created, doc) values (?1, ?2, json_patch(?3, ?4))")?;
            for n in 1..=1000 {
                let mut patch = json!({ "revision": n, "createdAt": js_number(now - (1001 - n) as f64 * 600_000.0) });
                if n == 990 {
                    patch["reason"] = json!("Restore revision 100");
                } else {
                    patch["kind"] = json!("edit");
                }
                insert.execute(krnl_store::rusqlite::params![
                    krnl_core::new_id(Table::DocRevisions),
                    now,
                    base,
                    patch.to_string()
                ])?;
            }
            Ok(())
        })
        .unwrap();
    let latest = revision(&w, &doc, 1001, now, &w.me, json!({ "markdown": "Session rollover" }));
    w.patch(Table::Docs, &doc, json!({ "revision": 1001, "markdown": "Session rollover" }));
    let live = w.app.store.read(|r| r.get(Table::Docs, &doc)).unwrap().unwrap();
    run(&w, json!({ "docId": doc, "cutoff": js_number(now - krnl_docs::revisions::RECENT_HISTORY_MS) })).unwrap();
    drain(&w);
    let raw = revisions(&w, &doc);
    let bytes: usize = raw.iter().map(row_bytes).sum();
    assert!(bytes < 48 * 1024 * 1024, "{bytes}");
    assert!(raw.len() < 240, "{}", raw.len());
    assert!(raw.iter().any(|row| row["revision"] == 1));
    assert_eq!(raw.iter().find(|row| row["revision"] == 100).unwrap()["protected"], true);
    assert!(raw.iter().any(|row| row["revision"] == 990));
    assert!(raw.iter().any(|row| row["_id"] == latest));
    let ordinary = raw
        .iter()
        .filter(|row| {
            row["createdAt"].as_f64().unwrap() < now - krnl_docs::revisions::RECENT_HISTORY_MS
                && row["revision"] != 1
                && !truthy(row.get("protected"))
                && row.get("reason").and_then(Value::as_str) != Some("Restore revision 100")
        })
        .collect::<Vec<_>>();
    assert!(ordinary.iter().map(|row| row_bytes(row) as u64).sum::<u64>() <= OLD_HISTORY_BYTES);
    let buckets = ordinary
        .iter()
        .map(|row| (str_of(row, "createdBy"), (row["createdAt"].as_f64().unwrap() / 3_600_000.0).floor() as i64))
        .collect::<std::collections::HashSet<_>>();
    assert_eq!(buckets.len(), ordinary.len());
    assert_eq!(
        w.app.store.read(|r| r.get(Table::Docs, &doc)).unwrap().unwrap(),
        live,
        "maintenance leaves live content alone"
    );
    assert_eq!(raw.iter().find(|row| row["revision"] == 100).unwrap()["blocks"], blocks);
    drop(w);
}
