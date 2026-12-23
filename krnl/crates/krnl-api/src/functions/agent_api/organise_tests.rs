//! Folder and channel cases from agentParity.test.ts, agentDecisions.test.ts and folders.test.ts.

use krnl_core::{AppError, Table};
use krnl_store::Doc;
use serde_json::{json, Value};

use super::tests::{sha256, Studio, World};
use crate::access::DECIDE_IN_A_RUN;

const BOT: &str = "codex@mac";
const OTHER: &str = "claude@pad";

fn row(w: &World, table: Table, id: &Value) -> Doc {
    w.app.store.read(|r| r.get(table, id.as_str().unwrap())).unwrap().unwrap()
}

fn refusal(w: &World, key: &str, bot: &str, action: &str, args: Value, code: &str, text: &str) {
    match w.call(key, bot, action, args) {
        Err(AppError::App { code: actual, message }) => assert_eq!((actual, message.as_str()), (code, text)),
        other => panic!("{action}: expected refusal: {other:?}"),
    }
}

fn add(w: &World, key: &str, project: &str, name: &str, parent: Option<&str>) -> Value {
    let mut args = json!({ "project": project, "name": name });
    if let Some(parent) = parent {
        args["parent"] = json!(parent);
    }
    w.ok(key, BOT, "folder_add", args)
}

fn person(w: &World, s: &Studio, name: &str) -> String {
    let user = w.put(Table::Users, json!({ "tokenIdentifier": format!("local|{name}"), "name": name }));
    let member = w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "userId": user, "name": name, "kind": "human", "role": "member" }),
    );
    // Joining the room also gives its member a workspace grant.
    w.set_access(&member, None, json!(crate::access::Perms::ALL_EDIT));
    member
}

fn member_device(w: &World, s: &Studio) -> (String, String) {
    let priya = person(w, s, "Priya");
    let (device, key) = w.key(s, "ThinkPad");
    w.patch(Table::ApiKeys, &device, json!({ "createdBy": priya }));
    w.ok(&key, OTHER, "checkin", json!({}));
    (priya, key)
}

fn in_run(w: &World, s: &Studio, key: &str) -> String {
    let run = w.ui("runs:start", json!({ "agentId": w.member(s, BOT), "prompt": "Tidy up" }));
    let claimed = w.ok(
        key,
        BOT,
        "run_claim",
        json!({ "id": run, "device": "mac", "runner": "r1", "hold": true, "levels": true }),
    );
    assert_eq!(claimed["won"], true);
    sha256(claimed["token"].as_str().unwrap())
}

