//! Read-side source mapping: github.test.ts:178-224 and :417-470 assert release projection,
//! linked issue summaries, newest publication first, edits and deletion. These tests seed retained
//! rows instead of porting webhook writes. Access and pagination controls map to github.ts:55-62,
//! :1377-1420 and runtime.ts:902-952. They make the public call through the native dispatcher.

use krnl_core::access::Visible;
use krnl_core::id::new_id_numbered;
use krnl_core::{new_id, AppError};
use krnl_store::rusqlite::params;

use super::*;
use crate::functions::world::{person, World};
use crate::Identity;

fn world(name: &str) -> (World, String) {
    let w = World::new(name);
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Atlas" }));
    (w, project.as_str().unwrap().to_owned())
}

fn read(w: &World, who: &Identity, project: &str, opts: Value) -> Value {
    w.ok(who, "github:changelog", json!({ "projectId": project, "paginationOpts": opts }))
}

fn first(w: &World, who: &Identity, project: &str, count: f64) -> Value {
    read(w, who, project, json!({ "numItems": count, "cursor": null }))
}

fn seed(w: &World, project: &str, stamp: &str, created: f64, published: f64, patch: Value) -> String {
    let id = new_id_numbered(TABLE_NUMBER);
    let mut doc = json!({
        "workspaceId": w.ws, "projectId": project, "repoId": 73, "repo": "krnl/atlas", "releaseId": 83,
        "tag": "v1", "name": "Release", "notes": "Notes", "url": "https://example.test/release",
        "prerelease": false, "publishedAt": published, "issueIds": [],
        "accessToken": "retained-secret", "extra": { "private": "inert" },
    });
    doc.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
    w.app
        .store
        .write(|write| {
            write.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, ?3, ?4, ?5)",
                params![id, TABLE, created, doc.to_string(), stamp],
            )?;
            Ok(())
        })
        .unwrap();
    id
}

fn remove(w: &World, id: &str) {
    w.app.store.write(|write| Ok(write.conn().execute("delete from importedRows where id = ?1", [id])?)).unwrap();
}

fn ids(page: &Value) -> Vec<String> {
    page["page"].as_array().unwrap().iter().map(|e| e["_id"].as_str().unwrap().to_owned()).collect()
}

#[test]
fn public_dispatch_loads_without_github_and_keeps_for_project_semantics() {
    let (w, project) = world("changelog-empty");
    assert!(crate::functions::find("github:changelog", "query").is_some());
    assert!(crate::functions::find("github:changelog", "mutation").is_none());
    assert_eq!(
        first(&w, &w.owner, &project, 20.0),
        json!({ "page": [], "isDone": true, "continueCursor": "_end_cursor" })
    );
    let github = w.ok(&w.owner, "github:forProject", json!({ "projectId": project }));
    assert_eq!(github["configured"], false);
    assert_eq!(github["repos"], json!([]));
}

#[test]
fn access_gate_returns_exact_refusal_shape_before_pagination_semantics() {
    let (w, project) = world("changelog-access");
    let denied = json!({ "page": [], "isDone": true, "continueCursor": "" });
    assert_eq!(first(&w, &w.owner, &new_id(Table::Projects), 20.0), denied);
    assert_eq!(first(&w, &person("stranger"), &project, 20.0), denied);
    let (guest, member) = w.join("guest");
    w.patch(Table::Members, &member, json!({ "role": "guest" }));
    w.app
        .store
        .write(|write| Ok(write.conn().execute("delete from grants where doc ->> '$.memberId' = ?1", [&member])?))
        .unwrap();
    seed(&w, &project, &w.ws, 1.0, 1.0, json!({}));
    assert_eq!(first(&w, &guest, &project, 20.0), denied);
    assert_eq!(read(&w, &guest, &project, json!({ "numItems": -1, "cursor": "invalid" })), denied);
    assert_eq!(read(&w, &w.owner, &new_id(Table::Projects), json!({ "numItems": -1, "cursor": "invalid" })), denied);
    w.put(Table::Grants, json!({ "workspaceId": w.ws, "memberId": member, "projectId": project, "perms": { "chat": "none", "issues": "view", "docs": "none", "boards": "none", "agents": "none" } }));
    assert_eq!(ids(&first(&w, &guest, &project, 20.0)).len(), 1);
    w.patch(Table::Members, &member, json!({ "removed": true }));
    assert_eq!(first(&w, &guest, &project, 20.0), denied);
}

