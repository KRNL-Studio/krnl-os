//! Move answers through the public RPC dispatcher; scheduled continuations use the real scheduler.
use krnl_core::id::new_id;
use krnl_core::Table;
use krnl_store::{Doc, Index, Order};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::MOVED_PER_CALL;
use crate::access::take;
use crate::functions::delete_forever::tests::Fx;
use crate::functions::world::person;
use crate::functions::{fields, now_ms, str_of};
use crate::Identity;

type KeptSnapshot = (Vec<(String, String)>, Vec<(String, Vec<u8>)>);

fn rpc(x: &Fx, who: &Identity, path: &str, a: Value) -> Value {
    let out =
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(crate::rpc::handle_as(
            x.w.app.clone(),
            who.clone(),
            json!({ "calls": [{ "kind": "mutation", "path": path, "args": a }] }),
        ));
    out["results"][0].clone()
}
fn start(x: &Fx, to: &str) -> Value {
    let out = rpc(x, &x.rohit, "moveKnowledge:start", json!({ "projectId": x.vale, "to": to }));
    assert_eq!(out["status"], "success", "{out}");
    out["value"].clone()
}
fn refused(x: &Fx, who: &Identity, project: &str, to: &str, code: &str, words: &str) {
    let out = rpc(x, who, "moveKnowledge:start", json!({ "projectId": project, "to": to }));
    assert_eq!(out["errorData"], json!({ "code": code, "message": words }), "{out}");
}
fn folder(x: &Fx, project: &str, name: &str, parent: Option<&str>) -> String {
    let mut a = json!({ "projectId": project, "name": name });
    if let Some(p) = parent {
        a["parentId"] = json!(p);
    }
    x.made(&x.rohit, "folders:create", a)
}
fn rows(x: &Fx, table: Table, project: &str) -> Vec<Doc> {
    x.w.app
        .store
        .read(|r| {
            let range = Index::get(table, "by_workspaceId_and_projectId")?
                .eq("workspaceId", x.s.ws.as_str())
                .eq("projectId", project);
            Ok(take(r.walk(&range, Order::Asc, None)?, 1000, |_| true))
        })
        .unwrap()
}
fn folders(x: &Fx, project: &str) -> Vec<Doc> {
    x.w.app
        .store
        .read(|r| {
            let range = Index::get(Table::Folders, "by_workspaceId_and_projectId_and_order")?
                .eq("workspaceId", x.s.ws.as_str())
                .eq("projectId", project);
            Ok(take(r.walk(&range, Order::Asc, None)?, 2001, |_| true))
        })
        .unwrap()
}
fn moving(x: &Fx) -> Value {
    x.row(Table::Projects, &x.vale).unwrap()["moving"].clone()
}
fn next(x: &Fx) -> String {
    moving(x)["next"].as_str().unwrap().to_owned()
}
fn pending_move_jobs(x: &Fx) -> i64 {
    x.w.app.store.read(|r| Ok(r.conn().query_row("select count(*) from _scheduled_functions where doc ->> '$.name' = 'moveKnowledge:step' and doc ->> '$.state.kind' = 'pending'", [], |r| r.get(0))?)).unwrap()
}
fn patch(x: &Fx, table: Table, id: &str, a: Value) {
    x.w.patch(table, id, a);
}
fn settled(x: &Fx, to: &str) {
    assert!(!x.row(Table::Projects, &x.vale).unwrap().contains_key("moving"));
    assert!(!x.row(Table::Projects, to).unwrap().contains_key("movingIn"));
    assert_eq!(pending_move_jobs(x), 0);
}

