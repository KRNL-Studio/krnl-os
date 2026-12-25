//! hub/convex/messages.test.ts and messagesDeleteMany.test.ts, using the shared test world.
//! messagesDeleteMany.test.ts:59, an agent's bulk delete, is in agent_api/messages_tests.rs.
//! Room-code joins use the same membership and grant rows as World::join.

use krnl_core::{AppError, AppResult, Table};
use krnl_store::test_support::pages_looked_at;
use krnl_store::{Doc, Page, Read, Write};
use serde_json::{json, Value};

use super::world::{person, World};
use super::{chat, fields};
use crate::access::{unique, Perms};
use crate::rpc::Ctx;
use crate::Identity;

fn messages_world(name: &str) -> (World, String, String) {
    let w = World::new(name);
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
    let workspace = w.ok(&w.owner, "workspaces:get", json!({ "workspaceId": w.ws }));
    let channel = workspace["channels"].as_array().unwrap().iter().find(|c| c["projectId"] == project).unwrap()["_id"]
        .as_str()
        .unwrap()
        .to_owned();
    (w, project.as_str().unwrap().to_owned(), channel)
}

fn add_person(w: &World, letters: &str, role: &str) -> (Identity, String) {
    let who = person(letters);
    let user = w.ok(&who, "users:ensure", json!({}));
    let id = w.put(
        Table::Members,
        json!({ "workspaceId": w.ws, "kind": "human", "userId": user, "name": who.name, "role": role }),
    );
    (who, id)
}

fn row(w: &World, table: Table, id: &str) -> Option<Doc> {
    w.app.store.read(|r| r.get(table, id)).unwrap()
}

fn body(w: &World, id: &Value) -> Value {
    row(w, Table::Messages, id.as_str().unwrap()).and_then(|m| m.get("body").cloned()).unwrap_or(Value::Null)
}

fn inbox(w: &World, who: &Identity) -> Vec<Value> {
    w.ok(who, "inbox:list", json!({ "workspaceId": w.ws })).as_array().unwrap().clone()
}

fn kinds(items: &[Value]) -> Vec<&str> {
    items.iter().map(|i| i["n"]["kind"].as_str().unwrap()).collect()
}

fn refusal<T>(answer: AppResult<T>, code: &str, text: &str) {
    match answer {
        Err(AppError::App { code: got_code, message }) => {
            assert_eq!(got_code, code);
            assert_eq!(message, text);
        }
        Err(other) => panic!("unexpected error: {other}"),
        Ok(_) => panic!("expected {code}: {text}"),
    }
}

fn grant(w: &World, member: &str, project: &str) -> Option<Doc> {
    w.app
        .store
        .read(|r| {
            unique(r, Table::Grants, &[("memberId", json!(member)), ("projectId", json!(project))])
                .map_err(anyhow::Error::from)
        })
        .unwrap()
}

#[test]
fn retrying_a_delivery_after_a_lost_answer_posts_and_notifies_once() {
    let (w, _, _) = messages_world("chat-retry");
    let (priya, _) = w.join("priya");
    let root = w.ok(&priya, "messages:send", json!({ "channelId": w.general, "body": "Ready?" }));
    let mut args = json!({
        "channelId": w.general, "parentId": root, "body": "Yes", "sendId": "one-delivery-12345678"
    });
    // Each call is a fresh mutation, even after the transport receipt has expired.
    let first = w.ok(&w.owner, "messages:deliver", args.clone());
    assert_eq!(w.ok(&w.owner, "messages:deliver", args.clone()), first);
    let thread = w.ok(&priya, "messages:thread", json!({ "rootId": root }));
    assert_eq!(thread["root"]["message"]["replyCount"], 1);
    assert_eq!(thread["replies"][0]["message"]["sendId"], args["sendId"]);
    assert_eq!(kinds(&inbox(&w, &priya)), ["reply"]);

    // A channel post is separate from a reply. Replaying it must not undo a later edit.
    let post = json!({ "channelId": w.general, "body": "Yes", "sendId": args["sendId"] });
    let sent = w.ok(&w.owner, "messages:deliver", post.clone());
    assert_ne!(sent["id"], first["id"]);
    w.ok(&w.owner, "messages:edit", json!({ "id": sent["id"], "body": "Ready now" }));
    assert_eq!(w.ok(&w.owner, "messages:deliver", post), sent);
    assert_eq!(body(&w, &sent["id"]), "Ready now");

    // The same words in a new send, or another person's send, still post.
    assert_ne!(w.ok(&priya, "messages:deliver", args.clone())["id"], first["id"]);
    args["sendId"] = json!("two-delivery-12345678");
    assert_ne!(w.ok(&w.owner, "messages:deliver", args)["id"], first["id"]);
}

