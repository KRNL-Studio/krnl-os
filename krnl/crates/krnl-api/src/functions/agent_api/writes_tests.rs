//! The agent API's done, post, issue_update and issue_comment (writes.rs): the cases of
//! agentApi.test.ts that use them, and what each refuses. A run's own token is in runner_tests.rs,
//! with the runs it is about.

use krnl_core::Table;
use serde_json::{json, Value};

use super::tests::{message, World};

const AS: &str = "claude-code@macbook";

fn refused(w: &World, key: &str, action: &str, args: Value) -> (String, String) {
    match w.call(key, AS, action, args) {
        Err(krnl_core::AppError::App { code, message }) => (code.to_owned(), message),
        other => panic!("{action}: not refused: {other:?}"),
    }
}

// TS: agentApi.test.ts:74
#[test]
fn claude_code_joins_hears_a_mention_claims_an_issue_and_reports_back() {
    let w = World::new("reports-back");
    let s = w.studio("KRNL");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, AS, "checkin", json!({ "doing": "starting" }));
    let vale_chat = w.channel(&s, Some(&vale));
    let agent = w.member(&s, AS);
    let issue = w.issue(&s, json!({ "projectId": vale, "title": "Fix the login bug" }));
    let key_text = issue["key"].as_str().unwrap();
    w.send(&s, &vale_chat, &format!("<@{agent}> please take {key_text}"), &[&agent]);

    // It sees the mention in its inbox, and the chat without naming the project.
    let hello = w.ok(&key, AS, "checkin", json!({}));
    let first = &hello["waiting"][0];
    assert_eq!(first["kind"], "mention");
    assert!(first["message"]["text"].as_str().unwrap().contains("please take VAL-1"));
    let seen = w.ok(&key, AS, "messages", json!({}));
    let texts: Vec<&str> = seen.as_array().unwrap().iter().map(|m| m["text"].as_str().unwrap()).collect();
    assert!(texts.contains(&format!("@{AS} please take VAL-1").as_str()), "{texts:?}");

    // Claim, report, finish.
    let claimed = w.ok(&key, AS, "issue_update", json!({ "id": key_text, "claim": true, "comment": "on it" }));
    assert_eq!((&claimed["assignee"], &claimed["status"]), (&json!(AS), &json!("in_progress")));
    let reply = w.ok(
        &key,
        AS,
        "post",
        json!({ "text": "Fixed. @Rohan have a look", "reply_to": first["message"]["id"], "kind": "result", "issue": key_text }),
    );
    assert_eq!(reply["thread"], first["message"]["id"]);
    w.ok(&key, AS, "issue_update", json!({ "id": key_text, "status": "in_review" }));
    w.ok(&key, AS, "done", json!({ "id": first["id"] }));
    assert_eq!(w.ok(&key, AS, "checkin", json!({}))["waiting"], json!([]));

    let inbox = w.ui("inbox:list", json!({ "workspaceId": s.ws }));
    let told = inbox
        .as_array()
        .unwrap()
        .iter()
        .any(|i| i["n"]["kind"] == "mention" && i["n"]["preview"].as_str().is_some_and(|p| p.contains("Fixed")));
    assert!(told, "{inbox}");
}

// TS: agentApi.test.ts:134, with the agent posting as there.
#[test]
fn an_agents_post_links_the_names_it_mentions_whatever_their_case() {
    let w = World::new("agent-mentions");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let mentioned = w.ok(&key, "claude@test", "post", json!({ "text": "@CoDeX@test please reply, @codex@test" }));
    let unrelated = w.ok(&key, "claude@test", "post", json!({ "text": "Just a note" }));
    let rows = w.ok(&key, "codex@test", "messages", json!({}));
    let find = |id: &Value| rows.as_array().unwrap().iter().find(|m| &m["id"] == id).unwrap().clone();
    let m = find(&mentioned["id"]);
    assert_eq!(m["mentions"], json!(["codex@test"]));
    assert_eq!(m["text"], json!("@codex@test please reply, @codex@test"));
    assert!(find(&unrelated["id"]).get("mentions").is_none());
    let feed = w.ui("agentLive:feed", json!({ "token": w.raw_key("Test device"), "agent": "codex@test", "since": 1 }));
    let fed = feed.as_array().unwrap().iter().find(|x| x["id"] == mentioned["id"]).unwrap();
    assert_eq!(fed["mentions"], json!(["codex@test"]));
}

