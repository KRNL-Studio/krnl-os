use super::*;
use crate::functions::world::{person, World};
fn create(w: &World, name: &str) -> Value {
    w.ok(&w.owner, "boards:create", json!({"workspaceId":w.ws,"name":name}))
}
fn op(hid: &str) -> Value {
    json!({"hid":hid,"label":hid,"op":"{\"type\":\"noop\"}","inv":"{\"type\":\"noop\"}"})
}
fn append(w: &World, b: &Value, ops: Vec<Value>) {
    assert_eq!(w.ok(&w.owner, "boards:appendOps", json!({"boardId":b,"ops":ops})), Value::Null);
}
fn ops(w: &World, b: &Value) -> Vec<Value> {
    w.ok(&w.owner, "boards:ops", json!({"boardId":b,"after":0})).as_array().unwrap().clone()
}
fn can_preview_as(w: &World, who: &crate::Identity, b: &Value) -> bool {
    let ctx = Ctx::new(&w.app, who);
    w.app.store.read(|r| Ok(can_preview(&ctx, r, b.as_str().unwrap()))).unwrap().unwrap()
}
fn project(w: &World) -> Value {
    w.ok(&w.owner, "projects:create", json!({"workspaceId":w.ws,"name":"Boards"}))
}
fn folder(w: &World, p: &Value, name: &str, parent: Option<&Value>) -> Value {
    let mut a = json!({"projectId":p,"name":name});
    if let Some(up) = parent {
        a["parentId"] = up.clone();
    }
    w.ok(&w.owner, "folders:create", a)
}
fn filed_board(w: &World, p: &Value, f: &Value) -> Value {
    w.ok(&w.owner, "boards:create", json!({"workspaceId":w.ws,"projectId":p,"folderId":f,"name":"Plan"}))
}
// TS: hub/convex/boards.test.ts:5
#[test]
fn edits_arrive_as_ops_and_archived_boards_disappear() {
    let w = World::new("board-edits");
    let b = create(&w, "Plan");
    assert_eq!(w.ok(&w.owner, "boards:load", json!({"boardId":b}))["name"], "Plan");
    append(
        &w,
        &b,
        vec![
            json!({"hid":"one","label":"Add card","op":"{\"type\":\"createCard\"}","inv":"{\"type\":\"deleteCard\"}"}),
        ],
    );
    let rows = ops(&w, &b);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["hid"], "one");
    w.ok(&w.owner, "boards:update", json!({"boardId":b,"archived":true}));
    assert_eq!(w.ok(&w.owner, "boards:load", json!({"boardId":b})), Value::Null);
    assert_eq!(w.ok(&w.owner, "boards:list", json!({"workspaceId":w.ws}))["boards"], json!([]));
}
// TS: hub/convex/boards.test.ts:24
#[test]
fn outsiders_cannot_read_or_change_boards() {
    let w = World::new("board-outsider");
    let b = create(&w, "Private");
    let stranger = person("stranger");
    assert!(can_preview_as(&w, &w.owner, &b));
    assert!(!can_preview_as(&w, &stranger, &b));
    assert_eq!(w.ok(&stranger, "boards:load", json!({"boardId":b})), Value::Null);
    assert_eq!(w.ok(&stranger, "boards:ops", json!({"boardId":b,"after":0})), json!([]));
    assert!(w.call(&stranger, "boards:appendOps", json!({"boardId":b,"ops":[]})).is_err());
}
// TS: hub/convex/boards.test.ts:37
#[test]
fn archived_boards_do_not_crowd_out_active_boards() {
    let w = World::new("board-active");
    let seed = create(&w, "Seed");
    w.app
        .store
        .write(|db| {
            let mut b = db.get(Table::Boards, seed.as_str().unwrap())?.unwrap();
            b.remove("_id");
            b.remove("_creationTime");
            b.insert("archived".into(), json!(true));
            for i in 0..500 {
                b.insert("name".into(), json!(format!("Old {i}")));
                db.insert(Table::Boards, b.clone())?;
            }
            Ok(())
        })
        .unwrap();
    create(&w, "Active");
    let list = w.ok(&w.owner, "boards:list", json!({"workspaceId":w.ws}));
    let names: Vec<_> = list["boards"].as_array().unwrap().iter().map(|v| v["name"].as_str().unwrap()).collect();
    assert_eq!(names.len(), 2);
    assert!(names.contains(&"Seed") && names.contains(&"Active"));
}
// TS: hub/convex/boards.test.ts:55
#[test]
fn malformed_operations_reject_the_whole_batch() {
    let w = World::new("board-batch");
    let b = create(&w, "Plan");
    let good = op("good");
    for (text, inv, message) in [
        ("{", "{\"type\":\"noop\"}", "That change is not valid JSON"),
        ("{\"type\":\"explode\"}", "{\"type\":\"noop\"}", "That change is not a canvas operation"),
        ("{\"type\":\"noop\"}", "[]", "That change is not a canvas operation"),
    ] {
        let mut bad = op("bad");
        bad["op"] = json!(text);
        bad["inv"] = json!(inv);
        assert_eq!(w.refused(&w.owner, "boards:appendOps", json!({"boardId":b,"ops":[good,bad]})), message);
        assert!(ops(&w, &b).is_empty());
    }
    append(&w, &b, vec![good]);
    assert_eq!(ops(&w, &b).len(), 1);
}
// TS: hub/convex/boards.test.ts:69
#[test]
fn a_resent_operation_is_stored_once() {
    let w = World::new("board-resend");
    let b = create(&w, "Plan");
    append(&w, &b, vec![op("same")]);
    append(&w, &b, vec![op("same"), op("next")]);
    assert_eq!(ops(&w, &b).iter().map(|o| o["hid"].clone()).collect::<Vec<_>>(), vec![json!("same"), json!("next")]);
}
#[test]
fn an_edit_works_through_the_canvas_once_and_not_again_to_say_when() {
    let w = World::new("board-large-edit");
    // In the middle of a minute, so the edits are all in it.
    w.app.pinned_now_ms.set(1_760_000_070_000.0).unwrap();
    let card = |n| json!({ "id": format!("c{n}"), "x": n, "y": 0, "components": [{ "text": "x".repeat(1000) }] });
    let doc = json!({ "id": "b1", "theme": "paper", "cards": (0..200).map(card).collect::<Vec<_>>() }).to_string();
    let canvas = doc.len();
    let b = w.ok(&w.owner, "boards:create", json!({ "workspaceId": w.ws, "name": "Large", "board": doc }));
    let read = |ops: Vec<Value>| krnl_store::test_support::decoded(|| append(&w, &b, ops)).1;
    let first = read(vec![op("one")]);
    assert!(first > 2 * canvas, "it may be edited, and the time is written: {first} bytes");
    let next = read(vec![op("two"), op("three")]);
    assert!((canvas..canvas * 3 / 2).contains(&next), "only whether it may be edited: {next} bytes");
}
#[test]
fn an_edit_says_when_and_by_whom_once_a_minute() {
    const MINUTE: f64 = 1_760_000_040_000.0;
    const NOW: f64 = MINUTE + 30_000.0;
    let w = World::new("board-edited-at");
    let (priya, priya_id) = w.join("priya");
    w.app.pinned_now_ms.set(NOW).unwrap();
    let b = create(&w, "Plan");
    let edited = |who: &crate::Identity, before: f64, by: &str, hid: &str| {
        w.patch(Table::Boards, b.as_str().unwrap(), json!({ "updatedAt": before, "updatedBy": by }));
        w.ok(who, "boards:appendOps", json!({ "boardId": b, "ops": [op(hid)] }));
        let row = w.app.store.read(|r| r.get(Table::Boards, b.as_str().unwrap())).unwrap().unwrap();
        (number(&row, "updatedAt"), str_of(&row, "updatedBy").to_owned())
    };
    assert_eq!(edited(&w.owner, MINUTE, &w.me, "same"), (MINUTE, w.me.clone()));
    assert_eq!(edited(&w.owner, MINUTE - 1.0, &w.me, "next minute"), (NOW, w.me.clone()));
    assert_eq!(edited(&priya, MINUTE, &w.me, "somebody else"), (NOW, priya_id));
    // A clock that was put right: the time from before it is not kept.
    assert_eq!(edited(&w.owner, NOW + 600_000.0, &w.me, "earlier"), (NOW, w.me.clone()));
    assert_eq!(ops(&w, &b).len(), 4, "each edit is kept, whatever is said of it");
}
// TS: hub/convex/boards.test.ts:81
#[test]
fn a_board_keeps_its_starting_document() {
    let w = World::new("board-document");
    let doc = r#"{"id":"b1","name":"Fresh","theme":"paper","cards":[{"id":"c1","x":0,"y":0}]}"#;
    let b = w.ok(&w.owner, "boards:create", json!({"workspaceId":w.ws,"name":"Fresh","board":doc}));
    assert_eq!(w.ok(&w.owner, "boards:load", json!({"boardId":b}))["board"], doc);
}
// TS: hub/convex/boards.test.ts:90
#[test]
fn history_contains_only_changes_up_to_the_snapshot() {
    let w = World::new("board-history");
    let b = create(&w, "Plan");
    append(&w, &b, vec![op("first"), op("second")]);
    let second = ops(&w, &b)[1]["_creationTime"].clone();
    append(&w, &b, vec![op("after the snapshot")]);
    let h = w.ok(&w.owner, "boards:history", json!({"boardId":b,"at":second}));
    assert_eq!(
        h.as_array().unwrap().iter().map(|h| h["label"].clone()).collect::<Vec<_>>(),
        vec![json!("first"), json!("second")]
    );
    assert_eq!(
        h[0],
        json!({"_creationTime":h[0]["_creationTime"],"hid":"first","by":w.me,"label":"first","op":"{\"type\":\"noop\"}","inv":"{\"type\":\"noop\"}"})
    );
    assert!(h[0]["_creationTime"].is_number());
    assert_eq!(w.ok(&person("stranger"), "boards:history", json!({"boardId":b,"at":now_ms()})), json!([]));
}
// TS: hub/convex/boards.test.ts:109
#[test]
fn history_drops_a_step_cut_by_its_limit() {
    let w = World::new("board-whole-step");
    let b = create(&w, "Plan");
    append(&w, &b, (0..10).map(|i| op(&format!("gcall~h{i}"))).collect());
    for start in [0, 100, 200] {
        append(&w, &b, (start..295.min(start + 100)).map(|i| op(&format!("single{i}"))).collect());
    }
    let h = w.ok(&w.owner, "boards:history", json!({"boardId":b,"at":9007199254740991_f64}));
    assert_eq!(h.as_array().unwrap().len(), 295);
    assert!(h.as_array().unwrap().iter().all(|h| !h["hid"].as_str().unwrap().starts_with("gcall~")));
}
// TS: hub/convex/folders.test.ts:71. Channel, issue, doc, search, inbox and agent API assertions
// are left to their modules; these are the board list and load assertions.
#[test]
fn a_restricted_folders_boards_are_hidden() {
    let w = World::new("board-restricted");
    let (priya, pid) = w.join("priya");
    let (sam, _) = w.join("sam");
    let p = project(&w);
    let f = folder(&w, &p, "Admin", None);
    w.ok(&w.owner, "folders:setAccess", json!({"folderId":f,"members":[pid]}));
    let b = w.ok(&priya, "boards:create", json!({"workspaceId":w.ws,"projectId":p,"folderId":f,"name":"Hiring plan"}));
    for who in [&priya, &w.owner] {
        assert!(!w.ok(who, "boards:load", json!({"boardId":b})).is_null());
    }
    assert_eq!(w.ok(&sam, "boards:list", json!({"workspaceId":w.ws,"projectId":p}))["boards"], json!([]));
    assert!(w.ok(&sam, "boards:load", json!({"boardId":b})).is_null());
    w.ok(&w.owner, "folders:setAccess", json!({"folderId":f,"members":null}));
    assert!(!w.ok(&sam, "boards:load", json!({"boardId":b})).is_null());
}
// TS: hub/convex/folders.test.ts:147. The TS case files an issue only. This board variant
// exercises the same filing checks; issue and folder audience assertions stay in their module.
#[test]
fn filing_a_board_changes_visibility_and_requires_an_admin() {
    let w = World::new("board-filing");
    let (priya, pid) = w.join("priya");
    let (sam, _) = w.join("sam");
    let p = project(&w);
    let open = folder(&w, &p, "Marketing", None);
    let shut = folder(&w, &p, "Admin", None);
    w.ok(&w.owner, "folders:setAccess", json!({"folderId":shut,"members":[pid]}));
    let b = filed_board(&w, &p, &open);
    let file =
        |who: &crate::Identity, f: Value| w.call(who, "folders:file", json!({"kind":"board","id":b,"folderId":f}));
    assert!(file(&priya, shut.clone()).unwrap_err().to_string().contains("Ask an admin"));
    file(&w.owner, shut.clone()).unwrap();
    assert!(w.ok(&sam, "boards:load", json!({"boardId":b})).is_null());
    assert!(file(&priya, open).unwrap_err().to_string().contains("Ask an admin"));
    file(&w.owner, Value::Null).unwrap();
    assert!(!w.ok(&sam, "boards:load", json!({"boardId":b})).is_null());
}
// TS: hub/convex/folders.test.ts:245. The issue, doc and channel assertions are left to their
// modules. The child folder and board move, then the board moves to the project top.
#[test]
fn deleting_a_folder_moves_its_board_up() {
    let w = World::new("board-folder-delete");
    let p = project(&w);
    let marketing = folder(&w, &p, "Marketing", None);
    let campaigns = folder(&w, &p, "Campaigns", Some(&marketing));
    let q4 = folder(&w, &p, "Q4", Some(&campaigns));
    let b = filed_board(&w, &p, &campaigns);
    assert_eq!(w.ok(&w.owner, "folders:remove", json!({"folderId":campaigns})), json!({"moved":2}));
    w.app
        .store
        .read(|r| {
            assert_eq!(r.get(Table::Boards, b.as_str().unwrap())?.unwrap()["folderId"], marketing);
            assert_eq!(r.get(Table::Folders, q4.as_str().unwrap())?.unwrap()["parentId"], marketing);
            Ok(())
        })
        .unwrap();
    w.ok(&w.owner, "folders:remove", json!({"folderId":marketing}));
    let listed = w.ok(&w.owner, "boards:list", json!({"workspaceId":w.ws,"projectId":p}));
    assert!(listed["boards"][0].get("folderId").is_none());
}
// TS: hub/convex/folders.security.test.ts:230. board_read is an agent API action reserved for
// the next unit. Here its shared boundary is checked through boards:update; issue/doc/channel
// and agent-name assertions are left out.
#[test]
fn hidden_and_missing_boards_are_answered_alike() {
    let w = World::new("board-hidden-missing");
    let (sam, _) = w.join("sam");
    let p = project(&w);
    let f = folder(&w, &p, "Admin", None);
    w.ok(&w.owner, "folders:setAccess", json!({"folderId":f,"members":[w.me]}));
    let b = filed_board(&w, &p, &f);
    for board in [b, json!(krnl_core::new_id(Table::Boards))] {
        assert!(w.ok(&sam, "boards:load", json!({"boardId":board})).is_null());
        assert_eq!(w.refused(&sam, "boards:update", json!({"boardId":board,"name":"x"})), "No such canvas");
    }
}

