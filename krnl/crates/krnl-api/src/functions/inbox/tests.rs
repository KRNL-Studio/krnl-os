//! hub/convex/inbox.test.ts, ported. Items are written straight to the table, as today's tests
//! write them with `t.run`. Where a TS test lets another person's message or issue write the item
//! (lib/notify.ts, not on main yet), the item is written as notify writes it. Where a TS test moves
//! the clock (`vi.setSystemTime`), the item's times are moved instead, by the same amounts.

use krnl_core::Table;
use krnl_store::{Doc, Order};
use serde_json::{json, Value};

use super::{is_snoozed, wake, OPEN_LIMIT, STALE_AFTER_MS};
use crate::functions::world::{person, World};
use crate::functions::{fields, now_ms, str_of, Run};
use crate::rpc::Ctx;
use crate::Identity;

const HOUR: f64 = 3_600_000.0;
const DAY: f64 = 24.0 * HOUR;

impl World {
    fn row(&self, id: &str) -> Doc {
        self.app.store.read(|r| r.get(Table::Notifications, id)).unwrap().unwrap()
    }

    /// Notices written straight to the table, oldest first: `read` ones, then `unread` ones.
    fn add_notices(&self, recipient: &str, read: usize, unread: usize) -> Vec<String> {
        (0..read + unread)
            .map(|i| {
                let mut n = json!({ "recipientId": recipient, "workspaceId": self.ws, "kind": "mention", "title": format!("Notice {i}") });
                if i < read {
                    n["readAt"] = json!(1);
                }
                self.put(Table::Notifications, n)
            })
            .collect()
    }

    /// Items for one recipient. `done` ones are already in Done.
    fn add_inbox(&self, recipient: &str, count: usize, done: bool) {
        for i in 0..count {
            let mut n = json!({ "recipientId": recipient, "workspaceId": self.ws, "kind": "mention", "title": format!("Item {i}") });
            if done {
                n["doneAt"] = json!(1);
                n["readAt"] = json!(1);
            }
            self.put(Table::Notifications, n);
        }
    }

    /// How many of a member's items are still open, counted from the table.
    fn open_count(&self, recipient: &str) -> usize {
        self.app
            .store
            .read(|r| {
                let walk = r.scan(Table::Notifications, &[("recipientId", json!(recipient))], Order::Asc, None)?;
                let anyone = krnl_core::access::Viewer { user_id: String::new(), memberships: Default::default() };
                let (rows, _) = walk.visible_page(&anyone, &|_: &_, n: &Doc| !n.contains_key("doneAt"), usize::MAX);
                Ok(rows.len())
            })
            .unwrap()
    }

    /// A question `asker` put to `to` in #general: the message and the item that points at it.
    fn add_question(&self, asker: &str, to: &str, text: &str, age: f64) -> String {
        let name = self.app.store.read(|r| r.get(Table::Members, asker)).unwrap().unwrap()["name"].clone();
        let message = self.put(
            Table::Messages,
            json!({ "workspaceId": self.ws, "channelId": self.general, "authorId": asker, "body": text,
                    "kind": "question", "mentions": [], "needsReply": true }),
        );
        let id = self.put(
            Table::Notifications,
            json!({ "workspaceId": self.ws, "recipientId": to, "kind": "question", "actorId": asker,
                    "title": format!("{} asked a question in #general", name.as_str().unwrap()), "preview": text,
                    "messageId": message, "channelId": self.general }),
        );
        if age > 0.0 {
            self.backdate(Table::Notifications, &id, age);
        }
        id
    }

    /// Responses to a form, as the form writes them. `legacy` ones are kind comment.
    fn add_responses(&self, form: &str, count: usize, legacy: bool) {
        let doc = self.put(Table::Docs, json!({ "workspaceId": self.ws, "title": format!("Response to {form}") }));
        for _ in 0..count {
            self.put(
                Table::Notifications,
                json!({ "workspaceId": self.ws, "recipientId": self.me, "kind": if legacy { "comment" } else { "form_response" },
                        "title": format!("New response to {form}"), "docId": doc }),
            );
        }
    }

    fn list(&self, who: &Identity) -> Vec<Value> {
        self.ok(who, "inbox:list", json!({ "workspaceId": self.ws })).as_array().unwrap().clone()
    }

    fn badge(&self, who: &Identity) -> u64 {
        self.ok(who, "inbox:unreadCount", json!({ "workspaceId": self.ws })).as_u64().unwrap()
    }

    fn waiting(&self, who: &Identity) -> u64 {
        self.ok(who, "inbox:waitingCount", json!({ "workspaceId": self.ws })).as_u64().unwrap()
    }

    fn snoozed(&self, who: &Identity) -> Vec<Value> {
        self.ok(who, "inbox:snoozed", json!({ "workspaceId": self.ws })).as_array().unwrap().clone()
    }
}

