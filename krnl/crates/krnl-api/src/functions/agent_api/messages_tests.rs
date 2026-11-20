//! The agent API's message actions, with the TypeScript cases and their refusal order.

use krnl_core::{AppError, Table};
use krnl_store::Doc;
use serde_json::{json, Value};

use super::tests::{sha256, Studio, World};
use crate::access::{DECIDE_IN_A_RUN, IN_A_RUN};
use crate::functions::world::person;

const BOT: &str = "codex@mac";

fn row(w: &World, table: Table, id: &str) -> Option<Doc> {
    w.app.store.read(|r| r.get(table, id)).unwrap()
}

fn refused(w: &World, key: &str, action: &str, args: Value, code: &str, text: &str) {
    match w.call(key, BOT, action, args) {
        Err(AppError::App { code: got_code, message }) => assert_eq!((got_code, message.as_str()), (code, text)),
        other => panic!("{action}: expected refusal, got {other:?}"),
    }
}

fn post(w: &World, key: &str, text: &str) -> String {
    w.ok(key, BOT, "post", json!({ "text": text }))["id"].as_str().unwrap().to_owned()
}

fn join(w: &World, s: &Studio, name: &str) -> String {
    let who = person(&name.to_lowercase());
    w.ui_as(&who, "users:ensure", json!({})).unwrap();
    let invite = w.ui("rooms:createCode", json!({ "workspaceId": s.ws }));
    w.ui_as(&who, "rooms:enter", json!({ "code": invite["display"] })).unwrap();
    w.member(s, name)
}

fn private_channel(w: &World, s: &Studio) -> (String, String) {
    let project = w.project(s, "Private");
    let folder =
        w.ui("folders:create", json!({ "projectId": project, "name": "Restricted" })).as_str().unwrap().to_owned();
    let channel = w
        .ui(
            "channels:create",
            json!({ "workspaceId": s.ws, "projectId": project, "folderId": folder, "name": "private" }),
        )
        .as_str()
        .unwrap()
        .to_owned();
    (folder, channel)
}

// TS: hub/convex/agentApi.test.ts:114
#[test]
fn an_agent_deletes_its_own_messages_and_only_its_own() {
    let w = World::new("messages-own-delete");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "MacBook");
    let mine = post(&w, &key, "oops, posted twice");
    let theirs = w.ok(&key, "claude@mac", "post", json!({ "text": "not yours" }));
    let general = w.channel(&s, None);
    let by_person = w.send(&s, &general, "a person said this", &[]);
    for id in [theirs["id"].as_str().unwrap(), &by_person] {
        refused(
            &w,
            &key,
            "delete_message",
            json!({ "id": id }),
            "forbidden",
            "An agent can only delete its own messages",
        );
    }
    assert_eq!(w.ok(&key, BOT, "delete_message", json!({ "id": mine })), json!({ "ok": true }));
    assert!(row(&w, Table::Messages, &mine).is_none());
    let left =
        w.ui("messages:list", json!({ "channelId": general, "paginationOpts": { "numItems": 20, "cursor": null } }));
    let mut bodies: Vec<_> =
        left["page"].as_array().unwrap().iter().map(|m| m["message"]["body"].as_str().unwrap()).collect();
    bodies.sort_unstable();
    assert_eq!(bodies, ["a person said this", "not yours"]);
}

// TS: hub/convex/agentApi.test.ts:322 (SEC-5)
#[test]
fn an_agent_cannot_delete_after_losing_comment_access() {
    let w = World::new("messages-sec5");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "MacBook");
    let mine = post(&w, &key, "said while allowed");
    w.set_access(
        &w.member(&s, BOT),
        None,
        json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "none" }),
    );
    refused(&w, &key, "delete_message", json!({ "id": mine }), "forbidden", "You need comment access to chat here");
    assert_eq!(row(&w, Table::Messages, &mine).unwrap()["body"], "said while allowed");
    let left = w.ui(
        "messages:list",
        json!({ "channelId": w.channel(&s, None), "paginationOpts": { "numItems": 20, "cursor": null } }),
    );
    assert_eq!(
        left["page"].as_array().unwrap().iter().map(|m| m["message"]["body"].clone()).collect::<Vec<_>>(),
        [json!("said while allowed")]
    );
}

