//! `archive:projectCounts`: Settings > Archive's one call for what each project holds, which says no more than the
//! queries each project's own Archive makes (docs:list with archived, boards:archived, channels:archived).

use krnl_core::{new_id, Table};
use serde_json::{json, Value};

use crate::functions::delete_forever::tests::Fx;
use crate::functions::fields;
use crate::functions::world::person;
use crate::Identity;

fn counts(x: &Fx, who: &Identity) -> Value {
    let mut result = x.ok(who, "archive:projectCounts", json!({ "workspaceId": x.s.ws }));
    for entry in result.as_array_mut().unwrap() {
        assert_eq!(entry["cap"], 200);
        assert!(entry["name"].is_string());
        for field in ["name", "color", "cap"] {
            entry.as_object_mut().unwrap().remove(field);
        }
    }
    result
}

fn archive(x: &Fx, targets: Value) {
    let done =
        x.ok(&x.rohit, "archive:setMany", json!({ "workspaceId": x.s.ws, "archived": true, "targets": targets }));
    assert_eq!(done["skipped"], json!([]), "{done}");
}

/// What the per-project queries say `who` may see archived in `project`, counted as the page counts them.
fn by_hand(x: &Fx, who: &Identity, project: &str) -> (usize, usize, usize) {
    let ws = &x.s.ws;
    let docs = x.ok(who, "docs:list", json!({ "workspaceId": ws, "projectId": project, "archived": true }));
    let docs = docs["docs"].as_array().cloned().unwrap_or_default();
    let ids: Vec<&Value> = docs.iter().map(|d| &d["_id"]).collect();
    let pages = docs.iter().filter(|d| d.get("parentId").is_none_or(|p| !ids.contains(&p))).count();
    let boards = x.ok(who, "boards:archived", json!({ "workspaceId": ws, "projectId": project }));
    let channels = x.ok(who, "channels:archived", json!({ "workspaceId": ws }));
    let channels = channels.as_array().unwrap().iter().filter(|c| c["projectId"] == json!(project)).count();
    (pages, boards.as_array().unwrap().len(), channels)
}

fn row(project: &str, (pages, boards, channels): (usize, usize, usize)) -> Value {
    json!({ "projectId": project, "pages": pages, "boards": boards, "channels": channels })
}

#[test]
fn each_project_with_archived_things_is_counted_once_as_its_own_archive_lists_them() {
    let x = Fx::new("archive-counts");
    let (ws, vale) = (&x.s.ws, &x.vale);
    let plan = x.doc(&x.rohit, "Plan", None);
    x.doc(&x.rohit, "Plan details", Some(&plan));
    let notes = x.doc(&x.rohit, "Notes", None);
    let board = x.made(&x.rohit, "boards:create", json!({ "workspaceId": ws, "projectId": vale, "name": "Map" }));
    let channel =
        x.made(&x.rohit, "channels:create", json!({ "workspaceId": ws, "projectId": vale, "name": "launch" }));
    // Another project with nothing archived, and one archived itself: neither is listed.
    let quiet = x.w.project(&x.s, "Quiet");
    x.ok(&x.rohit, "docs:create", json!({ "workspaceId": ws, "projectId": quiet, "title": "Live" }));
    let shelved = x.w.project(&x.s, "Shelved");
    let old = x.made(&x.rohit, "docs:create", json!({ "workspaceId": ws, "projectId": shelved, "title": "Old" }));
    assert_eq!(counts(&x, &x.rohit), json!([]));

    archive(
        &x,
        json!([
            { "kind": "doc", "id": plan }, { "kind": "doc", "id": notes },
            { "kind": "board", "id": board }, { "kind": "channel", "id": channel }, { "kind": "doc", "id": old },
        ]),
    );
    x.archive_project(&shelved);
    // Plan's details went with Plan and come back with it, so Plan and Notes: two pages, as the project's Archive
    // lists them.
    assert_eq!(counts(&x, &x.rohit), json!([row(vale, (2, 1, 1))]));
    assert_eq!(by_hand(&x, &x.rohit, vale), (2, 1, 1));
    // A member is not an admin: channels are not counted for them, as channels:archived tells them none.
    assert_eq!(counts(&x, &x.priya), json!([row(vale, by_hand(&x, &x.priya, vale))]));
    assert_eq!(counts(&x, &x.priya)[0]["channels"], 0);
}