/// A thread in the channel, answered `at` that time.
fn thread_at(w: &World, channel: &str, words: &str, at: f64) -> String {
    let root = w.ok(&w.owner, "messages:send", json!({ "channelId": channel, "body": words }));
    w.ok(&w.owner, "messages:send", json!({ "channelId": channel, "parentId": root, "body": "An answer" }));
    let root = root.as_str().unwrap();
    w.patch(Table::Messages, root, json!({ "lastReplyAt": at }));
    root.to_owned()
}

fn threads(w: &World, who: &Identity, channel: &str, opts: Value) -> (Vec<String>, Value) {
    let page = w.ok(who, "messages:threads", json!({ "channelId": channel, "paginationOpts": opts }));
    let words = |row: &Value| row["message"]["body"].as_str().unwrap().to_owned();
    (page["page"].as_array().unwrap().iter().map(words).collect(), page)
}

#[test]
fn a_channels_threads_come_the_last_answered_first_however_old_they_are() {
    let (w, _, vale_chat) = messages_world("threads");
    // A new channel has none, and neither have messages that nobody answered.
    let (none, page) = threads(&w, &w.owner, &w.general, json!({ "numItems": 2, "cursor": null }));
    assert_eq!((none.len(), &page["isDone"]), (0, &json!(true)));
    let oldest = thread_at(&w, &w.general, "Venue", 5_000.0);
    thread_at(&w, &w.general, "Menu", 2_000.0);
    thread_at(&w, &w.general, "Music", 4_000.0);
    thread_at(&w, &w.general, "Chairs", 3_000.0);
    thread_at(&w, &vale_chat, "In another channel", 9_000.0);
    for i in 0..60 {
        w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": format!("Message {i}") }));
    }
    // Its only answer is taken out again, so it is a thread no more.
    let alone = w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "Alone" }));
    let answer = w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "parentId": alone, "body": "No" }));
    w.ok(&w.owner, "messages:remove", json!({ "id": answer }));

    let (first, page) = threads(&w, &w.owner, &w.general, json!({ "numItems": 2, "cursor": null }));
    assert_eq!(first, ["Venue", "Music"]);
    assert_eq!((&page["isDone"], &page["page"][0]["message"]["replyCount"]), (&json!(false), &json!(1)));
    let end = &page["continueCursor"];
    let (rest, last) = threads(&w, &w.owner, &w.general, json!({ "numItems": 2, "cursor": end }));
    assert_eq!(rest, ["Chairs", "Menu"]);
    assert_eq!(last["isDone"], true);

    // An answer in the last thread brings it to the front. The two pages still hold each thread once.
    let menu = &last["page"][1]["message"]["_id"];
    w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "parentId": menu, "body": "Soup" }));
    let (first, _) = threads(&w, &w.owner, &w.general, json!({ "numItems": 2, "cursor": null, "endCursor": end }));
    assert_eq!(first, ["Menu", "Venue", "Music"]);
    assert_eq!(threads(&w, &w.owner, &w.general, json!({ "numItems": 2, "cursor": end })).0, ["Chairs"]);

    // Two that were answered at the same moment are both kept where one page ends and the next begins.
    let same = thread_at(&w, &w.general, "Lights", 5_000.0);
    let (first, page) = threads(&w, &w.owner, &w.general, json!({ "numItems": 2, "cursor": null }));
    let (next, _) = threads(&w, &w.owner, &w.general, json!({ "numItems": 1, "cursor": page["continueCursor"] }));
    let expected = if same > oldest { ["Menu", "Lights", "Venue"] } else { ["Menu", "Venue", "Lights"] };
    assert_eq!([first, next].concat(), expected);
}

#[test]
fn a_page_of_threads_does_not_read_the_channels_other_threads() {
    let w = World::new("threads-many");
    let message = |words: String| {
        fields(json!({ "workspaceId": w.ws, "channelId": w.general, "authorId": w.me, "body": words, "mentions": [] }))
    };
    let put = |t: &Write| {
        for i in 0..800 {
            let mut root = message(format!("Thread {i}"));
            root.extend(fields(json!({ "replyCount": 1, "lastReplyAt": i })));
            let mut answer = message("An answer".into());
            answer.insert("parentId".into(), json!(t.insert(Table::Messages, root)?));
            t.insert(Table::Messages, answer)?;
        }
        Ok(())
    };
    w.app.store.write(put).unwrap();
    // The first page, and one that starts halfway down.
    let halfway = Page { created: 400.0, id: String::new() }.encode();
    for (cursor, newest) in [(Value::Null, "Thread 799"), (json!(halfway), "Thread 399")] {
        let ctx = Ctx::new(&w.app, &w.owner);
        let a = json!({ "channelId": w.general, "paginationOpts": { "numItems": 20, "cursor": cursor } });
        let ask = |r: &Read| Ok(pages_looked_at(r, || chat::threads(&ctx, r, a)));
        let (page, looked) = w.app.store.read(ask).unwrap();
        assert_eq!(page.unwrap().into_inner()["page"][0]["message"]["body"], newest);
        // About 140. It was 6,400 when every thread was read to sort them.
        assert!(looked < 400, "20 of 800 threads looked at {looked} pages of the file");
    }
}

