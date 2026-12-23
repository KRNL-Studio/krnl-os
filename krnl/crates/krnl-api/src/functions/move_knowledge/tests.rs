//! Move answers through the public RPC dispatcher; scheduled continuations use the real scheduler.
use krnl_core::id::new_id;
use krnl_core::Table;
use krnl_store::rusqlite::params;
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
    let out = rpc(x, &x.rohan, "moveKnowledge:start", json!({ "projectId": x.vale, "to": to }));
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
    x.made(&x.rohan, "folders:create", a)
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
/// A row krnl-import kept aside in `importedRows`, as it keeps one: its fields, without `_id` and `_creationTime`.
fn keep(x: &Fx, table: &str, id: &str, created: f64, doc: Value) {
    x.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, ?3, ?4, ?5)",
                params![id, table, created, doc.to_string(), x.s.ws],
            )?;
            Ok(())
        })
        .unwrap();
}
/// A kept page of Vale, with `more` fields over the ones every page has.
fn kept_page(x: &Fx, title: &str, more: Value) -> Value {
    let mut doc = fields(json!({ "workspaceId": x.s.ws, "projectId": x.vale, "title": title, "markdown": "",
        "archived": false, "createdBy": x.s.owner, "updatedAt": 0, "updatedBy": x.s.owner }));
    doc.extend(fields(more));
    Value::Object(doc)
}
fn kept(x: &Fx, id: &str) -> Value {
    let doc: String =
        x.w.app
            .store
            .read(|r| Ok(r.conn().query_row("select doc from importedRows where id = ?1", [id], |r| r.get(0))?))
            .unwrap();
    serde_json::from_str(&doc).unwrap()
}
/// Every kept row and every kept file's bytes.
fn kept_state(x: &Fx) -> KeptSnapshot {
    x.w.app
        .store
        .read(|r| {
            let mut rows = r.conn().prepare("select id, doc from importedRows order by id")?;
            let rows = rows.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
            let mut files = r.conn().prepare("select id, content from importedFiles order by id")?;
            let files = files.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
            Ok((rows, files))
        })
        .unwrap()
}

