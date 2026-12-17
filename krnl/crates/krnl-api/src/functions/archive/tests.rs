//! hub/convex/knowledgeBulk.test.ts's archive case, and the refusals no TS test reaches.

use krnl_core::Table;
use serde_json::{json, Value};

use crate::functions::delete_forever::tests::Fx;
use crate::functions::world::person;
use crate::Identity;

fn set_many(x: &Fx, who: &Identity, archived: bool, targets: Value) -> Value {
    x.ok(who, "archive:setMany", json!({ "workspaceId": x.s.ws, "archived": archived, "targets": targets }))
}

fn field(x: &Fx, table: Table, id: &str, name: &str) -> Value {
    x.row(table, id).unwrap().get(name).cloned().unwrap_or(Value::Null)
}

// TS: hub/convex/knowledgeBulk.test.ts:32
#[test]
fn archive_and_restore_several_each_by_its_own_rule_and_a_database_or_a_members_channel_is_skipped() {
    let x = Fx::new("archive-many");
    let plan = x.doc(&x.priya, "Plan", None);
    let sub = x.doc(&x.priya, "Plan details", Some(&plan));
    let notes = x.doc(&x.rohit, "Notes", None);
    let board = x.made(&x.priya, "boards:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Map" }));
    let database =
        x.made(&x.priya, "databases:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Venues" }));
    let channel =
        x.made(&x.rohit, "channels:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "launch" }));

    let targets = json!([
        { "kind": "doc", "id": plan }, { "kind": "doc", "id": notes }, { "kind": "board", "id": board },
        { "kind": "database", "id": database }, { "kind": "channel", "id": channel },
    ]);
    assert_eq!(
        set_many(&x, &x.priya, true, targets),
        json!({ "done": 3, "skipped": [
            { "id": database, "reason": "a database is not archived: delete it forever instead" },
            { "id": channel, "reason": "Only an owner or admin can archive a channel" },
        ] })
    );
    // A page goes with the page it is beneath, as Archive does it alone.
    for doc in [&plan, &sub, &notes] {
        assert_eq!(field(&x, Table::Docs, doc, "archived"), true, "{doc}");
    }
    assert_eq!(field(&x, Table::Boards, &board, "archived"), true);

    // Restoring: the subpage comes back with its page; one not archived is said so.
    let targets =
        json!([{ "kind": "doc", "id": plan }, { "kind": "board", "id": board }, { "kind": "channel", "id": channel }]);
    assert_eq!(
        set_many(&x, &x.rohit, false, targets),
        json!({ "done": 2, "skipped": [{ "id": channel, "reason": "it is not archived" }] })
    );
    for (table, id) in [(Table::Docs, &plan), (Table::Docs, &sub), (Table::Boards, &board)] {
        assert_eq!(field(&x, table, id, "archived"), false, "{id}");
    }

    // Archived projects come back together from Settings.
    let ridge = x.w.project(&x.s, "Ridge");
    x.archive_project(&ridge);
    x.archive_project(&x.vale);
    let targets = json!([{ "kind": "project", "id": ridge }, { "kind": "project", "id": x.vale }]);
    assert_eq!(set_many(&x, &x.rohit, false, targets), json!({ "done": 2, "skipped": [] }));
    assert_eq!(field(&x, Table::Projects, &ridge, "status"), "active");
    assert_eq!(field(&x, Table::Projects, &x.vale, "status"), "active");
}

#[test]
fn one_archived_already_or_gone_or_in_another_workspace_is_skipped_saying_so() {
    let x = Fx::new("archive-skips");
    let doc = x.doc(&x.rohit, "Plan", None);
    let channel =
        x.made(&x.rohit, "channels:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "launch" }));
    assert_eq!(set_many(&x, &x.rohit, true, json!([{ "kind": "channel", "id": channel }]))["done"], 1);
    // Someone else's workspace: Sam's own, which this one cannot reach.
    let theirs = x.ok(&x.sam, "workspaces:create", json!({ "name": "Elsewhere" })).as_str().unwrap().to_owned();
    let elsewhere = x.made(&x.sam, "docs:create", json!({ "workspaceId": theirs, "title": "Not ours" }));
    let gone = x.doc(&x.rohit, "Gone", None);
    x.remove(&x.rohit, "doc", &gone, "Gone").unwrap();
    let targets = json!([
        { "kind": "doc", "id": doc }, { "kind": "channel", "id": channel }, { "kind": "doc", "id": elsewhere },
        { "kind": "doc", "id": gone },
    ]);
    let gone_why = "it has gone, or you cannot see it";
    assert_eq!(
        set_many(&x, &x.rohit, true, targets),
        json!({ "done": 1, "skipped": [
            { "id": channel, "reason": "it is archived already" }, { "id": elsewhere, "reason": gone_why },
            { "id": gone, "reason": gone_why },
        ] })
    );
    assert_eq!(field(&x, Table::Docs, &elsewhere, "archived"), false);
    // Not a member of the workspace named: nothing is done.
    let out = person("out");
    x.ok(&out, "users:ensure", json!({}));
    let refusal = x
        .call(
            &out,
            "archive:setMany",
            json!({ "workspaceId": x.s.ws, "archived": true, "targets": [{ "kind": "doc", "id": doc }] }),
        )
        .unwrap_err()
        .to_string();
    assert_eq!(refusal, "You are not in this workspace");
}

#[test]
fn one_named_twice_is_archived_once() {
    let x = Fx::new("archive-twice");
    let doc = x.doc(&x.rohit, "Plan", None);
    let targets = json!([{ "kind": "doc", "id": doc }, { "kind": "doc", "id": doc }]);
    assert_eq!(set_many(&x, &x.rohit, true, targets), json!({ "done": 1, "skipped": [] }));
    assert_eq!(field(&x, Table::Docs, &doc, "archived"), true);
}

// TS: hub/convex/knowledgeBulk.test.ts, "archive several: one hidden from the caller gets the same answer whether it
// is archived or not"
#[test]
fn one_hidden_from_the_caller_gets_the_same_answer_whether_it_is_archived_or_not() {
    let x = Fx::new("archive-hidden");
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
    let doc = in_hr("docs:create", json!({ "title": "Pay" }));
    let board = in_hr("boards:create", json!({ "name": "Map" }));
    let channel = in_hr("channels:create", json!({ "name": "pay" }));
    // Gita is a guest of Vale, so the project Ops is hidden from her.
    let ops = x.w.project(&x.s, "Ops");
    let gita = person("gita");
    x.ok(&gita, "users:ensure", json!({}));
    let code = x.ok(&x.rohit, "rooms:createCode", json!({ "workspaceId": ws, "projectId": vale }));
    x.ok(&gita, "rooms:enter", json!({ "code": code["display"] }));
    let hidden = json!([
        { "kind": "doc", "id": doc }, { "kind": "board", "id": board }, { "kind": "channel", "id": channel },
    ]);
    let answers = || {
        [
            set_many(&x, &x.priya, true, hidden.clone()),
            set_many(&x, &gita, true, json!([{ "kind": "project", "id": ops }])),
        ]
    };
    let before = answers();
    assert_eq!([&before[0]["done"], &before[1]["done"]], [&json!(0), &json!(0)]);
    let mut all = hidden.as_array().unwrap().clone();
    all.push(json!({ "kind": "project", "id": ops }));
    assert_eq!(set_many(&x, &x.rohit, true, json!(all)), json!({ "done": 4, "skipped": [] }));
    assert_eq!(answers(), before);
}