#[test]
fn a_guest_sees_the_threads_of_a_channel_they_may_open_and_of_no_other() {
    let (w, vale, vale_chat) = messages_world("threads-guest");
    let (guest, guest_id) = add_person(&w, "client", "guest");
    let outsider = person("other");
    w.ok(&outsider, "users:ensure", json!({}));
    thread_at(&w, &w.general, "For the team", 1_000.0);
    thread_at(&w, &vale_chat, "For the client", 1_000.0);
    let all = json!({ "numItems": 20, "cursor": null });
    let nothing = json!({ "continueCursor": "", "isDone": true, "page": [] });
    for (who, channel) in [(&guest, &w.general), (&guest, &vale_chat), (&outsider, &w.general), (&outsider, &vale_chat)]
    {
        assert_eq!(threads(&w, who, channel, all.clone()).1, nothing);
    }
    w.ok(
        &w.owner,
        "members:setAccess",
        json!({ "memberId": guest_id, "projectId": vale,
            "perms": { "chat": "view", "issues": "none", "docs": "none", "boards": "none", "agents": "none" } }),
    );
    assert_eq!(threads(&w, &guest, &vale_chat, all.clone()).0, ["For the client"]);
    assert_eq!(threads(&w, &guest, &w.general, all).1, nothing);
}

// TS: messages.test.ts:24
#[test]
fn mentions_land_in_the_inbox_replies_reach_everyone_in_the_thread() {
    let (w, _, _) = messages_world("mentions-and-replies");
    let (priya, priya_id) = w.join("priya");
    let root = w.ok(
        &w.owner,
        "messages:send",
        json!({ "channelId": w.general, "body": format!("Can you look, <@{priya_id}>?") }),
    );

    let items = inbox(&w, &priya);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["n"]["kind"], "mention");
    assert_eq!(items[0]["n"]["preview"], "Can you look, @Priya?");
    assert_eq!(w.ok(&priya, "inbox:unreadCount", json!({ "workspaceId": w.ws })), 1);

    w.ok(&priya, "messages:send", json!({ "channelId": w.general, "body": "On it", "parentId": root }));
    assert_eq!(kinds(&inbox(&w, &w.owner)), ["reply"]);

    let thread = w.ok(&w.owner, "messages:thread", json!({ "rootId": root }));
    assert_eq!(thread["root"]["message"]["replyCount"], 1);
    assert_eq!(thread["root"]["names"][&priya_id], "Priya");
    let page = w.ok(
        &w.owner,
        "messages:list",
        json!({ "channelId": w.general, "paginationOpts": { "numItems": 10, "cursor": null } }),
    );
    assert_eq!(page["page"].as_array().unwrap().len(), 1);
}

// TS: messages.test.ts:46
#[test]
fn a_mention_of_someone_outside_the_workspace_is_ignored() {
    let (w, _, _) = messages_world("outside-mention");
    let other = person("stranger");
    w.ok(&other, "users:ensure", json!({}));
    let ws2 = w.ok(&other, "workspaces:create", json!({ "name": "Elsewhere" }));
    let theirs = w.ok(&other, "workspaces:get", json!({ "workspaceId": ws2 }))["me"]["_id"].clone();
    let id = w.ok(
        &w.owner,
        "messages:send",
        json!({ "channelId": w.general, "body": format!("hi <@{}>", theirs.as_str().unwrap()) }),
    );
    let thread = w.ok(&w.owner, "messages:thread", json!({ "rootId": id }));
    assert_eq!(thread["root"]["message"]["mentions"], json!([]));
    assert_eq!(w.ok(&other, "inbox:list", json!({ "workspaceId": ws2 })), json!([]));
}