// TS: hub/convex/deleteForever.test.ts:171, its moveKnowledge answers, Priya's reach (:238), what the deletion
// takes (:241) and what outlives it. Its deleteForever refusals before the move are in delete_forever/tests.rs.
// Sam's and the board's checks are extra.
#[test]
fn archived_project_moves_knowledge_under_restricted_folder_copies() {
    let x = Fx::new("mk-tree");
    let ridge = x.w.project(&x.s, "Ridge");
    let hr = folder(&x, &x.vale, "HR", None);
    let pay = folder(&x, &x.vale, "Pay", Some(&hr));
    x.ok(&x.rohan, "folders:setAccess", json!({ "folderId": pay, "members": [x.priya_id] }));
    let plan = x.doc(&x.rohan, "Plan", None);
    let sub = x.doc(&x.rohan, "Sub-plan", Some(&plan));
    let salaries = x.made(
        &x.rohan,
        "docs:create",
        json!({ "workspaceId": x.s.ws, "projectId": x.vale, "folderId": pay, "title": "Salaries" }),
    );
    let db = x.made(
        &x.rohan,
        "databases:create",
        json!({ "workspaceId": x.s.ws, "projectId": x.vale, "folderId": hr, "name": "People" }),
    );
    let board = x.made(&x.rohan, "boards:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Map" }));
    let issue = x.ok(&x.rohan, "issues:create", json!({ "projectId": x.vale, "title": "Goes with it" }));
    x.settle();
    refused(&x, &x.rohan, &x.vale, &ridge, "bad_request", "Archive the project first");
    x.archive_project(&x.vale);
    refused(
        &x,
        &x.priya,
        &x.vale,
        &ridge,
        "forbidden",
        "Only an owner or admin can move a project’s docs, databases and canvases",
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
    assert_ne!(x.what_goes(&x.priya, "doc", &salaries), Value::Null);
    assert!(x.ok(&x.sam, "docs:get", json!({ "docId": salaries })).is_null());
    settled(&x, &ridge);
    let goes = x.what_goes(&x.rohan, "project", &x.vale)["goes"].clone();
    assert!(goes.as_array().unwrap().contains(&json!({ "count": 1, "words": "issue" })), "{goes}");
    assert_eq!(x.remove(&x.rohan, "project", &x.vale, "Vale").unwrap(), json!({ "done": true }));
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
    x.ok(&x.rohan, "folders:setAccess", json!({ "folderId": shut, "members": [] }));
    x.crowded(&x.vale, MOVED_PER_CALL as i64 + 5);
    x.archive_project(&x.vale);
    assert_eq!(start(&x, &ridge), json!({ "done": false }));
    assert_eq!(rows(&x, Table::Docs, &x.vale).len(), 5);
    assert_eq!(rows(&x, Table::Docs, &ridge).len(), MOVED_PER_CALL);
    assert_eq!(x.row(Table::Projects, &ridge).unwrap()["movingIn"], x.vale);
    assert!(x.remove(&x.rohan, "project", &x.vale, "Vale").unwrap_err().to_string().contains("still moving"));
    x.archive_project(&ridge);
    assert!(x
        .remove(&x.rohan, "project", &ridge, "Ridge")
        .unwrap_err()
        .to_string()
        .contains("moving into this project"));
    let copy = moving(&x)["folders"].as_array().unwrap().iter().find(|f| f["from"] == shut).unwrap()["to"]
        .as_str()
        .unwrap()
        .to_owned();
    let room = x.made(
        &x.rohan,
        "channels:create",
        json!({ "workspaceId": x.s.ws, "projectId": ridge, "folderId": copy, "name": "board" }),
    );
    let said =
        x.ok(&x.rohan, "messages:send", json!({ "channelId": room, "body": format!("Over to <@{}>", x.priya_id) }));
    assert!(x
        .no(&x.rohan, "messages:shareMention", json!({ "messageId": said, "memberId": x.priya_id }))
        .contains("moving between projects here"));
    x.settle();
    assert!(rows(&x, Table::Docs, &x.vale).is_empty());
    assert_eq!(rows(&x, Table::Docs, &ridge).len(), 205);
    settled(&x, &ridge);
    x.remove(&x.rohan, "project", &x.vale, "Vale").unwrap();
}