// TS: agentApi.test.ts:388, its post half (board_create and doc_write are not ported).
#[test]
fn posting_in_a_project_that_does_not_exist_is_refused_not_a_new_project() {
    let w = World::new("post-typo");
    let s = w.studio("Atlas");
    w.project(&s, "Launch");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let count = || w.app.store.read(|r| r.count(Table::Projects, &[])).unwrap();
    let before = count();
    let e = w.call(&key, "codex@test", "post", json!({ "text": "Hello", "project": "Lanch" })).unwrap_err();
    assert!(message(e).starts_with("No project \"Lanch\". Did you mean \"Launch\""));
    assert_eq!(count(), before);
}

#[test]
fn post_names_its_channel_its_thread_and_who_it_is_to() {
    let w = World::new("post-where");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, AS, "checkin", json!({}));
    let general = w.channel(&s, None);
    let vale_chat = w.channel(&s, Some(&vale));
    let at = |id: &Value| w.app.store.read(|r| r.get(Table::Messages, id.as_str().unwrap())).unwrap().unwrap();

    // No project: the workspace's #general. A project: its #general.
    let here = w.ok(&key, AS, "post", json!({ "text": "Morning" }));
    assert_eq!(at(&here["id"])["channelId"], json!(general));
    assert_eq!(here["thread"], here["id"]);
    let there = w.ok(&key, AS, "post", json!({ "text": "Hi Vale", "project": "Vale", "channel": "#general" }));
    assert_eq!(at(&there["id"])["channelId"], json!(vale_chat));
    let (code, text) = refused(&w, &key, "post", json!({ "text": "x", "project": "Vale", "channel": "random" }));
    assert_eq!((code.as_str(), text.as_str()), ("not_found", "No channel #random here"));

    // A reply goes in the thread of its message's root.
    let reply = w.ok(&key, AS, "post", json!({ "text": "Reply", "reply_to": there["id"] }));
    let deeper = w.ok(&key, AS, "post", json!({ "text": "Deeper", "reply_to": reply["id"] }));
    assert_eq!((&reply["thread"], &deeper["thread"]), (&there["id"], &there["id"]));
    assert_eq!(at(&deeper["id"])["parentId"], there["id"]);
    let (code, text) = refused(&w, &key, "post", json!({ "text": "x", "reply_to": "nope" }));
    assert_eq!((code.as_str(), text.as_str()), ("not_found", "No message to reply to"));

    // `to` puts a mention in front, once; a question needs a reply.
    let to = w.ok(&key, AS, "post", json!({ "text": "Look", "to": "Rohan", "kind": "question" }));
    let row = at(&to["id"]);
    assert_eq!(row["body"], json!(format!("<@{}> Look", s.owner)));
    assert_eq!((&row["kind"], &row["needsReply"]), (&json!("question"), &json!(true)));
    let twice = w.ok(&key, AS, "post", json!({ "text": "@Rohan look", "to": "Rohan" }));
    assert_eq!(at(&twice["id"])["body"], json!(format!("<@{}> look", s.owner)));
    let odd = w.ok(&key, AS, "post", json!({ "text": "Plain", "kind": "shout" }));
    assert_eq!(at(&odd["id"])["kind"], "note");
    let (code, _) = refused(&w, &key, "post", json!({}));
    assert_eq!(code, "bad_request");
}

// TS: hub/convex/folders.security.test.ts:134
#[test]
fn an_agent_can_post_about_an_issue_only_in_its_project() {
    let w = World::new("post-issue-project");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let ops = w.project(&s, "Ops");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, AS, "checkin", json!({}));
    let issue = w.issue(&s, json!({ "projectId": vale, "title": "Unannounced work" }));
    let other_thread = w.send(&s, &w.channel(&s, Some(&ops)), "Status?", &[]);
    let own_thread = w.send(&s, &w.channel(&s, Some(&vale)), "Status?", &[]);

    for args in [
        json!({ "issue": issue["key"], "text": "Ready", "reply_to": other_thread }),
        json!({ "issue": issue["key"], "text": "Ready", "project": "Ops", "channel": "general" }),
        json!({ "issue": issue["key"], "text": "Ready", "project": "Ops" }),
    ] {
        assert_eq!(
            refused(&w, &key, "post", args),
            ("bad_request".into(), "Post about the issue in a channel in its project, or comment on the issue.".into())
        );
    }
    let reply = w.ok(&key, AS, "post", json!({ "issue": issue["key"], "text": "Ready", "reply_to": own_thread }));
    assert_eq!(reply["thread"], json!(own_thread));
    w.ok(&key, AS, "post", json!({ "issue": issue["key"], "text": "Ready", "project": "Vale", "channel": "general" }));
}