// TS: hub/convex/agentParity.test.ts:197
#[test]
fn an_agent_renames_moves_and_deletes_folders_without_changing_their_audience() {
    let w = World::new("organise-folders");
    let s = w.studio("KRNL");
    let project = w.project(&s, "Launch");
    let (_, key) = w.key(&s, "MacBook");
    let marketing = add(&w, &key, "Launch", "Marketing", None);
    let child = add(&w, &key, "Launch", "Campaigns", Some("Marketing"));
    let archive = add(&w, &key, "Launch", "Archive", None);
    for (args, path) in [
        (json!({ "folder": "Marketing / Campaigns", "name": "Launches" }), "Marketing / Launches"),
        (json!({ "folder": "Marketing / Launches", "parent": "" }), "Launches"),
        (json!({ "folder": "Launches", "parent": "Archive" }), "Archive / Launches"),
    ] {
        let mut args = args;
        args["project"] = json!("Launch");
        assert_eq!(
            w.ok(&key, BOT, "folder_update", args),
            json!({ "id": child["id"], "path": path, "project": "Launch" })
        );
    }
    w.ok(&key, BOT, "folder_update", json!({ "project": "Launch", "folder": "Archive", "before": "Marketing" }));
    assert!(
        row(&w, Table::Folders, &archive["id"])["order"].as_f64().unwrap()
            < row(&w, Table::Folders, &marketing["id"])["order"].as_f64().unwrap()
    );
    refusal(
        &w,
        &key,
        BOT,
        "folder_update",
        json!({ "project": "Launch", "folder": "Archive" }),
        "bad_request",
        "Give a new name, a parent or before",
    );
    refusal(
        &w,
        &key,
        BOT,
        "folder_update",
        json!({ "project": "Launch", "folder": "Archive", "parent": "Archive / Launches" }),
        "bad_request",
        "A folder cannot go inside itself",
    );
    let page = w.ui(
        "docs:create",
        json!({ "workspaceId": s.ws, "projectId": project, "folderId": archive["id"], "title": "Old plan" }),
    );
    assert_eq!(
        w.ok(&key, BOT, "folder_delete", json!({ "project": "Launch", "folder": "Archive" })),
        json!({ "moved": 2 })
    );
    assert!(w.app.store.read(|r| r.get(Table::Folders, archive["id"].as_str().unwrap())).unwrap().is_none());
    assert!(row(&w, Table::Docs, &page).get("folderId").is_none());
    assert!(row(&w, Table::Folders, &child["id"]).get("parentId").is_none());
    let secret = add(&w, &key, "Launch", "Hiring", Some("Marketing"));
    let agent = w.member(&s, BOT);
    w.ui("folders:setAccess", json!({ "folderId": marketing["id"], "members": [s.owner, agent] }));
    for (action, args) in [
        ("folder_update", json!({ "project": "Launch", "folder": "Marketing / Hiring", "parent": "" })),
        ("folder_delete", json!({ "project": "Launch", "folder": "Marketing" })),
    ] {
        refusal(
            &w,
            &key,
            BOT,
            action,
            args,
            "forbidden",
            "That would change who can see it, which only an owner or admin can do. Ask an admin.",
        );
    }
    assert_eq!(row(&w, Table::Folders, &secret["id"])["parentId"], marketing["id"]);
    w.set_access(
        &agent,
        None,
        json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "view" }),
    );
    refusal(
        &w,
        &key,
        BOT,
        "folder_update",
        json!({ "project": "Launch", "folder": "Launches", "name": "Mine" }),
        "forbidden",
        "You need edit access in this project to change folders",
    );
    let elsewhere = w.studio("Private");
    let far = w.project(&elsewhere, "Launch");
    let hidden = w.ui("folders:create", json!({ "projectId": far, "name": "Private" }));
    // A device speaks as its first tool, so the other tool needs its own key.
    let (_, other_key) = w.key(&s, "Other tool");
    refusal(
        &w,
        &other_key,
        "claude@test",
        "folder_delete",
        json!({ "project": "Launch", "folder": hidden }),
        "not_found",
        &format!("No folder \"{}\" in Launch. The folders tool lists them.", hidden.as_str().unwrap()),
    );
    assert_eq!(row(&w, Table::Folders, &hidden)["name"], "Private");
}

// TS: hub/convex/agentDecisions.test.ts:51
#[test]
fn an_agent_changes_a_channel_but_archives_as_its_device_owner_never_in_a_run() {
    let w = World::new("organise-channels");
    let s = w.studio("KRNL");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, BOT, "checkin", json!({}));
    let (_, priyas) = member_device(&w, &s);
    let channel = w.ui("channels:create", json!({ "workspaceId": s.ws, "projectId": vale, "name": "launch" }));
    assert_eq!(
        w.ok(
            &key,
            BOT,
            "channel_update",
            json!({ "channel": "#launch", "project": "Vale", "name": "Launch Day", "topic": "Friday" })
        ),
        json!({ "id": channel, "name": "launch-day", "topic": "Friday", "archived": false })
    );
    w.ok(&priyas, OTHER, "channel_update", json!({ "channel": channel, "topic": "Saturday" }));
    assert_eq!(row(&w, Table::Channels, &channel)["topic"], "Saturday");
    refusal(
        &w,
        &priyas,
        OTHER,
        "channel_update",
        json!({ "channel": channel, "archived": true }),
        "forbidden",
        "Only an owner or admin can archive a channel",
    );
    assert!(row(&w, Table::Channels, &channel).get("archivedAt").is_none());
    assert_eq!(
        w.ok(&key, BOT, "channel_update", json!({ "channel": "launch-day", "project": "Vale", "archived": true }))
            ["archived"],
        true
    );
    assert!(row(&w, Table::Channels, &channel)["archivedAt"].as_f64().unwrap() > 0.0);
    refusal(
        &w,
        &key,
        BOT,
        "channel_update",
        json!({ "channel": "launch-day", "project": "Vale", "name": "x" }),
        "bad_request",
        "#launch-day is archived. An owner or admin can restore it. Pass archived: false to restore it.",
    );
    let restored = w.ok(
        &key,
        BOT,
        "channel_update",
        json!({ "channel": "launch-day", "project": "Vale", "archived": false, "name": "go-live" }),
    );
    assert_eq!((restored["name"].as_str(), restored["archived"].as_bool()), (Some("go-live"), Some(false)));
    refusal(
        &w,
        &key,
        BOT,
        "channel_update",
        json!({ "channel": "general", "project": "Vale", "archived": true }),
        "bad_request",
        "Every room keeps its general channel",
    );
    refusal(
        &w,
        &key,
        BOT,
        "channel_update",
        json!({ "channel": "nowhere", "project": "Vale", "topic": "x" }),
        "not_found",
        "No channel #nowhere in Vale. Name the project, or use the channel's id.",
    );
    refusal(
        &w,
        &key,
        BOT,
        "channel_update",
        json!({ "channel": channel }),
        "bad_request",
        "Give a new name, a topic or archived",
    );
    refusal(
        &w,
        &key,
        BOT,
        "channel_update",
        json!({ "channel": channel, "topic": "x".repeat(201) }),
        "bad_request",
        "topic is 201 characters; the limit is 200",
    );
    let run = in_run(&w, &s, &key);
    assert_eq!(
        w.ok(&run, "", "channel_update", json!({ "channel": channel, "topic": "From a run" }))["topic"],
        "From a run"
    );
    refusal(
        &w,
        &run,
        "",
        "channel_update",
        json!({ "channel": channel, "archived": true }),
        "forbidden",
        DECIDE_IN_A_RUN,
    );
    assert!(row(&w, Table::Channels, &channel).get("archivedAt").is_none());
}