// TS: hub/convex/messagesDeleteMany.test.ts:59
#[test]
fn an_agent_bulk_deletes_its_own_messages_never_in_a_run() {
    let w = World::new("messages-bulk");
    let s = w.studio("KRNL");
    join(&w, &s, "Priya");
    let (_, key) = w.key(&s, "MacBook");
    let one = post(&w, &key, "dup one");
    let two = post(&w, &key, "dup two");
    let rohits = w.send(&s, &w.channel(&s, None), "a person wrote this", &[]);
    assert_eq!(
        w.ok(&key, BOT, "delete_message", json!({ "ids": [one, two, rohits, "nonsense"] })),
        json!({ "deleted": 2, "skipped": [{ "id": rohits, "reason": "not yours" }, { "id": "nonsense", "reason": "gone" }] })
    );
    assert!(row(&w, Table::Messages, &one).is_none());
    assert!(row(&w, Table::Messages, &two).is_none());
    assert_eq!(row(&w, Table::Messages, &rohits).unwrap()["body"], "a person wrote this");
    refused(
        &w,
        &key,
        "delete_message",
        json!({ "id": rohits, "ids": [rohits] }),
        "bad_request",
        "Give id for one message or ids for several, not both",
    );
    let run = w.ui("runs:start", json!({ "agentId": w.member(&s, BOT), "prompt": "Tidy up" }));
    let claimed = w.ok(
        &key,
        BOT,
        "run_claim",
        json!({ "id": run, "device": "mac", "runner": "r1", "hold": true, "levels": true }),
    );
    let kept = post(&w, &key, "kept");
    let hash = sha256(claimed["token"].as_str().unwrap());
    for args in [json!({ "ids": [kept] }), json!({ "id": kept }), json!({ "id": null, "ids": null })] {
        refused(&w, &hash, "delete_message", args, "forbidden", IN_A_RUN);
    }
    assert_eq!(row(&w, Table::Messages, &kept).unwrap()["body"], "kept");
}

// TS: hub/convex/agentParity.test.ts:22
#[test]
fn an_agent_edits_its_own_message_and_tells_new_mentions() {
    let w = World::new("messages-edit");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "MacBook");
    let mine = post(&w, &key, "Draft is up");
    let theirs = w.ok(&key, "claude@mac", "post", json!({ "text": "Not yours" }));
    let general = w.channel(&s, None);
    let human = w.send(&s, &general, "A person said this", &[]);
    assert_eq!(
        w.ok(&key, BOT, "message_edit", json!({ "id": mine, "text": "Draft is ready for @Rohit" })),
        json!({ "ok": true })
    );
    assert_eq!(
        w.app
            .store
            .read(|r| r.count(Table::Notifications, &[("recipientId", json!(s.owner)), ("kind", json!("mention"))]))
            .unwrap(),
        1
    );
    for id in [theirs["id"].as_str().unwrap(), &human] {
        refused(
            &w,
            &key,
            "message_edit",
            json!({ "id": id, "text": "Changed" }),
            "forbidden",
            "You can only edit your own messages",
        );
    }
    refused(
        &w,
        &key,
        "message_edit",
        json!({ "id": mine, "text": "   " }),
        "bad_request",
        "A message cannot be empty; delete it instead",
    );
    refused(&w, &key, "message_edit", json!({ "id": "not-an-id", "text": "Changed" }), "not_found", "No such message");
    let elsewhere = w.studio("Private");
    let (_, other) = w.key(&elsewhere, "Other device");
    let hidden = post(&w, &other, "Private note");
    refused(&w, &key, "message_edit", json!({ "id": hidden, "text": "Changed" }), "not_found", "No such message");
    assert_eq!(row(&w, Table::Messages, &hidden).unwrap()["body"], "Private note");
    let feed =
        w.ui("messages:list", json!({ "channelId": general, "paginationOpts": { "numItems": 20, "cursor": null } }));
    let bodies: Vec<_> =
        feed["page"].as_array().unwrap().iter().map(|m| m["message"]["body"].as_str().unwrap()).collect();
    assert!(bodies.contains(&format!("Draft is ready for <@{}>", s.owner).as_str()));
    assert!(bodies.contains(&"Not yours") && bodies.contains(&"A person said this"));
    assert!(row(&w, Table::Messages, &mine).unwrap()["editedAt"].as_f64().unwrap() > 0.0);
}