fn ids(items: &[Value]) -> Vec<String> {
    items.iter().map(|i| i["n"]["_id"].as_str().unwrap().to_owned()).collect()
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

#[test]
fn a_reply_notice_opens_the_thread_at_its_root_not_at_the_reply() {
    let w = World::new("reply");
    let (_, priya) = w.join("priya");
    let root = w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "Root" }));
    let reply = w.put(
        Table::Messages,
        json!({ "workspaceId": w.ws, "channelId": w.general, "authorId": priya, "body": "A reply",
                "kind": "message", "mentions": [], "parentId": root["id"].as_str().or(root.as_str()) }),
    );
    w.put(
        Table::Notifications,
        json!({ "workspaceId": w.ws, "recipientId": w.me, "kind": "reply", "actorId": priya,
                "title": "Priya replied in #general", "messageId": reply, "channelId": w.general }),
    );
    let items = w.list(&w.owner);
    assert_eq!(items[0]["n"]["messageId"], json!(reply));
    assert_eq!(items[0]["threadId"], root.get("id").cloned().unwrap_or(root.clone()));
}

#[test]
fn the_unread_count_finds_an_unread_item_behind_a_long_run_of_read_ones() {
    let w = World::new("behind");
    w.add_notices(&w.me, 150, 1);
    assert_eq!(w.badge(&w.owner), 1);
}

#[test]
fn a_groups_items_move_to_done_together_can_be_undone_and_only_the_callers_own_items_move() {
    let w = World::new("group-done");
    let (priya, priya_me) = w.join("priya");
    w.add_notices(&w.me, 0, 3);
    w.add_inbox(&priya_me, 1, false);
    let mine = ids(&w.list(&w.owner));
    let theirs = ids(&w.list(&priya));

    let some: Vec<&String> = std::iter::once(&mine[0]).chain(&theirs).collect();
    w.ok(&w.owner, "inbox:markManyRead", json!({ "workspaceId": w.ws, "ids": some }));
    assert_eq!(w.badge(&w.owner), 2);
    assert_eq!(w.badge(&priya), 1);

    // Time passes between the two clicks. In the same millisecond, the read one would have been read
    // when the group moved, which restoreDone makes unread again, as today's does.
    std::thread::sleep(std::time::Duration::from_millis(2));
    let some: Vec<&String> = [&mine[0], &mine[1]].into_iter().chain(&theirs).collect();
    let at = w.ok(&w.owner, "inbox:markManyDone", json!({ "workspaceId": w.ws, "ids": some }));
    assert_eq!(ids(&w.list(&w.owner)), vec![mine[2].clone()]);
    assert_eq!(w.open_count(&priya_me), 1);

    w.ok(&w.owner, "inbox:restoreDone", json!({ "workspaceId": w.ws, "at": at }));
    assert_eq!(w.open_count(&w.me), 3);
    // The one read before the group moved stays read; the other comes back unread.
    assert_eq!(w.badge(&w.owner), 2);

    let many = vec![mine[0].clone(); 201];
    let e = w.refused(&w.owner, "inbox:markManyDone", json!({ "workspaceId": w.ws, "ids": many }));
    assert!(e.contains("At most 200"), "{e}");
}

#[test]
fn the_badge_groups_form_responses_but_counts_each_question_from_an_agent() {
    let w = World::new("groups");
    let bot = w.add_agent("cube-comms@rog");
    w.add_responses("[audit] form test", 3, false);
    w.add_responses("Contact us", 2, false);
    for i in 0..4 {
        w.add_question(&bot, &w.me, &format!("Approve X draft {i}?"), 0.0);
    }
    w.add_notices(&w.me, 0, 1);

    let items = w.list(&w.owner);
    assert_eq!(items.len(), 10);
    let mut groups: std::collections::BTreeMap<String, Vec<&Value>> = Default::default();
    for i in &items {
        groups.entry(i["source"]["key"].as_str().unwrap().to_owned()).or_default().push(i);
    }
    let mut sizes: Vec<usize> = groups.values().map(Vec::len).collect();
    sizes.sort();
    assert_eq!(sizes, vec![1, 2, 3, 4]);
    let named = |kind: &str| -> Vec<(String, usize)> {
        let mut v: Vec<(String, usize)> = groups
            .values()
            .filter(|g| g[0]["source"]["kind"] == kind)
            .map(|g| (g[0]["source"]["name"].as_str().unwrap().to_owned(), g.len()))
            .collect();
        v.sort();
        v
    };
    assert_eq!(named("agent"), vec![("cube-comms@rog".to_owned(), 4)]);
    assert_eq!(named("form"), vec![("Contact us".to_owned(), 2), ("[audit] form test".to_owned(), 3)]);

    // Two forms, four questions and a mention.
    assert_eq!(w.badge(&w.owner), 7);
    let audit: Vec<Value> = items.iter().filter(|i| i["source"]["name"] == "[audit] form test").cloned().collect();
    w.ok(&w.owner, "inbox:markManyRead", json!({ "workspaceId": w.ws, "ids": ids(&audit) }));
    assert_eq!(w.badge(&w.owner), 6);
}