// TS: hub/convex/agentDecisions.test.ts:109
#[test]
fn an_agent_chooses_folder_access_as_its_device_owner_and_opens_it_with_null() {
    let w = World::new("organise-access");
    let s = w.studio("KRNL");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, BOT, "checkin", json!({}));
    let (priya, priyas) = member_device(&w, &s);
    let folder = w.ui("folders:create", json!({ "projectId": vale, "name": "Hiring" }));
    let args = |members: Value| json!({ "project": "Vale", "folder": "Hiring", "members": members });
    refusal(
        &w,
        &priyas,
        OTHER,
        "folder_access",
        args(json!(["Priya"])),
        "forbidden",
        "Only an owner or admin can choose who sees a folder",
    );
    assert_eq!(
        w.ok(&key, BOT, "folder_access", args(json!(["Priya", BOT]))),
        json!({ "folder": "Hiring", "restricted": true, "members": ["Priya", BOT] })
    );
    assert_eq!(row(&w, Table::Folders, &folder)["restrictedTo"], json!([priya, w.member(&s, BOT)]));
    refusal(
        &w,
        &key,
        BOT,
        "folder_access",
        args(json!([OTHER])),
        "bad_request",
        "Add Priya first, or pick an agent on a device they own",
    );
    refusal(
        &w,
        &key,
        BOT,
        "folder_access",
        args(json!(["Nobody"])),
        "not_found",
        "Nobody called \"Nobody\" here. The members tool lists who is.",
    );
    refusal(
        &w,
        &key,
        BOT,
        "folder_access",
        args(json!("Priya")),
        "bad_request",
        "members must be a list of names or ids, or null to open the folder to everyone in the project",
    );
    refusal(
        &w,
        &key,
        BOT,
        "folder_access",
        args(json!(vec!["Priya"; 501])),
        "bad_request",
        "members has 501 items; the limit is 500",
    );
    let run = in_run(&w, &s, &key);
    refusal(&w, &run, "", "folder_access", args(Value::Null), "forbidden", DECIDE_IN_A_RUN);
    assert_eq!(row(&w, Table::Folders, &folder)["restrictedTo"].as_array().unwrap().len(), 2);
    assert_eq!(w.ok(&key, BOT, "folder_access", args(Value::Null)), json!({ "folder": "Hiring", "restricted": false }));
    assert!(row(&w, Table::Folders, &folder).get("restrictedTo").is_none());
}

// TS: hub/convex/folders.test.ts:203. Port the folder_add and channel_add steps. The folders read is
// already ported in reads.rs; issue_add, board_create and file remain outside this unit.
#[test]
fn agents_add_nested_folders_and_a_channel_filed_in_one() {
    let w = World::new("organise-add");
    let s = w.studio("KRNL");
    w.project(&s, "ResumeGuru");
    let (_, key) = w.key(&s, "MacBook");
    add(&w, &key, "ResumeGuru", "Marketing", None);
    let made = add(&w, &key, "ResumeGuru", "Campaigns", Some("Marketing"));
    assert_eq!(made["path"], "Marketing / Campaigns");
    let channel =
        w.ok(&key, BOT, "channel_add", json!({ "project": "ResumeGuru", "name": "launch", "folder": "Campaigns" }));
    assert_eq!(channel["name"], "launch");
    assert_eq!(channel["project"], "ResumeGuru");
    assert_eq!(row(&w, Table::Channels, &channel["id"])["folderId"], made["id"]);
    let folders = w.ok(&key, BOT, "folders", json!({ "project": "ResumeGuru" }));
    assert_eq!(
        folders.as_array().unwrap().iter().map(|f| f["path"].clone()).collect::<Vec<_>>(),
        vec![json!("Marketing"), json!("Marketing / Campaigns")]
    );
}