// TS: messages.test.ts:57
#[test]
fn view_only_guests_read_but_cannot_post_guests_cannot_see_other_rooms() {
    let (w, vale, vale_chat) = messages_world("view-only-guest");
    let (guest, guest_id) = add_person(&w, "client", "guest");
    w.put(
        Table::Grants,
        json!({ "workspaceId": w.ws, "memberId": guest_id, "projectId": vale,
                "perms": { "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "none" } }),
    );
    w.ok(&w.owner, "messages:send", json!({ "channelId": vale_chat, "body": "Welcome" }));
    let page = w.ok(
        &guest,
        "messages:list",
        json!({ "channelId": vale_chat, "paginationOpts": { "numItems": 10, "cursor": null } }),
    );
    assert_eq!(page["page"].as_array().unwrap().len(), 1);
    assert_eq!(w.ok(&guest, "messages:channel", json!({ "channelId": vale_chat }))["canPost"], false);
    assert!(w
        .refused(&guest, "messages:send", json!({ "channelId": vale_chat, "body": "hi" }))
        .contains("comment access to chat"));
    assert_eq!(
        w.ok(
            &guest,
            "messages:list",
            json!({ "channelId": w.general, "paginationOpts": { "numItems": 10, "cursor": null } }),
        )["page"],
        json!([])
    );
    assert!(w.call(&guest, "messages:send", json!({ "channelId": w.general, "body": "hi" })).is_err());
}

// TS: messages.test.ts:70
#[test]
fn only_the_author_edits_admins_can_delete_a_root_with_replies_keeps_its_thread() {
    let (w, _, _) = messages_world("author-and-admin");
    let (priya, _) = w.join("priya");
    let root = w.ok(&priya, "messages:send", json!({ "channelId": w.general, "body": "first" }));
    w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "reply", "parentId": root }));
    assert!(w.refused(&w.owner, "messages:edit", json!({ "id": root, "body": "x" })).contains("your own"));
    w.ok(&priya, "messages:edit", json!({ "id": root, "body": "first, edited" }));
    w.ok(&w.owner, "messages:remove", json!({ "id": root }));
    let thread = w.ok(&w.owner, "messages:thread", json!({ "rootId": root }));
    assert!(thread["root"]["message"]["body"].as_str().unwrap().contains("deleted"));
    assert_eq!(thread["replies"].as_array().unwrap().len(), 1);
}

// TS: messages.test.ts:83
#[test]
fn a_view_only_member_cannot_edit_or_delete_messages_they_wrote_before_sec_6_chat_1() {
    let (w, _, _) = messages_world("view-only-own-messages");
    let (priya, priya_id) = w.join("priya");
    let root =
        w.ok(&priya, "messages:send", json!({ "channelId": w.general, "body": "written while I could comment" }));
    let view = json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "none" });
    w.ok(&w.owner, "members:setAccess", json!({ "memberId": priya_id, "perms": view }));
    assert!(w
        .refused(&priya, "messages:edit", json!({ "id": root, "body": "changed" }))
        .contains("comment access to chat"));
    assert!(w.refused(&priya, "messages:remove", json!({ "id": root })).contains("comment access to chat"));
    let thread = w.ok(&w.owner, "messages:thread", json!({ "rootId": root }));
    assert_eq!(thread["root"]["message"]["body"], "written while I could comment");
}

// TS: messages.test.ts:96
#[test]
fn an_inbox_item_goes_once_its_channel_or_issue_feature_is_no_longer_open_to_the_member_sec_3_inbox_1() {
    let (w, vale, vale_chat) = messages_world("inbox-access-gone");
    let all = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "none" });
    let (guest, client_id) = add_person(&w, "client", "guest");
    w.put(Table::Grants, json!({ "workspaceId": w.ws, "memberId": client_id, "projectId": vale, "perms": all }));
    w.ok(
        &w.owner,
        "messages:send",
        json!({ "channelId": vale_chat, "body": format!("<@{client_id}> the launch note is private") }),
    );
    let issue =
        w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Pricing", "assigneeId": client_id }));
    let items = inbox(&w, &guest);
    let assigned = items.iter().find(|i| i["n"]["kind"] == "assigned").unwrap();
    assert_eq!((&assigned["n"]["title"], &assigned["n"]["issueId"]), (&json!("VAL-1 Pricing"), &issue["id"]));
    let mut both = kinds(&items);
    both.sort();
    assert_eq!(both, ["assigned", "mention"]);

    // Chat turned off: the mention goes, the issue assignment stays.
    let mut no_chat = all.clone();
    no_chat["chat"] = json!("none");
    w.ok(&w.owner, "members:setAccess", json!({ "memberId": client_id, "projectId": vale, "perms": no_chat }));
    assert_eq!(kinds(&inbox(&w, &guest)), ["assigned"]);
    assert_eq!(w.ok(&guest, "inbox:unreadCount", json!({ "workspaceId": w.ws })), 1);

    // Project access gone: nothing about it, and its unread count drops to zero.
    w.ok(&w.owner, "members:setAccess", json!({ "memberId": client_id, "projectId": vale, "perms": null }));
    assert!(inbox(&w, &guest).is_empty());
    assert_eq!(w.ok(&guest, "inbox:unreadCount", json!({ "workspaceId": w.ws })), 0);
}