#[test]
fn a_post_about_an_issue_goes_nowhere_wider_than_its_folder_and_a_result_ends_the_claim() {
    let w = World::new("post-issue");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, AS, "checkin", json!({}));
    let open = w.issue(&s, json!({ "projectId": vale, "title": "Open work" }));
    let posted = w.ok(&key, AS, "post", json!({ "text": "Looking", "issue": open["key"] }));
    let row = w.app.store.read(|r| r.get(Table::Messages, posted["id"].as_str().unwrap())).unwrap().unwrap();
    assert_eq!((&row["channelId"], &row["issueId"]), (&json!(w.channel(&s, Some(&vale))), &open["id"]));

    // A folder of its own with no channel: posting about it would reach people the folder keeps out.
    let folder = w.ui("folders:create", json!({ "projectId": vale, "name": "Admin" })).as_str().unwrap().to_owned();
    let agent = w.member(&s, AS);
    w.ui("folders:setAccess", json!({ "folderId": folder, "members": [agent] }));
    let shut = w.issue(&s, json!({ "projectId": vale, "folderId": folder, "title": "Salaries" }));
    let (code, text) = refused(&w, &key, "post", json!({ "text": "x", "issue": shut["key"] }));
    assert_eq!(code, "bad_request");
    assert!(text.starts_with("That issue is in a folder with no channel of its own."), "{text}");
    let admin = w
        .ui("channels:create", json!({ "workspaceId": s.ws, "projectId": vale, "folderId": folder, "name": "admin" }))
        .as_str()
        .unwrap()
        .to_owned();
    let inside = w.ok(&key, AS, "post", json!({ "text": "Here", "issue": shut["key"] }));
    let row = w.app.store.read(|r| r.get(Table::Messages, inside["id"].as_str().unwrap())).unwrap().unwrap();
    assert_eq!(row["channelId"], json!(admin));

    // A result is the end of the work, so its claim goes.
    w.ok(&key, AS, "issue_update", json!({ "id": open["key"], "claim": true }));
    let claim = |id: &Value| {
        let row = w.app.store.read(|r| r.get(Table::Issues, id.as_str().unwrap())).unwrap().unwrap();
        row.get("claim").cloned().unwrap_or(Value::Null)
    };
    assert_eq!(claim(&open["id"])["memberId"], json!(agent));
    w.ok(&key, AS, "post", json!({ "text": "Still going", "issue": open["key"], "kind": "status" }));
    assert!(!claim(&open["id"]).is_null());
    w.ok(&key, AS, "post", json!({ "text": "Done", "issue": open["key"], "kind": "result" }));
    assert!(claim(&open["id"]).is_null());
}

#[test]
fn claiming_returns_a_branch_the_rules_and_what_merging_will_not_do() {
    let w = World::new("claim");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, AS, "checkin", json!({}));
    w.ui(
        "workingRules:save",
        json!({ "workspaceId": s.ws, "projectId": vale, "text": "Check retries.", "expectedRevision": 0 }),
    );
    w.ui("workingRules:saveReview", json!({ "workspaceId": s.ws, "projectId": vale, "maxRounds": 3, "blocking": ["data loss"], "expectedRevision": 1 }));
    let issue = w.issue(&s, json!({ "projectId": vale, "title": "Fix the login bug" }));
    let claimed = w.ok(&key, AS, "issue_update", json!({ "id": issue["key"], "claim": true }));
    assert_eq!(claimed["suggested_branch"], "val-1-fix-login-bug");
    assert_eq!(
        claimed["reminder"],
        "Put VAL-1 at the start of the PR title, so the PR links to the issue. No GitHub repository is connected to Vale, so merging a PR won't move its issues. Once the PR merges, set the status yourself: In review if the issue's description has a Done when list, otherwise Done. If the PR is only part of it, write \"Part of VAL-1\" in the title and leave the status."
    );
    assert_eq!(
        claimed["rules"],
        json!({ "project": { "text": "Check retries.", "revision": 2.0, "review": { "max_rounds": 3.0, "blocking": ["data loss"] } } })
    );
    let agent = w.member(&s, AS);
    let row = w.app.store.read(|r| r.get(Table::Issues, issue["id"].as_str().unwrap())).unwrap().unwrap();
    assert_eq!((&row["assigneeId"], &row["status"]), (&json!(agent), &json!("in_progress")));
    assert_eq!(row["claim"]["memberId"], json!(agent));
    assert!(row["claim"].get("runId").is_none() && row["claim"].get("sessionId").is_none());
    let status = w.first(Table::AgentStatus, &[("memberId", json!(agent))]).unwrap();
    assert_eq!(status["doing"], "working on VAL-1");
    // Without claim there is nothing about branches.
    let plain = w.ok(&key, AS, "issue_update", json!({ "id": issue["key"], "priority": 2 }));
    assert!(plain.get("suggested_branch").is_none() && plain.get("rules").is_none());
    assert_eq!(plain["priority"], 2);
}