#[test]
fn responses_written_before_form_response_existed_join_the_form_they_belong_to() {
    let w = World::new("legacy");
    w.add_responses("Contact us", 2, true);
    w.add_responses("Contact us", 2, false);
    let items = w.list(&w.owner);
    let mut kinds: Vec<&str> = items.iter().map(|i| i["n"]["kind"].as_str().unwrap()).collect();
    kinds.sort();
    assert_eq!(kinds, vec!["comment", "comment", "form_response", "form_response"]);
    let keys: std::collections::HashSet<&str> = items.iter().map(|i| i["source"]["key"].as_str().unwrap()).collect();
    assert_eq!(keys.len(), 1);
    assert!(items.iter().all(|i| i["source"]["kind"] == "form"));
    assert_eq!(w.badge(&w.owner), 1);
}

#[test]
fn an_issue_and_a_thread_are_sources_too_and_a_comment_on_an_issue_is_not_a_form_response() {
    let w = World::new("issue-thread");
    let (priya, priya_me) = w.join("priya");
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Launch" }));
    let issue = w.ok(&priya, "issues:create", json!({ "projectId": project, "title": "Pricing", "assigneeId": w.me }));
    let issue_id = issue["id"].clone();
    // What notify writes for the assignment and the two comments that mention Rohan.
    for (kind, title) in [
        ("assigned", "Priya assigned you LAU-1"),
        ("comment", "Priya mentioned you on LAU-1"),
        ("comment", "Priya mentioned you on LAU-1"),
    ] {
        w.put(
            Table::Notifications,
            json!({ "workspaceId": w.ws, "recipientId": w.me, "kind": kind, "actorId": priya_me, "title": title, "issueId": issue_id }),
        );
    }
    // The replies tell Rohan themselves (messages.ts postMessage).
    let root = w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "Root" }));
    let root_id = root.get("id").cloned().unwrap_or(root.clone());
    for body in ["One", "Two"] {
        w.ok(&priya, "messages:send", json!({ "channelId": w.general, "body": body, "parentId": root_id }));
    }

    let items = w.list(&w.owner);
    let by = |kind: &str| -> Vec<&Value> { items.iter().filter(|i| i["source"]["kind"] == kind).collect() };
    assert!(by("issue").len() >= 3);
    let issue_keys: std::collections::HashSet<&str> =
        by("issue").iter().map(|i| i["source"]["key"].as_str().unwrap()).collect();
    assert_eq!(issue_keys.len(), 1);
    assert_eq!(by("issue")[0]["source"]["name"], "Pricing");
    assert_eq!(by("thread").len(), 2);
    let thread_keys: std::collections::HashSet<&str> =
        by("thread").iter().map(|i| i["source"]["key"].as_str().unwrap()).collect();
    assert_eq!(thread_keys.len(), 1);
    assert!(by("form").is_empty());
}

#[test]
fn a_snoozed_item_leaves_the_list_and_the_badge_and_returns_unread_when_the_time_passes() {
    let w = World::new("snooze");
    w.add_notices(&w.me, 1, 2);
    let listed = ids(&w.list(&w.owner)); // newest first: Notice 2, 1, 0
    let (c, b, a) = (listed[0].clone(), listed[1].clone(), listed[2].clone());
    assert_eq!(w.badge(&w.owner), 2);

    // `a` was already read; snoozing it is "bring this back to me", so it returns as new.
    let until = now_ms() + HOUR;
    assert_eq!(w.ok(&w.owner, "inbox:snooze", json!({ "workspaceId": w.ws, "ids": [a, b], "until": until })), json!(2));
    assert_eq!(ids(&w.list(&w.owner)), vec![c.clone()]);
    assert_eq!(w.badge(&w.owner), 1);
    let snoozed = w.snoozed(&w.owner);
    assert_eq!(sorted(ids(&snoozed)), sorted(vec![a.clone(), b.clone()]));
    assert!(snoozed.iter().all(|i| i["n"]["snoozedUntil"].as_f64() == Some(until)));

    // The time passes: the snooze ran out a moment ago, and nothing has woken it yet.
    for id in [&a, &b] {
        w.patch(Table::Notifications, id, json!({ "snoozedUntil": now_ms() - 1.0 }));
    }
    assert_eq!(ids(&w.list(&w.owner)), vec![c, b, a]);
    assert_eq!(w.badge(&w.owner), 3);
    assert!(w.snoozed(&w.owner).is_empty());
}