// TS: messagesDeleteMany.test.ts:23
#[test]
fn a_person_deletes_several_of_their_own_messages_and_anyone_elses_are_skipped_saying_why_kob_148() {
    let w = World::new("remove-many-own");
    let (priya, _) = w.join("priya");
    let mine = [
        w.ok(&priya, "messages:send", json!({ "channelId": w.general, "body": "one" })),
        w.ok(&priya, "messages:send", json!({ "channelId": w.general, "body": "two" })),
    ];
    let rohans = w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "not hers" }));
    let gone = w.ok(&priya, "messages:send", json!({ "channelId": w.general, "body": "deleted already" }));
    w.ok(&priya, "messages:remove", json!({ "id": gone }));

    let r =
        w.ok(&priya, "messages:removeMany", json!({ "workspaceId": w.ws, "ids": [mine[0], mine[1], rohans, gone] }));
    assert_eq!(
        r,
        json!({ "deleted": 2, "skipped": [{ "id": rohans, "reason": "not yours" }, { "id": gone, "reason": "gone" }] })
    );
    assert_eq!(body(&w, &mine[0]), Value::Null);
    assert_eq!(body(&w, &mine[1]), Value::Null);
    assert_eq!(body(&w, &rohans), "not hers");

    assert!(w
        .refused(&priya, "messages:removeMany", json!({ "workspaceId": w.ws, "ids": vec![rohans; 101] }))
        .contains("ids: delete at most 100"));
}

// TS: messagesDeleteMany.test.ts:42
#[test]
fn an_owner_deletes_anyones_and_a_root_with_replies_keeps_its_thread_unless_its_replies_go_too_kob_148() {
    let w = World::new("remove-many-roots");
    let (priya, _) = w.join("priya");
    let hers = w.ok(&priya, "messages:send", json!({ "channelId": w.general, "body": "hers" }));
    let root = w.ok(&priya, "messages:send", json!({ "channelId": w.general, "body": "a question" }));
    w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "an answer", "parentId": root }));
    let lone = w.ok(&priya, "messages:send", json!({ "channelId": w.general, "body": "another question" }));
    let reply =
        w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "its answer", "parentId": lone }));

    assert_eq!(
        w.ok(&w.owner, "messages:removeMany", json!({ "workspaceId": w.ws, "ids": [hers, root, lone, reply] })),
        json!({ "deleted": 4, "skipped": [] })
    );
    assert_eq!(body(&w, &hers), Value::Null);
    assert!(body(&w, &root).as_str().unwrap().contains("deleted"));
    assert_eq!(w.ok(&w.owner, "messages:thread", json!({ "rootId": root }))["replies"].as_array().unwrap().len(), 1);
    assert_eq!(body(&w, &lone), Value::Null);
    assert_eq!(
        w.ok(&w.owner, "messages:removeMany", json!({ "workspaceId": w.ws, "ids": [root] })),
        json!({ "deleted": 0, "skipped": [{ "id": root, "reason": "already deleted" }] })
    );
}

#[test]
fn share_mention_is_refused_for_a_non_admin() {
    let (w, _, channel) = messages_world("share-non-admin");
    let (priya, _) = w.join("priya");
    let (_, client) = add_person(&w, "client", "guest");
    let id = w.ok(&priya, "messages:send", json!({ "channelId": channel, "body": format!("Hi <@{client}>") }));
    refusal(
        w.call(&priya, "messages:shareMention", json!({ "messageId": id, "memberId": client })),
        "forbidden",
        "Only an owner or admin can choose who sees a channel",
    );
}

#[test]
fn share_mention_is_refused_when_the_message_does_not_mention_them() {
    let (w, _, channel) = messages_world("share-unmentioned");
    let (_, client) = add_person(&w, "client", "guest");
    let id = w.ok(&w.owner, "messages:send", json!({ "channelId": channel, "body": "Hello" }));
    refusal(
        w.call(&w.owner, "messages:shareMention", json!({ "messageId": id, "memberId": client })),
        "bad_request",
        "That message does not mention them",
    );
}

#[test]
fn share_mention_grants_chat_and_an_inbox_item_to_a_person_outside_the_projects_chat() {
    let (w, project, channel) = messages_world("share-new-grant");
    let (client, client_id) = add_person(&w, "client", "guest");
    let sent = w.ok(
        &w.owner,
        "messages:deliver",
        json!({ "channelId": channel, "body": format!("<@{client_id}> please look"), "needsReply": true }),
    );
    assert_eq!(sent["notTold"], json!([{ "id": client_id, "name": "Client", "canShare": true }]));
    assert_eq!(sent["nobodyTold"], true);
    assert!(inbox(&w, &client).is_empty());
    assert!(grant(&w, &client_id, &project).is_none());

    assert_eq!(
        w.ok(&w.owner, "messages:shareMention", json!({ "messageId": sent["id"], "memberId": client_id })),
        Value::Null
    );
    let g = grant(&w, &client_id, &project).unwrap();
    assert_eq!(g["workspaceId"], w.ws);
    assert_eq!(g["memberId"], client_id);
    assert_eq!(g["projectId"], project);
    assert_eq!(
        g["perms"],
        json!({ "chat": "comment", "issues": "none", "docs": "none", "boards": "none", "agents": "none" })
    );
    assert!(!row(&w, Table::Messages, sent["id"].as_str().unwrap()).unwrap().contains_key("noOneAsked"));
    let items = inbox(&w, &client);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["n"]["kind"], "question");
    assert_eq!(items[0]["n"]["actorId"], w.me);
    assert_eq!(items[0]["n"]["title"], "Rohan mentioned you in Vale");
    assert_eq!(items[0]["n"]["preview"], "@Client please look");
    assert_eq!(items[0]["n"]["messageId"], sent["id"]);
    assert_eq!(items[0]["n"]["channelId"], channel);
    assert_eq!(w.ok(&client, "messages:channel", json!({ "channelId": channel }))["canPost"], true);
}