#[test]
fn snapshot_rename_archive_and_preview_metadata() {
    let w = World::new("board-meta");
    let b = create(&w, " Plan ");
    w.ok(&w.owner,"boards:saveSnapshot",json!({"boardId":b,"at":20,"board":"{\"id\":\"b1\",\"theme\":\"dark\",\"cards\":[{\"x\":1,\"y\":2,\"width\":{\"value\":1},\"height\":{\"value\":900},\"components\":[{\"text\":\"hello\"}]}]}"}));
    w.ok(&w.owner, "boards:saveSnapshot", json!({"boardId":b,"at":19,"board":"{"}));
    let listed = w.ok(&w.owner, "boards:list", json!({"workspaceId":w.ws}));
    assert_eq!(listed["boards"][0]["preview"], json!([{"x":1,"y":2,"w":100,"h":500,"label":"hello"}]));
    assert_eq!(listed["boards"][0]["key"], "b1");
    assert_eq!(listed["boards"][0]["cards"], 1);
    w.ok(&w.owner, "boards:update", json!({"boardId":b,"name":" ","archived":true}));
    let a = w.ok(&w.owner, "boards:archived", json!({"workspaceId":w.ws}));
    assert_eq!(a[0]["name"], "Untitled canvas");
    assert_eq!(a[0]["canEdit"], true);
    w.ok(&w.owner, "boards:update", json!({"boardId":b,"archived":false}));
    assert_eq!(w.ok(&w.owner, "boards:load", json!({"boardId":b}))["theme"], "dark");
}
#[test]
fn board_write_refusals_keep_their_order_and_messages() {
    let w = World::new("board-refusals");
    let b = create(&w, "Plan");
    let missing = krnl_core::new_id(Table::Boards);
    for (path, a, msg) in [
        (
            "boards:create",
            json!({"workspaceId":w.ws,"projectId":krnl_core::new_id(Table::Projects)}),
            "No such project",
        ),
        (
            "boards:create",
            json!({"workspaceId":w.ws,"folderId":krnl_core::new_id(Table::Folders)}),
            "Only things in a project go in its folders",
        ),
        ("boards:create", json!({"workspaceId":w.ws,"board":"{"}), "Canvas is not valid JSON"),
        // Not in TS (krnl/DECISIONS.md, "board JSON past 512 levels is refused unread").
        (
            "boards:create",
            json!({"workspaceId":w.ws,"board":format!("{}{}", "[".repeat(100_000), "]".repeat(100_000))}),
            "Canvas is not valid JSON",
        ),
        (
            "boards:saveSnapshot",
            json!({"boardId":b,"at":1,"board":format!("{}{}", "[".repeat(100_000), "]".repeat(100_000))}),
            "Canvas is not valid JSON",
        ),
        ("boards:create", json!({"workspaceId":w.ws,"board":"x".repeat(MAX_BOARD+1)}), "That canvas is too large"),
        ("boards:appendOps", json!({"boardId":b,"ops":vec![op("x");201]}), "Too many ops at once"),
        (
            "boards:appendOps",
            json!({"boardId":b,"ops":[{"hid":"huge","label":"","op":"😀".repeat(MAX_OP/2),"inv":"{}"}]}),
            "That change is too large",
        ),
        ("boards:saveSnapshot", json!({"boardId":b,"at":1,"board":"{"}), "Canvas is not valid JSON"),
        (
            "boards:saveSnapshot",
            json!({"boardId":b,"at":1,"board":"x".repeat(MAX_BOARD+1)}),
            "That canvas is too large",
        ),
        ("boards:appendOps", json!({"boardId":missing,"ops":vec![op("x");201]}), "No such canvas"),
    ] {
        assert_eq!(w.refused(&w.owner, path, a), msg, "{path}");
    }
    assert!(ops(&w, &b).is_empty());
}
fn image(w: &World, b: &Value, content_type: &str) -> String {
    w.put(Table::Storage,json!({"path":"unused","size":3,"contentType":content_type,"owner":w.me,"workspaceId":w.ws,"grant":{"target":b,"owner":w.me,"workspace":w.ws}}))
}
#[test]
fn media_claims_upload_grants_and_attachment_access() {
    let w = World::new("board-media");
    let b = create(&w, "Images");
    let s = image(&w, &b, "image/png");
    let name = "0123456789abcdef.png";
    let a = json!({"boardId":b,"name":name,"storageId":s});
    let url = w.ok(&w.owner, "boards:addMedia", a.clone());
    assert!(url.is_string());
    assert_eq!(w.ok(&w.owner, "boards:addMedia", a.clone()), url);
    assert_eq!(w.ok(&w.owner, "boards:media", json!({"boardId":b}))[name], url);
    assert_eq!(w.ok(&w.owner, "filesAccess:read", json!({"storageId":s}))["name"], name);
    let other = create(&w, "Other");
    assert_eq!(
        w.refused(&w.owner, "boards:addMedia", json!({"boardId":other,"name":"bad","storageId":s})),
        "This file belongs to another attachment"
    );
    let fresh = image(&w, &b, "image/png");
    assert_eq!(
        w.refused(&w.owner, "boards:addMedia", json!({"boardId":b,"name":"bad","storageId":fresh})),
        "Only images, named by their hash"
    );
    let wrong = image(&w, &b, "text/plain");
    assert_eq!(
        w.refused(&w.owner, "boards:addMedia", json!({"boardId":b,"name":name,"storageId":wrong})),
        "That is not an image"
    );
    w.patch(Table::Storage, &fresh, json!({"grant":{"target":other,"owner":w.me,"workspace":w.ws}}));
    assert_eq!(
        w.refused(&w.owner, "boards:addMedia", json!({"boardId":b,"name":name,"storageId":fresh})),
        "This upload was not made for this canvas"
    );
    let dup = image(&w, &b, "image/png");
    assert_eq!(w.ok(&w.owner, "boards:addMedia", json!({"boardId":b,"name":name,"storageId":dup})), url);
    w.app
        .store
        .read(|r| {
            assert!(r.get(Table::Storage, &dup)?.is_none());
            let claims = claims_of(r, &s)?;
            assert_eq!(claims.count, 1);
            assert_eq!(claims.board_media.len(), 1);
            Ok(())
        })
        .unwrap();
    assert!(w.ok(&w.owner, "boards:uploadUrl", json!({"boardId":b})).as_str().unwrap().contains("target="));
    assert!(w.ok(&person("stranger"), "filesAccess:read", json!({"storageId":s})).is_null());
    w.ok(&w.owner, "boards:update", json!({"boardId":b,"archived":true}));
    assert!(w.ok(&w.owner, "filesAccess:read", json!({"storageId":s})).is_null());
}
#[test]
fn board_root_purges_changes_media_and_notifications() {
    let w = World::new("board-purge");
    let b = create(&w, "Purge");
    append(&w, &b, vec![op("first")]);
    let s = image(&w, &b, "image/png");
    w.ok(&w.owner, "boards:addMedia", json!({"boardId":b,"name":"0123456789abcdef.png","storageId":s}));
    let n = w.put(Table::Notifications, json!({"workspaceId":w.ws,"recipientId":w.me,"boardId":b}));
    w.app
        .store
        .write(|db| {
            let root = super::super::purge::Root {
                kind: super::super::purge::RootKind::Board,
                id: b.as_str().unwrap().into(),
            };
            super::super::purge::purge(db, &root, Default::default())?;
            Ok(())
        })
        .unwrap();
    w.app
        .store
        .read(|r| {
            assert!(r.get(Table::Boards, b.as_str().unwrap())?.is_none());
            assert!(r.get(Table::Storage, &s)?.is_none());
            assert!(r.get(Table::Notifications, &n)?.is_none());
            Ok(())
        })
        .unwrap();
}

