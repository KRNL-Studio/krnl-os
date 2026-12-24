//! Who hears of an issue: hub/convex/issues.test.ts's inbox cases (tellAssignee, the notice that tells whoever filed
//! an issue it is done, and the comment notices), using the shared test world. Rohan and Priya, in a project Vale.

use serde_json::{json, Value};

use krnl_core::Table;

use super::world::World;
use crate::access::Perms;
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
        (&json!("assigned"), &json!("VAL-2 Ship it"), &json!("Rohan assigned this to you"))
    );
    assert_eq!((&items[0]["issueId"], &items[0]["actorId"]), (&b["id"], &json!(w.me)));
    let mine = w.ok(&priya, "issues:mine", json!({ "workspaceId": w.ws }));
    let keys: Vec<&Value> = mine.as_array().unwrap().iter().map(|m| &m["key"]).collect();
    assert_eq!(keys, [&json!("VAL-2")]);
    // No one is told of giving an issue to themselves.
    w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Mine", "assigneeId": w.me }));
    assert!(inbox(&w, &w.owner).is_empty());
}

/// A list sends each issue without its description, which only the issue's own page shows, and says how far its "Done
/// when" list is instead.
#[test]
fn a_list_of_issues_sends_no_descriptions() {
    let (w, vale, priya, priya_id) = vale("issue-rows");
    let long = format!("{}\n\nDone when\n- Drawn\n- **Priced**\n- Sent", "Said once more. ".repeat(500));
    let new = |a: Value| w.ok(&w.owner, "issues:create", a)["id"].clone();
    let with = new(json!({ "projectId": vale, "title": "Poster", "assigneeId": priya_id, "description": long }));
    let without =
        new(json!({ "projectId": vale, "title": "Flyer", "assigneeId": priya_id, "description": "Two-sided" }));
    w.ok(&w.owner, "issues:check", json!({ "issueId": with, "index": 1, "text": "**Priced**", "done": true }));

    let list = w.ok(&priya, "issues:list", json!({ "projectId": vale }))["rows"].clone();
    let mine = w.ok(&priya, "issues:mine", json!({ "workspaceId": w.ws }));
    for rows in [list, mine] {
        let row = |id: &Value| {
            let rows = rows.as_array().unwrap();
            rows.iter().find(|r| r["issue"]["_id"] == *id).unwrap()["issue"].clone()
        };
        assert_eq!(row(&with)["checklist"], json!({ "done": 1, "total": 3 }));
        assert_eq!(row(&without)["checklist"], Value::Null);
        assert!(!rows.to_string().contains("description\":") && !rows.to_string().contains("ticks\":"), "{rows}");
        assert!(rows.to_string().len() < 2_000, "{} bytes for two rows", rows.to_string().len());
    }
    // The issue's own page has both.
    let own = w.ok(&priya, "issues:get", json!({ "issueId": with }))["issue"].clone();
    assert_eq!((&own["description"], own["ticks"].as_array().unwrap().len()), (&json!(long), 1));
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
    assert!(inbox(&w, &w.owner).is_empty(), "Rohan neither filed it nor has it");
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

// TS: hub/convex/agentRuns.test.ts:245
#[test]
fn an_issue_mention_goes_to_the_claim_session_without_a_duplicate_run() {
    use krnl_core::Table;

    use crate::functions::agent_api::tests::World as AgentWorld;
    use crate::functions::now_ms;

    let w = AgentWorld::new("comment-claim-session");
    let studio = w.studio("KRNL");
    let project = w.project(&studio, "Vale");
    let (key, token_hash) = w.key(&studio, "MacBook");
    let agent = "claude-code@mac";
    w.call(
        &token_hash,
        agent,
        "runner_poll",
        json!({
            "device":"mac", "agents":[agent], "sealed":true, "levels":true,
        }),
    )
    .unwrap();
    let agent_id = w.id_of(Table::Members, &[("workspaceId", json!(studio.ws)), ("name", json!(agent))]);
    let issue = w.issue(&studio, json!({"projectId":project, "title":"Pricing page"}));
    let issue_id = issue["id"].as_str().unwrap();
    let now = now_ms();
    let session = w.put(
        Table::LiveSessions,
        json!({
            "workspaceId":studio.ws, "agentId":agent_id, "keyId":key, "ownerId":studio.owner,
            "cli":"claude", "cliSessionId":"claiming-session", "handle":"abcd", "startedAt":now, "lastSeenAt":now - 15.0 * 60_000.0,
        }),
    );
    w.patch(Table::Issues, issue_id, json!({"claim":{"memberId":agent_id,"sessionId":session,"at":now}}));
    let comment = |text| w.ui("issues:comment", json!({"issueId":issue_id,"body":format!("<@{agent_id}> {text}")}));
    comment("Review the pricing copy");
    let notice = w.first(Table::Notifications, &[("recipientId", json!(agent_id))]).unwrap();
    assert_eq!(notice["issueId"], issue_id);
    assert_eq!(notice["kind"], "mention");
    assert_eq!(notice["sessionId"], session);
    assert!(w.first(Table::Runs, &[("agentId", json!(agent_id))]).is_none());

    w.patch(Table::LiveSessions, &session, json!({"endedAt":now_ms()}));
    comment("Check the updated FAQ");
    let run = w.first(Table::Runs, &[("agentId", json!(agent_id))]).unwrap();
    assert!(run["prompt"].as_str().unwrap().contains("Check the updated FAQ"));
    assert_eq!(w.app.store.read(|r| r.count(Table::Notifications, &[("recipientId", json!(agent_id))])).unwrap(), 1);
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
fn closing_a_parent_counts_only_visible_open_sub_issues() {
    let (w, vale, priya, folder) = restricted_sub_issue_world("sub-issue-close");
    let parent = w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Ship it" }));
    let visible = w.ok(
        &w.owner,
        "issues:create",
        json!({ "projectId": vale, "title": "Visible part", "parentId": parent["id"] }),
    );
    let secret = w.ok(
        &w.owner,
        "issues:create",
        json!({ "projectId": vale, "folderId": folder, "title": "Secret part", "parentId": parent["id"] }),
    );
    let key = parent["key"].as_str().unwrap();
    let why = w.refused(&priya, "issues:update", json!({ "issueId": parent["id"], "status": "done" }));
    assert!(why.contains(&format!("{key} has 1 open sub-issue ({})", visible["key"].as_str().unwrap())), "{why}");
    assert!(!why.contains(secret["key"].as_str().unwrap()), "{why}");
    let told = w.refused(&w.owner, "issues:update", json!({ "issueId": parent["id"], "status": "done" }));
    assert!(told.contains(&format!("{key} has 2 open sub-issues")), "{told}");
}

// TS: hub/convex/subIssues.test.ts:260
#[test]
fn moving_or_deleting_a_visible_child_cannot_detach_it_from_a_hidden_parent() {
    let (w, vale, priya, folder) = restricted_sub_issue_world("hidden-family-detach");
    let other = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Other" }));
    let hidden =
        w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "folderId": folder, "title": "Salary review" }));
    let child = w.ok(&priya, "issues:create", json!({ "projectId": vale, "title": "Visible work" }));
    w.ok(&w.owner, "issues:update", json!({ "issueId": child["id"], "parentId": hidden["id"] }));
    let activity = || {
        w.ok(
            &w.owner,
            "issues:activity",
            json!({ "issueId": hidden["id"], "paginationOpts": { "numItems": 10, "cursor": null } }),
        )
    };
    let before = activity();
    let moved = w.ok(&priya, "issueBulk:move", json!({ "issueIds": [child["id"]], "projectId": other }));
    assert_eq!(moved["moved"], json!([]));
    let error = w.refused(
        &priya,
        "deleteForever:remove",
        json!({ "target": { "kind": "issue", "id": child["id"] }, "confirm": child["key"] }),
    );
    assert!(error.contains("No such issue"), "{error}");
    let shown = w.ok(&w.owner, "issues:get", json!({ "issueId": child["id"] }));
    assert_eq!(shown["issue"]["parentId"], hidden["id"]);
    assert_eq!(shown["issue"]["projectId"], vale);
    assert_eq!(activity(), before);
    assert_eq!(w.ok(&w.owner, "issues:create", json!({ "projectId": other, "title": "First issue" }))["key"], "OTH-1");
}