#[test]
fn share_mention_keeps_other_grant_levels_and_opens_each_restricted_folder() {
    let (w, project, channel) = messages_world("share-existing-grant");
    let (client, client_id) = add_person(&w, "client", "guest");
    let perms = json!({ "chat": "none", "issues": "edit", "docs": "view", "boards": "comment", "agents": "none" });
    let g = w.put(
        Table::Grants,
        json!({ "workspaceId": w.ws, "memberId": client_id, "projectId": project, "perms": perms }),
    );
    let outer = w.put(
        Table::Folders,
        json!({ "workspaceId": w.ws, "projectId": project, "name": "Outer", "order": 1, "restrictedTo": [w.me] }),
    );
    let inner = w.put(Table::Folders, json!({ "workspaceId": w.ws, "projectId": project, "parentId": outer, "name": "Inner", "order": 2, "restrictedTo": [w.me] }));
    w.patch(Table::Channels, &channel, json!({ "folderId": inner }));
    let id = w.ok(&w.owner, "messages:send", json!({ "channelId": channel, "body": format!("Hi <@{client_id}>") }));
    w.ok(&w.owner, "messages:shareMention", json!({ "messageId": id, "memberId": client_id }));
    let mut expected = perms;
    expected["chat"] = json!("comment");
    assert_eq!(grant(&w, &client_id, &project).unwrap()["_id"], g);
    assert_eq!(row(&w, Table::Grants, &g).unwrap()["perms"], expected);
    for folder in [&inner, &outer] {
        assert_eq!(row(&w, Table::Folders, folder).unwrap()["restrictedTo"], json!([w.me, client_id]));
    }
    assert_eq!(inbox(&w, &client)[0]["n"]["preview"], "Hi @Client");
    let mut view = expected;
    view["chat"] = json!("view");
    w.patch(Table::Grants, &g, json!({ "perms": view }));
    w.ok(&w.owner, "messages:shareMention", json!({ "messageId": id, "memberId": client_id }));
    assert_eq!(row(&w, Table::Grants, &g).unwrap()["perms"], view);
    assert_eq!(row(&w, Table::Folders, &inner).unwrap()["restrictedTo"], json!([w.me, client_id]));
}

#[test]
fn share_mention_waits_for_moves_only_when_a_folder_needs_opening_and_rolls_back_the_grant() {
    let (w, project, channel) = messages_world("share-moving-folder");
    let (client, client_id) = add_person(&w, "client", "guest");
    let folder = w.put(
        Table::Folders,
        json!({ "workspaceId": w.ws, "projectId": project, "name": "Private", "order": 1, "restrictedTo": [w.me] }),
    );
    w.patch(Table::Channels, &channel, json!({ "folderId": folder }));
    let id = w.ok(&w.owner, "messages:send", json!({ "channelId": channel, "body": format!("Hi <@{client_id}>") }));
    for moving in ["moving", "movingIn"] {
        w.patch(Table::Projects, &project, json!({ "moving": null, "movingIn": null }));
        w.patch(Table::Projects, &project, json!({ moving: {} }));
        refusal(
            w.call(&w.owner, "messages:shareMention", json!({ "messageId": id, "memberId": client_id })),
            "conflict",
            "Docs, databases and canvases are moving between projects here. Change its folders once they are there.",
        );
        assert!(grant(&w, &client_id, &project).is_none());
        assert_eq!(row(&w, Table::Folders, &folder).unwrap()["restrictedTo"], json!([w.me]));
        assert!(inbox(&w, &client).is_empty());
    }
    w.patch(Table::Folders, &folder, json!({ "restrictedTo": [w.me, client_id] }));
    w.ok(&w.owner, "messages:shareMention", json!({ "messageId": id, "memberId": client_id }));
    assert!(grant(&w, &client_id, &project).is_some());
    assert_eq!(inbox(&w, &client).len(), 1);
}