#[test]
fn the_scheduled_wake_ends_the_snooze_for_the_item_so_an_open_page_hears_about_it() {
    let w = World::new("wake");
    w.add_inbox(&w.me, 2, false);
    let listed = ids(&w.list(&w.owner));
    let (first, second) = (listed[0].clone(), listed[1].clone());
    let until = now_ms() + HOUR;
    w.ok(&w.owner, "inbox:snooze", json!({ "workspaceId": w.ws, "ids": [first], "until": until }));
    w.ok(&w.owner, "inbox:snooze", json!({ "workspaceId": w.ws, "ids": [second], "until": until + DAY }));

    // Each snooze scheduled its own wake, for its own time.
    let jobs: Vec<(String, Value)> = w
        .app
        .store
        .read(|r| {
            let mut stmt =
                r.conn().prepare("select id, doc from _scheduled_functions order by doc ->> '$.scheduledTime'")?;
            let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
            Ok(rows
                .map(|row| row.map(|(id, doc)| (id, serde_json::from_str(&doc).unwrap())))
                .collect::<Result<_, _>>()?)
        })
        .unwrap();
    let wakes: Vec<(f64, Value)> =
        jobs.iter().map(|(_, j)| (j["scheduledTime"].as_f64().unwrap(), j["args"].clone())).collect();
    assert_eq!(wakes, vec![(until, json!([{ "ids": [first] }])), (until + DAY, json!([{ "ids": [second] }]))]);
    assert!(jobs.iter().all(|(_, j)| j["name"] == "inbox:wake" && j["state"]["kind"] == "pending"));

    // Not due yet: a wake run early changes nothing.
    let both = vec![first.clone(), second.clone()];
    w.app.store.write(|t| wake(t, &both).map_err(anyhow::Error::from)).unwrap();
    assert_eq!(w.row(&first)["snoozedUntil"].as_f64(), Some(until));

    // Its time comes, and the scheduler runs the first wake.
    let due = now_ms() - 1.0;
    w.patch(Table::Notifications, &first, json!({ "snoozedUntil": due }));
    w.patch(Table::ScheduledFunctions, &jobs[0].0, json!({ "scheduledTime": due }));
    crate::scheduler::run_due(&w.app, now_ms()).unwrap();
    let woken = w.row(&first);
    assert!(!woken.contains_key("snoozedUntil"));
    assert_eq!(woken["returnedAt"].as_f64(), Some(due));
    // The other is still snoozed for its own day.
    assert_eq!(w.row(&second)["snoozedUntil"].as_f64(), Some(until + DAY));
}

#[test]
fn a_group_snoozes_together_and_unsnoozing_brings_it_back() {
    let w = World::new("group-snooze");
    let bot = w.add_agent("cube-comms@rog");
    for _ in 0..3 {
        w.add_question(&bot, &w.me, "Approve this draft?", 0.0);
    }
    w.add_responses("Contact us", 2, false);
    let group: Vec<Value> = w.list(&w.owner).into_iter().filter(|i| i["source"]["kind"] == "agent").collect();
    assert_eq!(group.len(), 3);

    w.ok(&w.owner, "inbox:snooze", json!({ "workspaceId": w.ws, "ids": ids(&group), "until": now_ms() + DAY }));
    assert!(w.list(&w.owner).iter().all(|i| i["source"]["kind"] == "form"));
    assert_eq!(w.badge(&w.owner), 1);

    w.ok(&w.owner, "inbox:unsnooze", json!({ "workspaceId": w.ws, "ids": ids(&group) }));
    assert_eq!(w.list(&w.owner).len(), 5);
    assert_eq!(w.badge(&w.owner), 4);
}

#[test]
fn a_snooze_must_end_in_the_future_and_within_a_year_and_moving_an_item_to_done_ends_it() {
    let w = World::new("snooze-limits");
    w.add_inbox(&w.me, 1, false);
    let id = ids(&w.list(&w.owner))[0].clone();
    let e = w.refused(&w.owner, "inbox:snooze", json!({ "workspaceId": w.ws, "ids": [id], "until": now_ms() - 1.0 }));
    assert!(e.contains("future"), "{e}");
    let e = w.refused(
        &w.owner,
        "inbox:snooze",
        json!({ "workspaceId": w.ws, "ids": [id], "until": now_ms() + 400.0 * DAY }),
    );
    assert!(e.contains("year"), "{e}");
    let many = vec![id.clone(); 201];
    let e = w.refused(&w.owner, "inbox:snooze", json!({ "workspaceId": w.ws, "ids": many, "until": now_ms() + HOUR }));
    assert!(e.contains("At most 200"), "{e}");

    w.ok(&w.owner, "inbox:snooze", json!({ "workspaceId": w.ws, "ids": [id], "until": now_ms() + HOUR }));
    w.ok(&w.owner, "inbox:setDone", json!({ "id": id, "done": true }));
    // Back from Done, it is open and in the list, not still asleep.
    w.ok(&w.owner, "inbox:setDone", json!({ "id": id, "done": false }));
    assert_eq!(ids(&w.list(&w.owner)), vec![id.clone()]);
    // A done item cannot be snoozed.
    w.ok(&w.owner, "inbox:setDone", json!({ "id": id, "done": true }));
    assert_eq!(
        w.ok(&w.owner, "inbox:snooze", json!({ "workspaceId": w.ws, "ids": [id], "until": now_ms() + HOUR })),
        json!(0)
    );
}