#[test]
fn a_claim_never_takes_finished_work_or_a_persons_issue_unasked() {
    let w = World::new("claim-refusals");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, AS, "checkin", json!({}));
    let done = w.issue(&s, json!({ "projectId": vale, "title": "Shipped", "status": "done" }));
    let (code, text) = refused(&w, &key, "issue_update", json!({ "id": done["key"], "claim": true }));
    assert_eq!(code, "conflict");
    assert_eq!(text, "This issue is done. Pass reopen: true to claim it and move it back to In progress.");
    let back = w.ok(&key, AS, "issue_update", json!({ "id": done["key"], "claim": true, "reopen": true }));
    assert_eq!(back["status"], "in_progress");

    let mine = w.issue(&s, json!({ "projectId": vale, "title": "Rohan's", "assigneeId": s.owner }));
    let (code, text) = refused(&w, &key, "issue_update", json!({ "id": mine["key"], "claim": true }));
    assert_eq!(code, "conflict");
    assert_eq!(text, "This issue is assigned to Rohan. Ask them first, or pass take_over: true to take it from them.");
    let taken = w.ok(&key, AS, "issue_update", json!({ "id": mine["key"], "claim": true, "take_over": true }));
    assert_eq!(taken["assignee"], AS);

    // Another agent's claim from before claims were recorded holds while it is heard from with no session.
    w.ok(&key, "codex@macbook", "checkin", json!({}));
    let codex = w.member(&s, "codex@macbook");
    let old =
        w.issue(&s, json!({ "projectId": vale, "title": "Old claim", "assigneeId": codex, "status": "in_progress" }));
    let status = w.id_of(Table::AgentStatus, &[("memberId", json!(codex))]);
    w.patch(Table::AgentStatus, &status, json!({ "aloneAt": crate::functions::now_ms() }));
    let (code, text) = refused(&w, &key, "issue_update", json!({ "id": old["key"], "claim": true }));
    assert_eq!((code.as_str(), text.as_str()), ("conflict", "codex@macbook already holds this issue"));
}

