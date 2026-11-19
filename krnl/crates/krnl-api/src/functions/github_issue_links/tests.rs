//! Partial read mappings only. Retained fixtures do not exercise webhook production, automation,
//! issue imports, check-suite aggregation or delivery deduplication in github.test.ts.

use krnl_core::id::new_id_numbered;
use krnl_core::{new_id, AppError};
use krnl_store::rusqlite::params;

use super::*;
use crate::functions::world::{person, World};
use crate::Identity;

fn world(name: &str) -> (World, String, String) {
    let w = World::new(name);
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Atlas" }));
    let issue = w.ok(&w.owner, "issues:create", json!({ "projectId": project, "title": "Linked work" }));
    (w, project.as_str().unwrap().into(), issue["id"].as_str().unwrap().into())
}

fn read(w: &World, who: &Identity, issue: &str) -> Value {
    w.ok(who, "github:issueLinks", json!({ "issueId": issue }))
}

fn raw(w: &World, id: &str, table: &str, created: f64, doc: &str, stamp: &str) {
    w.app
        .store
        .write(|w| {
            w.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, ?3, ?4, ?5)",
                params![id, table, created, doc, stamp],
            )?;
            Ok(())
        })
        .unwrap();
}

fn seed(w: &World, project: &str, issue: &str, stamp: &str, created: f64, at: f64, patch: Value) -> String {
    let id = new_id_numbered(TABLE_NUMBER);
    let mut doc = json!({
        "workspaceId": w.ws, "projectId": project, "issueId": issue, "repoId": 73,
        "kind": "pull", "repo": "krnl/atlas", "title": "Add webhooks",
        "url": "https://example.test/pull/9", "at": at,
        "private": "retained-only", "pullId": 81,
    });
    doc.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
    raw(w, &id, TABLE, created, &doc.to_string(), stamp);
    id
}

fn ids(rows: &Value) -> Vec<String> {
    rows.as_array().unwrap().iter().map(|row| row["_id"].as_str().unwrap().into()).collect()
}