// TS: hub/convex/agentParity.test.ts:1006
#[test]
fn an_unseen_message_is_gone_before_edit_checks_its_author() {
    let w = World::new("messages-hidden-edit");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "MacBook");
    let (folder, channel) = private_channel(&w, &s);
    let m = w.send(&s, &channel, "Only for some", &[]);
    w.ui("folders:setAccess", json!({ "folderId": folder, "members": [] }));
    refused(&w, &key, "message_edit", json!({ "id": m, "text": "Changed" }), "not_found", "That message is gone");
    assert_eq!(row(&w, Table::Messages, &m).unwrap()["body"], "Only for some");
}

// TS: hub/convex/agentDecisions.test.ts:85
#[test]
fn an_agent_shares_a_mentioned_person_as_its_device_owner() {
    let w = World::new("messages-share");
    let s = w.studio("KRNL");
    let priya = join(&w, &s, "Priya");
    let sam = join(&w, &s, "Sam");
    let (_, key) = w.key(&s, "MacBook");
    let (pad, other) = w.key(&s, "ThinkPad");
    w.patch(Table::ApiKeys, &pad, json!({ "createdBy": priya }));
    w.ok(&key, BOT, "checkin", json!({}));
    let vale = w.project(&s, "Vale");
    let folder =
        w.ui("folders:create", json!({ "projectId": vale, "name": "Leadership" })).as_str().unwrap().to_owned();
    let channel = w
        .ui("channels:create", json!({ "workspaceId": s.ws, "projectId": vale, "folderId": folder, "name": "plans" }))
        .as_str()
        .unwrap()
        .to_owned();
    // The second device uses its own agent name, as in the TypeScript case.
    w.ok(&other, "claude@pad", "checkin", json!({}));
    let claude = w.member(&s, "claude@pad");
    w.ui("folders:setAccess", json!({ "folderId": folder, "members": [w.member(&s, BOT), claude, priya] }));
    let sent =
        w.ok(&key, BOT, "post", json!({ "project": "Vale", "channel": "plans", "text": "Can @Sam check the budget?" }));
    assert_eq!(sent["notTold"], json!(["Sam"]));
    match w.call(&other, "claude@pad", "mention_share", json!({ "message": sent["id"], "member": "Sam" })) {
        Err(AppError::App { code, message }) => {
            assert_eq!((code, message.as_str()), ("forbidden", "Only an owner or admin can choose who sees a channel"))
        }
        other => panic!("not refused: {other:?}"),
    }
    refused(
        &w,
        &key,
        "mention_share",
        json!({ "message": sent["id"], "member": "Priya" }),
        "bad_request",
        "That message does not mention them",
    );
    assert_eq!(
        w.ok(&key, BOT, "mention_share", json!({ "message": sent["id"], "member": "Sam" })),
        json!({ "ok": true, "channel": "#plans", "member": "Sam" })
    );
    assert!(row(&w, Table::Folders, &folder).unwrap()["restrictedTo"].as_array().unwrap().contains(&json!(sam)));
    assert_eq!(
        w.app
            .store
            .read(|r| r.count(Table::Notifications, &[("recipientId", json!(sam)), ("kind", json!("mention"))]))
            .unwrap(),
        1
    );
    assert_eq!(row(&w, Table::Channels, &channel).unwrap()["name"], "plans");
    refused(&w, &key, "mention_share", json!({ "message": "nope", "member": "Sam" }), "not_found", "No such message");
}