#[test]
fn share_mention_keeps_the_typescript_refusal_order_and_text() {
    let (w, _, channel) = messages_world("share-refusals");
    let (_, client) = add_person(&w, "client", "guest");
    let id = w.ok(&w.owner, "messages:send", json!({ "channelId": channel, "body": format!("Hi <@{client}>") }));
    w.patch(Table::Channels, &channel, json!({ "archivedAt": 1 }));
    w.patch(Table::Messages, id.as_str().unwrap(), json!({ "mentions": [] }));
    refusal(
        w.call(&w.owner, "messages:shareMention", json!({ "messageId": id, "memberId": client })),
        "bad_request",
        "#general is archived. An owner or admin can restore it.",
    );
    w.patch(Table::Channels, &channel, json!({ "archivedAt": null }));
    w.patch(Table::Messages, id.as_str().unwrap(), json!({ "mentions": [client], "deletedAt": 1 }));
    refusal(
        w.call(&w.owner, "messages:shareMention", json!({ "messageId": id, "memberId": client })),
        "bad_request",
        "That message does not mention them",
    );
    w.patch(Table::Messages, id.as_str().unwrap(), json!({ "deletedAt": null }));
    w.patch(Table::Members, &client, json!({ "removed": true }));
    refusal(
        w.call(&w.owner, "messages:shareMention", json!({ "messageId": id, "memberId": client })),
        "not_found",
        "That person is not in this workspace",
    );
    w.patch(Table::Members, &client, json!({ "removed": null }));
    let general = w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": format!("Hi <@{client}>") }));
    refusal(
        w.call(&w.owner, "messages:shareMention", json!({ "messageId": general, "memberId": client })),
        "bad_request",
        "Only a person can be let into a project’s channel from here. Change their access in Settings instead.",
    );
    let missing = krnl_core::id::new_id(Table::Folders);
    w.patch(Table::Channels, &channel, json!({ "folderId": missing }));
    refusal(
        w.call(&w.owner, "messages:shareMention", json!({ "messageId": id, "memberId": client })),
        "not_found",
        "That channel’s folder is gone",
    );
}

#[test]
fn an_edit_tells_only_fresh_mentions_and_clears_no_one_asked() {
    let w = World::new("edit-fresh-mentions");
    let (priya, priya_id) = w.join("priya");
    let sent =
        w.ok(&w.owner, "messages:deliver", json!({ "channelId": w.general, "body": "Anyone?", "needsReply": true }));
    assert_eq!(sent["nobodyTold"], true);
    let clean = format!("Please <@{priya_id}> and <@{priya_id}>");
    let reach = w.ok(&w.owner, "messages:edit", json!({ "id": sent["id"], "body": format!("  {clean}  ") }));
    assert_eq!(reach, json!({ "notTold": [], "nobodyTold": false }));
    let message = row(&w, Table::Messages, sent["id"].as_str().unwrap()).unwrap();
    assert!(!message.contains_key("noOneAsked"));
    assert_eq!(message["body"], clean);
    assert_eq!(message["mentions"], json!([priya_id]));
    let items = inbox(&w, &priya);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["n"]["kind"], "question");
    assert_eq!(items[0]["n"]["preview"], "Please @Priya and @Priya");
    assert_eq!(items[0]["n"]["title"], "Rohan mentioned you in #general");
    w.ok(&w.owner, "messages:edit", json!({ "id": sent["id"], "body": clean }));
    assert_eq!(inbox(&w, &priya).len(), 1);
}

#[test]
fn mentions_and_questions_take_precedence_over_thread_reply_notices() {
    let w = World::new("mention-question-reply-order");
    let (priya, priya_id) = w.join("priya");
    let root = w.ok(&priya, "messages:send", json!({ "channelId": w.general, "body": "Root" }));
    w.ok(
        &w.owner,
        "messages:send",
        json!({ "channelId": w.general, "parentId": root, "body": format!("<@{priya_id}> <@{priya_id}>") }),
    );
    assert_eq!(kinds(&inbox(&w, &priya)), ["mention"]);
    w.ok(
        &w.owner,
        "messages:send",
        json!({ "channelId": w.general, "parentId": root, "body": "A question?", "needsReply": true }),
    );
    let items = inbox(&w, &priya);
    assert_eq!(kinds(&items), ["question", "mention"]);
    assert_eq!(items[0]["n"]["title"], "Rohan asked a question in #general");
    assert_eq!(items[0]["n"]["preview"], "A question?");
    assert!(inbox(&w, &w.owner).is_empty());
}

