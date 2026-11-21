//! Who hears of an issue: hub/convex/issues.test.ts's inbox cases (tellAssignee, the notice that tells whoever filed
//! an issue it is done, and the comment notices), using the shared test world. Rohit and Priya, in a project Vale.

use serde_json::{json, Value};

use super::world::World;
use crate::Identity;

fn vale(name: &str) -> (World, String, Identity, String) {
    let w = World::new(name);
    let vale = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
    let (priya, priya_id) = w.join("priya");
    (w, vale.as_str().unwrap().to_owned(), priya, priya_id)
}

fn inbox(w: &World, who: &Identity) -> Vec<Value> {
    let items = w.ok(who, "inbox:list", json!({ "workspaceId": w.ws }));
    items.as_array().unwrap().iter().map(|i| i["n"].clone()).collect()
}

fn kinds(items: &[Value]) -> Vec<&str> {
    items.iter().map(|n| n["kind"].as_str().unwrap()).collect()
}

// TS: hub/convex/issues.test.ts:18
#[test]
fn issues_get_sequential_keys_and_land_in_the_assignee_inbox() {
    let (w, vale, priya, priya_id) = vale("assignee-inbox");
    let a = w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Write the brief" }));
    let b = w.ok(
        &w.owner,
        "issues:create",
        json!({ "projectId": vale, "title": "Ship it", "assigneeId": priya_id, "priority": 1, "dueDate": "2026-10-01" }),
    );
    assert_eq!((&a["key"], &b["key"]), (&json!("VAL-1"), &json!("VAL-2")));
    let items = inbox(&w, &priya);
    assert_eq!(items.len(), 1);
    assert_eq!(
        (&items[0]["kind"], &items[0]["title"], &items[0]["preview"]),
        (&json!("assigned"), &json!("VAL-2 Ship it"), &json!("Rohit assigned this to you"))
    );
    assert_eq!((&items[0]["issueId"], &items[0]["actorId"]), (&b["id"], &json!(w.me)));
    let mine = w.ok(&priya, "issues:mine", json!({ "workspaceId": w.ws }));
    let keys: Vec<&Value> = mine.as_array().unwrap().iter().map(|m| &m["key"]).collect();
    assert_eq!(keys, [&json!("VAL-2")]);
    // No one is told of giving an issue to themselves.
    w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Mine", "assigneeId": w.me }));
    assert!(inbox(&w, &w.owner).is_empty());
}

// TS: hub/convex/issues.test.ts:29
#[test]
fn done_notifies_the_creator_and_a_new_assignee_hears() {
    let (w, vale, priya, priya_id) = vale("done-tells-creator");
    let x = w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "One" }));
    w.ok(
        &priya,
        "issues:update",
        json!({ "issueId": x["id"], "status": "done", "labels": ["Launch", "launch", " web "] }),
    );
    let items = inbox(&w, &w.owner);
    assert_eq!(items.len(), 1);
    assert_eq!(
        (&items[0]["kind"], &items[0]["title"], &items[0]["preview"]),
        (&json!("comment"), &json!("VAL-1 One"), &json!("Priya marked it done"))
    );
    // Marking your own issue done tells no one, and nor does moving it anywhere else.
    let y = w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Two" }));
    w.ok(&w.owner, "issues:update", json!({ "issueId": y["id"], "status": "done" }));
    w.ok(&priya, "issues:update", json!({ "issueId": y["id"], "status": "in_progress" }));
    assert_eq!(inbox(&w, &w.owner).len(), 1);

    // A new assignee hears, by the issue's title after the change; one taken off it does not.
    w.ok(&w.owner, "issues:update", json!({ "issueId": y["id"], "title": "Two, renamed", "assigneeId": priya_id }));
    let theirs = inbox(&w, &priya);
    assert_eq!(kinds(&theirs), ["assigned"]);
    assert_eq!(theirs[0]["title"], "VAL-2 Two, renamed");
    w.ok(&w.owner, "issues:update", json!({ "issueId": y["id"], "assigneeId": null }));
    assert_eq!(inbox(&w, &priya).len(), 1);
}

// TS: hub/convex/issues.test.ts:48
#[test]
fn comments_notify_the_assignee_and_the_creator_once_each() {
    let (w, vale, priya, priya_id) = vale("comment-tells");
    let i = w.ok(&priya, "issues:create", json!({ "projectId": vale, "title": "Logo" }));
    w.ok(&w.owner, "issues:update", json!({ "issueId": i["id"], "assigneeId": priya_id }));
    w.ok(&w.owner, "issues:comment", json!({ "issueId": i["id"], "body": "Looks good" }));
    let items = inbox(&w, &priya);
    // Assignee and creator both, told once.
    assert_eq!(kinds(&items), ["comment", "assigned"]);
    assert_eq!((&items[0]["title"], &items[0]["preview"]), (&json!("VAL-1 Logo"), &json!("Looks good")));
    // Her own comment tells only the others.
    w.ok(&priya, "issues:comment", json!({ "issueId": i["id"], "body": "Thanks" }));
    assert_eq!(inbox(&w, &priya).len(), 2);
    assert!(inbox(&w, &w.owner).is_empty(), "Rohit neither filed it nor has it");
}