#[test]
fn a_question_with_no_activity_for_seven_days_moves_to_older_and_stops_counting_nothing_is_deleted() {
    let w = World::new("older");
    let bot = w.add_agent("cube-comms@rog");
    let stale = w.add_question(&bot, &w.me, "Approve this draft?", STALE_AFTER_MS + HOUR);
    let fresh = w.add_question(&bot, &w.me, "Approve this draft?", STALE_AFTER_MS - HOUR);
    // Only questions go stale: a mention that old is still waiting where it was.
    let old = w.put(
        Table::Notifications,
        json!({ "workspaceId": w.ws, "recipientId": w.me, "kind": "mention", "title": "Old mention" }),
    );
    w.backdate(Table::Notifications, &old, 30.0 * DAY);

    let items = w.list(&w.owner);
    assert_eq!(items.len(), 3);
    let older: std::collections::HashMap<String, bool> =
        items.iter().map(|i| (i["n"]["_id"].as_str().unwrap().to_owned(), i["older"].as_bool().unwrap())).collect();
    assert_eq!(older, [(stale.clone(), true), (fresh, false), (old, false)].into_iter().collect());
    // The fresh question and the old mention count; the stale question does not.
    assert_eq!(w.badge(&w.owner), 2);
    assert!(!w.row(&stale).contains_key("doneAt"));

    // Once only stale questions are left, nothing needs the person.
    let waiting: Vec<Value> = items.into_iter().filter(|i| i["older"] == false).collect();
    w.ok(&w.owner, "inbox:markManyDone", json!({ "workspaceId": w.ws, "ids": ids(&waiting) }));
    assert_eq!(w.badge(&w.owner), 0);
    let left: Vec<Value> = w.list(&w.owner).iter().map(|i| i["older"].clone()).collect();
    assert_eq!(left, vec![json!(true)]);
}

#[test]
fn a_stale_question_that_comes_back_from_a_snooze_is_waiting_again_not_older() {
    let w = World::new("stale-back");
    let bot = w.add_agent("cube-comms@rog");
    // Asked nine days ago, snoozed on its sixth day for three days: back one day ago.
    let id = w.add_question(&bot, &w.me, "Approve this draft?", 9.0 * DAY);
    w.ok(&w.owner, "inbox:snooze", json!({ "workspaceId": w.ws, "ids": [id], "until": now_ms() + 3.0 * DAY }));
    w.patch(Table::Notifications, &id, json!({ "snoozedUntil": now_ms() - DAY }));
    let older = |w: &World| -> Vec<Value> { w.list(&w.owner).iter().map(|i| i["older"].clone()).collect() };
    assert_eq!(older(&w), vec![json!(false)]);
    assert_eq!(w.badge(&w.owner), 1);
    // Seven days after it came back with no one touching it, it goes Older like any other.
    w.backdate(Table::Notifications, &id, 16.0 * DAY);
    w.patch(Table::Notifications, &id, json!({ "snoozedUntil": now_ms() - 8.0 * DAY }));
    assert_eq!(older(&w), vec![json!(true)]);
    assert_eq!(w.badge(&w.owner), 0);
}

#[test]
fn a_stale_question_brought_back_early_from_a_snooze_is_waiting_again_not_older() {
    let w = World::new("stale-early");
    let bot = w.add_agent("cube-comms@rog");
    let id = w.add_question(&bot, &w.me, "Approve this draft?", STALE_AFTER_MS + DAY);
    let older = |w: &World| -> Vec<Value> { w.list(&w.owner).iter().map(|i| i["older"].clone()).collect() };
    assert_eq!(older(&w), vec![json!(true)]);

    w.ok(&w.owner, "inbox:snooze", json!({ "workspaceId": w.ws, "ids": [id], "until": now_ms() + DAY }));
    w.ok(&w.owner, "inbox:unsnooze", json!({ "workspaceId": w.ws, "ids": [id] }));
    // Bring back now is a return like the scheduled one: the week starts again.
    assert_eq!(older(&w), vec![json!(false)]);
    assert_eq!(w.badge(&w.owner), 1);
}

#[test]
fn mark_done_on_one_group_touches_that_group_alone_and_undo_brings_back_what_it_moved() {
    let w = World::new("done-group");
    let bot = w.add_agent("cube-comms@rog");
    for _ in 0..3 {
        w.add_question(&bot, &w.me, "Approve this draft?", 0.0);
    }
    w.add_responses("Contact us", 2, false);
    w.add_inbox(&w.me, 2, false);
    let items = w.list(&w.owner);
    let agent: Vec<Value> = items.iter().filter(|i| i["source"]["kind"] == "agent").cloned().collect();
    let others: Vec<Value> = items.iter().filter(|i| i["source"]["kind"] != "agent").cloned().collect();
    w.ok(
        &w.owner,
        "inbox:snooze",
        json!({ "workspaceId": w.ws, "ids": [others[0]["n"]["_id"]], "until": now_ms() + DAY }),
    );

    let at = w.ok(&w.owner, "inbox:markManyDone", json!({ "workspaceId": w.ws, "ids": ids(&agent) }));
    assert_eq!(sorted(ids(&w.list(&w.owner))), sorted(ids(&others[1..])));
    let done = w.ok(&w.owner, "inbox:list", json!({ "workspaceId": w.ws, "done": true }));
    assert_eq!(done.as_array().unwrap().len(), 3);
    // The snoozed item is still snoozed, not done.
    assert_eq!(w.snoozed(&w.owner).len(), 1);

    w.ok(&w.owner, "inbox:restoreDone", json!({ "workspaceId": w.ws, "at": at }));
    assert_eq!(w.list(&w.owner).len(), items.len() - 1);
}