#[test]
fn nothing_in_a_folder_or_a_project_the_person_cannot_see_is_counted_or_named() {
    let x = Fx::new("archive-counts-hidden");
    let (ws, vale) = (&x.s.ws, &x.vale);
    let hr = x.made(&x.rohit, "folders:create", json!({ "projectId": vale, "name": "HR" }));
    x.ok(&x.rohit, "folders:setAccess", json!({ "folderId": hr, "members": [] }));
    let in_hr = |path: &str, a: Value| {
        let mut a = a;
        a["workspaceId"] = json!(ws);
        a["projectId"] = json!(vale);
        a["folderId"] = json!(hr);
        x.made(&x.rohit, path, a)
    };
    let pay = in_hr("docs:create", json!({ "title": "Pay" }));
    x.doc(&x.rohit, "Pay details", Some(&pay));
    let room = in_hr("channels:create", json!({ "name": "restricted" }));
    let map = in_hr("boards:create", json!({ "name": "Map" }));
    // Ops, which Gita, a guest of Vale, cannot see.
    let ops = x.w.project(&x.s, "Ops");
    let rota = x.made(&x.rohit, "docs:create", json!({ "workspaceId": ws, "projectId": ops, "title": "Rota" }));
    let gita = person("gita");
    x.ok(&gita, "users:ensure", json!({}));
    let code = x.ok(&x.rohit, "rooms:createCode", json!({ "workspaceId": ws, "projectId": vale }));
    x.ok(&gita, "rooms:enter", json!({ "code": code["display"] }));
    archive(
        &x,
        json!([{ "kind": "doc", "id": pay }, { "kind": "channel", "id": room }, { "kind": "board", "id": map }, { "kind": "doc", "id": rota }]),
    );

    // Rohit sees both projects' archives.
    let mut all = counts(&x, &x.rohit).as_array().unwrap().clone();
    all.sort_by_key(|r| r["projectId"].as_str().unwrap().to_owned());
    let mut want = vec![row(vale, (1, 1, 1)), row(&ops, (1, 0, 0))];
    want.sort_by_key(|r| r["projectId"].as_str().unwrap().to_owned());
    assert_eq!(all, want);
    // Priya may not open HR: Vale holds nothing archived she may see, so it is not named; Ops is hers to see.
    assert_eq!(counts(&x, &x.priya), json!([row(&ops, (1, 0, 0))]));
    assert_eq!(by_hand(&x, &x.priya, vale), (0, 0, 0));
    // Gita cannot see Ops at all: it is never named to her, and nothing in HR is hers either.
    assert_eq!(counts(&x, &gita), json!([]));
    // Someone outside the workspace hears nothing.
    let stranger = person("stranger");
    x.ok(&stranger, "users:ensure", json!({}));
    assert_eq!(x.ok(&stranger, "archive:projectCounts", json!({ "workspaceId": ws })), json!([]));
}

#[test]
fn every_project_is_counted_not_only_the_first_twenty() {
    let x = Fx::new("archive-counts-many");
    let ws = &x.s.ws;
    let mut targets = vec![];
    let mut projects = vec![];
    for i in 0..25 {
        let p = x.w.project(&x.s, &format!("Project {i}"));
        let d = x.made(&x.rohit, "docs:create", json!({ "workspaceId": ws, "projectId": p, "title": "Old" }));
        targets.push(json!({ "kind": "doc", "id": d }));
        projects.push(p);
    }
    archive(&x, json!(targets));
    let listed = counts(&x, &x.rohit);
    let listed = listed.as_array().unwrap();
    assert_eq!(listed.len(), 25);
    for p in &projects {
        assert!(listed.contains(&row(p, (1, 0, 0))), "{p}");
    }
}