#[test]
fn resolve_sets_resolved_on_a_visible_message_even_by_someone_else() {
    let w = World::new("messages-resolve");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "MacBook");
    let m = w.send(&s, &w.channel(&s, None), "A question", &[]);
    for _ in 0..2 {
        assert_eq!(w.ok(&key, BOT, "resolve", json!({ "id": m })), json!({ "ok": true }));
    }
    let saved = row(&w, Table::Messages, &m).unwrap();
    assert_eq!(saved["resolved"], true);
    assert_eq!(saved["body"], "A question");
}

#[test]
fn resolve_and_share_refuse_an_unseen_message() {
    let w = World::new("messages-hidden-resolve");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "MacBook");
    let (folder, channel) = private_channel(&w, &s);
    let m = w.send(&s, &channel, "Hidden", &[]);
    w.ui("folders:setAccess", json!({ "folderId": folder, "members": [] }));
    refused(&w, &key, "resolve", json!({ "id": m }), "not_found", "No such message");
    refused(&w, &key, "mention_share", json!({ "message": m, "member": "Nobody" }), "not_found", "No such message");
    assert!(row(&w, Table::Messages, &m).unwrap().get("resolved").is_none());
}

#[test]
fn archived_channels_refuse_resolve_edit_and_share_but_allow_delete() {
    let w = World::new("messages-archived");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "MacBook");
    let m = post(&w, &key, "Kept");
    w.patch(Table::Channels, &w.channel(&s, None), json!({ "archivedAt": 1 }));
    let text = "#general is archived. An owner or admin can restore it.";
    refused(&w, &key, "resolve", json!({ "id": m }), "bad_request", text);
    refused(&w, &key, "message_edit", json!({ "id": m, "text": "Changed" }), "bad_request", text);
    refused(&w, &key, "mention_share", json!({ "message": m, "member": "Rohit" }), "bad_request", text);
    assert_eq!(row(&w, Table::Messages, &m).unwrap()["body"], "Kept");
    assert!(row(&w, Table::Messages, &m).unwrap().get("resolved").is_none());
    assert_eq!(w.ok(&key, BOT, "delete_message", json!({ "id": m })), json!({ "ok": true }));
}

#[test]
fn message_arguments_refuse_bad_text_and_missing_references_in_order() {
    let w = World::new("messages-args");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "MacBook");
    let m = post(&w, &key, "Kept");
    for (action, field) in
        [("delete_message", "id"), ("resolve", "id"), ("message_edit", "id"), ("mention_share", "message")]
    {
        refused(&w, &key, action, json!({}), "bad_request", &format!("{field} is required"));
        refused(&w, &key, action, json!({ field: 7 }), "bad_request", &format!("{field} must be text"));
        refused(
            &w,
            &key,
            action,
            json!({ field: "x".repeat(20001) }),
            "bad_request",
            &format!("{field} is 20,001 characters; the limit is 20,000"),
        );
        refused(&w, &key, action, json!({ field: "nonsense" }), "not_found", "No such message");
        refused(&w, &key, action, json!({ field: s.ws }), "not_found", "No such message");
    }
    refused(&w, &key, "message_edit", json!({ "id": m }), "bad_request", "text is required");
    refused(&w, &key, "message_edit", json!({ "id": m, "text": 3 }), "bad_request", "text must be text");
    refused(&w, &key, "mention_share", json!({ "message": m }), "bad_request", "member is required");
    refused(&w, &key, "mention_share", json!({ "message": m, "member": 3 }), "bad_request", "member must be text");
    refused(
        &w,
        &key,
        "mention_share",
        json!({ "message": m, "member": "x".repeat(101) }),
        "bad_request",
        "member is 101 characters; the limit is 100",
    );
    refused(
        &w,
        &key,
        "mention_share",
        json!({ "message": m, "member": "Nobody" }),
        "not_found",
        "Nobody called \"Nobody\" here. The members tool lists who is.",
    );
    assert_eq!(row(&w, Table::Messages, &m).unwrap()["body"], "Kept");
}