#[test]
fn undo_works_through_more_than_one_page_and_is_refused_once_the_items_have_been_done_a_while() {
    let w = World::new("undo-pages");
    w.add_inbox(&w.me, 250, false);
    let all = ids(&w.list(&w.owner));
    assert_eq!(all.len(), 250);
    let mut stamps = vec![w.ok(&w.owner, "inbox:markManyDone", json!({ "workspaceId": w.ws, "ids": all[..200] }))];
    stamps.push(w.ok(&w.owner, "inbox:markManyDone", json!({ "workspaceId": w.ws, "ids": all[200..] })));
    assert_eq!(w.open_count(&w.me), 0);
    stamps.dedup();
    for at in stamps {
        let mut more = true;
        for _ in 0..10 {
            if !more {
                break;
            }
            more = w.ok(&w.owner, "inbox:restoreDone", json!({ "workspaceId": w.ws, "at": at })).as_bool().unwrap();
        }
        assert!(!more);
    }
    assert_eq!(w.open_count(&w.me), 250);

    let at = now_ms() - HOUR;
    w.put(
        Table::Notifications,
        json!({ "recipientId": w.me, "workspaceId": w.ws, "kind": "mention", "title": "Old", "doneAt": at, "readAt": at }),
    );
    let e = w.refused(&w.owner, "inbox:restoreDone", json!({ "workspaceId": w.ws, "at": at }));
    assert!(e.contains("Too late to undo"), "{e}");
}

#[test]
fn one_person_cannot_snooze_unsnooze_read_or_finish_anothers_items() {
    let w = World::new("not-yours");
    let (priya, priya_me) = w.join("priya");
    w.add_inbox(&w.me, 2, false);
    w.add_inbox(&priya_me, 1, false);
    let mine = ids(&w.list(&w.owner));
    let hers = ids(&w.list(&priya));
    w.ok(&w.owner, "inbox:snooze", json!({ "workspaceId": w.ws, "ids": [mine[0]], "until": now_ms() + DAY }));

    // Priya names Rohan's items, one snoozed and one open: nothing of his changes.
    assert_eq!(
        w.ok(&priya, "inbox:snooze", json!({ "workspaceId": w.ws, "ids": mine, "until": now_ms() + HOUR })),
        json!(0)
    );
    w.ok(&priya, "inbox:unsnooze", json!({ "workspaceId": w.ws, "ids": mine }));
    w.ok(&priya, "inbox:markManyDone", json!({ "workspaceId": w.ws, "ids": mine }));
    w.ok(&priya, "inbox:markManyRead", json!({ "workspaceId": w.ws, "ids": mine }));
    assert!(w.refused(&priya, "inbox:setDone", json!({ "id": mine[1], "done": true })).contains("Not yours"));
    assert!(w.refused(&priya, "inbox:markRead", json!({ "id": mine[1] })).contains("Not yours"));
    let rows: Vec<Doc> = mine.iter().map(|id| w.row(id)).collect();
    for r in &rows {
        assert!(!r.contains_key("doneAt") && !r.contains_key("readAt"), "{r:?}");
    }
    assert!(rows[0]["snoozedUntil"].as_f64().unwrap() > now_ms() + HOUR);
    assert!(!rows[1].contains_key("snoozedUntil"));

    // And Rohan's snooze never reached hers.
    assert_eq!(ids(&w.list(&priya)), hers);
    assert!(w.snoozed(&priya).is_empty());
    assert_eq!(w.badge(&priya), 1);
}