#[test]
fn counts_stop_at_the_display_limit_for_each_kind() {
    let x = Fx::new("archive-counts-full");
    x.w.app
        .store
        .write(|tx| {
            let base = json!({
                "workspaceId": x.s.ws, "projectId": x.vale, "createdBy": x.s.owner,
                "updatedBy": x.s.owner, "updatedAt": 1, "archived": true
            });
            for i in 0..1001 {
                let mut doc = base.clone();
                doc["title"] = json!(format!("Page {i}"));
                doc["markdown"] = json!("");
                tx.insert(Table::Docs, fields(doc))?;
            }
            for i in 0..201 {
                let mut board = base.clone();
                board["name"] = json!(format!("Map {i}"));
                board["theme"] = json!("light");
                board["board"] = json!("{}");
                board["snapshotAt"] = json!(0);
                tx.insert(Table::Boards, fields(board))?;
                let channel = json!({
                    "workspaceId": x.s.ws, "projectId": x.vale, "name": format!("room-{i}"), "archivedAt": 1
                });
                tx.insert(Table::Channels, fields(channel))?;
            }
            Ok(())
        })
        .unwrap();
    let (result, reads) = measured_counts(&x, &x.rohit);
    for field in ["pages", "boards", "channels"] {
        assert_eq!(result[0][field], 200);
    }
    assert_eq!(reads.rows, [200; 3]);
}

#[derive(Clone, Copy, Debug, Default)]
struct Reads {
    rows: [usize; 3],
    page_queries: usize,
}

// Count rows SQLite actually returned, including anything the walk fetched ahead of the caller.
fn measured_counts(x: &Fx, who: &Identity) -> (Value, Reads) {
    use krnl_store::rusqlite::ffi;
    use std::cell::Cell;
    use std::ffi::{c_int, c_uint, c_void, CStr};

    thread_local! { static READS: Cell<Reads> = Cell::default(); }
    unsafe extern "C" fn trace(event: c_uint, _: *mut c_void, stmt: *mut c_void, _: *mut c_void) -> c_int {
        // SAFETY: SQLite passes the active statement for both trace events below.
        let sql = unsafe { ffi::sqlite3_sql(stmt.cast()) };
        if !sql.is_null() {
            let sql = unsafe { CStr::from_ptr(sql) }.to_string_lossy();
            let mut reads = READS.get();
            if event == ffi::SQLITE_TRACE_STMT {
                reads.page_queries += usize::from(sql.contains(" from docs"));
            } else {
                for (count, table) in reads.rows.iter_mut().zip([" from docs", " from boards", " from channels"]) {
                    *count += usize::from(sql.contains(table));
                }
            }
            READS.set(reads);
        }
        0
    }

    x.w.app
        .store
        .read(|r| {
            let ctx = crate::rpc::Ctx::new(&x.w.app, who);
            READS.set(Reads::default());
            // SAFETY: the reader owns this connection. The callback uses only thread-local counters.
            let conn = unsafe { r.conn().handle() };
            let events = ffi::SQLITE_TRACE_ROW | ffi::SQLITE_TRACE_STMT;
            let rc = unsafe { ffi::sqlite3_trace_v2(conn, events, Some(trace), std::ptr::null_mut()) };
            assert_eq!(rc, ffi::SQLITE_OK);
            let result = super::project_counts(&ctx, r, json!({"workspaceId": x.s.ws}));
            unsafe { ffi::sqlite3_trace_v2(conn, 0, None, std::ptr::null_mut()) };
            Ok((result?.into_inner(), READS.get()))
        })
        .unwrap()
}