#[test]
fn issue_update_checks_everything_before_it_writes_anything() {
    let w = World::new("issue-update");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, AS, "checkin", json!({}));
    let issue = w.issue(&s, json!({ "projectId": vale, "title": "Plan", "description": "First" }));
    let at = || w.app.store.read(|r| r.get(Table::Issues, issue["id"].as_str().unwrap())).unwrap().unwrap();

    let (code, text) = refused(&w, &key, "issue_update", json!({ "id": issue["key"], "description": "Mine" }));
    assert_eq!(code, "bad_request");
    assert_eq!(
        text,
        "Sending a description needs description_revision. VAL-1 is at revision 0. Read the issue first (issue), put your change into the description you read, then send it with description_revision 0."
    );
    let (_, text) = refused(
        &w,
        &key,
        "issue_update",
        json!({ "id": issue["key"], "description": "Mine", "description_revision": 3 }),
    );
    assert!(text.starts_with("description_revision 3 is out of date: the description of VAL-1 is now at revision 0."));
    let (_, text) =
        refused(&w, &key, "issue_update", json!({ "id": issue["key"], "status": "blocked", "title": "Changed" }));
    assert!(text.starts_with("status must be one of triage, backlog,"), "{text}");
    let (_, text) = refused(&w, &key, "issue_update", json!({ "id": issue["key"], "priority": 9 }));
    assert!(text.starts_with("priority must be a whole number from 0 to 4"), "{text}");
    let (_, text) = refused(&w, &key, "issue_update", json!({ "id": issue["key"], "labels": "bug" }));
    assert_eq!(text, "labels must be a list of text");
    let (_, text) = refused(&w, &key, "issue_update", json!({ "id": issue["key"], "after": null }));
    assert_eq!(text, "after must name one; leave it out to name none");
    let (_, text) = refused(&w, &key, "issue_update", json!({ "id": issue["key"], "claim": "yes" }));
    assert_eq!(text, "claim must be true or false; got \"yes\"");
    // A refused call changes nothing, even what it would have changed first.
    let (_, text) =
        refused(&w, &key, "issue_update", json!({ "id": issue["key"], "title": "New", "assignee": "nobody" }));
    assert_eq!(text, "Nobody called \"nobody\" here. The members tool lists who is.");
    assert_eq!(at()["title"], "Plan");

    let changed = w.ok(
        &key,
        AS,
        "issue_update",
        json!({ "id": issue["key"], "description": "Mine", "description_revision": 0, "status": "doing",
                "labels": ["bug"], "due": "2026-12-01", "assignee": "self", "comment": "@Rohan see this" }),
    );
    assert_eq!((&changed["description"], &changed["status"]), (&json!("Mine"), &json!("in_progress")));
    assert_eq!(
        (&changed["labels"], &changed["due"], &changed["assignee"]),
        (&json!(["bug"]), &json!("2026-12-01"), &json!(AS))
    );
    let cleared = w.ok(&key, AS, "issue_update", json!({ "key": issue["key"], "assignee": null, "due": null }));
    assert!(cleared.get("assignee").is_none() && cleared.get("due").is_none(), "{cleared}");
    let comment =
        w.first(Table::IssueActivity, &[("issueId", issue["id"].clone()), ("kind", json!("comment"))]).unwrap();
    assert_eq!(comment["body"], json!(format!("<@{}> see this", s.owner)));
}

#[test]
fn issue_update_places_an_issue_beside_another_in_its_column() {
    let w = World::new("issue-place");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, AS, "checkin", json!({}));
    let a = w.issue(&s, json!({ "projectId": vale, "title": "A" }));
    let b = w.issue(&s, json!({ "projectId": vale, "title": "B" }));
    let c = w.issue(&s, json!({ "projectId": vale, "title": "C" }));
    let done = w.issue(&s, json!({ "projectId": vale, "title": "D", "status": "done" }));
    let rank = |i: &Value| {
        w.app.store.read(|r| r.get(Table::Issues, i["id"].as_str().unwrap())).unwrap().unwrap()["rank"]
            .as_f64()
            .unwrap()
    };
    let (_, text) = refused(&w, &key, "issue_update", json!({ "id": c["key"], "after": a["key"], "before": b["key"] }));
    assert_eq!(text, "Give after or before, not both");
    let (_, text) = refused(&w, &key, "issue_update", json!({ "id": c["key"], "after": done["key"] }));
    assert_eq!(text, "VAL-4 is in another column. Place an issue beside one with the same status.");
    w.ok(&key, AS, "issue_update", json!({ "id": c["key"], "after": a["key"] }));
    assert!(rank(&a) < rank(&c) && rank(&c) < rank(&b), "{} {} {}", rank(&a), rank(&c), rank(&b));
    w.ok(&key, AS, "issue_update", json!({ "id": a["key"], "before": b["key"] }));
    assert!(rank(&c) < rank(&a) && rank(&a) < rank(&b));
    // With a status change it is placed in the column it moves to.
    w.ok(&key, AS, "issue_update", json!({ "id": b["key"], "status": "done", "after": done["key"] }));
    assert!(rank(&done) < rank(&b));
}