// TS: hub/convex/deleteForever.test.ts:417, including all four folder refusals, removed copies,
// a newly appearing restricted folder, access for Sam/Priya, replacement top and later folder creation.
#[test]
fn missing_copies_are_recreated_with_current_restrictions() {
    let x = Fx::new("mk-recreate");
    let ridge = x.w.project(&x.s, "Ridge");
    let kept = folder(&x, &x.vale, "Board only", None);
    x.ok(&x.rohan, "folders:setAccess", json!({ "folderId": kept, "members": [] }));
    x.crowded(&x.vale, 205);
    x.archive_project(&x.vale);
    assert_eq!(start(&x, &ridge), json!({ "done": false }));
    let state = moving(&x);
    for a in [json!({ "projectId": x.vale, "name": "Late" }), json!({ "projectId": ridge, "name": "Late" })] {
        assert!(x.no(&x.rohan, "folders:create", a).contains("moving between projects here"));
    }
    assert!(x
        .no(&x.rohan, "folders:setAccess", json!({ "folderId": kept, "members": null }))
        .contains("moving between projects here"));
    assert!(x
        .no(&x.rohan, "folders:remove", json!({ "folderId": state["top"] }))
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

// TS: hub/convex/deleteForever.test.ts:484, its move-into-deleting-project refusal (:499) only.
#[test]
fn deleting_target_is_refused_before_any_move() {
    let x = Fx::new("mk-deleting");
    let ridge = x.w.project(&x.s, "Ridge");
    x.crowded(&x.vale, crate::functions::purge::PURGE_BATCH);
    x.archive_project(&x.vale);
    x.archive_project(&ridge);
    assert_eq!(x.remove(&x.rohan, "project", &x.vale, "Vale").unwrap(), json!({ "done": false }));
    refused(&x, &x.rohan, &ridge, &x.vale, "bad_request", "Choose a project that is not archived");
    x.settle();
    assert!(x.gone(Table::Projects, &x.vale));
}

// TS: hub/convex/moveKnowledge.ts:26-47, refusal branches without dedicated TS assertions.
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
        let out = rpc(&x, &x.rohan, "moveKnowledge:start", a);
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
        &x.rohan,
        &x.vale,
        &ridge,
        "forbidden",
        "Only an owner or admin can move a project’s docs, databases and canvases",
    );
    patch(&x, Table::Members, &x.s.owner, json!({ "kind": "human" }));
    patch(&x, Table::Projects, &x.vale, json!({ "deletingAt": 1, "movingIn": ridge }));
    refused(&x, &x.rohan, &x.vale, &missing, "bad_request", "This project is being deleted for good");
    patch(&x, Table::Projects, &x.vale, json!({ "deletingAt": 0 }));
    refused(&x, &x.rohan, &x.vale, &missing, "bad_request", "Archive the project first");
    x.archive_project(&x.vale);
    refused(
        &x,
        &x.rohan,
        &x.vale,
        &missing,
        "bad_request",
        "Another project’s docs, databases and canvases are moving into it. Try once they are there.",
    );
    patch(&x, Table::Projects, &x.vale, json!({ "movingIn": null }));
    refused(&x, &x.rohan, &x.vale, &missing, "not_found", "No such project to move them to");
    let other = x.w.studio("Other");
    let foreign = x.w.project(&other, "Foreign");
    refused(&x, &x.rohan, &x.vale, &foreign, "not_found", "No such project to move them to");
    refused(&x, &x.rohan, &x.vale, &x.vale, "bad_request", "Choose a project that is not archived");
    patch(&x, Table::Projects, &ridge, json!({ "status": "archived", "moving": {}, "movingIn": x.vale }));
    refused(&x, &x.rohan, &x.vale, &ridge, "bad_request", "Choose a project that is not archived");
    patch(&x, Table::Projects, &ridge, json!({ "status": "active", "deletingAt": 1 }));
    refused(&x, &x.rohan, &x.vale, &ridge, "bad_request", "Choose a project that is not archived");
    patch(&x, Table::Projects, &ridge, json!({ "deletingAt": 0 }));
    refused(
        &x,
        &x.rohan,
        &x.vale,
        &ridge,
        "bad_request",
        "That project’s own docs are moving to another project. Choose another.",
    );
    patch(&x, Table::Projects, &ridge, json!({ "moving": null }));
    refused(
        &x,
        &x.rohan,
        &x.vale,
        &ridge,
        "bad_request",
        "Another project’s docs are moving into that one. Try once they are there.",
    );
    assert!(folders(&x, &ridge).is_empty());
}