#[test]
fn board_permissions_folder_listing_and_truncated_op_ids() {
    let w = World::new("board-permissions");
    let p = project(&w);
    let f = folder(&w, &p, "Filed", None);
    let b = filed_board(&w, &p, &f);
    let (reader, rid) = w.join("reader");
    w.app
        .store
        .write(|db| {
            let grants =
                crate::access::take(db.scan(Table::Grants, &[("memberId", json!(rid))], Order::Asc, None)?, 10, |_| {
                    true
                });
            for g in grants {
                db.patch(
                    Table::Grants,
                    id(&g),
                    fields(
                        json!({"perms":{"chat":"view","issues":"view","docs":"view","boards":"view","agents":"view"}}),
                    ),
                )?;
            }
            Ok(())
        })
        .unwrap();
    assert_eq!(w.ok(&reader, "boards:load", json!({"boardId":b}))["canEdit"], false);
    assert!(!can_preview_as(&w, &reader, &b));
    assert_eq!(
        w.refused(&reader, "boards:appendOps", json!({"boardId":b,"ops":[]})),
        "You need edit access to canvases here"
    );
    let filed = || {
        let a = json!({"workspaceId":w.ws,"projectId":p,"folderId":f,"paginationOpts":{"numItems":10,"cursor":null}});
        w.ok(&w.owner, "library:page", a)["page"].as_array().unwrap().clone()
    };
    let listed = filed();
    assert_eq!(listed.len(), 1);
    assert_eq!(
        (&listed[0]["kind"], &listed[0]["id"], &listed[0]["folderId"], &listed[0]["title"]),
        (&json!("canvas"), &json!(b), &json!(f), &json!("Plan"))
    );
    let long = "a".repeat(80);
    let mut first = op(&(long.clone() + "first"));
    first["label"] = json!("é".repeat(90));
    append(&w, &b, vec![first, op(&(long.clone() + "second"))]);
    let rows = ops(&w, &b);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["hid"], long);
    assert_eq!(rows[0]["label"], "é".repeat(80));
    w.ok(&w.owner, "boards:update", json!({"boardId":b,"archived":true}));
    assert_eq!(filed(), Vec::<Value>::new());
}