// TS: hub/convex/subIssues.test.ts:278
#[test]
fn hidden_relationships_are_absent_from_reads_activity_and_close_checks() {
    let (w, vale, priya, folder) = restricted_sub_issue_world("hide-family");
    let parent = w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Visible parent" }));
    w.ok(&w.owner, "issues:comment", json!({ "issueId": parent["id"], "body": "Visible first comment" }));
    let hidden = w.ok(
        &w.owner,
        "issues:create",
        json!({ "projectId": vale, "folderId": folder, "parentId": parent["id"], "title": "Secret work" }),
    );
    let hidden_parent =
        w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "folderId": folder, "title": "Secret parent" }));
    let child = w.ok(
        &w.owner,
        "issues:create",
        json!({ "projectId": vale, "parentId": hidden_parent["id"], "title": "Visible work" }),
    );
    for (issue, field) in [(&parent, "children"), (&child, "parentId")] {
        assert!(w.ok(&priya, "issues:get", json!({ "issueId": issue["id"] }))["issue"].get(field).is_none());
        let listed = w.ok(&priya, "issues:list", json!({ "projectId": vale }));
        let row = listed["rows"].as_array().unwrap().iter().find(|row| row["issue"]["_id"] == issue["id"]).unwrap();
        assert!(row["issue"].get(field).is_none());
    }
    let said = |who: &Identity| {
        w.ok(
            who,
            "issues:activity",
            json!({ "issueId": parent["id"], "paginationOpts": { "numItems": 10, "cursor": null } }),
        )
    };
    let first = said(&w.owner);
    let legacy_id = first["page"][0]["entry"]["_id"].as_str().unwrap();
    w.patch(krnl_core::Table::IssueActivity, legacy_id, json!({ "relatedIssueId": null }));
    w.ok(&w.owner, "issues:comment", json!({ "issueId": parent["id"], "body": "Visible latest comment" }));
    let page = |cursor: Value| {
        w.ok(
            &priya,
            "issues:activity",
            json!({ "issueId": parent["id"], "paginationOpts": { "numItems": 1, "cursor": cursor } }),
        )
    };
    let latest = page(Value::Null);
    assert_eq!(latest["page"][0]["entry"]["body"], "Visible latest comment");
    assert_eq!(page(latest["continueCursor"].clone())["page"][0]["entry"]["body"], "Visible first comment");
    let key = hidden["key"].as_str().unwrap();
    assert!(!said(&priya).to_string().contains(key));
    assert!(said(&w.owner).to_string().contains(key));
    w.ok(&priya, "issues:update", json!({ "issueId": parent["id"], "status": "done" }));
    assert_eq!(w.ok(&w.owner, "issues:get", json!({ "issueId": hidden["id"] }))["issue"]["status"], "todo");
}