#[test]
fn snoozed_items_do_not_use_up_the_page_the_visible_ones_behind_them_are_still_listed_and_counted() {
    let w = World::new("asleep-page");
    w.add_inbox(&w.me, 3, false);
    // Newer than the three, and more of them than a page holds.
    let until = now_ms() + DAY;
    w.app
        .store
        .write(|t| {
            for i in 0..OPEN_LIMIT + 1 {
                t.insert(
                    Table::Notifications,
                    fields(json!({ "workspaceId": w.ws, "recipientId": w.me, "kind": "mention",
                                   "title": format!("Asleep {i}"), "snoozedUntil": until })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let mut titles: Vec<String> =
        w.list(&w.owner).iter().map(|i| str_of(i["n"].as_object().unwrap(), "title").to_owned()).collect();
    titles.sort();
    assert_eq!(titles, vec!["Item 0", "Item 1", "Item 2"]);
    assert_eq!(w.badge(&w.owner), 3);
    assert_eq!(w.snoozed(&w.owner).len(), OPEN_LIMIT);
}

#[test]
fn items_ticked_on_the_done_tab_go_back_to_open_together_and_only_the_callers_own_done_ones_move() {
    let w = World::new("reopen");
    let (priya, priya_me) = w.join("priya");
    w.add_notices(&w.me, 0, 3);
    w.add_notices(&priya_me, 0, 1);
    let mine = ids(&w.list(&w.owner));
    let theirs = ids(&w.list(&priya));
    w.ok(&w.owner, "inbox:markManyDone", json!({ "workspaceId": w.ws, "ids": [mine[0], mine[1]] }));
    w.ok(&priya, "inbox:markManyDone", json!({ "workspaceId": w.ws, "ids": theirs }));

    // mine[2] was never done and Priya's is hers: neither counts.
    let named: Vec<&String> = mine.iter().chain(&theirs).collect();
    assert_eq!(w.ok(&w.owner, "inbox:reopenMany", json!({ "workspaceId": w.ws, "ids": named })), json!(2));
    assert_eq!(w.open_count(&w.me), 3);
    assert_eq!(w.ok(&w.owner, "inbox:list", json!({ "workspaceId": w.ws, "done": true })), json!([]));
    assert_eq!(w.open_count(&priya_me), 0);
    let many = vec![mine[0].clone(); 201];
    let e = w.refused(&w.owner, "inbox:reopenMany", json!({ "workspaceId": w.ws, "ids": many }));
    assert!(e.contains("At most 200"), "{e}");
}

#[test]
fn the_rules_the_page_shares_read_the_item_as_today() {
    let n = |v: Value| fields(v);
    assert!(is_snoozed(&n(json!({ "snoozedUntil": 10 })), 9.0));
    assert!(!is_snoozed(&n(json!({ "snoozedUntil": 10 })), 10.0));
    assert_eq!(
        super::form_of(&n(json!({ "kind": "form_response", "title": "New response to Contact" }))).as_deref(),
        Some("Contact")
    );
    assert_eq!(super::form_of(&n(json!({ "kind": "form_response", "title": "Contact" }))).as_deref(), Some("Contact"));
    assert_eq!(
        super::form_of(&n(json!({ "kind": "comment", "title": "New response to X", "docId": "d" }))).as_deref(),
        Some("X")
    );
    assert_eq!(
        super::form_of(&n(json!({ "kind": "comment", "title": "New response to X", "docId": "d", "issueId": "i" }))),
        None
    );
}

#[test]
fn only_open_questions_wait_on_the_person_read_or_not_but_not_snoozed_done_older_or_for_someone_else() {
    let w = World::new("waiting");
    let bot = w.add_agent("cube-comms@rog");
    // An unread FYI item gives a count, but nothing waits.
    w.add_notices(&w.me, 0, 1);
    assert_eq!(w.badge(&w.owner), 1);
    assert_eq!(w.waiting(&w.owner), 0);

    let asked = w.add_question(&bot, &w.me, "Approve this draft?", 0.0);
    assert_eq!(w.waiting(&w.owner), 1);
    // Reading a question does not answer it.
    w.ok(&w.owner, "inbox:markRead", json!({ "id": asked }));
    assert_eq!(w.waiting(&w.owner), 1);

    w.add_question(&bot, &w.me, "Approve this draft?", STALE_AFTER_MS + HOUR);
    let later = w.add_question(&bot, &w.me, "Approve this draft?", 0.0);
    w.ok(&w.owner, "inbox:snooze", json!({ "workspaceId": w.ws, "ids": [later], "until": now_ms() + DAY }));
    let (priya, priya_me) = w.join("priya");
    w.add_question(&bot, &priya_me, "Approve this draft?", 0.0);
    assert_eq!(w.waiting(&w.owner), 1);
    assert_eq!(w.waiting(&priya), 1);

    w.ok(&w.owner, "inbox:setDone", json!({ "id": asked, "done": true }));
    assert_eq!(w.waiting(&w.owner), 0);
    assert_eq!(w.waiting(&person("bob")), 0);
}

#[test]
fn the_badge_counts_individual_questions_even_after_reading_them() {
    let w = World::new("waiting-groups");
    let bot = w.add_agent("scout");
    let other = w.add_agent("planner");
    let first = w.add_question(&bot, &w.me, "Which venue?", 0.0);
    let second = w.add_question(&bot, &w.me, "Which venue?", 0.0);
    let third = w.add_question(&other, &w.me, "Which date?", 0.0);
    w.add_question(&bot, &w.me, "Old question?", STALE_AFTER_MS + DAY);
    assert_eq!(w.badge(&w.owner), 3);
    assert_eq!(w.waiting(&w.owner), 3);
    w.ok(&w.owner, "inbox:markManyRead", json!({ "workspaceId": w.ws, "ids": [first, second, third] }));
    assert_eq!(w.badge(&w.owner), 0);
    assert_eq!(w.waiting(&w.owner), 3);
    w.ok(&w.owner, "inbox:snooze", json!({ "workspaceId": w.ws, "ids": [first, second], "until": now_ms() + DAY }));
    assert_eq!(w.waiting(&w.owner), 1);
    w.ok(&w.owner, "inbox:unsnooze", json!({ "workspaceId": w.ws, "ids": [first, second] }));
    assert_eq!(w.waiting(&w.owner), 3);
    assert_eq!(w.badge(&w.owner), 2);
}

#[test]
fn the_badge_stops_at_the_same_open_page_as_the_inbox() {
    let w = World::new("badge-page");
    let bot = w.add_agent("scout");
    w.add_question(&bot, &w.me, "Which venue?", HOUR);
    w.add_notices(&w.me, OPEN_LIMIT, 0);
    assert_eq!(w.list(&w.owner).len(), OPEN_LIMIT);
    assert_eq!((w.badge(&w.owner), w.waiting(&w.owner)), (0, 0));
}

#[test]
fn the_badge_counts_each_question_once_alongside_unread_mentions() {
    let w = World::new("badge-mixed");
    let bot = w.add_agent("scout");
    w.add_notices(&w.me, 1, 1);
    let read = w.add_question(&bot, &w.me, "Which venue?", 0.0);
    w.ok(&w.owner, "inbox:markRead", json!({ "id": read }));
    let counts = |who: &Identity| w.ok(who, "inbox:badgeCounts", json!({ "workspaceId": w.ws }));
    assert_eq!(counts(&person("outside")), json!({ "unreadOther": 0, "waiting": 0 }));
    assert_eq!(counts(&w.owner), json!({ "unreadOther": 1, "waiting": 1 }));
    w.add_question(&bot, &w.me, "Which date?", 0.0);
    w.add_question(&bot, &w.me, "Old question?", STALE_AFTER_MS + DAY);
    assert_eq!(counts(&w.owner), json!({ "unreadOther": 1, "waiting": 2 }));
    assert_eq!((w.badge(&w.owner), w.waiting(&w.owner)), (2, 2));
}

/// The list and the badge read each thing once, however many items name it, and a page or a board without its words.
#[test]
fn what_items_name_is_read_once_and_never_for_its_words() {
    let w = World::new("inbox-named");
    let bot = w.add_agent("scout");
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
    let issue = w.ok(&w.owner, "issues:create", json!({ "projectId": project, "title": "Ship it" }))["id"].clone();
    let page = w.ok(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "title": "Plan" }));
    let board = w.ok(&w.owner, "boards:create", json!({ "workspaceId": w.ws, "name": "Map" }));
    let about = |copies: usize| {
        for _ in 0..copies {
            for thing in [json!({ "issueId": issue }), json!({ "docId": page }), json!({ "boardId": board })] {
                let mut n = json!({ "recipientId": w.me, "workspaceId": w.ws, "actorId": bot, "kind": "mention", "title": "Look" });
                n.as_object_mut().unwrap().extend(thing.as_object().unwrap().clone());
                w.put(Table::Notifications, n);
            }
            w.add_question(&bot, &w.me, "Which venue?", 0.0);
        }
    };
    let work = |path: &str| {
        let Some(Run::Query(asked)) = crate::functions::find(path, "query") else { panic!("{path}") };
        let ran = krnl_store::test_support::statements(&w.app.store, |r| {
            asked(&Ctx::new(&w.app, &w.owner), r, json!({ "workspaceId": w.ws })).unwrap();
            Ok(())
        });
        let (_, bytes) = krnl_store::test_support::decoded(|| w.ok(&w.owner, path, json!({ "workspaceId": w.ws })));
        (ran.unwrap(), bytes)
    };
    about(1);
    let few = ["inbox:list", "inbox:badgeCounts"].map(work);
    let sources = |rows: &[Value]| rows.iter().map(|r| r["source"]["name"].clone()).collect::<Vec<_>>();
    assert_eq!(sources(&w.list(&w.owner)), ["scout", "Look", "scout", "Ship it"].map(Value::from));
    w.patch(Table::Docs, page.as_str().unwrap(), json!({ "markdown": "word ".repeat(50_000) }));
    w.patch(Table::Boards, board.as_str().unwrap(), json!({ "board": "x".repeat(250_000) }));
    for ((_, before), path) in few.iter().zip(["inbox:list", "inbox:badgeCounts"]) {
        let (_, after) = work(path);
        assert!(after < before + 2_000, "{path}: {after} bytes, {before} with nothing written");
    }
    // Nine more of each, and only the new questions are messages of their own.
    about(9);
    for ((before, _), path) in few.iter().zip(["inbox:list", "inbox:badgeCounts"]) {
        let (after, _) = work(path);
        let of = |ran: &[String], table: &str| ran.iter().filter(|sql| sql.contains(&format!("from {table} "))).count();
        for table in ["issues", "page_heads", "boards", "channels", "members"] {
            assert_eq!(of(&after, table), of(before, table), "{path} on {table}: {after:#?}");
        }
        assert_eq!(of(&after, "messages"), 10, "{path}: {after:#?}");
    }
}