#[test]
fn board_json_parsing_reaches_the_typescript_nesting_limits() {
    let w = World::new("board-json-depth");
    let nested = format!("{}0{}", "{\"next\":".repeat(160), "}".repeat(160));
    let snapshot = format!("{{\"cards\":[],\"extra\":{nested}}}");
    let b = w.ok(&w.owner, "boards:create", json!({"workspaceId":w.ws,"board":snapshot}));
    assert_eq!(w.ok(&w.owner, "boards:list", json!({"workspaceId":w.ws}))["boards"][0]["cards"], 0);
    let change = format!("{{\"type\":\"noop\",\"extra\":{nested}}}");
    let mut change_op = op("deep");
    change_op["op"] = json!(change);
    append(&w, &b, vec![change_op]);
    assert_eq!(ops(&w, &b).len(), 1);
    w.ok(&w.owner, "boards:saveSnapshot", json!({"boardId":b,"board":snapshot,"at":1}));
}

// TS: hub/convex/boards.test.ts:91
#[test]
fn board_writes_refuse_nesting_past_the_replay_limit() {
    let w = World::new("board-write-depth");
    let nested = |depth| format!("{}{}", "[".repeat(depth), "]".repeat(depth));
    let label = json!("\\\"[".repeat(300));
    let board = format!(r#"{{"cards":[],"metadata":{},"label":{label}}}"#, nested(200));
    let b = w.ok(&w.owner, "boards:create", json!({"workspaceId":w.ws,"board":board}));
    for (depth, board_error, op_error) in [
        (300, "Canvas nesting is too deep", "Canvas nesting is too deep"),
        (20_000, "Canvas is not valid JSON", "That change is not valid JSON"),
    ] {
        let deep_board = format!(r#"{{"cards":[],"metadata":{}}}"#, nested(depth));
        assert_eq!(w.refused(&w.owner, "boards:create", json!({"workspaceId":w.ws,"board":deep_board})), board_error);
        assert_eq!(
            w.refused(&w.owner, "boards:saveSnapshot", json!({"boardId":b,"board":deep_board,"at":1})),
            board_error
        );
        let noop = r#"{"type":"noop"}"#;
        let deep_op = format!(r#"{{"type":"noop","metadata":{}}}"#, nested(depth));
        for (op, inv) in [(deep_op.as_str(), noop), (noop, deep_op.as_str())] {
            let a = json!({"boardId":b,"ops":[{"hid":"deep","label":"Deep","op":op,"inv":inv}]});
            assert_eq!(w.refused(&w.owner, "boards:appendOps", a), op_error);
        }
    }
    assert_eq!(w.ok(&w.owner, "boards:load", json!({"boardId":b}))["board"], board);
    assert!(ops(&w, &b).is_empty());
}

// TS: hub/convex/boards.test.ts:111
#[test]
fn board_replay_accepts_both_leaves_and_legacy_snapshots_can_be_compacted() {
    use super::super::board_ops::replay_board;
    let w = World::new("board-legacy-depth");
    let snapshot = |depth, leaf| {
        format!(
            r#"{{"id":"legacy","cards":[{{"x":1,"y":2}}],"metadata":{}{leaf}{}}}"#,
            "[".repeat(depth),
            "]".repeat(depth)
        )
    };
    for leaf in ["", "0"] {
        let board = snapshot(200, leaf);
        let b = w.ok(&w.owner, "boards:create", json!({"workspaceId":w.ws,"board":board}));
        w.ok(&w.owner, "boards:saveSnapshot", json!({"boardId":b,"board":board,"at":1}));
        assert_eq!(replay_board(&board, &[]).unwrap().get("id").str(), Some("legacy"));
    }
    let b = create(&w, "Legacy");
    let board = snapshot(20_000, "0");
    w.app.store.write(|db| db.patch(Table::Boards, b.as_str().unwrap(), fields(json!({"board":board})))).unwrap();
    let library = w.ok(&w.owner, "boards:list", json!({"workspaceId":w.ws}));
    let listed = library["boards"].as_array().unwrap().iter().find(|row| row["_id"] == b).unwrap();
    assert_eq!(listed["key"], "legacy");
    assert_eq!(listed["preview"], json!([{"x":1,"y":2,"w":380,"h":180,"label":""}]));
    let change = r#"{"type":"setBoard","patch":{"name":"Replay"}}"#.to_owned();
    let replayed = replay_board(&board, &[change]).unwrap();
    assert_eq!(replayed.clone().json(), format!(r#"{},"name":"Replay"}}"#, &board[..board.len() - 1]));
    assert_eq!(
        w.refused(&w.owner, "boards:saveSnapshot", json!({"boardId":b,"board":snapshot(20_001,"1"),"at":2})),
        "Canvas nesting is too deep"
    );
    let updated = snapshot(20_000, "1");
    w.ok(&w.owner, "boards:saveSnapshot", json!({"boardId":b,"board":updated,"at":2}));
    assert_eq!(w.ok(&w.owner, "boards:load", json!({"boardId":b}))["board"], updated);
}
#[test]
fn ops_after_a_point_are_only_the_newer_ones_oldest_first() {
    let w = World::new("board-ops-after");
    let b = create(&w, "Plan");
    append(&w, &b, vec![op("one"), op("two"), op("three")]);
    let all = ops(&w, &b);
    let at = all[0]["_creationTime"].clone();
    let after = w.ok(&w.owner, "boards:ops", json!({"boardId":b,"after":at}));
    let hids: Vec<_> = after.as_array().unwrap().iter().map(|o| o["hid"].clone()).collect();
    assert_eq!(hids, [json!("two"), json!("three")]);
    let last = all[2]["_creationTime"].clone();
    assert_eq!(w.ok(&w.owner, "boards:ops", json!({"boardId":b,"after":last})), json!([]));
}

// TS: hub/convex/boards.ts:250, a split UTF-16 pair is refused by the raw JSONB lookup.
#[test]
fn split_surrogate_hids_refuse_instead_of_colliding_with_the_shorter_prefix() {
    let w = World::new("board-split-hid");
    let b = create(&w, "Plan");
    let prefix = "p".repeat(79);
    append(&w, &b, vec![op(&prefix)]);
    let before = ops(&w, &b);
    let board = w.app.store.read(|r| r.get(Table::Boards, b.as_str().unwrap())).unwrap();
    let log = w.app.store.ops_since(0, 10000).unwrap();
    let split = op(&format!("{prefix}😀"));
    for batch in [vec![split.clone(), split.clone()], vec![split.clone()], vec![op("staged"), split.clone()]] {
        assert!(matches!(
            w.call(&w.owner, "boards:appendOps", json!({"boardId":b,"ops":batch})),
            Err(AppError::Internal(_))
        ));
        assert_eq!(ops(&w, &b), before);
        assert_eq!(w.app.store.read(|r| r.get(Table::Boards, b.as_str().unwrap())).unwrap(), board);
        assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), log);
    }
    let mut invalid = op("invalid");
    invalid["inv"] = json!("{");
    assert_eq!(
        w.refused(&w.owner, "boards:appendOps", json!({"boardId":b,"ops":[split,invalid]})),
        "That change is not valid JSON"
    );
    let intact = format!("{}😀", "p".repeat(78));
    append(&w, &b, vec![op(&format!("{intact}suffix")), op(&intact)]);
    assert_eq!(
        ops(&w, &b).iter().map(|v| v.get("hid").unwrap().clone()).collect::<Vec<_>>(),
        vec![json!(prefix), json!(intact)]
    );
}

// TS: hub/convex/boards.ts:250-253, sent IDs skip label slicing; new rows hit JSONB validation.
#[test]
fn split_surrogate_labels_refuse_only_after_duplicate_lookup_and_roll_back() {
    let w = World::new("board-split-label");
    let b = create(&w, "Plan");
    append(&w, &b, vec![op("existing")]);
    let label = format!("{}😀", "l".repeat(79));
    let mut duplicate = op("existing");
    duplicate["label"] = json!(label);
    append(&w, &b, vec![duplicate]);
    let before = ops(&w, &b);
    let board = w.app.store.read(|r| r.get(Table::Boards, b.as_str().unwrap())).unwrap();
    let log = w.app.store.ops_since(0, 10000).unwrap();
    let mut bad = op("new");
    bad["label"] = json!(label);
    for batch in [vec![bad.clone()], vec![op("staged"), bad.clone()]] {
        assert!(matches!(
            w.call(&w.owner, "boards:appendOps", json!({"boardId":b,"ops":batch})),
            Err(AppError::Internal(_))
        ));
        assert_eq!(ops(&w, &b), before);
        assert_eq!(w.app.store.read(|r| r.get(Table::Boards, b.as_str().unwrap())).unwrap(), board);
        assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), log);
    }
    let mut invalid = op("invalid");
    invalid["inv"] = json!("{");
    assert_eq!(
        w.refused(&w.owner, "boards:appendOps", json!({"boardId":b,"ops":[bad,invalid]})),
        "That change is not valid JSON"
    );
    let mut valid = op("intact");
    let intact = format!("{}😀", "l".repeat(78));
    valid["label"] = json!(format!("{intact}suffix"));
    append(&w, &b, vec![valid]);
    assert_eq!(ops(&w, &b)[1]["label"], intact);
}

// TS: hub/convex/boards.ts:135-151 and :297-300; name slicing fails only at the write boundary.
#[test]
fn split_surrogate_names_preserve_board_validation_order_and_atomicity() {
    let w = World::new("board-split-name");
    let b = create(&w, "Plan");
    let name = format!("  {}😀  ", "n".repeat(119));
    let log = w.app.store.ops_since(0, 10000).unwrap();
    let board = w.app.store.read(|r| r.get(Table::Boards, b.as_str().unwrap())).unwrap();
    assert!(matches!(
        w.call(&w.owner, "boards:create", json!({"workspaceId":w.ws,"name":name})),
        Err(AppError::Internal(_))
    ));
    assert!(matches!(
        w.call(&w.owner, "boards:update", json!({"boardId":b,"name":name,"archived":true})),
        Err(AppError::Internal(_))
    ));
    assert_eq!(
        w.refused(&w.owner, "boards:create", json!({"workspaceId":w.ws,"name":name,"board":"{"})),
        "Canvas is not valid JSON"
    );
    assert_eq!(
        w.refused(&w.owner, "boards:create", json!({"workspaceId":w.ws,"name":name,"board":"x".repeat(MAX_BOARD+1)})),
        "That canvas is too large"
    );
    assert_eq!(w.app.store.read(|r| r.get(Table::Boards, b.as_str().unwrap())).unwrap(), board);
    assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), log);
    let intact = format!("{}😀", "n".repeat(118));
    let created = create(&w, &format!("{intact}suffix"));
    assert_eq!(w.ok(&w.owner, "boards:load", json!({"boardId":created}))["name"], intact);
}