#[test]
fn counting_stops_before_reading_another_row_at_the_cap() {
    let x = Fx::new("archive-counts-filtered");
    let folder = x.made(&x.rohit, "folders:create", json!({ "projectId": x.vale, "name": "Private" }));
    x.ok(&x.rohit, "folders:setAccess", json!({ "folderId": folder, "members": [] }));
    x.w.app
        .store
        .write(|tx| {
            // Put a hidden page first in either order. It must not use a place or trigger a full extra batch.
            for i in 0..250 {
                let mut doc = json!({
                    "workspaceId": x.s.ws, "projectId": x.vale, "createdBy": x.s.owner,
                    "updatedBy": x.s.owner, "updatedAt": 1, "archived": true,
                    "title": format!("Page {i}"), "markdown": ""
                });
                if i == 0 || i == 249 {
                    doc["folderId"] = json!(folder);
                }
                tx.insert_moved(Table::Docs, &new_id(Table::Docs), f64::from(i), fields(doc))?;
            }
            Ok(())
        })
        .unwrap();
    let (result, reads) = measured_counts(&x, &x.priya);
    assert_eq!(result[0]["pages"], 200);
    assert_eq!(reads.rows[0], 201);
}

#[test]
fn counting_one_archived_tree_skips_its_children() {
    let x = Fx::new("archive-counts-tree");
    let root = x.doc(&x.rohit, "Plan", None);
    archive(&x, json!([{ "kind": "doc", "id": root }]));
    x.w.app
        .store
        .write(|tx| {
            for i in 0..1000 {
                tx.insert(
                    Table::Docs,
                    fields(json!({
                        "workspaceId": x.s.ws, "projectId": x.vale, "createdBy": x.s.owner,
                        "updatedBy": x.s.owner, "updatedAt": 1, "archived": true,
                        "title": format!("Child {i}"), "markdown": "", "parentId": root
                    })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let (result, reads) = measured_counts(&x, &x.priya);
    assert_eq!(result[0]["pages"], 1);
    // One batch of children, one shared parent lookup and the root itself.
    assert!(reads.rows[0] <= 66, "read {} pages", reads.rows[0]);
}

#[test]
fn counts_batch_live_parents_and_respect_their_folders() {
    let x = Fx::new("archive-counts-parents");
    let folder = x.made(&x.rohit, "folders:create", json!({ "projectId": x.vale, "name": "Private" }));
    x.ok(&x.rohit, "folders:setAccess", json!({ "folderId": folder, "members": [] }));
    x.w.app
        .store
        .write(|tx| {
            for i in 0..80 {
                let mut page = json!({
                    "workspaceId": x.s.ws, "projectId": x.vale, "createdBy": x.s.owner,
                    "updatedBy": x.s.owner, "updatedAt": 1, "archived": false,
                    "title": format!("Plan {i}"), "markdown": ""
                });
                if i % 2 == 0 {
                    page["folderId"] = json!(folder);
                }
                let parent = tx.insert(Table::Docs, fields(page.clone()))?;
                page.as_object_mut().unwrap().remove("folderId");
                page["parentId"] = json!(parent);
                page["archived"] = json!(true);
                tx.insert(Table::Docs, fields(page))?;
            }
            Ok(())
        })
        .unwrap();
    let (result, reads) = measured_counts(&x, &x.priya);
    assert_eq!(result[0]["pages"], 40);
    // Two batches, one lookup of parents per batch and at most one empty batch.
    assert!(reads.page_queries <= 5, "{reads:?}");
    assert_eq!(counts(&x, &x.rohit), json!([row(&x.vale, (80, 0, 0))]));
    let items = x.ok(&x.priya, "archive:projectItems", json!({"workspaceId": x.s.ws, "projectId": x.vale}));
    assert_eq!(items["docs"].as_array().unwrap().len(), 40);
}

#[test]
fn project_items_filter_before_the_channel_limit() {
    let x = Fx::new("archive-project-channels");
    let other = x.w.project(&x.s, "Other");
    x.w.app
        .store
        .write(|tx| {
            for i in 0..=200 {
                let project = if i < 200 { &other } else { &x.vale };
                tx.insert(
                    krnl_core::Table::Channels,
                    crate::functions::fields(json!({
                        "workspaceId":x.s.ws, "projectId": project, "name": format!("room-{i}"), "archivedAt": 1
                    })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let items = |who| x.ok(who, "archive:projectItems", json!({"workspaceId": x.s.ws, "projectId": x.vale}));
    assert_eq!(items(&x.rohit)["channels"][0]["name"], "room-200");
    assert_eq!(items(&x.priya)["channels"], json!([]));
}
