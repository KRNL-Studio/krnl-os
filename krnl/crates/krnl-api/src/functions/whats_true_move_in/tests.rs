//! Project docs links an earlier import kept aside in `importedRows`, moved into `whatsTrueLinks`. The
//! kept rows are put in as krnl-import kept them: the hosted app's ids, creation times and fields, with no
//! `credential` and no `tokenId`. The hosted app has no move-in, so these are the core's own.

use krnl_core::{new_id, Table};
use krnl_store::rusqlite::params;
use serde_json::{json, Value};

use super::move_in;
use crate::functions::purge::{purge, Options, Root, RootKind};
use crate::functions::world::World;

fn kept(w: &World, id: &str, created: f64, doc: &str, stamp: &str) {
    w.app
        .store
        .write(|t| {
            Ok(t.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, 'whatsTrueLinks', ?2, ?3, ?4)",
                params![id, created, doc, stamp],
            )?)
        })
        .unwrap();
}

fn link(w: &World, project: &str) -> Value {
    json!({ "workspaceId": w.ws, "projectId": project, "origin": "https://true.example", "productId": "prd_1",
        "remoteWorkspaceId": "ws_remote", "name": "Guide", "slug": "guide", "enabledBy": w.me })
}

fn run(w: &World, args: Value) {
    w.app.store.write(|t| move_in(&w.app, t, args.clone()).map_err(anyhow::Error::from)).unwrap();
}

fn still_kept(w: &World) -> Vec<String> {
    w.app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare("select id from importedRows where tbl = 'whatsTrueLinks' order by id")?;
            let rows = stmt.query_map([], |row| row.get(0))?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
        .unwrap()
}

fn follow_ups(w: &World) -> Vec<Value> {
    w.app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare(
                "select doc from _scheduled_functions where json_extract(doc, '$.name') = 'whatsTrue:moveIn' order by id",
            )?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
        })
        .unwrap()
}

fn logged(w: &World, id: &str) -> i64 {
    w.app
        .store
        .read(|r| Ok(r.conn().query_row("select count(*) from ops where id = ?1", [id], |row| row.get(0))?))
        .unwrap()
}

fn project(w: &World, name: &str) -> String {
    w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": name })).as_str().unwrap().to_owned()
}

/// A kept link moves in with its id, creation time and fields, through the change log, and the Docs page
/// reads it as a link like any other: not provisioned, as it has no tokenId.
#[test]
fn a_kept_link_moves_into_the_table_through_the_change_log() {
    let w = World::new("whats-true-move-in");
    let docs = project(&w, "Docs");
    let id = new_id(Table::WhatsTrueLinks);
    kept(&w, &id, 1793927225000.5, &link(&w, &docs).to_string(), &w.ws);
    // TS: hub/convex/whatsTrue.ts:72-76. An imported link is visible before and after move-in.
    let product =
        json!({ "name": "Guide", "slug": "guide", "appUrl": "https://true.example/app/p/guide", "provisioned": false });
    assert_eq!(w.ok(&w.owner, "whatsTrue:status", json!({ "projectId": docs }))["product"], product);

    run(&w, json!({}));

    assert!(still_kept(&w).is_empty());
    assert!(follow_ups(&w).is_empty());
    let row = w.app.store.read(|r| r.get(Table::WhatsTrueLinks, &id)).unwrap().unwrap();
    let mut want = link(&w, &docs);
    want["_id"] = json!(id);
    want["_creationTime"] = json!(1793927225000.5);
    assert_eq!(Value::Object(row), want);
    assert!(logged(&w, &id) > 0);
    assert_eq!(w.ok(&w.owner, "whatsTrue:status", json!({ "projectId": docs }))["product"], product);
    // A second run finds nothing to do.
    run(&w, json!({}));
    assert_eq!(w.app.store.read(|r| r.count(Table::WhatsTrueLinks, &[])).unwrap(), 1);
}

// TS: hub/convex/whatsTrue.ts:170-171,382-395. Unlink removes the link even before it has moved in.
#[test]
fn unlink_removes_a_kept_link_before_move_in() {
    let w = World::new("whats-true-unlink-kept");
    let docs = project(&w, "Docs");
    let id = new_id(Table::WhatsTrueLinks);
    kept(&w, &id, 1.0, &link(&w, &docs).to_string(), &w.ws);
    let unlinked = w.ok(&w.owner, "whatsTrue:unlink", json!({ "projectId": docs }));
    assert_eq!(unlinked["revoked"], false);
    assert!(unlinked["notice"].is_string());
    assert!(still_kept(&w).is_empty());
    run(&w, json!({}));
    assert!(w.app.store.read(|r| r.get(Table::WhatsTrueLinks, &id)).unwrap().is_none());
    assert_eq!(w.ok(&w.owner, "whatsTrue:status", json!({ "projectId": docs }))["product"], Value::Null);
}