// TS: hub/convex/boards.ts:236-260 validates the entire batch before raw JSONB index lookups.
#[test]
fn nul_hids_refuse_duplicates_retries_and_roll_back_earlier_ops_after_validation() {
    let w = World::new("board-nul-hid");
    let b = create(&w, "Plan");
    append(&w, &b, vec![op("existing")]);
    let before = ops(&w, &b);
    let board = w.app.store.read(|r| r.get(Table::Boards, b.as_str().unwrap())).unwrap();
    let log = w.app.store.ops_since(0, 10000).unwrap();
    let nul = op("exis\u{0}ting");
    for batch in [vec![nul.clone(), nul.clone()], vec![nul.clone()], vec![op("staged"), nul.clone()]] {
        assert!(matches!(
            w.call(&w.owner, "boards:appendOps", json!({"boardId":b,"ops":batch})),
            Err(AppError::Internal(_))
        ));
        assert_eq!(ops(&w, &b), before);
        assert_eq!(w.app.store.read(|r| r.get(Table::Boards, b.as_str().unwrap())).unwrap(), board);
        assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), log);
    }
    let mut invalid = op("invalid");
    invalid["inv"] = json!("{");
    assert_eq!(
        w.refused(&w.owner, "boards:appendOps", json!({"boardId":b,"ops":[nul,invalid]})),
        "That change is not valid JSON"
    );
    assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), log);
    // 40 astral characters use all 80 UTF-16 units. The suffix is never queried or stored.
    let prefix = "😀".repeat(40);
    append(&w, &b, vec![op(&format!("{prefix}\u{0}")), op(&prefix), op("existing")]);
    assert_eq!(
        ops(&w, &b).iter().map(|v| v.get("hid").unwrap().clone()).collect::<Vec<_>>(),
        vec![json!("existing"), json!(prefix)]
    );
}
// TS: hub/convex/boards.test.ts (a place or size that is not a number is refused)
#[test]
fn a_place_or_size_that_is_not_a_number_is_refused() {
    let w = World::new("board-places");
    let b = create(&w, "Plan");
    let markup = "\"><b id=pwn>x</b>";
    let widget = |height: Value| json!({"id":"w1","kind":"widget","file":null,"height":height});
    let card = |extra: Value| {
        let mut c = json!({"id":"c1","x":10,"y":20,"width":{"mode":"fixed","value":320},"height":{"mode":"hug"},
            "chrome":{"background":true,"border":false,"fill":"white"},"components":[],"children":[]});
        for (k, v) in extra.as_object().unwrap() {
            c[k] = v.clone();
        }
        c
    };
    let change =
        |hid: &str, op: Value, inv: Value| json!({"hid":hid,"label":"x","op":op.to_string(),"inv":inv.to_string()});
    let noop = json!({"type":"noop"});
    let refused = [
        json!({"type":"addComponent","cardId":"c1","component":widget(json!(markup))}),
        json!({"type":"patchComponent","cardId":"c1","cmpId":"w1","patch":{"height":"300"}}),
        json!({"type":"moveCard","cardId":"c1","x":"0;position:fixed","y":0}),
        json!({"type":"moveCards","moves":[{"cardId":"c1","x":0,"y":[1]}]}),
        json!({"type":"resizeCard","cardId":"c1","width":{"mode":"fixed","value":markup}}),
        json!({"type":"resizeCard","cardId":"c1","height":[320]}),
        json!({"type":"createCard","card":card(json!({"x":1e8}))}),
        json!({"type":"moveCard","cardId":"c1","x":10_000_001,"y":0}),
        json!({"type":"createCard","parentId":"c1","card":card(json!({"id":"n1","_w":"x","_h":markup}))}),
        json!({"type":"setFrame","frameId":"f1","frame":{"name":"F","x":{"v":1}}}),
    ];
    for op in &refused {
        let a = json!({"boardId":b,"ops":[change("bad", op.clone(), noop.clone())]});
        assert_eq!(w.refused(&w.owner, "boards:appendOps", a), BAD_PLACE_OP, "{op}");
    }
    // The inverse is checked too.
    let a = json!({"boardId":b,"ops":[change("bad", noop.clone(), refused[0].clone())]});
    assert_eq!(w.refused(&w.owner, "boards:appendOps", a), BAD_PLACE_OP);
    assert!(ops(&w, &b).is_empty());

    // Numbers, a missing place and a text field's print are all fine.
    let allowed = [
        json!({"type":"addComponent","cardId":"c1","component":widget(json!(260))}),
        json!({"type":"moveCard","cardId":"c1","x":-40.5,"y":null}),
        json!({"type":"moveCard","cardId":"c1","x":10_000_000,"y":-10_000_000}),
        json!({"type":"createCard","parentId":"c1","card":card(json!({"id":"n2","_w":320,"_h":96}))}),
        json!({"type":"resizeCard","cardId":"c1","width":{"mode":"hug"},"height":{"mode":"fixed","value":120}}),
        json!({"type":"patchComponent","cardId":"c1","cmpId":"k1","patch":{"text":"Bold","marks":{"h":"k3x9a","r":[[0,4,"b"]]}}}),
    ];
    let good: Vec<_> =
        allowed.iter().enumerate().map(|(i, op)| change(&format!("ok{i}"), op.clone(), noop.clone())).collect();
    append(&w, &b, good);
    assert_eq!(ops(&w, &b).len(), allowed.len());

    let board = |cards: Value| json!({"id":"b1","name":"Plan","theme":"paper","arrows":[],"cards":cards}).to_string();
    let bad_board = board(json!([card(json!({"components":[widget(json!(markup))]}))]));
    assert_eq!(
        w.refused(&w.owner, "boards:saveSnapshot", json!({"boardId":b,"board":bad_board,"at":1})),
        BAD_PLACE_BOARD
    );
    let bad_new = board(json!([card(json!({"y":"top"}))]));
    assert_eq!(
        w.refused(&w.owner, "boards:create", json!({"workspaceId":w.ws,"name":"Copy","board":bad_new})),
        BAD_PLACE_BOARD
    );
    let fine = board(json!([card(json!({"components":[widget(json!(260))]}))]));
    w.ok(&w.owner, "boards:saveSnapshot", json!({"boardId":b,"board":fine,"at":1}));
    let loaded = w.ok(&w.owner, "boards:load", json!({"boardId":b}));
    let stored: Value = serde_json::from_str(loaded["board"].as_str().unwrap()).unwrap();
    assert_eq!(stored["cards"][0]["components"][0]["height"], 260);
}
// TS: hub/convex/boards.test.ts (a board stored before places were checked still opens)
#[test]
fn a_board_stored_before_places_were_checked_still_opens() {
    let w = World::new("board-old-places");
    let b = create(&w, "Old");
    let stored = r#"{"id":"b1","name":"Old","theme":"paper","cards":[{"id":"c1","x":"left","components":[{"id":"w1","kind":"widget","height":"tall"}]}]}"#;
    w.app.store.write(|db| db.patch(Table::Boards, b.as_str().unwrap(), fields(json!({"board":stored})))).unwrap();
    assert_eq!(w.ok(&w.owner, "boards:load", json!({"boardId":b}))["board"], stored);
}