// TS: hub/convex/moveKnowledge.ts:32-36 and lib/moves.ts:11, retry only the same stalled destination.
#[test]
fn failed_continuation_rolls_back_and_same_target_retry_resumes_it() {
    let x = Fx::new("mk-retry");
    let ridge = x.w.project(&x.s, "Ridge");
    let elsewhere = x.w.project(&x.s, "Elsewhere");
    x.crowded(&x.vale, 401);
    x.archive_project(&x.vale);
    assert_eq!(start(&x, &ridge), json!({ "done": false }));
    let job = next(&x);
    refused(&x, &x.rohan, &x.vale, &ridge, "bad_request", "Its docs, databases and canvases are moving already");
    patch(&x, Table::ScheduledFunctions, &job, json!({ "state": { "kind": "inProgress" } }));
    refused(&x, &x.rohan, &x.vale, &ridge, "bad_request", "Its docs, databases and canvases are moving already");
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
    refused(&x, &x.rohan, &x.vale, &elsewhere, "bad_request", "Its docs, databases and canvases are moving already");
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
                &x.rohan,
                "databases:create",
                json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": format!("Database {i}"), "folderId": f }),
            )
        })
        .collect();
    let board = x.made(
        &x.rohan,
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

// TS: hub/convex/moveKnowledge.ts:130-134, a vanished/foreign folder and recursion cutoff restrict to admins.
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

// TS: hub/convex/moveKnowledge.ts:49-61. Source depth 20 refuses; 19 fits under the added top.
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
        &x.rohan,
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
        &y.rohan,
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

// Native transaction assertion: fail after copies, document and kept-row moves and scheduling, while saving next.
#[test]
fn failed_start_rolls_back_copies_moves_marks_and_its_scheduled_continuation() {
    let x = Fx::new("mk-rollback");
    let ridge = x.w.project(&x.s, "Ridge");
    folder(&x, &x.vale, "Kept", None);
    x.crowded(&x.vale, MOVED_PER_CALL as i64 - 1);
    let page = new_id(Table::Docs);
    keep(&x, "docs", &page, 1.0, kept_page(&x, "Kept page", json!({})));
    x.archive_project(&x.vale);
    let source = x.row(Table::Projects, &x.vale).unwrap();
    let target = x.row(Table::Projects, &ridge).unwrap();
    let before = kept_state(&x);
    x.w.app.store.write(|w| Ok(w.conn().execute_batch("create trigger move_start_fail before update on projects when json_extract(new.doc, '$.moving.next') is not null begin select raise(abort, 'move progress refused'); end;")?)).unwrap();
    let out = rpc(&x, &x.rohan, "moveKnowledge:start", json!({ "projectId": x.vale, "to": ridge }));
    assert_ne!(out["status"], "success", "{out}");
    assert_eq!(x.row(Table::Projects, &x.vale).unwrap(), source);
    assert_eq!(x.row(Table::Projects, &ridge).unwrap(), target);
    assert_eq!(rows(&x, Table::Docs, &x.vale).len(), MOVED_PER_CALL - 1);
    assert!(rows(&x, Table::Docs, &ridge).is_empty());
    assert_eq!(kept_state(&x), before);
    assert!(folders(&x, &ridge).is_empty());
    assert_eq!(pending_move_jobs(&x), 0);
    x.w.app.store.write(|w| Ok(w.conn().execute_batch("drop trigger move_start_fail")?)).unwrap();
    assert_eq!(start(&x, &ridge), json!({ "done": false }));
    assert_eq!(kept(&x, &page)["projectId"], ridge);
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

// Native, no TS twin: docs, databases and boards krnl-import kept aside in `importedRows` move as moveSome
// (moveKnowledge.ts:154-180) moves live ones: into the target, filed by the placer, a page that inherits losing
// its folder. So deleting the source for good takes none of them, and a kept database moves in under the
// target. Kept media and file bytes under moved parents, and a kept page of another project, stay as they were.
#[test]
fn kept_docs_databases_and_boards_move_with_the_project_and_outlive_it() {
    let x = Fx::new("mk-kept");
    let ridge = x.w.project(&x.s, "Ridge");
    let hr = folder(&x, &x.vale, "HR", None);
    let pay = folder(&x, &x.vale, "Pay", Some(&hr));
    x.ok(&x.rohan, "folders:setAccess", json!({ "folderId": pay, "members": [x.priya_id] }));
    let page = x.doc(&x.rohan, "Live page", None);
    let board =
        x.made(&x.rohan, "boards:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Live board" }));
    x.settle();
    let [salaries, child, row_page, other] = [(); 4].map(|_| new_id(Table::Docs));
    let (db, kept_board) = (new_id(Table::Databases), new_id(Table::Boards));
    keep(&x, "docs", &salaries, 1.0, kept_page(&x, "Kept salaries", json!({ "folderId": pay })));
    keep(&x, "docs", &child, 2.0, kept_page(&x, "Kept child", json!({ "parentId": page, "folderId": hr })));
    let row = new_id(Table::DatabaseRows);
    keep(&x, "docs", &row_page, 3.0, kept_page(&x, "Kept row page", json!({ "databaseRowId": row, "folderId": hr })));
    keep(&x, "docs", &other, 4.0, kept_page(&x, "Kept elsewhere", json!({ "projectId": ridge })));
    keep(
        &x,
        "databases",
        &db,
        5.0,
        json!({ "workspaceId": x.s.ws, "projectId": x.vale, "folderId": hr, "name": "Kept people",
            "properties": [{ "id": "title", "name": "Name", "type": "title" }], "rowCount": 0, "nextSequence": 1,
            "createdBy": x.s.owner }),
    );
    let mut kept_board_doc = x.row(Table::Boards, &board).unwrap();
    kept_board_doc.retain(|k, _| !k.starts_with('_'));
    kept_board_doc.insert("name".into(), json!("Kept map"));
    keep(&x, "boards", &kept_board, 6.0, Value::Object(kept_board_doc));
    let doc_media = new_id(Table::DocMedia);
    let (board_media, kept_media) = (new_id(Table::BoardMedia), new_id(Table::BoardMedia));
    let files: Vec<_> = (0..3).map(|_| new_id(Table::Storage)).collect();
    let checksum = hex::encode(Sha256::digest([1, 2, 3]));
    keep(
        &x,
        "docMedia",
        &doc_media,
        7.0,
        json!({ "workspaceId": x.s.ws, "docId": page, "storageId": files[0], "createdBy": x.s.owner,
            "name": "010203.png", "contentType": "image/png", "size": 3 }),
    );
    keep(&x, "boardMedia", &board_media, 8.0, json!({ "boardId": board, "name": "010203.png", "storageId": files[1] }));
    keep(
        &x,
        "boardMedia",
        &kept_media,
        9.0,
        json!({ "boardId": kept_board, "name": "010203.png", "storageId": files[2] }),
    );
    for file in &files {
        keep(&x, "_storage", file, 1.0, json!({ "contentType": "image/png", "size": 3, "sha256": checksum }));
        x.w.app
            .store
            .write(|w| {
                w.conn().execute(
                    "insert into importedFiles (id, workspaceId, contentType, size, sha256, content)
                     values (?1, ?2, 'image/png', 3, ?3, x'010203')",
                    params![file, x.s.ws, checksum],
                )?;
                Ok(())
            })
            .unwrap();
    }
    let unmoved = [&other, &doc_media, &board_media, &kept_media, &files[0], &files[1], &files[2]];
    let before: Vec<_> = unmoved.iter().map(|id| kept(&x, id)).collect();
    x.archive_project(&x.vale);
    assert_eq!(start(&x, &ridge), json!({ "done": true }));
    settled(&x, &ridge);
    let copies = folders(&x, &ridge);
    let copy = |name: &str| copies.iter().find(|f| str_of(f, "name") == name).unwrap()["_id"].clone();
    assert_eq!(kept(&x, &salaries)["projectId"], ridge);
    assert_eq!(kept(&x, &salaries)["folderId"], copy("Pay"));
    for id in [&child, &row_page] {
        let page = kept(&x, id);
        assert_eq!(page["projectId"], ridge);
        assert!(page.get("folderId").is_none(), "{page}");
    }
    assert_eq!(kept(&x, &child)["parentId"], page);
    assert_eq!(kept(&x, &row_page)["databaseRowId"], row);
    assert_eq!(kept(&x, &db)["projectId"], ridge);
    assert_eq!(kept(&x, &db)["folderId"], copy("HR"));
    assert_eq!(kept(&x, &kept_board)["projectId"], ridge);
    assert_eq!(kept(&x, &kept_board)["folderId"], copy("Vale"));
    assert_eq!(unmoved.iter().map(|id| kept(&x, id)).collect::<Vec<_>>(), before);
    // A second start copies Vale's folders again, as TS does, and finds nothing kept to move.
    let moved = kept_state(&x);
    assert_eq!(start(&x, &ridge), json!({ "done": true }));
    assert_eq!(kept_state(&x), moved);
    x.remove(&x.rohan, "project", &x.vale, "Vale").unwrap();
    x.settle();
    assert!(x.gone(Table::Projects, &x.vale));
    assert_eq!(kept_state(&x), moved);
    let Some(crate::functions::Job::Mutation(move_in)) = crate::functions::job("databases:moveIn") else {
        panic!("databases:moveIn is a mutation job")
    };
    x.w.app.store.write(|w| move_in(&x.w.app, w, json!({})).map_err(anyhow::Error::from)).unwrap();
    let database = x.row(Table::Databases, &db).unwrap();
    assert_eq!(database.get("projectId"), Some(&json!(ridge)));
    assert_eq!(database.get("folderId"), Some(&copy("HR")));
}

