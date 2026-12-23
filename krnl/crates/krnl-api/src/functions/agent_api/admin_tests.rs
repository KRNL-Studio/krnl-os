//! Administration cases in agentDecisions, agentParity, agentApi and projectKeys.
use super::tests::{sha256, Studio, World};
use crate::access::{Perms, DECIDE_IN_A_RUN};
use crate::functions::now_ms;
use crate::Identity;
use krnl_core::{AppError, Table};
use serde_json::{json, Value};
const BOT: &str = "codex@mac";
const OTHER: &str = "claude@pad";
fn refused(w: &World, key: &str, bot: &str, action: &str, args: Value, code: &str, message: &str) {
    match w.call(key, bot, action, args) {
        Err(AppError::App { code: got, message: text }) => assert_eq!((got, text.as_str()), (code, message)),
        other => panic!("{action}: expected {code}: {message}, got {other:?}"),
    }
}
struct Admin {
    w: World,
    s: Studio,
    vale: String,
    key_id: String,
    key: String,
    priya_key: String,
    priya: String,
    sam: String,
}
fn person(w: &World, s: &Studio, name: &str, code: &Value) -> String {
    let who = Identity { token_identifier: format!("local|{name}"), name: name.into(), email: String::new() };
    w.ui_as(&who, "users:ensure", json!({})).unwrap();
    assert_eq!(w.ui_as(&who, "rooms:enter", json!({ "code": code })).unwrap()["ok"], true);
    w.member(s, name)
}
impl Admin {
    fn new(name: &str) -> Self {
        let w = World::new(name);
        let s = w.studio("KRNL");
        let vale = w.project(&s, "Vale");
        let code = w.ui("rooms:createCode", json!({ "workspaceId": s.ws }));
        let priya = person(&w, &s, "Priya", &code["display"]);
        let sam = person(&w, &s, "Sam", &code["display"]);
        let (key_id, key) = w.key(&s, "MacBook");
        let (pk, priya_key) = w.key(&s, "ThinkPad");
        w.patch(Table::ApiKeys, &pk, json!({ "createdBy": priya }));
        w.ok(&key, BOT, "checkin", json!({}));
        w.ok(&priya_key, OTHER, "checkin", json!({}));
        Self { w, s, vale, key_id, key, priya_key, priya, sam }
    }
    fn ok(&self, action: &str, args: Value) -> Value {
        self.w.ok(&self.key, BOT, action, args)
    }
    fn no(&self, action: &str, args: Value, code: &str, message: &str) {
        refused(&self.w, &self.key, BOT, action, args, code, message);
    }
    fn priya_no(&self, action: &str, args: Value, message: &str) {
        refused(&self.w, &self.priya_key, OTHER, action, args, "forbidden", message);
    }
    fn run(&self) -> String {
        let hash = sha256("admin-run");
        self.w.put(Table::Runs, json!({ "workspaceId": self.s.ws, "agentId": self.w.member(&self.s, BOT), "deviceKeyId": self.key_id,
            "requestedBy": self.s.owner, "starterId": self.s.owner, "tokenHash": hash, "status": "running", "heartbeatAt": now_ms() }));
        hash
    }
    fn row(&self, table: Table, id: &str) -> Value {
        json!(self.w.app.store.read(|r| r.get(table, id)).unwrap().unwrap())
    }
}
// TS: hub/convex/agentDecisions.test.ts:134
#[test]
fn workspace_rename_is_its_device_owners_decision_and_never_cut() {
    let f = Admin::new("admin-workspace");
    assert_eq!(f.ok("workspace_update", json!({ "name": "  KRNL Studio  " })), json!({ "name": "KRNL Studio" }));
    assert_eq!(f.row(Table::Workspaces, &f.s.ws)["name"], "KRNL Studio");
    f.no(
        "workspace_update",
        json!({ "name": "x".repeat(61) }),
        "bad_request",
        "name is 61 characters; the limit is 60",
    );
    f.no("workspace_update", json!({ "name": "   " }), "bad_request", "Name cannot be empty");
    f.priya_no("workspace_update", json!({ "name": "Mine now" }), "Only an owner or admin can change the workspace");
    refused(&f.w, &f.run(), BOT, "workspace_update", json!({ "name": "From a run" }), "forbidden", DECIDE_IN_A_RUN);
    assert_eq!(f.row(Table::Workspaces, &f.s.ws)["name"], "KRNL Studio");
}
// TS: hub/convex/agentDecisions.test.ts:208
#[test]
fn room_codes_are_made_listed_used_and_revoked_as_the_device_owner() {
    let f = Admin::new("admin-invites");
    let made = f.ok(
        "invite_create",
        json!({ "project": "Vale", "perms": { "docs": "edit" }, "max_uses": 2, "expires_in_days": 7 }),
    );
    // What a guest's code leaves out is View, and a member's is Edit.
    let mut perms = json!(Perms::VIEW);
    perms["docs"] = json!("edit");
    assert_eq!(made["role"], "guest");
    assert_eq!(made["project"], "Vale");
    assert_eq!(made["perms"], perms);
    let code = made["code"].as_str().unwrap();
    assert_eq!(code.len(), 9);
    assert_eq!(&code[4..5], "-");
    assert!(code.chars().all(|c| c == '-' || c.is_ascii_uppercase() || ('2'..='9').contains(&c)));
    person(&f.w, &f.s, "Client", &made["code"]);
    let listed = f.ok("invites", json!({}));
    for k in ["id", "code", "role", "project", "perms"] {
        assert_eq!(listed[0][k], made[k]);
    }
    assert_eq!(listed[0]["uses"], 1);
    assert_eq!(listed[0]["maxUses"], 2);
    assert_eq!(listed[0]["revoked"], false);
    let expires = listed[0]["expires"].as_str().unwrap();
    assert_eq!(expires.as_bytes()[4], b'-');
    assert_eq!(
        f.ok("invite_revoke", json!({ "code": code.to_lowercase().replace('-', "") })),
        json!({ "ok": true, "code": code })
    );
    let late = Identity { token_identifier: "local|Late".into(), name: "Late".into(), email: String::new() };
    f.w.ui_as(&late, "users:ensure", json!({})).unwrap();
    assert_eq!(f.w.ui_as(&late, "rooms:enter", json!({ "code": code })).unwrap()["ok"], false);
    for (args, msg) in [
        (json!({ "role": "owner" }), "role must be one of admin, member, guest; got \"owner\""),
        (json!({ "perms": { "chat": "all" } }), "perms.chat must be one of none, view, comment, edit; got \"all\""),
        (json!({ "perms": { "files": "edit" } }), "perms takes chat, issues, docs, boards, agents; not files"),
        (json!({ "max_uses": 0 }), "max_uses must be a whole number from 1 to 10000; got 0"),
        (json!({ "expires_in_days": 400 }), "expires_in_days must be a whole number from 1 to 365; got 400"),
    ] {
        f.no("invite_create", args, "bad_request", msg);
    }
    f.no(
        "invite_revoke",
        json!({ "code": "NOPE-NOPE" }),
        "not_found",
        "No such room code. The invites tool lists them.",
    );
    f.priya_no("invite_create", json!({}), "Only an owner or admin can make room codes");
    f.priya_no("invites", json!({}), "Only an owner or admin can see room codes");
    refused(&f.w, &f.run(), BOT, "invite_create", json!({}), "forbidden", DECIDE_IN_A_RUN);
    assert_eq!(f.w.app.store.read(|r| r.count(Table::RoomCodes, &[("workspaceId", json!(f.s.ws))])).unwrap(), 2);
    let member = f.ok("invite_create", json!({ "role": "member", "perms": { "agents": "view" } }));
    assert_eq!((&member["perms"]["agents"], &member["perms"]["docs"]), (&json!("view"), &json!("edit")));
}
// TS: hub/convex/agentDecisions.test.ts:236
#[test]
fn roles_access_and_removal_never_change_the_agent_or_its_owner() {
    let f = Admin::new("admin-members");
    assert_eq!(
        f.ok("member_role", json!({ "member": "Sam", "role": "admin" })),
        json!({ "member": "Sam", "role": "admin" })
    );
    assert_eq!(f.row(Table::Members, &f.sam)["role"], "admin");
    f.no(
        "member_role",
        json!({ "member": OTHER, "role": "admin" }),
        "bad_request",
        "Agents get access per room, not an admin role",
    );
    f.no(
        "member_role",
        json!({ "member": "Sam", "role": "boss" }),
        "bad_request",
        "role must be one of owner, admin, member, guest; got \"boss\"",
    );
    for name in [BOT, "Rohan"] {
        f.no(
            "member_role",
            json!({ "member": name, "role": "member" }),
            "forbidden",
            crate::functions::members::NOT_SELF,
        );
    }
    f.priya_no("member_role", json!({ "member": "Sam", "role": "member" }), "Only an owner or admin can change roles");
    refused(
        &f.w,
        &f.run(),
        BOT,
        "member_role",
        json!({ "member": "Sam", "role": "member" }),
        "forbidden",
        DECIDE_IN_A_RUN,
    );
    assert_eq!(f.row(Table::Members, &f.sam)["role"], "admin");
    f.ok("member_role", json!({ "member": "Sam", "role": "member" }));
    let set = f.ok(
        "member_access",
        json!({ "member": "Sam", "project": "Vale", "perms": { "docs": "view", "agents": "view" } }),
    );
    let asked = json!({ "chat": "none", "issues": "none", "docs": "view", "boards": "none", "agents": "view" });
    assert_eq!(set["member"], "Sam");
    assert_eq!(set["project"], "Vale");
    assert_eq!(set["grant"], asked);
    let grant = || f.w.first(Table::Grants, &[("memberId", json!(f.sam)), ("projectId", json!(f.vale))]);
    assert_eq!(grant().unwrap()["perms"], asked);
    assert_eq!(set["perms"], json!(Perms::ALL_EDIT));
    assert_eq!(set["note"], "Their workspace-wide access is wider for chat, issues, docs, boards, agents, so that counts here too. Change it with member_access and no project.");
    let narrowed = f.ok("member_access", json!({ "member": "Sam", "perms": { "docs": "view" } }));
    assert_eq!(narrowed["grant"]["docs"], "view");
    assert_eq!(narrowed["grant"]["chat"], "edit");
    assert!(narrowed.get("note").is_none());
    assert!(!f.w.ui("members:list", json!({ "workspaceId": f.s.ws })).as_array().unwrap().is_empty());
    f.ok("member_access", json!({ "member": "Sam", "project": "Vale", "perms": null }));
    assert!(grant().is_none());
    f.no(
        "member_access",
        json!({ "member": "Sam", "project": "Vale" }),
        "bad_request",
        "perms is required: an object like {\"chat\": \"edit\"}, or null to remove the grant",
    );
    f.no(
        "member_access",
        json!({ "member": BOT, "perms": { "chat": "edit" } }),
        "forbidden",
        crate::functions::members::NOT_SELF,
    );
    f.no(
        "member_remove",
        json!({ "member": "Priya", "confirm": "priya" }),
        "bad_request",
        "Type Priya as confirm to remove them",
    );
    f.no(
        "member_remove",
        json!({ "member": "Rohan", "confirm": "Rohan" }),
        "forbidden",
        crate::functions::members::NOT_SELF,
    );
    assert_eq!(
        f.ok("member_remove", json!({ "member": "Priya", "confirm": "Priya" })),
        json!({ "ok": true, "removed": "Priya" })
    );
    assert_eq!(f.row(Table::Members, &f.priya)["removed"], true);
    assert_eq!(f.row(Table::Members, &f.w.member(&f.s, OTHER))["removed"], true);
    let mut removed: Vec<String> =
        f.w.app
            .store
            .read(|r| {
                Ok(super::names::decide(
                    r.scan(Table::Members, &[("removed", json!(true))], krnl_store::Order::Asc, None)?,
                    500,
                ))
            })
            .unwrap()
            .iter()
            .map(|m| m["name"].as_str().unwrap().to_owned())
            .collect();
    removed.sort();
    assert_eq!(removed, ["Priya", OTHER]);
    assert!(f.w.call(&f.priya_key, OTHER, "checkin", json!({})).is_err());
}
// TS: hub/convex/agentParity.test.ts:813
#[test]
fn projects_rename_change_key_archive_and_restore_with_issue_edit_access() {
    let f = Admin::new("admin-project-update");
    let launch = f.w.project(&f.s, "Launch");
    let website = f.w.project(&f.s, "Website");
    let taken = f.row(Table::Projects, &website)["key"].as_str().unwrap().to_owned();
    assert_eq!(f.ok("project_update", json!({ "project": "Launch", "name": "  Launch 2027 ", "key": "l-27", "color": "#4f46e5", "description": "The big one" })), json!({ "id": launch, "name": "Launch 2027", "key": "L27", "color": "#4f46e5", "description": "The big one", "status": "active" }));
    f.no(
        "project_update",
        json!({ "project": "L27", "key": taken.to_lowercase() }),
        "conflict",
        &format!("{taken} is already the key of Website. Pick another key."),
    );
    assert_eq!(f.ok("project_update", json!({ "project": "L27", "status": "archived" }))["status"], "archived");
    assert_eq!(f.ok("project_update", json!({ "project": launch, "status": "active" }))["status"], "active");
    for (args, msg) in [
        (json!({ "project": "L27" }), "Give a name, key, color, description or status"),
        (json!({ "project": "L27", "name": "" }), "Name cannot be empty"),
        (json!({ "project": "L27", "key": "--" }), "Key needs a letter or digit"),
        (json!({ "project": "L27", "color": "blue" }), "A colour is a hex value like #4f46e5"),
        (json!({ "project": "L27", "status": "gone" }), "Invalid status: use active, paused, done, archived"),
    ] {
        f.no("project_update", args, "bad_request", msg);
    }
    let mut p = json!(Perms::ALL_EDIT);
    p["issues"] = json!("comment");
    f.w.set_access(&f.w.member(&f.s, BOT), None, p);
    f.no(
        "project_update",
        json!({ "project": "L27", "name": "Mine now" }),
        "forbidden",
        "You cannot change this project",
    );
    let elsewhere = f.w.studio("Private");
    let hidden = f.w.project(&elsewhere, "Secret");
    f.no(
        "project_update",
        json!({ "project": hidden, "name": "Taken" }),
        "not_found",
        &format!("No project \"{hidden}\". The projects tool lists them."),
    );
    assert_eq!(f.row(Table::Projects, &launch)["name"], "Launch 2027");
    assert_eq!(f.row(Table::Projects, &hidden)["name"], "Secret");
}
// TS: hub/convex/agentParity.test.ts:902. board_update and doc_update belong to other units.
#[test]
fn project_text_over_the_apps_limits_is_refused_without_cutting() {
    let f = Admin::new("admin-project-limits");
    f.no(
        "project_update",
        json!({ "project": "Vale", "name": "n".repeat(81) }),
        "bad_request",
        "name is 81 characters; the limit is 80",
    );
    f.no(
        "project_update",
        json!({ "project": "Vale", "description": "d".repeat(2001) }),
        "bad_request",
        "description is 2,001 characters; the limit is 2,000",
    );
    assert_eq!(f.row(Table::Projects, &f.vale)["name"], "Vale");
    assert!(f.row(Table::Projects, &f.vale).get("description").is_none());
}
// TS: hub/convex/agentApi.test.ts:388. Adds the project_add step omitted by writes_tests;
// board_create and prepareDocWrite belong to other units.
#[test]
fn only_project_add_creates_the_project_a_typo_names() {
    let f = Admin::new("admin-project-add");
    f.w.project(&f.s, "Launch");
    let names = || {
        f.w.app
            .store
            .read(|r| Ok(super::names::workspace_projects(r, &f.s.ws, 500)?))
            .unwrap()
            .iter()
            .map(|p| p["name"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    let before = names();
    f.no(
        "post",
        json!({ "project": "Lanch", "text": "Hello" }),
        "not_found",
        "No project \"Lanch\". Did you mean \"Launch\" (LAU)? The projects tool lists them.",
    );
    assert_eq!(names(), before);
    f.ok("project_add", json!({ "name": "Lanch" }));
    let mut expected = before;
    expected.push("Lanch".into());
    assert_eq!(names(), expected);
}
// TS: hub/convex/projectKeys.test.ts:60. Agent project_add only; UI creation seeds colliding
// keys. Importer paths belong to the importer unit.
#[test]
fn agent_projects_use_free_keys_among_projects_created_by_people() {
    let f = Admin::new("admin-project-keys");
    for (i, name) in
        ["Atlas", "Atlantic", "Atlantis", "Atlas North", "Atlas Nine", "Atlas Nile"].into_iter().enumerate()
    {
        if i % 3 == 1 {
            f.ok("project_add", json!({ "name": name }));
        } else {
            f.w.project(&f.s, name);
        }
    }
    let projects = f.w.app.store.read(|r| Ok(super::names::workspace_projects(r, &f.s.ws, 500)?)).unwrap();
    let keys: std::collections::HashSet<_> = projects.iter().map(|p| p["key"].as_str().unwrap()).collect();
    assert!(projects.len() >= 6);
    assert_eq!(keys.len(), projects.len());
}
#[test]
fn administration_argument_refusals_keep_their_messages_and_order() {
    let f = Admin::new("admin-refusals");
    for (action, args, msg) in [
        ("workspace_update", json!({}), "Give a new name"),
        ("workspace_update", json!({ "name": null }), "name must be text"),
        ("project_add", json!({}), "name is required"),
        ("project_update", json!({}), "project is required"),
        (
            "project_update",
            json!({ "project": "Vale", "key": "abcdef", "name": null }),
            "key has more than 5 letters and digits; the limit is 5",
        ),
        (
            "project_update",
            json!({ "project": "Vale", "key": "x".repeat(51) }),
            "key is 51 characters; the limit is 50",
        ),
        ("project_update", json!({ "project": "Vale", "key": null }), "key must be text"),
        ("project_update", json!({ "project": "Vale", "name": 3 }), "name must be text"),
        ("project_update", json!({ "project": "Vale", "color": null }), "color must be text"),
        ("project_update", json!({ "project": "Vale", "description": false }), "description must be text"),
        (
            "invite_create",
            json!({ "perms": null }),
            "perms must be an object like {\"chat\": \"edit\", \"docs\": \"view\"}",
        ),
        (
            "invite_create",
            json!({ "perms": [] }),
            "perms must be an object like {\"chat\": \"edit\", \"docs\": \"view\"}",
        ),
        (
            "invite_create",
            json!({ "project": null, "role": "boss" }),
            "project must name one; leave it out to name none",
        ),
        ("invite_create", json!({ "role": null }), "role must be one of admin, member, guest; got null"),
        ("invite_create", json!({ "max_uses": "2" }), "max_uses must be a whole number from 1 to 10000; got \"2\""),
        (
            "invite_create",
            json!({ "expires_in_days": 1.5 }),
            "expires_in_days must be a whole number from 1 to 365; got 1.5",
        ),
        ("invite_revoke", json!({}), "code is required"),
        ("member_role", json!({}), "member is required"),
        ("member_role", json!({ "member": "Sam" }), "role is required: one of owner, admin, member, guest"),
        ("member_remove", json!({ "member": "Sam" }), "confirm is required"),
        (
            "project_update",
            json!({ "project": "Vale", "color": "x".repeat(21) }),
            "color is 21 characters; the limit is 20",
        ),
    ] {
        f.no(action, args, "bad_request", msg);
    }
    f.no(
        "invite_create",
        json!({ "perms": { "10": "edit", "2": "view", "chat": "all" } }),
        "bad_request",
        "perms takes chat, issues, docs, boards, agents; not 2",
    );
    f.no("project_update", json!({ "project": "Vale", "rules": null, "name": 3 }), "forbidden", "Working rules are written by people, so an agent can't change the rules it works under. Ask an owner or admin to change them.");
    f.w.patch(Table::Members, &f.w.member(&f.s, BOT), json!({ "role": "guest" }));
    f.no("project_add", json!({ "name": "New project" }), "forbidden", "This agent cannot create projects");
}
#[test]
fn remaining_core_refusals_and_existing_project_paths_are_preserved() {
    let f = Admin::new("admin-core-refusals");
    let made = f.ok("project_add", json!({ "name": "  New project  " }));
    assert_eq!(made["name"], "New project");
    assert_eq!(f.ok("project_add", json!({ "name": made["key"] })), made);
    assert_eq!(f.ok("project_update", json!({ "project": "Vale", "key": "ß-2" }))["key"], "SS2");
    f.ok("project_update", json!({ "project": "New project", "key": "NEW" }));
    f.no(
        "project_update",
        json!({ "project": "SS2", "key": made["key"] }),
        "conflict",
        "NP was the key of New project, and its old issue keys still name its issues. Pick another key.",
    );
    let invite = f.ok("invite_create", json!({}));
    assert_eq!(invite["role"], "member");
    assert!(invite.get("project").is_none());
    f.priya_no("invite_revoke", json!({ "code": invite["id"] }), "Only an owner or admin can revoke codes");
    assert_eq!(f.ok("invite_revoke", json!({ "code": invite["id"] }))["ok"], true);
    f.priya_no("member_access", json!({ "member": "Sam", "perms": {} }), "Only an owner or admin can change access");
    f.priya_no(
        "member_remove",
        json!({ "member": "Sam", "confirm": "Sam" }),
        "Only an owner or admin can remove people",
    );
    f.w.patch(Table::Members, &f.priya, json!({ "role": "admin" }));
    f.priya_no("member_role", json!({ "member": "Sam", "role": "owner" }), "Only an owner can make or unmake owners");
    f.ok("member_role", json!({ "member": "Sam", "role": "owner" }));
    f.priya_no("member_remove", json!({ "member": "Sam", "confirm": "Sam" }), "Only an owner can remove an owner");
    // An agent is not an admin, so it hears what a member hears and does not learn the project is going.
    f.w.patch(Table::Projects, &f.vale, json!({ "deletingAt": now_ms() }));
    f.no("project_update", json!({ "project": "SS2", "name": "Later" }), "forbidden", "You cannot change this project");
}

#[test]
fn every_admin_decision_refuses_a_runs_token_and_a_foreign_hold() {
    let f = Admin::new("admin-run-decisions");
    let invite = f.ok("invite_create", json!({}));
    let hash = f.run();
    let decisions = [
        ("invites", json!({})),
        ("invite_create", json!({})),
        ("invite_revoke", json!({ "code": invite["id"] })),
        ("member_role", json!({ "member": "Sam", "role": "guest" })),
        ("member_access", json!({ "member": "Sam", "perms": {} })),
        ("member_remove", json!({ "member": "Sam", "confirm": "Sam" })),
        ("workspace_update", json!({ "name": "From a run" })),
    ];
    for (action, args) in &decisions {
        refused(&f.w, &hash, BOT, action, args.clone(), "forbidden", DECIDE_IN_A_RUN);
    }
    let run = f.w.id_of(Table::Runs, &[("tokenHash", json!(hash))]);
    f.w.patch(
        Table::Runs,
        &run,
        json!({ "requestedBy": f.sam, "starterId": f.sam, "heldOn": f.key_id, "foreignHold": true }),
    );
    for (action, args) in &decisions {
        f.no(action, args.clone(), "forbidden", "A run someone else started is going on this device, so it cannot make an owner’s or admin’s decision until that run ends.");
    }
    assert_eq!(f.row(Table::Members, &f.sam)["role"], "member");
    assert_eq!(f.row(Table::Workspaces, &f.s.ws)["name"], "KRNL");
    assert_eq!(f.row(Table::RoomCodes, invite["id"].as_str().unwrap())["revoked"], false);
}

#[test]
fn project_add_preserves_hidden_and_ambiguous_refusals_and_makes_its_channel() {
    let f = Admin::new("admin-project-find");
    let made = f.ok("project_add", json!({ "name": "  A project  " }));
    let id = made["id"].as_str().unwrap();
    let row = f.row(Table::Projects, id);
    assert_eq!(row["color"], "#0e7490");
    assert_eq!(row["status"], "active");
    assert_eq!(row["nextIssueNumber"], 1);
    let channel = f.w.channel(&f.s, Some(id));
    assert_eq!(f.row(Table::Channels, &channel)["topic"], "Talk about A project");
    f.w.set_access(&f.w.member(&f.s, BOT), None, json!(Perms::NONE));
    f.no("project_add", json!({ "name": "Vale" }), "not_found", "No project \"Vale\"");
    f.no("project_add", json!({ "name": f.vale }), "not_found", &format!("No project \"{}\"", f.vale));
    f.w.set_access(&f.w.member(&f.s, BOT), None, json!(Perms::ALL_EDIT));
    f.w.project(&f.s, "Vale");
    f.no(
        "project_add",
        json!({ "name": "Vale" }),
        "conflict",
        "\"Vale\" is the name of more than one project: Vale, Vale. Use the project's id.",
    );
}