#[test]
fn issue_comment_links_names_and_refuses_an_empty_comment_or_an_unseen_issue() {
    let w = World::new("issue-comment");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, AS, "checkin", json!({}));
    let issue = w.issue(&s, json!({ "projectId": vale, "title": "Plan" }));
    assert_eq!(
        w.ok(&key, AS, "issue_comment", json!({ "id": issue["key"], "text": "@rohan over to you" })),
        json!({ "ok": true })
    );
    let comment =
        w.first(Table::IssueActivity, &[("issueId", issue["id"].clone()), ("kind", json!("comment"))]).unwrap();
    assert_eq!(comment["body"], json!(format!("<@{}> over to you", s.owner)));
    let told = w.first(Table::Notifications, &[("recipientId", json!(s.owner)), ("kind", json!("mention"))]);
    assert!(told.is_some());
    let (code, text) = refused(&w, &key, "issue_comment", json!({ "id": issue["key"], "text": "   " }));
    assert_eq!((code.as_str(), text.as_str()), ("bad_request", "Write something first"));
    let (_, text) = refused(&w, &key, "issue_comment", json!({ "id": issue["key"] }));
    assert_eq!(text, "text is required");
    let (_, text) = refused(&w, &key, "issue_comment", json!({ "text": "hi" }));
    assert_eq!(text, "Pass the issue key or id, e.g. {id: \"RES-104\"}");
    let folder = w.ui("folders:create", json!({ "projectId": vale, "name": "Admin" })).as_str().unwrap().to_owned();
    w.ui("folders:setAccess", json!({ "folderId": folder, "members": [s.owner] }));
    let shut = w.issue(&s, json!({ "projectId": vale, "folderId": folder, "title": "Salaries" }));
    let (code, text) = refused(&w, &key, "issue_comment", json!({ "id": shut["key"], "text": "hi" }));
    assert_eq!((code.as_str(), text.as_str()), ("not_found", "No issue \"VAL-2\". Use a key like VAL-12."));
}

#[test]
fn done_marks_the_agents_own_inbox_items_one_or_many_and_puts_them_back() {
    let w = World::new("done");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, AS, "checkin", json!({}));
    let agent = w.member(&s, AS);
    let general = w.channel(&s, None);
    for n in 0..3 {
        w.send(&s, &general, &format!("<@{agent}> number {n}"), &[&agent]);
    }
    let waiting = |w: &World| w.ok(&key, AS, "checkin", json!({}))["waiting"].as_array().unwrap().clone();
    let items = waiting(&w);
    assert_eq!(items.len(), 3);
    let one = items[0]["id"].clone();
    w.ok(&key, AS, "done", json!({ "id": one }));
    let row = w.app.store.read(|r| r.get(Table::Notifications, one.as_str().unwrap())).unwrap().unwrap();
    assert!(row["doneAt"].is_number() && row["readAt"].is_number());
    assert_eq!(waiting(&w).len(), 2);
    w.ok(&key, AS, "done", json!({ "id": one, "done": false }));
    assert_eq!(waiting(&w).len(), 3);

    let ids: Vec<Value> = items.iter().map(|i| i["id"].clone()).collect();
    assert_eq!(w.ok(&key, AS, "done", json!({ "ids": ids })), json!({ "ok": true, "done": 3 }));
    assert_eq!(waiting(&w).len(), 0);
    assert_eq!(w.ok(&key, AS, "done", json!({ "ids": ids, "done": false })), json!({ "ok": true, "reopened": 3 }));

    // Someone else's item is no such item.
    w.ok(&key, AS, "post", json!({ "text": "@Rohan have a look" }));
    let theirs = w.first(Table::Notifications, &[("recipientId", json!(s.owner))]).unwrap();
    let (code, text) = refused(&w, &key, "done", json!({ "id": theirs["_id"] }));
    assert_eq!((code.as_str(), text.as_str()), ("not_found", "No such inbox item"));
    let still = w.app.store.read(|r| r.get(Table::Notifications, theirs["_id"].as_str().unwrap())).unwrap().unwrap();
    assert!(still.get("doneAt").is_none());
    let (code, text) = refused(&w, &key, "done", json!({ "id": "nope" }));
    assert_eq!((code.as_str(), text.as_str()), ("not_found", "No such inbox item"));
    let (_, text) = refused(&w, &key, "done", json!({ "id": one, "ids": [one] }));
    assert_eq!(text, "Give id or ids, not both");
    let (_, text) = refused(&w, &key, "done", json!({ "ids": "all" }));
    assert_eq!(text, "ids must be a list of inbox item IDs");
    let (_, text) = refused(&w, &key, "done", json!({ "ids": [5] }));
    assert_eq!(text, "No such inbox item: 5");
    let (_, text) = refused(&w, &key, "done", json!({ "id": one, "done": null }));
    assert_eq!(text, "done must be true or false; got null");
}

