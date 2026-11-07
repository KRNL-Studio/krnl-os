//! hub/convex/threads.test.ts: paging a long thread and telling everyone who has spoken in it.

use krnl_core::Table;
use serde_json::{json, Value};

use super::world::World;

/// Replies written straight to the table, as the TS test's `addReplies` writes them.
fn add_replies(w: &World, root: &Value, count: usize, body: &str) {
    for i in 0..count {
        w.put(
            Table::Messages,
            json!({ "workspaceId": w.ws, "channelId": w.general, "parentId": root, "authorId": w.me,
                    "body": format!("{body} {i}"), "kind": "note", "mentions": [] }),
        );
    }
}

fn replies(thread: &Value) -> &Vec<Value> {
    thread["replies"].as_array().unwrap()
}

#[test]
fn a_long_thread_shows_its_newest_replies_including_one_written_after_the_first_500() {
    let w = World::new("long-thread");
    let me = w.owner.clone();
    let root = w.ok(&me, "messages:send", json!({ "channelId": w.general, "body": "Root" }));
    add_replies(&w, &root, 501, "Earlier");
    let newest = w.ok(&me, "messages:send", json!({ "channelId": w.general, "body": "Newest", "parentId": root }));

    let thread = w.ok(&me, "messages:thread", json!({ "rootId": root }));
    assert_eq!(replies(&thread).last().unwrap()["message"]["_id"], newest);
    assert_eq!(replies(&thread).len(), 200);
    assert_eq!(thread["hasEarlier"], true);
}

#[test]
fn earlier_replies_load_a_page_at_a_time_oldest_first_within_the_page() {
    let w = World::new("thread-pages");
    let me = w.owner.clone();
    let root = w.ok(&me, "messages:send", json!({ "channelId": w.general, "body": "Root" }));
    add_replies(&w, &root, 250, "Reply");

    let first = w.ok(&me, "messages:thread", json!({ "rootId": root }));
    assert_eq!(replies(&first).len(), 200);
    assert_eq!(replies(&first)[0]["message"]["body"], "Reply 50");
    assert_eq!(first["hasEarlier"], true);

    let all = w.ok(&me, "messages:thread", json!({ "rootId": root, "limit": 400 }));
    assert_eq!(replies(&all).len(), 250);
    assert_eq!(replies(&all)[0]["message"]["body"], "Reply 0");
    assert_eq!(all["hasEarlier"], false);
}

// TS: threads.test.ts:62
#[test]
fn a_participant_who_first_speaks_after_reply_200_hears_the_next_reply() {
    let w = World::new("late-thread-participant");
    let (priya, _) = w.join("priya");
    let root = w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "Root" }));
    add_replies(&w, &root, 200, "Early");
    w.ok(&priya, "messages:send", json!({ "channelId": w.general, "body": "Late to this", "parentId": root }));

    w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "Next", "parentId": root }));
    let inbox = w.ok(&priya, "inbox:list", json!({ "workspaceId": w.ws }));
    let kinds: Vec<&str> = inbox.as_array().unwrap().iter().map(|i| i["n"]["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["reply"]);
    assert_eq!(inbox[0]["n"]["preview"], "Next");
}