/// The list of boards reads each board's snapshot, and any editor or agent can write one. The cases are
/// shared with the TS list's test (hub/tests/boardSummary.test.ts), so the two lists agree.
#[test]
fn the_board_list_reads_any_snapshot_as_the_ts_list_does() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../../../../hub/tests/fixtures/board-summary.json")).unwrap();
    assert!(cases.len() > 10);
    for case in cases {
        let board: Node = serde_json::from_str(case["board"].as_str().unwrap()).unwrap();
        let summary = board_summary(&board);
        assert_eq!(snapshot_summary(case["board"].as_str().unwrap()).unwrap(), summary, "{}", case["name"]);
        let (key, cards, preview) = summary;
        assert_eq!(json!({"key":key,"cards":cards,"preview":preview}), case["want"], "{}", case["name"]);
    }
}

#[test]
fn a_board_with_odd_values_is_still_listed() {
    let w = World::new("board-list-odd");
    let b = create(&w, "Odd");
    for board in [
        r#"{"id":7,"cards":[null,{"x":1,"y":2,"components":[{"text":["a"]}]}]}"#,
        r#"{"id":{"a":1},"cards":"abc"}"#,
        r#"{"cards":[{"x":0,"y":0,"components":null,"width":null}]}"#,
    ] {
        w.app.store.write(|db| db.patch(Table::Boards, b.as_str().unwrap(), fields(json!({"board":board})))).unwrap();
        let listed = w.ok(&w.owner, "boards:list", json!({"workspaceId":w.ws}));
        let row = listed["boards"].as_array().unwrap().iter().find(|row| row["_id"] == b).unwrap();
        assert!(row["key"].is_string(), "{board}");
        assert!(row["cards"].is_u64(), "{board}");
        assert!(row["preview"].as_array().unwrap().iter().all(|p| p["label"].is_string()), "{board}");
    }
}