// Phase 3A: a connector's alert carries a dedupe_key, so a retry never posts twice (packages/connectors
// runtime/sinks.ts `emitAlert`, whose `checkPostAck` reads `{ id, deduped }`). A key is the caller's own, in
// one channel: (workspace, caller's member, channel, key).
#[test]
fn a_dedupe_key_posts_once_per_caller_and_channel() {
    let w = World::new("post-dedupe");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "MacBook");
    let alert =
        json!({ "text": "🔴 **Over the cap**", "kind": "status", "to": "Rohan", "dedupe_key": "cap:aws:2026-11" });
    let messages = |ws: &str| w.app.store.read(|r| r.count(Table::Messages, &[("workspaceId", json!(ws))])).unwrap();
    let told = |who: &str| {
        w.app
            .store
            .read(|r| r.count(Table::Notifications, &[("recipientId", json!(who)), ("kind", json!("mention"))]))
            .unwrap()
    };
    let (before, told_before) = (messages(&s.ws), told(&s.owner));

    let first = w.ok(&key, AS, "post", alert.clone());
    assert_eq!(first["deduped"], json!(false));
    let id = first["id"].as_str().unwrap().to_owned();
    let again = w.ok(&key, AS, "post", alert.clone());
    assert_eq!(again, json!({ "id": id, "deduped": true }));
    assert_eq!((messages(&s.ws), told(&s.owner)), (before + 1, told_before + 1));
    let keys = w.app.store.read(|r| r.count(Table::AlertKeys, &[("workspaceId", json!(s.ws))])).unwrap();
    assert_eq!(keys, 1);
    let stored = w.first(Table::AlertKeys, &[("workspaceId", json!(s.ws))]).unwrap();
    assert_eq!(
        (&stored["memberId"], &stored["channelId"], &stored["key"], &stored["messageId"]),
        (&json!(w.member(&s, AS)), &json!(w.channel(&s, None)), &json!("cap:aws:2026-11"), &json!(id))
    );

    // Reversed from the first cut (one key per workspace): another caller with the same key posts its own
    // alert, so nobody can reserve a key first and silence a connector's.
    let other =
        w.ok(&key, "codex@macbook", "post", json!({ "text": "Different words", "dedupe_key": "cap:aws:2026-11" }));
    assert_eq!(other["deduped"], json!(false));
    assert_ne!(other["id"], json!(id));
    // The same caller in another channel is another alert too.
    let vale = w.project(&s, "Vale");
    let elsewhere = w.ok(&key, AS, "post", json!({ "text": "x", "project": "Vale", "dedupe_key": "cap:aws:2026-11" }));
    assert_eq!(elsewhere["deduped"], json!(false));
    let at = |id: &Value| w.app.store.read(|r| r.get(Table::Messages, id.as_str().unwrap())).unwrap().unwrap();
    assert_eq!(at(&elsewhere["id"])["channelId"], json!(w.channel(&s, Some(&vale))));
    // A reply's key is its channel's: replying under a key already used there is the same alert.
    let reply = w.ok(&key, AS, "post", json!({ "text": "Reply", "reply_to": id, "dedupe_key": "cap:aws:2026-11" }));
    assert_eq!(reply, json!({ "id": id, "deduped": true }));
    assert_eq!(messages(&s.ws), before + 3);

    // Without a key, every post is its own; the answer is as it was, without `deduped`.
    let plain = w.ok(&key, AS, "post", json!({ "text": "No key" }));
    assert!(plain.get("deduped").is_none(), "{plain}");

    // Another workspace has keys of its own.
    let t = w.studio("Other");
    let (_, theirs) = w.key(&t, "Laptop");
    let there = w.ok(&theirs, AS, "post", alert.clone());
    assert_eq!(there["deduped"], json!(false));
    assert_ne!(there["id"], json!(id));
    assert_eq!(w.ok(&theirs, AS, "post", alert)["id"], there["id"]);
    assert_eq!(messages(&t.ws), 1);
}