#[test]
fn validation_runs_before_access_and_invalid_pagination_is_not_hidden() {
    let (w, project) = world("changelog-validation");
    for bad in [
        json!({ "projectId": project, "paginationOpts": { "numItems": 1 } }),
        json!({ "projectId": project, "paginationOpts": { "numItems": 1, "cursor": null, "extra": true } }),
        json!({ "projectId": project, "paginationOpts": { "numItems": "1", "cursor": null } }),
        json!({ "projectId": project, "paginationOpts": { "numItems": 1, "cursor": null, "id": null } }),
        json!({ "projectId": project, "paginationOpts": { "numItems": 1, "cursor": null }, "extra": true }),
        json!({ "projectId": w.general, "paginationOpts": { "numItems": 1, "cursor": null } }),
        json!([]),
    ] {
        assert!(
            matches!(w.call(&person("stranger"), "github:changelog", bad.clone()), Err(AppError::BadArgs(_))),
            "{bad}"
        );
    }
    for opts in [
        json!({ "numItems": -1, "cursor": null }),
        json!({ "numItems": 1, "cursor": "bad" }),
        json!({ "numItems": 1, "cursor": null, "endCursor": "bad" }),
    ] {
        assert!(matches!(
            w.call(&w.owner, "github:changelog", json!({ "projectId": project, "paginationOpts": opts })),
            Err(AppError::BadArgs(_))
        ));
    }
}