// Native, no TS twin: kept rows count against moveSome's one 200-item budget (moveKnowledge.ts:152-188), each
// table's after its live ones and oldest first, and what does not fit waits for the next batch. A batch that
// ends on exactly 200 hands on to one that finds nothing left. Once done, the continuation run again is a no-op.
#[test]
fn kept_rows_share_the_budget_and_wait_for_the_next_batch() {
    let x = Fx::new("mk-kept-budget");
    let ridge = x.w.project(&x.s, "Ridge");
    x.crowded(&x.vale, MOVED_PER_CALL as i64 - 1);
    let [first, second] = [(); 2].map(|_| new_id(Table::Docs));
    let (db, board) = (new_id(Table::Databases), new_id(Table::Boards));
    keep(&x, "docs", &second, 2.0, kept_page(&x, "Second", json!({})));
    keep(&x, "docs", &first, 1.0, kept_page(&x, "First", json!({})));
    keep(&x, "databases", &db, 0.5, json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Kept" }));
    keep(&x, "boards", &board, 0.5, json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Kept" }));
    x.archive_project(&x.vale);
    assert_eq!(start(&x, &ridge), json!({ "done": false }));
    assert_eq!(rows(&x, Table::Docs, &ridge).len(), MOVED_PER_CALL - 1);
    assert_eq!(kept(&x, &first)["projectId"], ridge);
    for id in [&second, &db, &board] {
        assert_eq!(kept(&x, id)["projectId"], x.vale);
    }
    assert_eq!(pending_move_jobs(&x), 1);
    x.settle();
    for id in [&first, &second, &db, &board] {
        assert_eq!(kept(&x, id)["projectId"], ridge);
    }
    settled(&x, &ridge);
    let done = (kept_state(&x), folders(&x, &ridge));
    let job =
        x.w.app
            .store
            .write(|w| {
                crate::scheduler::run_after(w, 0.0, "moveKnowledge:step", json!({ "projectId": x.vale }))
                    .map_err(anyhow::Error::from)
            })
            .unwrap();
    x.settle();
    assert_eq!(x.row(Table::ScheduledFunctions, &job).unwrap()["state"]["kind"], "success");
    assert_eq!((kept_state(&x), folders(&x, &ridge)), done);

    let y = Fx::new("mk-kept-exact");
    let to = y.w.project(&y.s, "Ridge");
    y.crowded(&y.vale, MOVED_PER_CALL as i64 - 2);
    let pair = [(); 2].map(|_| new_id(Table::Docs));
    for (i, id) in pair.iter().enumerate() {
        keep(&y, "docs", id, i as f64, kept_page(&y, "Kept", json!({})));
    }
    y.archive_project(&y.vale);
    assert_eq!(start(&y, &to), json!({ "done": false }));
    assert!(rows(&y, Table::Docs, &y.vale).is_empty());
    for id in &pair {
        assert_eq!(kept(&y, id)["projectId"], to);
    }
    y.settle();
    settled(&y, &to);
}

// Native, no TS twin: a kept row that appears in the source between batches moves with the next one.
#[test]
fn kept_rows_appearing_between_batches_move_with_the_next() {
    let x = Fx::new("mk-late-kept");
    let ridge = x.w.project(&x.s, "Ridge");
    x.crowded(&x.vale, MOVED_PER_CALL as i64 + 1);
    x.archive_project(&x.vale);
    assert_eq!(start(&x, &ridge), json!({ "done": false }));
    let job = next(&x);
    let top = moving(&x)["top"].clone();
    let board = new_id(Table::Boards);
    keep(&x, "boards", &board, 1.0, json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Waiting board" }));
    x.settle();
    assert_eq!(x.row(Table::ScheduledFunctions, &job).unwrap()["state"]["kind"], "success");
    assert_eq!(
        kept(&x, &board),
        json!({ "workspaceId": x.s.ws, "projectId": ridge, "name": "Waiting board", "folderId": top })
    );
    assert!(rows(&x, Table::Docs, &x.vale).is_empty());
    settled(&x, &ridge);
    x.remove(&x.rohan, "project", &x.vale, "Vale").unwrap();
    x.settle();
    assert!(x.gone(Table::Projects, &x.vale));
    assert_eq!(kept(&x, &board)["projectId"], ridge);
}