#[test]
fn bulk_delete_refuses_a_bad_list_and_its_limit_before_deleting() {
    let w = World::new("messages-bulk-args");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "MacBook");
    let m = post(&w, &key, "Kept");
    for ids in [Value::Null, json!("bad"), json!([m, 3])] {
        refused(&w, &key, "delete_message", json!({ "ids": ids }), "bad_request", "ids must be a list of message ids");
    }
    refused(
        &w,
        &key,
        "delete_message",
        json!({ "id": null, "ids": null }),
        "bad_request",
        "Give id for one message or ids for several, not both",
    );
    refused(
        &w,
        &key,
        "delete_message",
        json!({ "ids": vec![m.clone(); 101] }),
        "bad_request",
        "ids: delete at most 100 messages at once",
    );
    assert_eq!(w.ok(&key, BOT, "delete_message", json!({ "ids": [] })), json!({ "deleted": 0, "skipped": [] }));
    assert_eq!(row(&w, Table::Messages, &m).unwrap()["body"], "Kept");
}

#[test]
fn message_actions_refuse_another_workspace_or_a_missing_channel() {
    let w = World::new("messages-missing");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "MacBook");
    let m = post(&w, &key, "Kept");
    let away = w.studio("Away");
    let hidden = w.send(&away, &w.channel(&away, None), "Private", &[]);
    for action in ["delete_message", "resolve", "message_edit", "mention_share"] {
        let field = if action == "mention_share" { "message" } else { "id" };
        refused(
            &w,
            &key,
            action,
            json!({ field: hidden, "text": "Changed", "member": "Rohit" }),
            "not_found",
            "No such message",
        );
    }
    // A dangling channel is treated as missing, using the core's wording for delete.
    let general = w.channel(&s, None);
    w.app.store.write(|tx| tx.delete(Table::Channels, &general)).unwrap();
    for action in ["delete_message", "resolve", "message_edit", "mention_share"] {
        let field = if action == "mention_share" { "message" } else { "id" };
        let text = if action == "delete_message" { "That message is gone" } else { "No such message" };
        refused(&w, &key, action, json!({ field: m, "text": "Changed", "member": "Rohit" }), "not_found", text);
    }
    assert_eq!(row(&w, Table::Messages, &hidden).unwrap()["body"], "Private");
    assert_eq!(row(&w, Table::Messages, &m).unwrap()["body"], "Kept");
}

#[test]
fn edit_uses_the_trimmed_core_limit_and_refuses_a_deleted_root() {
    let w = World::new("messages-edit-limits");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "MacBook");
    let m = post(&w, &key, "Kept");
    refused(
        &w,
        &key,
        "message_edit",
        json!({ "id": m, "text": "x".repeat(20001) }),
        "bad_request",
        "That message is too long",
    );
    assert_eq!(
        w.ok(&key, BOT, "message_edit", json!({ "id": m, "text": format!(" {} ", "x".repeat(20000)) })),
        json!({ "ok": true })
    );
    assert_eq!(row(&w, Table::Messages, &m).unwrap()["body"], "x".repeat(20000));
    w.ok(&key, BOT, "post", json!({ "reply_to": m, "text": "A reply" }));
    w.ok(&key, BOT, "delete_message", json!({ "id": m }));
    let deleted = row(&w, Table::Messages, &m).unwrap();
    refused(
        &w,
        &key,
        "message_edit",
        json!({ "id": m, "text": "Back" }),
        "bad_request",
        "That message was deleted, so it cannot be edited",
    );
    assert_eq!(row(&w, Table::Messages, &m).unwrap(), deleted);
}