/// A link here already goes from the kept rows without a second copy, and so does one whose project was
/// deleted since. One whose project this device never had, one of another workspace, one with an id of
/// another table and one whose fields do not read stay kept, and hold none of the others up.
#[test]
fn links_that_cannot_move_stay_kept_and_hold_nothing_up() {
    let w = World::new("whats-true-move-in-skips");
    let (docs, gone) = (project(&w, "Docs"), project(&w, "Gone"));
    let here = new_id(Table::WhatsTrueLinks);
    w.app
        .store
        .write(|t| {
            t.insert_moved(Table::WhatsTrueLinks, &here, 5.0, crate::functions::fields(link(&w, &docs)))?;
            t.delete(Table::Projects, &gone)?;
            Ok(())
        })
        .unwrap();
    kept(&w, &here, 5.0, &json!({ "workspaceId": w.ws, "projectId": docs, "name": "Kept copy" }).to_string(), &w.ws);
    let of_gone = new_id(Table::WhatsTrueLinks);
    kept(&w, &of_gone, 6.0, &link(&w, &gone).to_string(), &w.ws);
    let never = new_id(Table::WhatsTrueLinks);
    kept(&w, &never, 7.0, &link(&w, &new_id(Table::Projects)).to_string(), &w.ws);
    let other = w.ok(&w.owner, "workspaces:create", json!({ "name": "Other" })).as_str().unwrap().to_owned();
    let (named_other, stamped_other) = (new_id(Table::WhatsTrueLinks), new_id(Table::WhatsTrueLinks));
    let mut doc = link(&w, &docs);
    doc["workspaceId"] = json!(other);
    kept(&w, &named_other, 8.0, &doc.to_string(), &w.ws);
    kept(&w, &stamped_other, 9.0, &link(&w, &docs).to_string(), &other);
    let wrong_table = new_id(Table::Docs);
    kept(&w, &wrong_table, 10.0, &link(&w, &docs).to_string(), &w.ws);
    let unreadable = new_id(Table::WhatsTrueLinks);
    kept(&w, &unreadable, 11.0, "not json", &w.ws);
    let moves = new_id(Table::WhatsTrueLinks);
    kept(&w, &moves, 12.0, &link(&w, &docs).to_string(), &w.ws);

    run(&w, json!({}));

    let mut stays = vec![never, named_other, stamped_other, wrong_table, unreadable];
    stays.sort_unstable();
    assert_eq!(still_kept(&w), stays);
    let get = |id: &str| w.app.store.read(|r| r.get(Table::WhatsTrueLinks, id)).unwrap();
    assert_eq!(get(&here).unwrap()["name"], "Guide");
    assert!(get(&of_gone).is_none());
    assert!(get(&moves).is_some());
    assert_eq!(w.app.store.read(|r| r.count(Table::WhatsTrueLinks, &[])).unwrap(), 2);
    // The project's first link in creation order is still the one that was here.
    let first = w
        .app
        .store
        .read(|r| crate::functions::whats_true::link_of(r, &w.ws, &docs).map_err(anyhow::Error::from))
        .unwrap();
    assert_eq!(first.unwrap()["_id"], json!(here));
}

#[test]
fn a_link_stays_kept_when_logging_its_move_fails() {
    let w = World::new("whats-true-move-in-log-failure");
    let docs = project(&w, "Docs");
    let (broken, good) = (new_id(Table::WhatsTrueLinks), new_id(Table::WhatsTrueLinks));
    let doc = link(&w, &docs).to_string();
    kept(&w, &broken, 1.0, &doc, &w.ws);
    kept(&w, &good, 2.0, &doc, &w.ws);
    // The row and its creation time are already written when a field fails to log.
    w.app
        .store
        .write(|t| {
            Ok(t.conn().execute_batch(&format!(
                "create trigger refuse_moved_docs_link before insert on ops
                 when new.id = '{broken}' and new.field = 'workspaceId'
                 begin select raise(abort, 'refuse moved docs link field'); end"
            ))?)
        })
        .unwrap();
    let get = |id: &str| w.app.store.read(|r| r.get(Table::WhatsTrueLinks, id)).unwrap();

    run(&w, json!({}));
    assert_eq!(still_kept(&w), std::slice::from_ref(&broken));
    assert!(get(&broken).is_none());
    assert_eq!(logged(&w, &broken), 0);
    assert!(get(&good).is_some());

    w.app.store.write(|t| Ok(t.conn().execute_batch("drop trigger refuse_moved_docs_link")?)).unwrap();
    run(&w, json!({}));
    assert!(still_kept(&w).is_empty());
    assert_eq!(get(&broken).unwrap()["_creationTime"], 1.0);
    assert!(logged(&w, &broken) > 0);
}

/// A run that took a whole batch hands on to the next, after the last link it looked at; the last run
/// hands on nothing.
#[test]
fn a_full_batch_hands_on_to_the_next() {
    let w = World::new("whats-true-move-in-batches");
    let docs = project(&w, "Docs");
    let mut ids: Vec<String> = (0..=super::BATCH).map(|_| new_id(Table::WhatsTrueLinks)).collect();
    for (i, id) in ids.iter().enumerate() {
        kept(&w, id, i as f64, &link(&w, &docs).to_string(), &w.ws);
    }
    ids.sort_unstable();

    run(&w, json!({}));

    assert_eq!(still_kept(&w), [ids[super::BATCH as usize].clone()]);
    let next = follow_ups(&w);
    assert_eq!(next.len(), 1);
    assert_eq!(next[0]["args"][0], json!({ "after": ids[super::BATCH as usize - 1] }));
    run(&w, next[0]["args"][0].clone());
    assert!(still_kept(&w).is_empty());
    assert_eq!(follow_ups(&w).len(), 1);
}

/// A link that moved in goes with its project when the project is deleted for good.
#[test]
fn a_moved_link_goes_with_its_project() {
    let w = World::new("whats-true-move-in-purge");
    let docs = project(&w, "Docs");
    let id = new_id(Table::WhatsTrueLinks);
    kept(&w, &id, 1.0, &link(&w, &docs).to_string(), &w.ws);
    run(&w, json!({}));
    let root = Root { kind: RootKind::Project, id: docs };
    let mut deletion_id = None;
    loop {
        let progress = w
            .app
            .store
            .write(|t| {
                purge(t, &root, Options { by: None, deletion_id: deletion_id.clone() }).map_err(anyhow::Error::from)
            })
            .unwrap();
        if progress.done {
            break;
        }
        deletion_id = Some(progress.deletion_id);
    }
    assert!(w.app.store.read(|r| r.get(Table::WhatsTrueLinks, &id)).unwrap().is_none());
}