// TS: hub/convex/deleteForever.test.ts:171, moveKnowledge answers and the survival after project deletion.
// Its unrelated deleteForever permission/confirmation answers remain in delete_forever/tests.rs.
#[test]
fn archived_project_moves_knowledge_under_restricted_folder_copies() {
    let x = Fx::new("mk-tree");
    let ridge = x.w.project(&x.s, "Ridge");
    let hr = folder(&x, &x.vale, "HR", None);
    let pay = folder(&x, &x.vale, "Pay", Some(&hr));
    x.ok(&x.rohit, "folders:setAccess", json!({ "folderId": pay, "members": [x.priya_id] }));
    let plan = x.doc(&x.rohit, "Plan", None);
    let sub = x.doc(&x.rohit, "Sub-plan", Some(&plan));
    let salaries = x.made(
        &x.rohit,
        "docs:create",
        json!({ "workspaceId": x.s.ws, "projectId": x.vale, "folderId": pay, "title": "Salaries" }),
    );
    let db = x.made(
        &x.rohit,
        "databases:create",
        json!({ "workspaceId": x.s.ws, "projectId": x.vale, "folderId": hr, "name": "People" }),
    );
    let board = x.made(&x.rohit, "boards:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Map" }));
    let issue = x.ok(&x.rohit, "issues:create", json!({ "projectId": x.vale, "title": "Goes with it" }));
    x.settle();
    refused(&x, &x.rohit, &x.vale, &ridge, "bad_request", "Archive the project first");
    x.archive_project(&x.vale);
    refused(
        &x,
        &x.priya,
        &x.vale,
        &ridge,
        "forbidden",
        "Only an owner or admin can move a project’s docs, databases and boards",
    );
    assert_eq!(start(&x, &ridge), json!({ "done": true }));
    let copies = folders(&x, &ridge);
    let named = |name| copies.iter().find(|f| str_of(f, "name") == name).unwrap();
    let top = named("Vale");
    let new_hr = named("HR");
    let new_pay = named("Pay");
    assert!(!top.contains_key("parentId"));
    assert_eq!(new_hr.get("parentId"), top.get("_id"));
    assert_eq!(new_pay.get("parentId"), new_hr.get("_id"));
    assert_eq!(new_pay.get("restrictedTo"), Some(&json!([x.priya_id])));
    for id in [&plan, &sub, &salaries] {
        assert_eq!(x.row(Table::Docs, id).unwrap()["projectId"], ridge);
    }
    assert_eq!(x.row(Table::Docs, &plan).unwrap().get("folderId"), top.get("_id"));
    assert_eq!(x.row(Table::Docs, &salaries).unwrap().get("folderId"), new_pay.get("_id"));
    let child = x.row(Table::Docs, &sub).unwrap();
    assert_eq!(child["parentId"], plan);
    assert!(!child.contains_key("folderId"));
    let database = x.row(Table::Databases, &db).unwrap();
    assert_eq!(database["projectId"], ridge);
    assert_eq!(database.get("folderId"), new_hr.get("_id"));
    let b = x.row(Table::Boards, &board).unwrap();
    assert_eq!(b["projectId"], ridge);
    assert_eq!(b.get("folderId"), top.get("_id"));
    assert!(!x.ok(&x.priya, "docs:get", json!({ "docId": salaries })).is_null());
    assert!(x.ok(&x.sam, "docs:get", json!({ "docId": salaries })).is_null());
    settled(&x, &ridge);
    assert_eq!(x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap(), json!({ "done": true }));
    x.settle();
    assert!(x.gone(Table::Projects, &x.vale));
    assert!(x.gone(Table::Issues, issue["id"].as_str().unwrap()));
    assert!(!x.gone(Table::Docs, &salaries));
    assert!(!x.gone(Table::Databases, &db));
    assert!(!x.gone(Table::Boards, &board));
}

// TS: hub/convex/deleteForever.test.ts:253, and :567 movingIn/deletion/shareMention/clearing.
#[test]
fn batches_lock_both_projects_and_clear_their_marks_after_scheduler_completion() {
    let x = Fx::new("mk-batches");
    let ridge = x.w.project(&x.s, "Ridge");
    let shut = folder(&x, &x.vale, "Board only", None);
    x.ok(&x.rohit, "folders:setAccess", json!({ "folderId": shut, "members": [] }));
    x.crowded(&x.vale, MOVED_PER_CALL as i64 + 5);
    x.archive_project(&x.vale);
    assert_eq!(start(&x, &ridge), json!({ "done": false }));
    assert_eq!(rows(&x, Table::Docs, &x.vale).len(), 5);
    assert_eq!(rows(&x, Table::Docs, &ridge).len(), MOVED_PER_CALL);
    assert_eq!(x.row(Table::Projects, &ridge).unwrap()["movingIn"], x.vale);
    assert!(x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap_err().to_string().contains("still moving"));
    x.archive_project(&ridge);
    assert!(x
        .remove(&x.rohit, "project", &ridge, "Ridge")
        .unwrap_err()
        .to_string()
        .contains("moving into this project"));
    let copy = moving(&x)["folders"].as_array().unwrap().iter().find(|f| f["from"] == shut).unwrap()["to"]
        .as_str()
        .unwrap()
        .to_owned();
    let room = x.made(
        &x.rohit,
        "channels:create",
        json!({ "workspaceId": x.s.ws, "projectId": ridge, "folderId": copy, "name": "board" }),
    );
    let said =
        x.ok(&x.rohit, "messages:send", json!({ "channelId": room, "body": format!("Over to <@{}>", x.priya_id) }));
    assert!(x
        .no(&x.rohit, "messages:shareMention", json!({ "messageId": said, "memberId": x.priya_id }))
        .contains("moving between projects here"));
    x.settle();
    assert!(rows(&x, Table::Docs, &x.vale).is_empty());
    assert_eq!(rows(&x, Table::Docs, &ridge).len(), 205);
    settled(&x, &ridge);
    x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap();
}