#[test]
fn edits_report_only_new_mentions_that_cannot_hear() {
    let w = World::new("messages-edit-reach");
    let s = w.studio("KRNL");
    let sam = join(&w, &s, "Sam");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(&key, BOT, "checkin", json!({}));
    let (folder, channel) = private_channel(&w, &s);
    w.ui("folders:setAccess", json!({ "folderId": folder, "members": [w.member(&s, BOT)] }));
    let m =
        w.ok(&key, BOT, "post", json!({ "project": "Private", "channel": "private", "text": "Draft" }))["id"].clone();
    assert_eq!(
        w.ok(&key, BOT, "message_edit", json!({ "id": m, "text": "Hello @Sam" })),
        json!({ "ok": true, "notTold": ["Sam"], "notToldWhy": "They cannot see this channel, so they were not told." })
    );
    assert_eq!(w.ok(&key, BOT, "message_edit", json!({ "id": m, "text": "Hello again @Sam" })), json!({ "ok": true }));
    assert_eq!(row(&w, Table::Messages, m.as_str().unwrap()).unwrap()["body"], format!("Hello again <@{sam}>"));
    assert_eq!(row(&w, Table::Channels, &channel).unwrap()["name"], "private");
    assert_eq!(w.app.store.read(|r| r.count(Table::Notifications, &[("recipientId", json!(sam))])).unwrap(), 0);
}

#[test]
fn resolve_and_edit_need_comment_access_before_changing_anything() {
    let w = World::new("messages-comment");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "MacBook");
    let m = post(&w, &key, "Kept");
    w.set_access(
        &w.member(&s, BOT),
        None,
        json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "none" }),
    );
    refused(&w, &key, "resolve", json!({ "id": m }), "forbidden", "You need comment access to chat here");
    refused(
        &w,
        &key,
        "message_edit",
        json!({ "id": m, "text": "Changed" }),
        "forbidden",
        "You need comment access to chat here",
    );
    assert_eq!(row(&w, Table::Messages, &m).unwrap()["body"], "Kept");
    assert!(row(&w, Table::Messages, &m).unwrap().get("resolved").is_none());
}

#[test]
fn share_is_an_owner_decision_and_refuses_an_agent_or_a_workspace_channel() {
    let w = World::new("messages-share-refusals");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "MacBook");
    let m = post(&w, &key, "Hello @Rohit");
    refused(
        &w,
        &key,
        "mention_share",
        json!({ "message": m, "member": "Rohit" }),
        "bad_request",
        "Only a person can be let into a project’s channel from here. Change their access in Settings instead.",
    );
    w.ok(&key, "claude@mac", "checkin", json!({}));
    let (folder, _) = private_channel(&w, &s);
    let sent =
        w.ok(&key, BOT, "post", json!({ "project": "Private", "channel": "private", "text": "Hello @claude@mac" }))
            ["id"]
            .clone();
    refused(
        &w,
        &key,
        "mention_share",
        json!({ "message": sent, "member": "claude@mac" }),
        "bad_request",
        "Only a person can be let into a project’s channel from here. Change their access in Settings instead.",
    );
    assert!(row(&w, Table::Folders, &folder).unwrap().get("restrictedTo").is_none());
    let run = w.ui("runs:start", json!({ "agentId": w.member(&s, BOT), "prompt": "Tidy up" }));
    let claimed = w.ok(
        &key,
        BOT,
        "run_claim",
        json!({ "id": run, "device": "mac", "runner": "r1", "hold": true, "levels": true }),
    );
    refused(
        &w,
        &sha256(claimed["token"].as_str().unwrap()),
        "mention_share",
        json!({ "message": m, "member": "Rohit" }),
        "forbidden",
        DECIDE_IN_A_RUN,
    );
}