// Keep raw rows, file bytes, queued jobs and the change log in the read-only assertion.
fn snapshot(w: &World) -> Vec<Vec<Vec<String>>> {
    w.app
        .store
        .read(|r| {
            [
                "select id, tbl, created, doc, workspaceId from importedRows order by id",
                "select * from importedFiles order by id",
                "select * from _scheduled_functions order by id",
                "select * from ops order by seq",
                "select id, created, doc from issues order by id",
            ]
            .into_iter()
            .map(|sql| {
                let mut stmt = r.conn().prepare(sql)?;
                let columns = stmt.column_count();
                let rows = stmt
                    .query_map([], |row| {
                        (0..columns).map(|i| Ok(format!("{:?}", row.get_ref(i)?))).collect::<Result<Vec<_>, _>>()
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .collect::<anyhow::Result<Vec<_>>>()
        })
        .unwrap()
}

#[test]
fn existing_public_query_has_one_registration_and_empty_reads_need_no_repository() {
    let (w, project, issue) = world("github-links-empty");
    assert_eq!(
        crate::functions::MODULES
            .iter()
            .flat_map(|fs| fs.iter())
            .filter(|(path, _)| *path == "github:issueLinks")
            .count(),
        1
    );
    assert!(crate::functions::find("github:issueLinks", "query").is_some());
    assert!(crate::functions::find("github:issueLinks", "mutation").is_none());
    assert!(crate::functions::find("github:issueLinks", "action").is_none());
    assert_eq!(read(&w, &w.owner, &issue), json!([]));
    assert_eq!(read(&w, &w.owner, &new_id(Table::Issues)), json!([]));
    let github = w.ok(&w.owner, "github:forProject", json!({ "projectId": project }));
    assert_eq!(github["repos"], json!([]));
    assert_eq!(github["configured"], false);
}

// TS: github.test.ts:298, :354-366, :390-395, :402-414: projection/read assertions only.
#[test]
fn pull_commit_and_imported_issue_projections_omit_stored_private_and_absent_optional_fields() {
    let (w, project, issue) = world("github-links-projection");
    let pull = seed(
        &w,
        &project,
        &issue,
        &w.ws,
        1.0,
        30.0,
        json!({
            "number": 9.0, "author": "priya", "state": "draft", "branch": "atl-1-webhooks", "checks": "pending",
        }),
    );
    let commit = seed(
        &w,
        &project,
        &issue,
        &w.ws,
        2.0,
        20.0,
        json!({
            "kind": "commit", "sha": "c1", "title": "ATL-2: draft the changelog", "author": "priya",
        }),
    );
    let imported = seed(&w, &project, &issue, &w.ws, 3.0, 10.0, json!({ "kind": "issue", "number": 3 }));
    let result = read(&w, &w.owner, &issue);
    assert_eq!(
        result,
        json!([
            { "_id": pull, "kind": "pull", "repo": "krnl/atlas", "number": 9, "title": "Add webhooks", "url": "https://example.test/pull/9", "author": "priya", "state": "draft", "branch": "atl-1-webhooks", "checks": "pending", "at": 30 },
            { "_id": commit, "kind": "commit", "repo": "krnl/atlas", "sha": "c1", "title": "ATL-2: draft the changelog", "url": "https://example.test/pull/9", "author": "priya", "at": 20 },
            { "_id": imported, "kind": "issue", "repo": "krnl/atlas", "number": 3, "title": "Add webhooks", "url": "https://example.test/pull/9", "at": 10 },
        ])
    );
    // These are successive retained snapshots, not evidence of the missing check-suite producer.
    for checks in ["pending", "success", "failure"] {
        w.app
            .store
            .write(|w| {
                Ok(w.conn().execute(
                    "update importedRows set doc = json_set(doc, '$.checks', ?1) where id = ?2",
                    [checks, &pull],
                )?)
            })
            .unwrap();
        assert_eq!(read(&w, &w.owner, &issue)[0]["checks"], checks);
    }
    w.app
        .store
        .write(|w| {
            Ok(w.conn().execute("update importedRows set doc = json_remove(doc, '$.checks') where id = ?1", [&pull])?)
        })
        .unwrap();
    assert!(read(&w, &w.owner, &issue)[0].get("checks").is_none());
}

#[test]
fn newest_fifty_by_creation_are_selected_before_at_sort_and_equal_at_is_stable() {
    let (w, project, issue) = world("github-links-fifty");
    let mut expected = Vec::new();
    for n in 0..55 {
        let at = if n < 5 { 10_000.0 } else { (n % 3) as f64 };
        let id = seed(&w, &project, &issue, &w.ws, n as f64, at, json!({}));
        if n >= 5 {
            expected.push((id, at));
        }
    }
    expected.reverse();
    expected.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap());
    let result = read(&w, &w.owner, &issue);
    assert_eq!(ids(&result), expected.into_iter().map(|(id, _)| id).collect::<Vec<_>>());
    assert_eq!(result.as_array().unwrap().len(), 50);
    assert!(result.as_array().unwrap().iter().all(|row| row["at"].as_f64().unwrap() < 10_000.0));
    assert_eq!(read(&w, &w.owner, &issue), result);
}

#[test]
fn equal_creation_and_at_keep_descending_id_order() {
    let (w, project, issue) = world("github-links-ties");
    let mut expected: Vec<_> = (0..3).map(|_| seed(&w, &project, &issue, &w.ws, 3.125, 0.0, json!({}))).collect();
    expected.sort_by(|a, b| b.cmp(a));
    assert_eq!(ids(&read(&w, &w.owner, &issue)), expected);
}

#[test]
fn both_workspace_owners_and_exact_issue_filter_before_the_limit_and_reads_write_nothing() {
    let (w, project, issue) = world("github-links-owners");
    let own = seed(&w, &project, &issue, &w.ws, 1.0, 1.0, json!({}));
    let foreign = new_id(Table::Workspaces);
    for n in 0..55 {
        seed(&w, &project, &issue, &foreign, n as f64 + 2.0, 999.0, json!({}));
        seed(&w, &project, &issue, &w.ws, n as f64 + 2.0, 999.0, json!({ "workspaceId": foreign }));
        seed(&w, &project, &new_id(Table::Issues), &w.ws, n as f64 + 2.0, 999.0, json!({}));
    }
    raw(&w, "malformed", "unported", 1000.0, "not json", &w.ws);
    raw(
        &w,
        "wrong-table",
        "changelogEntries",
        1000.0,
        &json!({ "workspaceId": w.ws, "issueId": issue }).to_string(),
        &w.ws,
    );
    w.app.store.write(|write| {
        write.conn().execute("insert into importedFiles (id, workspaceId, contentType, size, sha256, content) values ('kept-file', ?1, 'text/plain', 3, 'fixture', X'010203')", [&w.ws])?;
        Ok(())
    }).unwrap();
    let before = snapshot(&w);
    assert_eq!(ids(&read(&w, &w.owner, &issue)), [own]);
    assert_eq!(read(&w, &person("unknown"), &issue), json!([]));
    assert_eq!(snapshot(&w), before);
}

// TS: github.test.ts:596-603, foreign-reader assertion only; local controls cover folder/project access.
#[test]
fn current_folder_project_and_membership_gate_retained_links() {
    let (w, project, issue) = world("github-links-access");
    seed(&w, &project, &issue, &w.ws, 1.0, 1.0, json!({}));
    assert_eq!(read(&w, &person("unsigned"), &issue), json!([]));
    let foreign = person("foreign");
    w.put(Table::Users, json!({ "tokenIdentifier": foreign.token_identifier, "name": "Foreign" }));
    w.ok(&foreign, "workspaces:create", json!({ "name": "Foreign" }));
    assert_eq!(read(&w, &foreign, &issue), json!([]));
    let (reader, member) = w.join("reader");
    assert_eq!(read(&w, &reader, &issue).as_array().unwrap().len(), 1);
    let folder = w.ok(&w.owner, "folders:create", json!({ "projectId": project, "name": "Private" }));
    w.patch(Table::Folders, folder.as_str().unwrap(), json!({ "restrictedTo": [w.me] }));
    w.patch(Table::Issues, &issue, json!({ "folderId": folder }));
    assert_eq!(read(&w, &reader, &issue), json!([]));
    w.patch(Table::Folders, folder.as_str().unwrap(), json!({ "restrictedTo": [w.me, member] }));
    assert_eq!(read(&w, &reader, &issue).as_array().unwrap().len(), 1);
    w.app
        .store
        .write(|w| Ok(w.conn().execute("delete from grants where doc ->> '$.memberId' = ?1", [&member])?))
        .unwrap();
    assert_eq!(read(&w, &reader, &issue), json!([]));
    w.put(Table::Grants, json!({ "workspaceId": w.ws, "memberId": member, "projectId": project, "perms": { "issues": "view", "chat": "none", "docs": "none", "boards": "none", "agents": "none" } }));
    assert_eq!(read(&w, &reader, &issue).as_array().unwrap().len(), 1);
    w.patch(Table::Members, &member, json!({ "removed": true }));
    assert_eq!(read(&w, &reader, &issue), json!([]));
}

#[test]
fn moved_issue_keeps_historical_project_links_without_a_connected_repository() {
    let (w, old, issue) = world("github-links-moved");
    let link = seed(&w, &old, &issue, &w.ws, 1.0, 1.0, json!({}));
    let destination = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Destination" }));
    w.patch(Table::Issues, &issue, json!({ "projectId": destination }));
    w.patch(Table::Projects, &old, json!({ "deletingAt": 1 }));
    assert_eq!(ids(&read(&w, &w.owner, &issue)), std::slice::from_ref(&link));
    let (reader, member) = w.join("mover");
    w.app
        .store
        .write(|w| Ok(w.conn().execute("delete from grants where doc ->> '$.memberId' = ?1", [&member])?))
        .unwrap();
    w.put(Table::Grants, json!({ "workspaceId": w.ws, "memberId": member, "projectId": old, "perms": { "issues": "view", "chat": "none", "docs": "none", "boards": "none", "agents": "none" } }));
    assert_eq!(read(&w, &reader, &issue), json!([]));
    w.put(Table::Grants, json!({ "workspaceId": w.ws, "memberId": member, "projectId": destination, "perms": { "issues": "view", "chat": "none", "docs": "none", "boards": "none", "agents": "none" } }));
    assert_eq!(ids(&read(&w, &reader, &issue)), [link]);
    w.patch(Table::Projects, destination.as_str().unwrap(), json!({ "deletingAt": 1 }));
    assert_eq!(read(&w, &w.owner, &issue), json!([]));
}

#[test]
fn argument_validation_precedes_access_and_browser_values_do_not_panic() {
    let (w, _, issue) = world("github-links-args");
    for bad in [
        json!({}),
        json!([]),
        json!(null),
        json!({ "issueId": null }),
        json!({ "issueId": 3 }),
        json!({ "issueId": "invalid" }),
        json!({ "issueId": w.ws }),
        json!({ "issueId": issue, "extra": true }),
    ] {
        assert!(matches!(w.call(&person("unsigned"), "github:issueLinks", bad), Err(AppError::BadArgs(_))));
    }
}

#[test]
fn missing_optional_fields_and_malformed_retained_rows_do_not_panic() {
    let (w, project, issue) = world("github-links-malformed");
    let link = seed(&w, &project, &issue, &w.ws, 1.0, 1.0, json!({}));
    assert_eq!(
        read(&w, &w.owner, &issue),
        json!([{
            "_id": link, "kind": "pull", "repo": "krnl/atlas", "title": "Add webhooks", "url": "https://example.test/pull/9", "at": 1,
        }])
    );
    // Source v.optional fields may be absent, but explicit null is malformed stored data.
    for bad in [
        json!({ "title": false }),
        json!({ "at": "now" }),
        json!({ "checks": [] }),
        json!({ "number": null }),
        json!({ "sha": null }),
        json!({ "state": null }),
        json!({ "author": null }),
        json!({ "branch": null }),
        json!({ "checks": null }),
    ] {
        let id = seed(&w, &project, &issue, &w.ws, 2.0, 2.0, bad);
        assert!(matches!(
            w.call(&w.owner, "github:issueLinks", json!({ "issueId": issue })),
            Err(AppError::Internal(_))
        ));
        // Unreadable callers still get [] before any malformed retained projection is read.
        assert_eq!(read(&w, &person("unsigned"), &issue), json!([]));
        w.app.store.write(|w| Ok(w.conn().execute("delete from importedRows where id = ?1", [&id])?)).unwrap();
    }
    raw(&w, "not-json", TABLE, 3.0, "not json", &w.ws);
    assert_eq!(ids(&read(&w, &w.owner, &issue)), [link]);
    raw(
        &w,
        &new_id(Table::Issues),
        TABLE,
        4.0,
        &json!({
            "workspaceId": w.ws, "issueId": issue, "kind": "pull", "repo": "r", "title": "t", "url": "u", "at": 1,
        })
        .to_string(),
        &w.ws,
    );
    assert!(matches!(w.call(&w.owner, "github:issueLinks", json!({ "issueId": issue })), Err(AppError::Internal(_))));
}

#[test]
fn retained_query_uses_owned_creation_order_index_without_sorting_the_table() {
    let (w, _, issue) = world("github-links-plan");
    let plan = w
        .app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare(&format!("explain query plan {}", links_sql()))?;
            let rows = stmt
                .query_map([TABLE, &w.ws, &issue], |row| row.get::<_, String>(3))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows.join("; "))
        })
        .unwrap();
    assert!(plan.contains("USING INDEX github_issue_links_kept_order"), "{plan}");
    assert!(!plan.contains("TEMP B-TREE") && !plan.contains("SCAN importedRows"), "{plan}");
}