/// The keys a reader asked about that came back, each with the title they may see.
fn found(w: &World, who: &Identity, keys: &[&str]) -> Vec<(String, String)> {
    let rows = w.ok(who, "issues:keys", json!({ "workspaceId": w.ws, "keys": keys }));
    rows.as_array().unwrap().iter().map(|r| (text(&r["key"]), text(&r["title"]))).collect()
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_else(|| panic!("not a string: {v}")).to_owned()
}

#[test]
fn keys_name_the_issues_a_reader_may_see_and_nothing_else() {
    let (w, vale, priya, priya_id) = vale("issue-keys");
    let open = w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Write the brief" }));
    let folder = w.ok(&w.owner, "folders:create", json!({ "projectId": vale, "name": "Restricted" }));
    w.ok(&w.owner, "folders:setAccess", json!({ "folderId": folder, "members": [] }));
    w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "folderId": folder, "title": "Salary review" }));

    let rows = w.ok(&w.owner, "issues:keys", json!({ "workspaceId": w.ws, "keys": ["VAL-1"] }));
    assert_eq!(
        rows,
        json!([{ "key": "VAL-1", "current": "VAL-1", "issueId": open["id"], "projectId": vale,
                 "title": "Write the brief", "status": "todo" }])
    );
    // Lower case, repeats, unknown numbers, unknown projects and text that is not a key are passed over.
    let asked = ["val-1", "VAL-1", "VAL-2", "VAL-99", "NOPE-1", "UTF-8", "-1", "VAL-", "VAL-1-2", "VAL-01", "VAL-0"];
    assert_eq!(
        found(&w, &w.owner, &asked),
        [("VAL-1".to_owned(), "Write the brief".to_owned()), ("VAL-2".to_owned(), "Salary review".to_owned())]
    );

    // Priya is shut out of the folder: VAL-2 comes back as if it did not exist.
    assert_eq!(found(&w, &priya, &["VAL-1", "VAL-2"]), [("VAL-1".to_owned(), "Write the brief".to_owned())]);

    // No issue access: nothing at all, as the issue's own page shows nothing.
    let none = json!({ "chat": "edit", "issues": "none", "docs": "edit", "boards": "edit", "agents": "none" });
    w.ok(&w.owner, "members:setAccess", json!({ "memberId": priya_id, "perms": none }));
    assert_eq!(w.ok(&priya, "issues:get", json!({ "issueId": open["id"] })), Value::Null);
    assert!(found(&w, &priya, &["VAL-1"]).is_empty());

    // Someone outside the workspace learns nothing either.
    let stranger = super::world::person("stella");
    w.ok(&stranger, "users:ensure", json!({}));
    assert!(found(&w, &stranger, &["VAL-1"]).is_empty());
}

