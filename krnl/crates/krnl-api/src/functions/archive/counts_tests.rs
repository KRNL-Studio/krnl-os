//! `archive:projectCounts`: Settings > Archive's one call for what each project holds, which says no more than the
//! queries each project's own Archive makes (docs:list with archived, boards:archived, channels:archived).

use serde_json::{json, Value};

use crate::functions::delete_forever::tests::Fx;
use crate::functions::world::person;
use crate::Identity;

fn counts(x: &Fx, who: &Identity) -> Value {
    x.ok(who, "archive:projectCounts", json!({ "workspaceId": x.s.ws }))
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
    let map = in_hr("boards:create", json!({ "name": "Map" }));
    // Ops, which Gita, a guest of Vale, cannot see.
    let ops = x.w.project(&x.s, "Ops");
    let rota = x.made(&x.rohit, "docs:create", json!({ "workspaceId": ws, "projectId": ops, "title": "Rota" }));
    let gita = person("gita");
    x.ok(&gita, "users:ensure", json!({}));
    let code = x.ok(&x.rohit, "rooms:createCode", json!({ "workspaceId": ws, "projectId": vale }));
    x.ok(&gita, "rooms:enter", json!({ "code": code["display"] }));
    archive(&x, json!([{ "kind": "doc", "id": pay }, { "kind": "board", "id": map }, { "kind": "doc", "id": rota }]));

    // Rohit sees both projects' archives.
    let mut all = counts(&x, &x.rohit).as_array().unwrap().clone();
    all.sort_by_key(|r| r["projectId"].as_str().unwrap().to_owned());
    let mut want = vec![row(vale, (1, 1, 0)), row(&ops, (1, 0, 0))];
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
fn counts_continue_past_the_archive_lists_display_limits() {
    use crate::functions::fields;
    use krnl_core::Table;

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
    assert_eq!(counts(&x, &x.rohit), json!([row(&x.vale, (1001, 201, 201))]));
}