// TS: hub/convex/agentParity.test.ts:1526. Only the folder placement part; database actions belong
// to another unit.
#[test]
fn a_folder_goes_only_before_one_beside_it() {
    let w = World::new("organise-before");
    let s = w.studio("KRNL");
    w.project(&s, "Launch");
    let (_, key) = w.key(&s, "MacBook");
    add(&w, &key, "Launch", "Research", None);
    add(&w, &key, "Launch", "Notes", Some("Research"));
    let ideas = add(&w, &key, "Launch", "Ideas", None);
    refusal(
        &w,
        &key,
        BOT,
        "folder_update",
        json!({ "project": "Launch", "folder": "Ideas", "before": "Research / Notes" }),
        "bad_request",
        "before names another folder in the parent it goes to",
    );
    assert!(row(&w, Table::Folders, &ideas["id"]).get("parentId").is_none());
}

// TS: hub/convex/agentParity.test.ts:1679. The channel visibility assertion is exercised through
// channel_update here: file is an unported action outside this unit. The property part is omitted.
#[test]
fn an_unseen_channel_is_missing_whatever_project_is_named() {
    let w = World::new("organise-unseen");
    let s = w.studio("KRNL");
    w.project(&s, "Launch");
    let (_, key) = w.key(&s, "MacBook");
    let theirs = w.studio("Elsewhere");
    let secret = w.project(&theirs, "Secret acquisition");
    let channel = w.ui("channels:create", json!({ "workspaceId": theirs.ws, "projectId": secret, "name": "deal" }));
    let text =
        format!("No channel #{} in Launch. Name the project, or use the channel's id.", channel.as_str().unwrap());
    refusal(
        &w,
        &key,
        BOT,
        "channel_update",
        json!({ "channel": channel, "project": "Launch", "topic": "x" }),
        "not_found",
        &text,
    );
    assert!(!text.contains("Secret"));
    assert!(row(&w, Table::Channels, &channel).get("topic").is_none());
}

#[test]
fn channel_lookup_prefers_one_live_channel_and_refuses_ambiguity_and_wrong_projects() {
    let w = World::new("organise-lookup");
    let s = w.studio("KRNL");
    let vale = w.project(&s, "Vale");
    w.project(&s, "Launch");
    let (_, key) = w.key(&s, "MacBook");
    let old = w.ui("channels:create", json!({ "workspaceId": s.ws, "projectId": vale, "name": "plans" }));
    w.ui("channels:setArchived", json!({ "channelId": old, "archived": true }));
    let live = w.ok(&key, BOT, "channel_add", json!({ "project": "Vale", "name": "plans" }))["id"].clone();
    assert_eq!(
        w.ok(&key, BOT, "channel_update", json!({ "channel": " #PLANS ", "project": "Vale", "topic": "Today" }))["id"],
        live
    );
    refusal(
        &w,
        &key,
        BOT,
        "channel_update",
        json!({ "channel": live, "project": "Launch", "topic": "x" }),
        "bad_request",
        "That channel is not in Launch",
    );
    refusal(
        &w,
        &key,
        BOT,
        "channel_update",
        json!({ "channel": live, "project": null, "topic": "x" }),
        "bad_request",
        "project must name one; leave it out to name none",
    );
    w.ui("channels:setArchived", json!({ "channelId": live, "archived": true }));
    refusal(
        &w,
        &key,
        BOT,
        "channel_update",
        json!({ "channel": "plans", "project": "Vale", "topic": "x" }),
        "conflict",
        "More than one channel here is called #plans. Use its id.",
    );
    refusal(
        &w,
        &key,
        BOT,
        "channel_update",
        json!({ "channel": "nowhere", "topic": "x" }),
        "not_found",
        "No channel #nowhere outside a project. Name the project, or use the channel's id.",
    );
    w.patch(Table::Channels, live.as_str().unwrap(), json!({ "archivedAt": null }));
    let duplicate = w.put(Table::Channels, json!({ "workspaceId": s.ws, "projectId": vale, "name": "plans" }));
    refusal(
        &w,
        &key,
        BOT,
        "channel_update",
        json!({ "channel": "plans", "project": "Vale", "topic": "x" }),
        "conflict",
        "More than one channel here is called #plans. Use its id.",
    );
    assert!(row(&w, Table::Channels, &json!(duplicate)).get("topic").is_none());
}