#[test]
fn an_agents_mention_can_reach_a_sibling_session_but_never_its_own() {
    let w = World::new("mention-sibling-session");
    let agent = w.add_agent("codex@mac");
    let key = w.put(Table::ApiKeys, json!({ "workspaceId": w.ws, "label": "mac", "tokenHash": "test-hash", "hint": "x", "perms": Perms::ALL_EDIT, "createdBy": w.me, "revoked": false }));
    w.patch(Table::Members, &agent, json!({ "agent": { "runtime": "local", "createdBy": w.me, "keyId": key } }));
    w.put(Table::Grants, json!({ "workspaceId": w.ws, "memberId": agent, "perms": Perms::ALL_EDIT }));
    let one = w.put(
        Table::LiveSessions,
        json!({ "workspaceId": w.ws, "agentId": agent, "handle": "aaaa", "lastSeenAt": super::now_ms() }),
    );
    let two = w.put(
        Table::LiveSessions,
        json!({ "workspaceId": w.ws, "agentId": agent, "handle": "bbbb", "lastSeenAt": super::now_ms() }),
    );
    let member = row(&w, Table::Members, &agent).unwrap();
    let ctx = crate::rpc::Ctx::new(&w.app, &w.owner);
    for handle in ["aaaa", "bbbb", "bbbbx", "bbbb_"] {
        w.app
            .store
            .write(|db| {
                super::chat::post_message(
                    &ctx,
                    db,
                    &member,
                    super::chat::PostArgs {
                        channel_id: w.general.clone(),
                        body: format!("<@{agent}>#{handle}"),
                        session_id: Some(one.clone()),
                        ..Default::default()
                    },
                )
                .map(|_| ())
                .map_err(anyhow::Error::from)
            })
            .unwrap();
    }
    let n = w.app.store.read(|r| r.first(Table::Notifications, &[("recipientId", json!(agent))])).unwrap().unwrap();
    assert_eq!(n["sessionId"], two);
    assert_eq!(n["kind"], "mention");
    assert_eq!(n["preview"], "@codex@mac#bbbb");
    assert_eq!(w.app.store.read(|r| r.count(Table::Notifications, &[("recipientId", json!(agent))])).unwrap(), 1);
}

// TS: messages.test.ts, "a guest mentions only people their directory shows: anyone else stays unnamed and is not
// told"
#[test]
fn a_guest_mentions_only_people_their_directory_shows() {
    let (w, vale, vale_chat) = messages_world("guest-mentions");
    let ops = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Ops" }));
    let guest = |letters: &str, project: &Value| {
        let who = person(letters);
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
    let olu = guest("olu", &ops);
    let members = w.ok(&w.owner, "members:list", json!({ "workspaceId": w.ws }));
    let olu_id = members.as_array().unwrap().iter().find(|m| m["member"]["name"] == "Olu").unwrap()["member"]["_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let body = format!("<@{olu_id}> and <@{}>", w.me);
    let id = w.ok(&gita, "messages:send", json!({ "channelId": vale_chat, "body": body }));
    let thread = w.ok(&gita, "messages:thread", json!({ "rootId": id }));
    assert_eq!(thread["root"]["names"], json!({ w.me.clone(): "Rohan" }));
    assert_eq!(w.ok(&olu, "inbox:list", json!({ "workspaceId": w.ws })), json!([]));
    // A member's mention of the same person is named as before.
    let said = w.ok(&w.owner, "messages:send", json!({ "channelId": vale_chat, "body": format!("<@{olu_id}>") }));
    let thread = w.ok(&w.owner, "messages:thread", json!({ "rootId": said }));
    assert_eq!(thread["root"]["names"], json!({ olu_id: "Olu" }));
}

#[test]
fn a_mention_cannot_widen_a_cloud_guests_project_access() {
    let (mut w, project, channel) = messages_world("cloud-guest-mention");
    let (client, member) = add_person(&w, "client", "guest");
    let id = uuid::Uuid::from_u128(42);
    std::sync::Arc::get_mut(&mut w.app).unwrap().set_provisioned_workspace(Some(id));
    w.app
        .store
        .write(|tx| {
            tx.conn().execute("INSERT INTO meta VALUES ('cloud_workspace_id', ?)", [id.to_string()])?;
            Ok(())
        })
        .unwrap();
    w.put(
        Table::Grants,
        json!({"workspaceId":w.ws,"memberId":member,"projectId":project,
        "perms":{"chat":"none","docs":"edit","boards":"none","issues":"none","agents":"none"}}),
    );
    let sent = w.ok(&w.owner, "messages:send", json!({"channelId":channel, "body":format!("Hi <@{member}>")}));
    w.refused(&w.owner, "messages:shareMention", json!({"messageId":sent, "memberId":member}));
    assert_eq!(grant(&w, &member, &project).unwrap()["perms"]["chat"], "none");
    assert_eq!(w.ok(&client, "messages:channel", json!({"channelId":channel})), Value::Null);
    w.app
        .store
        .read(|r| {
            let person = r.get(Table::Members, &member)?.unwrap();
            let access = crate::access::granted_perms(r, &person, Some(&project))?;
            assert_eq!(access.docs, crate::access::Level::Edit);
            assert_eq!(access.boards, crate::access::Level::None);
            assert_eq!(crate::access::granted_perms(r, &person, None)?, Perms::NONE);
            Ok(())
        })
        .unwrap();
}