// TS: hub/convex/issues.ts:1130 (commentOn's mentions)
#[test]
fn a_comment_tells_those_it_mentions_and_then_the_rest() {
    let (w, vale, priya, priya_id) = vale("comment-mentions");
    let (sam, sam_id) = w.join("sam");
    let agent = w.add_agent("claude@mac");
    let i = w.ok(&priya, "issues:create", json!({ "projectId": vale, "title": "Logo", "assigneeId": priya_id }));
    let body = format!("<@{priya_id}> and <@{sam_id}>, see <@{agent}>'s draft; not <@{}>", "k".repeat(32));
    w.ok(&w.owner, "issues:comment", json!({ "issueId": i["id"], "body": body }));
    let hers = inbox(&w, &priya);
    // A mention takes the place of the comment notice she would get as its creator and assignee.
    assert_eq!(kinds(&hers), ["mention"]);
    assert_eq!(hers[0]["preview"], "@Priya and @Sam, see @claude@mac's draft; not @someone");
    assert_eq!(kinds(&inbox(&w, &sam)), ["mention"]);
    // The agent runs no runner, so it hears in its inbox only (lib/agentHooks.ts onAgentAddressed).
    let n = w.app.store.read(|r| r.count(krnl_core::Table::Notifications, &[("recipientId", json!(agent))])).unwrap();
    assert_eq!(n, 1);

    // An archived agent keeps its name in the comment and is told nothing.
    w.patch(krnl_core::Table::Members, &agent, json!({ "archivedAt": 1 }));
    w.ok(&w.owner, "issues:comment", json!({ "issueId": i["id"], "body": format!("<@{agent}> again") }));
    let n = w.app.store.read(|r| r.count(krnl_core::Table::Notifications, &[("recipientId", json!(agent))])).unwrap();
    assert_eq!(n, 1);
    assert_eq!(inbox(&w, &priya)[0]["preview"], "@claude@mac again");
}

fn restricted_sub_issue_world(name: &str) -> (World, String, Identity, Value) {
    let (w, vale, priya, _) = vale(name);
    let folder = w.ok(&w.owner, "folders:create", json!({ "projectId": vale, "name": "Restricted" }));
    w.ok(&w.owner, "folders:setAccess", json!({ "folderId": folder, "members": [] }));
    (w, vale, priya, folder)
}

// TS: hub/convex/subIssues.test.ts:237
#[test]
fn leaving_a_parent_takes_edit_access_to_it() {
    let (w, vale, priya, folder) = restricted_sub_issue_world("sub-issue-detach");
    let hidden =
        w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "folderId": folder, "title": "Salary review" }));
    let child =
        w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Public part", "parentId": hidden["id"] }));
    let refused = w.refused(&priya, "issues:update", json!({ "issueId": child["id"], "parentId": null }));
    assert!(refused.contains("No such parent issue"), "{refused}");
    let got = w.ok(&w.owner, "issues:get", json!({ "issueId": child["id"] }));
    assert_eq!(got["issue"]["parentId"], hidden["id"]);
}

// TS: hub/convex/subIssues.test.ts:247
#[test]
fn closing_a_parent_hides_keys_and_counts_when_an_open_sub_issue_is_hidden() {
    let (w, vale, priya, folder) = restricted_sub_issue_world("sub-issue-close");
    let parent = w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Ship it" }));
    w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Visible part", "parentId": parent["id"] }));
    let secret = w.ok(
        &w.owner,
        "issues:create",
        json!({ "projectId": vale, "folderId": folder, "title": "Secret part", "parentId": parent["id"] }),
    );
    let key = parent["key"].as_str().unwrap();
    let why = w.refused(&priya, "issues:update", json!({ "issueId": parent["id"], "status": "done" }));
    assert!(
        why.contains(&format!("{key} has open sub-issues. Close them first, or confirm closing it with them open.")),
        "{why}"
    );
    assert!(!why.contains(secret["key"].as_str().unwrap()), "{why}");
    let told = w.refused(&w.owner, "issues:update", json!({ "issueId": parent["id"], "status": "done" }));
    assert!(told.contains(&format!("{key} has 2 open sub-issues")), "{told}");
}