#[test]
fn channel_lookup_filters_unseen_matches_before_its_twenty_row_limit() {
    let w = World::new("organise-channel-limit");
    let s = w.studio("KRNL");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "MacBook");
    let hidden = w.ui("folders:create", json!({ "projectId": vale, "name": "Private" }));
    w.ui("folders:setAccess", json!({ "folderId": hidden, "members": [s.owner] }));
    for _ in 0..25 {
        w.put(Table::Channels, json!({ "workspaceId": s.ws, "projectId": vale, "folderId": hidden, "name": "plans" }));
    }
    let live = w.ok(&key, BOT, "channel_add", json!({ "project": "Vale", "name": "plans" }));
    let found = w.ok(&key, BOT, "channel_update", json!({ "project": "Vale", "channel": "plans", "topic": "Visible" }));
    assert_eq!(found["id"], live["id"]);
    assert_eq!(row(&w, Table::Channels, &live["id"])["topic"], "Visible");
}

#[test]
fn supplied_text_and_flags_are_checked_in_order_and_limits_count_kept_utf16_text() {
    let w = World::new("organise-args");
    let s = w.studio("KRNL");
    w.project(&s, "Vale");
    let (_, key) = w.key(&s, "MacBook");
    let folder = add(&w, &key, "Vale", "Notes", None);
    for (args, text) in [
        (json!({ "name": null, "topic": 9, "archived": "yes" }), "name must be text"),
        (json!({ "topic": false, "archived": "yes" }), "topic must be text"),
        (json!({ "archived": null }), "archived must be true or false; got null"),
        (json!({ "name": "x".repeat(41) }), "name is 41 characters; the limit is 40"),
        (json!({ "name": "🦀".repeat(21) }), "name is 42 characters; the limit is 40"),
        (json!({ "topic": "x" }), "channel is required"),
        (json!({ "channel": "x".repeat(101), "topic": "x" }), "channel is 101 characters; the limit is 100"),
    ] {
        refusal(&w, &key, BOT, "channel_update", args, "bad_request", text);
    }
    let base = json!({ "project": "Vale", "folder": folder["id"] });
    for (field, value, text) in [
        ("name", Value::Null, "name must be text"),
        ("name", json!("x".repeat(61)), "name is 61 characters; the limit is 60"),
        ("before", Value::Null, "before must name one; leave it out to name none"),
        ("parent", json!(false), "parent must be text"),
    ] {
        let mut args = base.clone();
        args[field] = value;
        refusal(&w, &key, BOT, "folder_update", args, "bad_request", text);
    }
    let changed = w.ok(
        &key,
        BOT,
        "folder_update",
        json!({ "project": "Vale", "folder": folder["id"], "name": format!(" {} ", vec!["x"; 30].join("\u{feff}\t")) }),
    );
    assert_eq!(changed["path"], vec!["x"; 30].join(" "));
    let channel = w.ok(&key, BOT, "channel_add", json!({ "project": "Vale", "name": "plans" }));
    assert_eq!(
        w.ok(
            &key,
            BOT,
            "channel_update",
            json!({ "channel": channel["id"], "name": format!(" #{} ", "x".repeat(40)), "topic": "   " })
        )["name"],
        "x".repeat(40)
    );
    assert!(w.ok(&key, BOT, "channel_update", json!({ "channel": channel["id"], "topic": "" })).get("topic").is_none());
    for members in [json!([""]), json!([4]), Value::Bool(true)] {
        refusal(
            &w,
            &key,
            BOT,
            "folder_access",
            json!({ "project": "Vale", "folder": folder["id"], "members": members }),
            "bad_request",
            "members must be a list of names or ids, or null to open the folder to everyone in the project",
        );
    }
    let set = w.ok(
        &key,
        BOT,
        "folder_access",
        json!({ "project": "Vale", "folder": folder["id"], "members": [BOT, "self"] }),
    );
    assert_eq!(set["members"], json!([BOT]));
    let empty = w.ok(&key, BOT, "folder_access", json!({ "project": "Vale", "folder": folder["id"], "members": [] }));
    assert_eq!(empty["members"], json!([]));
}