/// A replay is refused exactly as the post would be when the caller may no longer post there: the
/// acknowledgement never tells a caller about a channel it cannot write.
#[test]
fn a_dedupe_key_replay_is_refused_where_the_caller_may_no_longer_post() {
    let w = World::new("post-dedupe-access");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, AS, "checkin", json!({}));
    let agent = w.member(&s, AS);
    let folder = w.ui("folders:create", json!({ "projectId": vale, "name": "Admin" })).as_str().unwrap().to_owned();
    w.ui("folders:setAccess", json!({ "folderId": folder, "members": [agent] }));
    let admin = w
        .ui("channels:create", json!({ "workspaceId": s.ws, "projectId": vale, "folderId": folder, "name": "admin" }))
        .as_str()
        .unwrap()
        .to_owned();
    let alert = json!({ "text": "Payroll ran", "project": "Vale", "channel": "admin", "dedupe_key": "payroll:11" });
    let first = w.ok(&key, AS, "post", alert.clone());
    assert_eq!(first["deduped"], json!(false));
    assert_eq!(w.ok(&key, AS, "post", alert.clone())["deduped"], json!(true));

    // The folder is shut to the agent: the replay is refused as a fresh post there is.
    w.ui("folders:setAccess", json!({ "folderId": folder, "members": [s.owner] }));
    // The channel is resolved before the key is looked at: no such channel is not_found, key or not.
    let nowhere = json!({ "text": "x", "project": "Vale", "channel": "nowhere", "dedupe_key": "payroll:11" });
    assert_eq!(refused(&w, &key, "post", nowhere), ("not_found".into(), "No channel #nowhere here".into()));
    let fresh = json!({ "text": "Payroll ran", "project": "Vale", "channel": "admin" });
    let expected = refused(&w, &key, "post", fresh);
    assert_eq!(refused(&w, &key, "post", alert.clone()), expected);
    assert_eq!(
        refused(&w, &key, "post", json!({ "text": "x", "reply_to": first["id"], "dedupe_key": "payroll:11" })).0,
        "not_found"
    );

    // Open again, then archived: still refused as a post would be, never `deduped`.
    w.ui("folders:setAccess", json!({ "folderId": folder, "members": [agent] }));
    assert_eq!(w.ok(&key, AS, "post", alert.clone())["deduped"], json!(true));
    w.patch(Table::Channels, &admin, json!({ "archivedAt": 1 }));
    let (code, text) = refused(&w, &key, "post", alert);
    assert_eq!(
        (code.as_str(), text.as_str()),
        ("bad_request", "#admin is archived. An owner or admin can restore it.")
    );
}

/// Two posts with one key at the same moment make one message: the check and the key's row are one write.
#[test]
fn two_posts_with_one_key_at_once_make_one_message() {
    let w = World::new("post-dedupe-race");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, AS, "checkin", json!({}));
    let before = w.app.store.read(|r| r.count(Table::Messages, &[("workspaceId", json!(s.ws))])).unwrap();
    let alert = json!({ "text": "Spike", "dedupe_key": "spike:vercel:2026-11-24" });
    let answers: Vec<Value> = std::thread::scope(|t| {
        let racers: Vec<_> = (0..2).map(|_| t.spawn(|| w.ok(&key, AS, "post", alert.clone()))).collect();
        racers.into_iter().map(|r| r.join().unwrap()).collect()
    });
    let mut deduped: Vec<bool> = answers.iter().map(|a| a["deduped"].as_bool().unwrap()).collect();
    deduped.sort();
    assert_eq!(deduped, [false, true]);
    assert_eq!(answers[0]["id"], answers[1]["id"]);
    assert_eq!(w.app.store.read(|r| r.count(Table::Messages, &[("workspaceId", json!(s.ws))])).unwrap(), before + 1);
    assert_eq!(w.app.store.read(|r| r.count(Table::AlertKeys, &[("workspaceId", json!(s.ws))])).unwrap(), 1);
}

#[test]
fn a_dedupe_key_is_text_of_1_to_200() {
    let w = World::new("post-dedupe-bad");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "MacBook");
    let before = w.app.store.read(|r| r.count(Table::Messages, &[("workspaceId", json!(s.ws))])).unwrap();
    for bad in [json!(""), json!("   "), json!("k".repeat(201)), json!(7), json!(["k"])] {
        let (code, text) = refused(&w, &key, "post", json!({ "text": "x", "dedupe_key": bad }));
        assert_eq!((code.as_str(), text.as_str()), ("bad_request", "dedupe_key is text of 1 to 200 characters"));
    }
    assert_eq!(w.app.store.read(|r| r.count(Table::Messages, &[("workspaceId", json!(s.ws))])).unwrap(), before);
    let long = w.ok(&key, AS, "post", json!({ "text": "x", "dedupe_key": "k".repeat(200) }));
    assert_eq!(long["deduped"], json!(false));
}