#[test]
fn a_key_the_project_used_to_have_still_finds_its_issue() {
    let (w, vale, _, _) = vale("issue-keys-renamed");
    w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Write the brief" }));
    w.ok(&w.owner, "projects:update", json!({ "projectId": vale, "key": "VLE" }));
    let rows = w.ok(&w.owner, "issues:keys", json!({ "workspaceId": w.ws, "keys": ["VAL-1", "VLE-1"] }));
    let pairs: Vec<(String, String)> =
        rows.as_array().unwrap().iter().map(|r| (text(&r["key"]), text(&r["current"]))).collect();
    assert_eq!(pairs, [("VAL-1".to_owned(), "VLE-1".to_owned()), ("VLE-1".to_owned(), "VLE-1".to_owned())]);
}

#[test]
fn keys_are_capped_per_call() {
    let (w, vale, _, _) = vale("issue-keys-cap");
    w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Write the brief" }));
    let mut keys: Vec<String> = (100..150).map(|n| format!("VAL-{n}")).collect();
    keys.push("VAL-1".into());
    assert_eq!(w.ok(&w.owner, "issues:keys", json!({ "workspaceId": w.ws, "keys": keys })), json!([]));
    assert_eq!(found(&w, &w.owner, &["VAL-1"]).len(), 1);
}

// TS: hub/convex/issues.test.ts, "an issue's activity names only the mentioned members of its workspace whom the
// reader may see"
#[test]
fn an_issues_activity_names_only_mentioned_members_of_its_workspace_the_reader_may_see() {
    let (w, vale, _, _) = vale("activity-names");
    let ops = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Ops" }));
    // Gita is a guest of Vale, Olu a guest of Ops: neither sees the other in their directory.
    let guest = |letters: &str, project: &Value| {
        let who = super::world::person(letters);
        w.ok(&who, "users:ensure", json!({}));
        let code = w.ok(
            &w.owner,
            "rooms:createCode",
            json!({ "workspaceId": w.ws, "projectId": project, "perms": Perms::ALL_EDIT }),
        );
        w.ok(&who, "rooms:enter", json!({ "code": code["display"] }));
        who
    };
    let gita = guest("gita", &json!(vale));
    guest("olu", &ops);
    // Sam is a member of another workspace only.
    let sam = super::world::person("sam");
    w.ok(&sam, "users:ensure", json!({}));
    let elsewhere = w.ok(&sam, "workspaces:create", json!({ "name": "Elsewhere" }));
    let sam_id = w.ok(&sam, "workspaces:get", json!({ "workspaceId": elsewhere }))["me"]["_id"].clone();
    let members = w.ok(&w.owner, "members:list", json!({ "workspaceId": w.ws }));
    let id = |name: &str| {
        let m = members.as_array().unwrap().iter().find(|m| m["member"]["name"] == name).unwrap();
        m["member"]["_id"].as_str().unwrap().to_owned()
    };
    let (rohan, olu) = (id("Rohan"), id("Olu"));

    let i = w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Launch" }));
    let body = format!("<@{rohan}> <@{olu}> <@{}>", sam_id.as_str().unwrap());
    w.ok(&gita, "issues:comment", json!({ "issueId": i["id"], "body": body }));
    let names = |who: &Identity| {
        let page = w.ok(
            who,
            "issues:activity",
            json!({ "issueId": i["id"], "paginationOpts": { "numItems": 10, "cursor": null } }),
        );
        page["page"][0]["names"].clone()
    };
    assert_eq!(names(&gita), json!({ rohan.clone(): "Rohan" }));
    assert_eq!(names(&w.owner), json!({ rohan: "Rohan", olu: "Olu" }));
}