#[test]
fn retained_release_projection_excludes_foreign_owners_and_secret_fields() {
    let (w, project) = world("changelog-projection");
    let own = seed(&w, &project, &w.ws, 1.0, 100.0, json!({ "author": "rohit" }));
    let anonymous = seed(&w, &project, &w.ws, 2.0, 99.0, json!({}));
    seed(&w, &project, &new_id(Table::Workspaces), 9.0, 999.0, json!({}));
    seed(&w, &new_id(Table::Projects), &w.ws, 9.0, 999.0, json!({}));
    seed(&w, &project, &w.ws, 9.0, 999.0, json!({ "workspaceId": new_id(Table::Workspaces) }));
    let raw = || {
        w.app
            .store
            .read(|r| {
                let mut stmt = r.conn().prepare("select doc from importedRows order by id")?;
                let rows = stmt.query_map([], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .unwrap()
    };
    let before = raw();
    let result = first(&w, &w.owner, &project, 1.0);
    assert_eq!(ids(&result), std::slice::from_ref(&own));
    assert_eq!(
        result["page"][0],
        json!({ "_id": own, "repo": "krnl/atlas", "tag": "v1", "name": "Release", "notes": "Notes", "url": "https://example.test/release", "author": "rohit", "prerelease": false, "publishedAt": 100, "issues": [] })
    );
    let next = read(&w, &w.owner, &project, json!({ "numItems": 1, "cursor": result["continueCursor"] }));
    assert_eq!(ids(&next), [anonymous]);
    assert!(next["page"][0].get("author").is_none());
    assert_eq!(next["isDone"], true);
    assert_eq!(raw(), before, "a changelog read must never rewrite retained data");
}

// Read assertions of hub/convex/github.test.ts:178-224 and :417-470. No webhook port is claimed.
#[test]
fn release_issue_summaries_use_current_project_keys_and_current_folder_access() {
    let (w, project) = world("changelog-issues");
    let (reader, member) = w.join("reader");
    let issue =
        w.ok(&w.owner, "issues:create", json!({ "projectId": project, "title": "Changelog", "status": "done" }));
    // Imported JSON can represent an integral issue number as a floating-point number.
    w.patch(Table::Issues, issue["id"].as_str().unwrap(), json!({ "number": 1.0 }));
    let folder = w.ok(&w.owner, "folders:create", json!({ "projectId": project, "name": "Private" }));
    w.patch(Table::Folders, folder.as_str().unwrap(), json!({ "restrictedTo": [w.me] }));
    let hidden =
        w.ok(&w.owner, "issues:create", json!({ "projectId": project, "folderId": folder, "title": "Private issue" }));
    let other = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Other" }));
    let foreign = w.ok(&w.owner, "issues:create", json!({ "projectId": other, "title": "Foreign" }));
    seed(
        &w,
        &project,
        &w.ws,
        1.0,
        100.0,
        json!({ "issueIds": [issue["id"], hidden["id"], foreign["id"], new_id(Table::Issues)] }),
    );
    let result = first(&w, &reader, &project, 10.0);
    assert_eq!(
        result["page"][0]["issues"],
        json!([{ "_id": issue["id"], "key": "ATL-1", "title": "Changelog", "status": "done" }])
    );
    w.ok(&w.owner, "projects:update", json!({ "projectId": project, "key": "NOW" }));
    w.patch(Table::Issues, issue["id"].as_str().unwrap(), json!({ "title": "Renamed", "status": "in_review" }));
    w.patch(Table::Folders, folder.as_str().unwrap(), json!({ "restrictedTo": [w.me, member] }));
    let result = first(&w, &reader, &project, 10.0);
    assert_eq!(
        result["page"][0]["issues"][0],
        json!({ "_id": issue["id"], "key": "NOW-1", "title": "Renamed", "status": "in_review" })
    );
    assert_eq!(result["page"][0]["issues"].as_array().unwrap().len(), 2);
    w.patch(Table::Issues, issue["id"].as_str().unwrap(), json!({ "folderId": folder }));
    w.patch(Table::Folders, folder.as_str().unwrap(), json!({ "restrictedTo": [w.me] }));
    assert_eq!(first(&w, &reader, &project, 10.0)["page"][0]["issues"], json!([]));
}

#[test]
fn publication_order_is_numeric_then_creation_then_id_with_retry_and_deletion() {
    let (w, project) = world("changelog-order");
    let oldest = seed(&w, &project, &w.ws, 900.0, 9.0, json!({}));
    let published = seed(&w, &project, &w.ws, 1.0, 100.0, json!({}));
    let tied_a = seed(&w, &project, &w.ws, 2.125, 100.0, json!({}));
    let tied_b = seed(&w, &project, &w.ws, 2.125, 100.0, json!({}));
    let newer = seed(&w, &project, &w.ws, 3.5, 100.0, json!({}));
    let mut tied = [tied_a, tied_b];
    tied.sort();
    let expected = vec![newer.clone(), tied[1].clone(), tied[0].clone(), published.clone(), oldest.clone()];
    assert_eq!(ids(&first(&w, &w.owner, &project, 10.0)), expected);
    let a = first(&w, &w.owner, &project, 1.0);
    assert_eq!(ids(&a), std::slice::from_ref(&newer));
    assert_eq!(first(&w, &w.owner, &project, 1.0), a, "an unchanged query retries identically");
    let opts = json!({ "numItems": 1.5, "cursor": a["continueCursor"] });
    let b = read(&w, &w.owner, &project, opts.clone());
    assert_eq!(ids(&b), [tied[1].clone(), tied[0].clone()]);
    assert_eq!(read(&w, &w.owner, &project, opts.clone()), b);
    remove(&w, &newer);
    assert_eq!(read(&w, &w.owner, &project, opts), b, "deleting the cursor row must not move the boundary");
    remove(&w, &tied[0]);
    let c = read(&w, &w.owner, &project, json!({ "numItems": 2, "cursor": b["continueCursor"] }));
    assert_eq!(ids(&c), [published, oldest]);
    assert_eq!((c["isDone"].clone(), c["continueCursor"].clone()), (json!(true), json!("_end_cursor")));
    assert!(ids(&read(
        &w,
        &w.owner,
        &project,
        json!({ "numItems": 1, "cursor": "_end_cursor", "endCursor": "invalid" })
    ))
    .is_empty());
    assert_eq!(ids(&first(&w, &w.owner, &project, 0.0)).len(), 1);
}

#[test]
fn end_cursor_is_inclusive_scoped_and_survives_deleted_boundaries() {
    let (w, project) = world("changelog-end");
    let ids: Vec<_> = (1..=5).map(|n| seed(&w, &project, &w.ws, n as f64, n as f64, json!({}))).collect();
    let a = first(&w, &w.owner, &project, 1.0);
    let b = read(&w, &w.owner, &project, json!({ "numItems": 2, "cursor": a["continueCursor"] }));
    let opts = json!({ "numItems": 1, "cursor": a["continueCursor"], "endCursor": b["continueCursor"] });
    let range = read(&w, &w.owner, &project, opts.clone());
    assert_eq!(super::tests::ids(&range), [ids[3].clone(), ids[2].clone()]);
    assert_eq!(range["isDone"], false);
    assert_eq!(range["continueCursor"], b["continueCursor"]);
    remove(&w, &ids[4]);
    remove(&w, &ids[2]);
    assert_eq!(super::tests::ids(&read(&w, &w.owner, &project, opts.clone())), [ids[3].clone()]);
    remove(&w, &ids[3]);
    let empty = read(&w, &w.owner, &project, opts);
    assert_eq!(empty, json!({ "page": [], "isDone": false, "continueCursor": b["continueCursor"] }));
    let other = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Other" }));
    for opts in [
        json!({ "numItems": 1, "cursor": a["continueCursor"] }),
        json!({ "numItems": 1, "cursor": null, "endCursor": b["continueCursor"] }),
    ] {
        assert!(matches!(
            w.call(&w.owner, "github:changelog", json!({ "projectId": other, "paginationOpts": opts })),
            Err(AppError::BadArgs(_))
        ));
    }
    let mut cursor: Value = serde_json::from_str(a["continueCursor"].as_str().unwrap()).unwrap();
    cursor["workspace"] = json!(new_id(Table::Workspaces));
    assert!(matches!(
        w.call(
            &w.owner,
            "github:changelog",
            json!({ "projectId": project, "paginationOpts": { "numItems": 1, "cursor": cursor.to_string() } })
        ),
        Err(AppError::BadArgs(_))
    ));
}

#[test]
fn kept_query_uses_the_ordered_index_for_both_cursor_bounds() {
    let (w, project) = world("changelog-query-plan");
    let id = seed(&w, &project, &w.ws, 2.125, 100.25, json!({}));
    let cursor = Cursor {
        query: "github:changelog/1".into(),
        workspace: w.ws.clone(),
        project: project.clone(),
        published: 100.25,
        created: 2.125,
        id,
    };
    for (after, end) in [(None, None), (Some(&cursor), None), (None, Some(&cursor)), (Some(&cursor), Some(&cursor))] {
        let (sql, values) = batch_sql(&w.ws, &project, after, end, 501);
        let plan = w
            .app
            .store
            .read(|r| {
                let mut stmt = r.conn().prepare(&format!("explain query plan {sql}"))?;
                let rows = stmt
                    .query_map(params_from_iter(values), |row| row.get::<_, String>(3))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows.join("; "))
            })
            .unwrap();
        assert!(plan.contains("USING INDEX github_changelog_kept_order"), "{plan}");
        assert!(!plan.contains("TEMP B-TREE") && !plan.contains("SCAN importedRows"), "{plan}");
        if after.is_some() || end.is_some() {
            assert!(
                plan.replace(' ', "").contains(",created,id)"),
                "pagination must seek on the complete ordering tuple, not scan a project's history: {plan}"
            );
        }
    }
}

#[test]
fn cursor_round_trips_adjacent_creation_times_after_its_row_is_deleted() {
    let (w, project) = world("changelog-clock");
    let clock: f64 = 1_793_896_283_157.251;
    let newer = f64::from_bits(clock.to_bits() + 1);
    let older = f64::from_bits(clock.to_bits() - 1);
    let bottom = seed(&w, &project, &w.ws, older, 100.125, json!({}));
    let middle = seed(&w, &project, &w.ws, clock, 100.125, json!({}));
    let top = seed(&w, &project, &w.ws, newer, 100.125, json!({}));
    let a = first(&w, &w.owner, &project, 1.0);
    assert_eq!(ids(&a), std::slice::from_ref(&top));
    let b = read(&w, &w.owner, &project, json!({ "numItems": 1, "cursor": a["continueCursor"] }));
    assert_eq!(ids(&b), std::slice::from_ref(&middle));
    remove(&w, &middle);
    remove(&w, &top);
    let c = read(&w, &w.owner, &project, json!({ "numItems": 1, "cursor": b["continueCursor"] }));
    assert_eq!(ids(&c), [bottom]);
    assert_eq!(c["isDone"], true);
}

#[test]
fn query_failures_are_errors_instead_of_empty_successes() {
    let (w, project) = world("changelog-errors");
    seed(&w, &project, &w.ws, 1.0, 1.0, json!({ "notes": false }));
    assert!(matches!(
        w.call(
            &w.owner,
            "github:changelog",
            json!({ "projectId": project, "paginationOpts": { "numItems": 10, "cursor": null } })
        ),
        Err(AppError::Internal(_))
    ));
    w.app.store.write(|write| Ok(write.conn().execute("drop table importedRows", [])?)).unwrap();
    assert!(matches!(
        w.call(
            &w.owner,
            "github:changelog",
            json!({ "projectId": project, "paginationOpts": { "numItems": 10, "cursor": null } })
        ),
        Err(AppError::Internal(_))
    ));
}

#[test]
fn page_cap_and_large_end_range_use_bounded_batches_without_losing_releases() {
    let (w, project) = world("changelog-batches");
    let prototype = seed(&w, &project, &w.ws, 0.0, 0.0, json!({}));
    w.app
        .store
        .write(|write| {
            let raw: String =
                write.conn().query_row("select doc from importedRows where id = ?1", [&prototype], |row| row.get(0))?;
            let mut doc: Value = serde_json::from_str(&raw)?;
            let mut insert = write
                .conn()
                .prepare("insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, ?3, ?4, ?5)")?;
            for n in 1..=1001 {
                doc["publishedAt"] = json!(n);
                insert.execute(params![new_id_numbered(TABLE_NUMBER), TABLE, n as f64, doc.to_string(), w.ws])?;
            }
            Ok(())
        })
        .unwrap();
    let a = first(&w, &w.owner, &project, 5000.0);
    assert_eq!(ids(&a).len(), 1000);
    assert_eq!(a["isDone"], false);
    let b = read(&w, &w.owner, &project, json!({ "numItems": 20, "cursor": a["continueCursor"] }));
    assert_eq!(ids(&b).len(), 2);
    assert_eq!(b["isDone"], true);
    let bounded =
        read(&w, &w.owner, &project, json!({ "numItems": 1, "cursor": null, "endCursor": a["continueCursor"] }));
    assert_eq!(ids(&bounded), ids(&a));
    assert_eq!(bounded["isDone"], false);
    assert_eq!(bounded["continueCursor"], a["continueCursor"]);
    let all: std::collections::HashSet<_> = ids(&a).into_iter().chain(ids(&b)).collect();
    assert_eq!(all.len(), 1002);
}

// Read-side edit and delete assertions of github.test.ts:464-470. No release job is run.
#[test]
fn changed_and_deleted_retained_releases_are_read_from_the_current_snapshot() {
    let (w, project) = world("changelog-edits");
    let id = seed(&w, &project, &w.ws, 1.0, 1.0, json!({}));
    assert_eq!(first(&w, &w.owner, &project, 10.0)["page"][0]["notes"], "Notes");
    w.app
        .store
        .write(|write| {
            write.conn().execute(
                "update importedRows set doc = json_set(doc, '$.notes', ?1, '$.name', ?2) where id = ?3",
                params!["New notes", "Changelog", id],
            )?;
            Ok(())
        })
        .unwrap();
    let result = first(&w, &w.owner, &project, 10.0);
    assert_eq!(result["page"][0]["name"], "Changelog");
    assert_eq!(result["page"][0]["notes"], "New notes");
    remove(&w, &id);
    assert_eq!(
        first(&w, &w.owner, &project, 10.0),
        json!({ "page": [], "isDone": true, "continueCursor": "_end_cursor" })
    );
}

#[test]
fn public_queries_recheck_project_access_in_each_snapshot() {
    let (w, project) = world("changelog-current-access");
    let (reader, member) = w.join("reader");
    seed(&w, &project, &w.ws, 1.0, 1.0, json!({}));
    seed(&w, &project, &w.ws, 2.0, 2.0, json!({}));
    let first = first(&w, &reader, &project, 1.0);
    w.patch(Table::Members, &member, json!({ "removed": true }));
    assert_eq!(
        read(&w, &reader, &project, json!({ "numItems": 1, "cursor": first["continueCursor"] })),
        json!({ "page": [], "isDone": true, "continueCursor": "" })
    );
    // No raw row can be wrapped as a reply without the project's access proof.
    let ctx = Ctx::new(&w.app, &reader);
    let got = w
        .app
        .store
        .read(|r| {
            Ok(changelog(&ctx, r, json!({ "projectId": project, "paginationOpts": { "numItems": 1, "cursor": null } }))
                .map(Visible::into_inner))
        })
        .unwrap()
        .unwrap();
    assert_eq!(got["page"], json!([]));
}