// TS: hub/convex/deleteForever.test.ts:417, including all four folder refusals, removed copies,
// a newly appearing restricted folder, access for Sam/Priya, replacement top and later folder creation.
#[test]
fn missing_copies_are_recreated_with_current_restrictions() {
    let x = Fx::new("mk-recreate");
    let ridge = x.w.project(&x.s, "Ridge");
    let kept = folder(&x, &x.vale, "Board only", None);
    x.ok(&x.rohit, "folders:setAccess", json!({ "folderId": kept, "members": [] }));
    x.crowded(&x.vale, 205);
    x.archive_project(&x.vale);
    assert_eq!(start(&x, &ridge), json!({ "done": false }));
    let state = moving(&x);
    for a in [json!({ "projectId": x.vale, "name": "Late" }), json!({ "projectId": ridge, "name": "Late" })] {
        assert!(x.no(&x.rohit, "folders:create", a).contains("moving between projects here"));
    }
    assert!(x
        .no(&x.rohit, "folders:setAccess", json!({ "folderId": kept, "members": null }))
        .contains("moving between projects here"));
    assert!(x
        .no(&x.rohit, "folders:remove", json!({ "folderId": state["top"] }))
        .contains("moving between projects here"));
    let minutes = rows(&x, Table::Docs, &x.vale)[0]["_id"].as_str().unwrap().to_owned();
    patch(&x, Table::Docs, &minutes, json!({ "folderId": kept }));
    let copy = state["folders"].as_array().unwrap().iter().find(|f| f["from"] == kept).unwrap()["to"].as_str().unwrap();
    let late = x.w.app.store.write(|w| {
        w.delete(Table::Folders, copy)?; w.delete(Table::Folders, state["top"].as_str().unwrap())?;
        let f = w.insert(Table::Folders, fields(json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Late", "order": 9, "restrictedTo": [x.priya_id] })))?;
        w.insert(Table::Docs, fields(json!({ "workspaceId": x.s.ws, "projectId": x.vale, "folderId": f, "title": "Late page", "markdown": "", "archived": false, "createdBy": x.s.owner, "updatedBy": x.s.owner, "updatedAt": 0 })))
    }).unwrap();
    x.settle();
    for id in [&minutes, &late] {
        let d = x.row(Table::Docs, id).unwrap();
        assert_eq!(d["projectId"], ridge);
        assert_eq!(x.row(Table::Folders, d["folderId"].as_str().unwrap()).unwrap()["projectId"], ridge);
        assert!(x.ok(&x.sam, "docs:get", json!({ "docId": id })).is_null());
    }
    assert!(x.ok(&x.priya, "docs:get", json!({ "docId": minutes })).is_null());
    assert!(!x.ok(&x.priya, "docs:get", json!({ "docId": late })).is_null());
    let fs = folders(&x, &ridge);
    let top = fs.iter().find(|f| !f.contains_key("parentId")).unwrap();
    assert_eq!(top["name"], "Vale");
    assert!(!top.contains_key("restrictedTo"));
    folder(&x, &ridge, "Later", None);
    settled(&x, &ridge);
}

// TS: hub/convex/deleteForever.test.ts:486, its move-into-deleting-project refusal only.
#[test]
fn deleting_target_is_refused_before_any_move() {
    let x = Fx::new("mk-deleting");
    let ridge = x.w.project(&x.s, "Ridge");
    x.crowded(&x.vale, crate::functions::purge::PURGE_BATCH);
    x.archive_project(&x.vale);
    x.archive_project(&ridge);
    assert_eq!(x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap(), json!({ "done": false }));
    refused(&x, &x.rohit, &ridge, &x.vale, "bad_request", "Choose a project that is not archived");
    x.settle();
    assert!(x.gone(Table::Projects, &x.vale));
}

// TS: hub/convex/moveKnowledge.ts:26-57, refusal branches without dedicated TS assertions.
#[test]
fn source_and_target_refusals_keep_the_literal_order() {
    let x = Fx::new("mk-refusals");
    let ridge = x.w.project(&x.s, "Ridge");
    let missing = new_id(Table::Projects);
    for a in [
        json!({ "projectId": x.s.ws, "to": ridge }),
        json!({ "projectId": x.vale, "to": x.s.ws }),
        json!({ "projectId": x.vale, "to": ridge, "extra": true }),
        json!({ "projectId": x.vale, "to": null }),
    ] {
        let out = rpc(&x, &x.rohit, "moveKnowledge:start", a);
        assert_eq!(out["errorMessage"], "Server Error", "{out}");
        assert!(out.get("errorData").is_none(), "{out}");
    }
    let out = person("outside");
    x.w.ui_as(&out, "users:ensure", json!({})).unwrap();
    refused(&x, &out, &missing, &ridge, "not_found", "No such project");
    refused(&x, &out, &x.vale, &ridge, "forbidden", "You are not in this workspace");
    patch(&x, Table::Members, &x.s.owner, json!({ "kind": "agent" }));
    refused(
        &x,
        &x.rohit,
        &x.vale,
        &ridge,
        "forbidden",
        "Only an owner or admin can move a project’s docs, databases and boards",
    );
    patch(&x, Table::Members, &x.s.owner, json!({ "kind": "human" }));
    patch(&x, Table::Projects, &x.vale, json!({ "deletingAt": 1, "movingIn": ridge }));
    refused(&x, &x.rohit, &x.vale, &missing, "bad_request", "This project is being deleted for good");
    patch(&x, Table::Projects, &x.vale, json!({ "deletingAt": 0 }));
    refused(&x, &x.rohit, &x.vale, &missing, "bad_request", "Archive the project first");
    x.archive_project(&x.vale);
    refused(
        &x,
        &x.rohit,
        &x.vale,
        &missing,
        "bad_request",
        "Another project’s docs, databases and boards are moving into it. Try once they are there.",
    );
    patch(&x, Table::Projects, &x.vale, json!({ "movingIn": null }));
    refused(&x, &x.rohit, &x.vale, &missing, "not_found", "No such project to move them to");
    let other = x.w.studio("Other");
    let foreign = x.w.project(&other, "Foreign");
    refused(&x, &x.rohit, &x.vale, &foreign, "not_found", "No such project to move them to");
    refused(&x, &x.rohit, &x.vale, &x.vale, "bad_request", "Choose a project that is not archived");
    patch(&x, Table::Projects, &ridge, json!({ "status": "archived", "moving": {}, "movingIn": x.vale }));
    refused(&x, &x.rohit, &x.vale, &ridge, "bad_request", "Choose a project that is not archived");
    patch(&x, Table::Projects, &ridge, json!({ "status": "active", "deletingAt": 1 }));
    refused(&x, &x.rohit, &x.vale, &ridge, "bad_request", "Choose a project that is not archived");
    patch(&x, Table::Projects, &ridge, json!({ "deletingAt": 0 }));
    refused(
        &x,
        &x.rohit,
        &x.vale,
        &ridge,
        "bad_request",
        "That project’s own docs are moving to another project. Choose another.",
    );
    patch(&x, Table::Projects, &ridge, json!({ "moving": null }));
    refused(
        &x,
        &x.rohit,
        &x.vale,
        &ridge,
        "bad_request",
        "Another project’s docs are moving into that one. Try once they are there.",
    );
    assert!(folders(&x, &ridge).is_empty());
}

// TS: hub/convex/moveKnowledge.ts:34-38 and lib/moves.ts:11, retry only the same stalled destination.
#[test]
fn failed_continuation_rolls_back_and_same_target_retry_resumes_it() {
    let x = Fx::new("mk-retry");
    let ridge = x.w.project(&x.s, "Ridge");
    let elsewhere = x.w.project(&x.s, "Elsewhere");
    x.crowded(&x.vale, 401);
    x.archive_project(&x.vale);
    assert_eq!(start(&x, &ridge), json!({ "done": false }));
    let job = next(&x);
    refused(&x, &x.rohit, &x.vale, &ridge, "bad_request", "Its docs, databases and boards are moving already");
    patch(&x, Table::ScheduledFunctions, &job, json!({ "state": { "kind": "inProgress" } }));
    refused(&x, &x.rohit, &x.vale, &ridge, "bad_request", "Its docs, databases and boards are moving already");
    patch(&x, Table::ScheduledFunctions, &job, json!({ "state": { "kind": "pending" } }));
    // Fail the final state write, after the continuation has moved 200 rows and scheduled its next batch.
    x.w.app.store.write(|w| Ok(w.conn().execute_batch("create trigger move_step_fail before update on projects when json_extract(new.doc, '$.moving.next') is not null begin select raise(abort, 'move continuation refused'); end;")?)).unwrap();
    for a in crate::scheduler::run_due(&x.w.app, now_ms() + 1000.0).unwrap().actions {
        a.join().unwrap();
    }
    assert_eq!(x.row(Table::ScheduledFunctions, &job).unwrap()["state"]["kind"], "failed");
    assert_eq!(rows(&x, Table::Docs, &ridge).len(), 200);
    assert_eq!(rows(&x, Table::Docs, &x.vale).len(), 201);
    assert_eq!(pending_move_jobs(&x), 0);
    assert_eq!(next(&x), job);
    x.w.app.store.write(|w| Ok(w.conn().execute_batch("drop trigger move_step_fail")?)).unwrap();
    refused(&x, &x.rohit, &x.vale, &elsewhere, "bad_request", "Its docs, databases and boards are moving already");
    // Retry bypasses fresh target status/busy checks, as TS does.
    x.archive_project(&ridge);
    assert_eq!(start(&x, &ridge), json!({ "done": false }));
    assert_ne!(next(&x), job);
    assert_eq!(rows(&x, Table::Docs, &ridge).len(), 400);
    x.settle();
    assert_eq!(rows(&x, Table::Docs, &ridge).len(), 401);
    settled(&x, &ridge);
}

// TS: hub/convex/lib/moves.ts:11, cancelled, missing and absent jobs are stalled too.
#[test]
fn cancelled_missing_and_absent_jobs_can_be_retried() {
    for state in ["canceled", "gone", "absent"] {
        let x = Fx::new(state);
        let ridge = x.w.project(&x.s, "Ridge");
        x.crowded(&x.vale, 201);
        x.archive_project(&x.vale);
        start(&x, &ridge);
        let job = next(&x);
        if state == "canceled" {
            x.w.app.store.write(|w| crate::scheduler::cancel(w, &job).map_err(anyhow::Error::from)).unwrap();
        } else {
            x.w.app.store.write(|w| w.delete(Table::ScheduledFunctions, &job)).unwrap();
        }
        if state == "absent" {
            let mut s = moving(&x);
            s.as_object_mut().unwrap().remove("next");
            patch(&x, Table::Projects, &x.vale, json!({ "moving": s }));
        }
        assert_eq!(start(&x, &ridge), json!({ "done": true }));
        settled(&x, &ridge);
    }
}

// TS: hub/convex/moveKnowledge.ts:153-187, combined budget, all page inheritance kinds and exact-200 continuation.
#[test]
fn shared_budget_moves_docs_then_databases_then_boards_and_clears_inherited_folders() {
    let x = Fx::new("mk-budget");
    let ridge = x.w.project(&x.s, "Ridge");
    let f = folder(&x, &x.vale, "Filed", None);
    x.crowded(&x.vale, 198);
    let docs = rows(&x, Table::Docs, &x.vale);
    for (i, key) in ["parentId", "databaseRowId", "databaseTemplateId"].iter().enumerate() {
        let id = match *key {
            "parentId" => new_id(Table::Docs),
            "databaseRowId" => new_id(Table::DatabaseRows),
            _ => new_id(Table::DatabaseTemplates),
        };
        patch(&x, Table::Docs, docs[i]["_id"].as_str().unwrap(), json!({ *key: id, "folderId": f }));
    }
    let dbs: Vec<_> = (0..3)
        .map(|i| {
            x.made(
                &x.rohit,
                "databases:create",
                json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": format!("Database {i}"), "folderId": f }),
            )
        })
        .collect();
    let board = x.made(
        &x.rohit,
        "boards:create",
        json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Board", "folderId": f }),
    );
    x.archive_project(&x.vale);
    assert_eq!(start(&x, &ridge), json!({ "done": false }));
    assert_eq!(rows(&x, Table::Docs, &ridge).len(), 198);
    assert_eq!(rows(&x, Table::Databases, &ridge).len(), 2);
    assert_eq!(x.row(Table::Boards, &board).unwrap()["projectId"], x.vale);
    for d in &docs[..3] {
        assert!(!x.row(Table::Docs, d["_id"].as_str().unwrap()).unwrap().contains_key("folderId"));
    }
    x.settle();
    for id in dbs.iter().chain(std::iter::once(&board)) {
        let table = if id == &board { Table::Boards } else { Table::Databases };
        assert_eq!(x.row(table, id).unwrap()["projectId"], ridge);
    }
    settled(&x, &ridge);
    let y = Fx::new("mk-exact");
    let to = y.w.project(&y.s, "Ridge");
    y.crowded(&y.vale, 200);
    y.archive_project(&y.vale);
    assert_eq!(start(&y, &to), json!({ "done": false }));
    assert!(rows(&y, Table::Docs, &y.vale).is_empty());
    y.settle();
    settled(&y, &to);
}

// TS: hub/convex/moveKnowledge.ts:129-137, a vanished/foreign folder and recursion cutoff restrict to admins.
#[test]
fn unresolved_folders_are_placed_in_admin_only_copies() {
    let x = Fx::new("mk-unresolved");
    let ridge = x.w.project(&x.s, "Ridge");
    x.crowded(&x.vale, 205);
    let d = rows(&x, Table::Docs, &x.vale);
    let missing = new_id(Table::Folders);
    patch(&x, Table::Docs, d[0]["_id"].as_str().unwrap(), json!({ "folderId": missing }));
    let foreign = folder(&x, &ridge, "Foreign", None);
    patch(&x, Table::Docs, d[1]["_id"].as_str().unwrap(), json!({ "folderId": foreign }));
    x.archive_project(&x.vale);
    start(&x, &ridge);
    // A late cycle reaches MAX_DEPTH in placer; each copy stays under an admin-only fallback.
    let cycle =
        x.w.put(Table::Folders, json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Cycle", "order": 1 }));
    patch(&x, Table::Folders, &cycle, json!({ "parentId": cycle }));
    patch(&x, Table::Docs, d[200]["_id"].as_str().unwrap(), json!({ "folderId": cycle }));
    x.settle();
    for doc in [&d[0], &d[1], &d[200]] {
        let id = doc["_id"].as_str().unwrap();
        let moved = x.row(Table::Docs, id).unwrap();
        assert_eq!(moved["projectId"], ridge);
        assert!(x.ok(&x.priya, "docs:get", json!({ "docId": id })).is_null());
    }
    for doc in [&d[0], &d[1]] {
        let moved = x.row(Table::Docs, doc["_id"].as_str().unwrap()).unwrap();
        let f = x.row(Table::Folders, moved["folderId"].as_str().unwrap()).unwrap();
        assert_eq!(f["name"], "Owners and admins only");
        assert_eq!(f["restrictedTo"], json!([]));
    }
}

// TS: hub/convex/moveKnowledge.ts:62-73. Source depth 20 refuses; 19 fits under the added top.
#[test]
fn folder_cap_and_depth_refuse_before_inserting_copies() {
    let x = Fx::new("mk-cap");
    let ridge = x.w.project(&x.s, "Ridge");
    x.archive_project(&x.vale);
    x.w.app
        .store
        .write(|w| {
            for i in 0..1000 {
                w.insert(
                    Table::Folders,
                    fields(json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": format!("F{i}"), "order": i })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    refused(
        &x,
        &x.rohit,
        &x.vale,
        &ridge,
        "bad_request",
        "This workspace has too many folders to copy these. Delete some empty folders first.",
    );
    assert!(folders(&x, &ridge).is_empty());
    let y = Fx::new("mk-depth");
    let to = y.w.project(&y.s, "Ridge");
    let mut last = None;
    for i in 0..20 {
        last = Some(folder(&y, &y.vale, &format!("F{i}"), last.as_deref()));
    }
    y.archive_project(&y.vale);
    refused(
        &y,
        &y.rohit,
        &y.vale,
        &to,
        "bad_request",
        "Its folders go too deep to fit under one more. Move the deepest ones up first.",
    );
    assert!(folders(&y, &to).is_empty());
    y.w.app.store.write(|w| w.delete(Table::Folders, last.as_deref().unwrap())).unwrap();
    assert_eq!(start(&y, &to), json!({ "done": true }));
    assert_eq!(folders(&y, &to).len(), 20);
}

// Native transaction assertion: fail after copies, document moves and scheduling, while saving next.
#[test]
fn failed_start_rolls_back_copies_moves_marks_and_its_scheduled_continuation() {
    let x = Fx::new("mk-rollback");
    let ridge = x.w.project(&x.s, "Ridge");
    folder(&x, &x.vale, "Kept", None);
    x.crowded(&x.vale, 201);
    x.archive_project(&x.vale);
    let source = x.row(Table::Projects, &x.vale).unwrap();
    let target = x.row(Table::Projects, &ridge).unwrap();
    x.w.app.store.write(|w| Ok(w.conn().execute_batch("create trigger move_start_fail before update on projects when json_extract(new.doc, '$.moving.next') is not null begin select raise(abort, 'move progress refused'); end;")?)).unwrap();
    let out = rpc(&x, &x.rohit, "moveKnowledge:start", json!({ "projectId": x.vale, "to": ridge }));
    assert_ne!(out["status"], "success", "{out}");
    assert_eq!(x.row(Table::Projects, &x.vale).unwrap(), source);
    assert_eq!(x.row(Table::Projects, &ridge).unwrap(), target);
    assert_eq!(rows(&x, Table::Docs, &x.vale).len(), 201);
    assert!(rows(&x, Table::Docs, &ridge).is_empty());
    assert!(folders(&x, &ridge).is_empty());
    assert_eq!(pending_move_jobs(&x), 0);
    x.w.app.store.write(|w| Ok(w.conn().execute_batch("drop trigger move_start_fail")?)).unwrap();
    assert_eq!(start(&x, &ridge), json!({ "done": false }));
    x.settle();
    settled(&x, &ridge);
}

#[test]
fn internal_step_is_not_public_and_is_a_noop_after_completion() {
    assert!(crate::functions::find("moveKnowledge:step", "mutation").is_none());
    let x = Fx::new("mk-internal");
    let ridge = x.w.project(&x.s, "Ridge");
    x.archive_project(&x.vale);
    assert_eq!(start(&x, &ridge), json!({ "done": true }));
    for project_id in [&x.vale, &new_id(Table::Projects)] {
        let job =
            x.w.app
                .store
                .write(|w| {
                    crate::scheduler::run_after(w, 0.0, "moveKnowledge:step", json!({ "projectId": project_id }))
                        .map_err(anyhow::Error::from)
                })
                .unwrap();
        x.settle();
        assert_eq!(x.row(Table::ScheduledFunctions, &job).unwrap()["state"]["kind"], "success");
    }
    settled(&x, &ridge);
    assert!(matches!(crate::functions::job("moveKnowledge:step"), Some(crate::functions::Job::Mutation(_))));
}

// Native safety boundary: a kept-only board must not be silently left behind by a successful rescue.
// Once it is materialised, kept claims beneath moved parents retain their exact ids and file bytes.
#[test]
fn kept_only_knowledge_refuses_a_move_until_materialised_and_preserves_its_files() {
    use krnl_store::rusqlite::params;
    let x = Fx::new("mk-kept-proof");
    let ridge = x.w.project(&x.s, "Ridge");
    let page = x.doc(&x.rohit, "Live page", None);
    let board =
        x.made(&x.rohit, "boards:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Live board" }));
    x.settle();
    let kept_board = new_id(Table::Boards);
    let mut kept_board_doc = x.row(Table::Boards, &board).unwrap();
    kept_board_doc.insert("_id".into(), json!(kept_board));
    kept_board_doc.insert("_creationTime".into(), json!(1));
    kept_board_doc.insert("name".into(), json!("Unmaterialised board"));
    let live_doc_media = new_id(Table::DocMedia);
    let live_board_media = new_id(Table::BoardMedia);
    let kept_board_media = new_id(Table::BoardMedia);
    let files: Vec<_> = (0..3).map(|_| new_id(Table::Storage)).collect();
    let checksum = hex::encode(Sha256::digest([1, 2, 3]));
    let keep = [
        (kept_board.clone(), "boards", Value::Object(kept_board_doc)),
        (
            live_doc_media.clone(),
            "docMedia",
            json!({ "_id": live_doc_media, "_creationTime": 1,
            "workspaceId": x.s.ws, "docId": page, "storageId": files[0], "createdBy": x.s.owner,
            "name": "010203.png", "contentType": "image/png", "size": 3 }),
        ),
        (
            live_board_media.clone(),
            "boardMedia",
            json!({ "_id": live_board_media, "_creationTime": 1, "boardId": board,
                "name": "010203.png", "storageId": files[1] }),
        ),
        (
            kept_board_media.clone(),
            "boardMedia",
            json!({ "_id": kept_board_media, "_creationTime": 1, "boardId": kept_board,
                "name": "010203.png", "storageId": files[2] }),
        ),
    ];
    x.w.app.store.write(|w| {
        for (id, table, doc) in &keep {
            w.conn().execute("insert into importedRows(id,tbl,created,doc,workspaceId) values(?1,?2,1,?3,?4)", params![id, table, doc.to_string(), x.s.ws])?;
        }
        for file in &files {
            let doc = json!({ "_id": file, "_creationTime": 1, "contentType": "image/png", "size": 3, "sha256": checksum });
            w.conn().execute("insert into importedRows(id,tbl,created,doc,workspaceId) values(?1,'_storage',1,?3,?2)", params![file, x.s.ws, doc.to_string()])?;
            w.conn().execute("insert into importedFiles(id,workspaceId,contentType,size,sha256,content) values(?1,?2,'image/png',3,?3,x'010203')", params![file, x.s.ws, checksum])?;
        }
        Ok(())
    }).unwrap();
    let kept_state = || -> KeptSnapshot {
        x.w.app
            .store
            .read(|r| {
                let mut rows = r.conn().prepare("select id,doc from importedRows order by id")?;
                let rows = rows.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
                let mut files = r.conn().prepare("select id,content from importedFiles order by id")?;
                let files = files.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
                Ok((rows, files))
            })
            .unwrap()
    };
    let before = kept_state();
    x.archive_project(&x.vale);
    let source = x.row(Table::Projects, &x.vale).unwrap();
    let target = x.row(Table::Projects, &ridge).unwrap();
    refused(
        &x,
        &x.rohit,
        &x.vale,
        &ridge,
        "bad_request",
        "This project has imported docs, databases or boards that are not ready to move.",
    );
    assert_eq!(kept_state(), before);
    assert_eq!(x.row(Table::Projects, &x.vale).unwrap(), source);
    assert_eq!(x.row(Table::Projects, &ridge).unwrap(), target);
    assert_eq!(x.row(Table::Docs, &page).unwrap()["projectId"], x.vale);
    assert_eq!(x.row(Table::Boards, &board).unwrap()["projectId"], x.vale);
    assert!(folders(&x, &ridge).is_empty(), "copied folders roll back with the refusal");
    assert_eq!(pending_move_jobs(&x), 0);
    // Use the store's ordinary move-in primitive to make the exact retained board live. The move
    // then needs no special kept-row writer: media still names the same board id.
    let mut body = keep[0].2.as_object().unwrap().clone();
    body.remove("_id");
    body.remove("_creationTime");
    x.w.app
        .store
        .write(|w| {
            w.insert_moved(Table::Boards, &kept_board, 1.0, body)?;
            w.conn().execute("delete from importedRows where id = ?1", [&kept_board])?;
            Ok(())
        })
        .unwrap();
    let ready = kept_state();
    assert_eq!(start(&x, &ridge), json!({ "done": true }));
    assert_eq!(kept_state(), ready, "moving live parents never edits their kept claims/files");
    assert_eq!(x.row(Table::Docs, &page).unwrap()["projectId"], ridge);
    assert_eq!(x.row(Table::Boards, &board).unwrap()["projectId"], ridge);
    assert_eq!(x.row(Table::Boards, &kept_board).unwrap()["projectId"], ridge);
    x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap();
    x.settle();
    let after = kept_state();
    for id in [&live_doc_media, &live_board_media, &kept_board_media, &files[0], &files[1], &files[2]] {
        assert!(after.0.iter().any(|(kept, _)| kept == id));
    }
    assert_eq!(after.1.len(), 3);
    for file in &files {
        assert!(after.1.contains(&(file.clone(), vec![1, 2, 3])));
    }
    assert!(!x.gone(Table::Boards, &kept_board));
    assert!(!x.gone(Table::Docs, &page));
    assert!(!x.gone(Table::Boards, &board));
}

#[test]
fn kept_knowledge_appearing_between_batches_keeps_both_projects_locked() {
    let x = Fx::new("mk-late-kept");
    let ridge = x.w.project(&x.s, "Ridge");
    x.crowded(&x.vale, 201);
    x.archive_project(&x.vale);
    assert_eq!(start(&x, &ridge), json!({ "done": false }));
    let job = next(&x);
    let source = x.row(Table::Projects, &x.vale).unwrap();
    let target = x.row(Table::Projects, &ridge).unwrap();
    let kept = new_id(Table::Boards);
    let body = json!({ "_id": kept, "_creationTime": 1,
        "workspaceId": x.s.ws, "projectId": x.vale, "name": "Waiting board" })
    .to_string();
    x.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "insert into importedRows(id,tbl,created,doc,workspaceId) values(?1,'boards',1,?2,?3)",
                krnl_store::rusqlite::params![kept, body, x.s.ws],
            )?;
            Ok(())
        })
        .unwrap();
    x.settle();
    assert_eq!(x.row(Table::ScheduledFunctions, &job).unwrap()["state"]["kind"], "failed");
    assert_eq!(x.row(Table::Projects, &x.vale).unwrap(), source);
    assert_eq!(x.row(Table::Projects, &ridge).unwrap(), target);
    assert_eq!(rows(&x, Table::Docs, &x.vale).len(), 1);
    assert_eq!(rows(&x, Table::Docs, &ridge).len(), 200);
    let retained: String =
        x.w.app
            .store
            .read(|r| Ok(r.conn().query_row("select doc from importedRows where id = ?1", [&kept], |r| r.get(0))?))
            .unwrap();
    assert_eq!(retained, body);
    assert!(x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap_err().to_string().contains("still moving"));
}