// TS: hub/convex/issues.test.ts, "a guest's comment names and tells only the members their directory shows"
#[test]
fn a_guests_comment_names_and_tells_only_the_members_their_directory_shows() {
    let (w, vale, priya, _) = vale("comment-directory");
    let ops = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Ops" }));
    let guest = |letters: &str, project: &Value| {
        let who = super::world::person(letters);
        w.ok(&who, "users:ensure", json!({}));
        let code = w.ok(
            &w.owner,
            "rooms:createCode",
            json!({ "workspaceId": w.ws, "projectId": project, "perms": Perms::ALL_EDIT }),
        );
        w.ok(&who, "rooms:enter", json!({ "code": code["display"] }));
        who
    };
    let gita = guest("gita", &json!(vale));
    guest("olu", &ops);
    // An agent on Rohan's device holds a workspace-wide grant: it sees Vale, and a guest of Vale does not see it.
    let key = w.put(Table::ApiKeys, json!({ "workspaceId": w.ws, "createdBy": w.me, "perms": Perms::ALL_EDIT }));
    let codex = w.add_agent("codex@rog");
    w.patch(Table::Members, &codex, json!({ "agent": { "keyId": key } }));
    w.put(Table::Grants, json!({ "workspaceId": w.ws, "memberId": codex, "perms": Perms::ALL_EDIT }));
    let members = w.ok(&w.owner, "members:list", json!({ "workspaceId": w.ws }));
    let olu = members.as_array().unwrap().iter().find(|m| m["member"]["name"] == "Olu").unwrap()["member"]["_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let told = |id: &str| w.app.store.read(|r| r.count(Table::Notifications, &[("recipientId", json!(id))])).unwrap();

    let i = w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Launch" }));
    let body = format!("<@{}> <@{olu}> <@{codex}> ready?", w.me);
    w.ok(&gita, "issues:comment", json!({ "issueId": i["id"], "body": body }));
    let previews: Vec<Value> = inbox(&w, &w.owner).iter().map(|n| n["preview"].clone()).collect();
    assert_eq!(previews, [json!("@Rohan @someone @someone ready?")]);
    assert_eq!(told(&olu), 0);
    assert_eq!(told(&codex), 0);
    // A member's comment naming the same agent tells it, by name.
    w.ok(&priya, "issues:comment", json!({ "issueId": i["id"], "body": format!("<@{codex}> ready?") }));
    assert_eq!(told(&codex), 1);
    let codexs = w.app.store.read(|r| r.first(Table::Notifications, &[("recipientId", json!(codex))])).unwrap();
    assert_eq!(codexs.map(|n| n["preview"].clone()), Some(json!("@codex@rog ready?")));
}

#[test]
fn an_archived_project_refuses_new_issues_sub_issues_and_moves() {
    let (w, project, _, _) = vale("archived-issues");
    let other = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Launch" }));
    let issue = json!({ "projectId": project, "title": "Book a venue" });
    let parent = w.ok(&w.owner, "issues:create", issue.clone());
    let incoming = w.ok(&w.owner, "issues:create", json!({ "projectId": other, "title": "Find a venue" }));
    w.ok(&w.owner, "projects:update", json!({ "projectId": project, "status": "archived" }));
    assert_eq!(
        w.refused(&w.owner, "issueBulk:move", json!({ "projectId": project, "issueIds": [incoming["id"]] })),
        "Vale is archived. Restore it to move issues into it."
    );
    let child = json!({ "projectId": project, "title": "Check dates", "parentId": parent["id"] });
    for args in [issue.clone(), child] {
        assert!(matches!(
            w.call(&w.owner, "issues:create", args),
            Err(krnl_core::AppError::App { code: "bad_request", message })
                if message == "Vale is archived. Restore it to create issues in it."
        ));
    }
    w.ok(&w.owner, "projects:update", json!({ "projectId": project, "status": "active" }));
    assert_eq!(w.ok(&w.owner, "issues:create", issue)["key"], "VAL-2");
}

#[test]
fn open_counts_say_what_each_project_s_own_page_says() {
    let (w, vale, _, _) = vale("open-counts");
    let project = |name: &str| w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": name }));
    let (ops, quiet, old) = (project("Ops"), project("Quiet"), project("Old"));
    let issue = |project: &Value, status: &str| {
        let made = w.ok(&w.owner, "issues:create", json!({ "projectId": project, "title": "Tidy up" }));
        w.patch(Table::Issues, made["id"].as_str().unwrap(), json!({ "status": status }));
        made["id"].clone()
    };
    let vale = json!(vale);
    for status in ["triage", "backlog", "todo", "in_progress", "in_review", "done", "canceled"] {
        issue(&vale, status);
    }
    issue(&quiet, "done");
    issue(&old, "todo");
    w.ok(&w.owner, "projects:update", json!({ "projectId": old, "status": "archived" }));
    let hidden = issue(&ops, "todo");
    issue(&ops, "todo");
    let counts = |who: &Identity| w.ok(who, "issues:openCounts", json!({ "workspaceId": w.ws }));

    let own_page = w.ok(&w.owner, "issues:list", json!({ "projectId": vale }));
    let open = own_page["rows"].as_array().unwrap().iter().filter(|r| {
        let status = r["issue"]["status"].as_str().unwrap();
        status != "done" && status != "canceled"
    });
    assert_eq!(open.count(), 4);
    assert_eq!(
        counts(&w.owner),
        json!([{ "projectId": vale, "open": 4 }, { "projectId": ops, "open": 2 }]),
        "a project with nothing open, and an archived one, are left out"
    );

    // A guest hears of the project they were let in to, without what a closed folder holds.
    let folder = w.put(
        Table::Folders,
        json!({ "workspaceId": w.ws, "projectId": ops, "name": "Pay", "order": 1, "restrictedTo": [w.me] }),
    );
    w.patch(Table::Issues, hidden.as_str().unwrap(), json!({ "folderId": folder }));
    let gita = super::world::person("gita");
    w.ok(&gita, "users:ensure", json!({}));
    let code = json!({ "workspaceId": w.ws, "projectId": ops, "perms": Perms::ALL_EDIT });
    let code = w.ok(&w.owner, "rooms:createCode", code);
    w.ok(&gita, "rooms:enter", json!({ "code": code["display"] }));
    assert_eq!(counts(&gita), json!([{ "projectId": ops, "open": 1 }]));
}

#[test]
fn open_counts_stop_at_a_hundred() {
    let (w, vale, _, _) = vale("open-counts-many");
    for n in 0..120 {
        let status = if n % 2 == 0 { "backlog" } else { "todo" };
        w.put(
            Table::Issues,
            json!({ "workspaceId": w.ws, "projectId": vale, "number": n, "title": "One of many", "status": status,
                    "priority": 0, "labels": [], "rank": n, "creatorId": w.me }),
        );
    }
    let counts = w.ok(&w.owner, "issues:openCounts", json!({ "workspaceId": w.ws }));
    assert_eq!(counts, json!([{ "projectId": vale, "open": 100 }]));
}
