//! hub/convex/agentLive.ts's feed: the feed parts of the TypeScript tests that read it
//! (agentApi.test.ts:134 is with the rest of that test in agent_api/tests.rs), and agentLive.ts's
//! own rules, with the sessionPush parts of sessionPush.test.ts. Setup for actions not yet ported
//! is put in the store as today's functions write it, as the TypeScript tests do with `t.run`.

use std::time::Duration;

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use serde_json::{json, Value};

use crate::functions::agent_api::tests::{sha256, Studio, World};
use crate::functions::agent_dispatch::{dispatch, Dispatch, Reply, Session};
use crate::functions::{self as f, now_ms, Run};
use crate::rpc::{Ctx, Identity};

/// A live query, as a device's client calls it.
fn live(w: &World, path: &str, args: Value) -> AppResult<Value> {
    let Some(Run::Query(q)) = f::find(path, "query") else { panic!("{path} is not a query") };
    let ctx = Ctx::new(&w.app, &w.app.identity);
    w.app.store.read(|r| Ok(q(&ctx, r, args).map(Visible::into_inner))).unwrap()
}

fn refusal(answer: AppResult<Value>) -> (String, String) {
    match answer {
        Err(AppError::App { code, message }) => (code.to_string(), message),
        other => panic!("not refused: {other:?}"),
    }
}

fn wheres(feed: &Value) -> Vec<String> {
    feed.as_array().unwrap().iter().map(|m| m["where"].as_str().unwrap().to_owned()).collect()
}

fn ids(feed: &Value) -> Vec<String> {
    feed.as_array().unwrap().iter().map(|m| m["id"].as_str().unwrap().to_owned()).collect()
}

/// When a message was made: what a client moves `since` to.
fn made_at(w: &World, message: &str) -> f64 {
    let m = w.app.store.read(|r| r.get(Table::Messages, message)).unwrap().unwrap();
    m["_creationTime"].as_f64().unwrap()
}

// TS: folders.test.ts:71, for the live feed. Folders and who sees them are T1's to port, so the folder
// is put in the store as folders.ts `create` and `setAccess` write it.
#[test]
fn a_channel_in_a_folder_restricted_to_others_stays_out_of_the_feed_until_it_is_opened() {
    let w = World::new("feed-folder");
    let s = w.studio("KRNL");
    let res = w.project(&s, "ResumeGuru");
    let (_, key) = w.key(&s, "MacBook");
    let token = w.raw_key("MacBook");
    w.ok(&key, "codex@mac", "checkin", json!({}));
    let ops = w.put(
        Table::Folders,
        json!({ "workspaceId": s.ws, "projectId": res, "name": "Admin", "order": 1, "restrictedTo": [s.owner] }),
    );
    let payroll =
        w.ui("channels:create", json!({ "workspaceId": s.ws, "projectId": res, "folderId": ops, "name": "payroll" }));
    w.send(&s, payroll.as_str().unwrap(), "salary bands are in", &[]);
    let feed = || live(&w, "agentLive:feed", json!({ "token": token, "agent": "codex@mac", "since": 0 })).unwrap();

    assert!(!wheres(&feed()).contains(&"ResumeGuru / Admin #payroll".to_owned()));
    // setAccess with `members: null`: open to everyone who sees the project.
    w.patch(Table::Folders, &ops, json!({ "restrictedTo": null }));
    assert!(wheres(&feed()).contains(&"ResumeGuru / Admin #payroll".to_owned()));
}

// agentLive.ts:16 liveAgent: the key is checked as the agent API checks it (agentApi.ts existingAgent),
// and the agent must have called before. A run's own token, which `/api/agent` takes, is not a key here.
#[test]
fn the_feed_refuses_a_wrong_key_a_run_token_a_name_that_never_called_and_an_archived_agent() {
    let w = World::new("feed-refusals");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    let token = w.raw_key("Test device");
    let feed =
        |token: &str, agent: &str| live(&w, "agentLive:feed", json!({ "token": token, "agent": agent, "since": 0 }));
    let not_valid = ("unauthorized".to_owned(), "That key is not valid".to_owned());

    assert_eq!(refusal(feed("atlas_wrong", "codex@test")), not_valid);
    assert_eq!(
        refusal(feed(&token, "codex@test")),
        ("not_found".to_owned(), "Call checkin once as \"codex@test\" before subscribing".to_owned())
    );

    w.ok(&key, "codex@test", "checkin", json!({}));
    let codex = w.member(&s, "codex@test");
    assert!(feed(&token, "codex@test").unwrap().is_array());
    w.put(
        Table::Runs,
        json!({ "workspaceId": s.ws, "agentId": codex, "status": "running", "tokenHash": sha256("atlas_run_token") }),
    );
    assert_eq!(refusal(feed("atlas_run_token", "codex@test")), not_valid);

    w.patch(Table::Members, &codex, json!({ "archivedAt": 1_700_000_000_000.0, "archivedBy": s.owner }));
    assert_eq!(
        refusal(feed(&token, "codex@test")),
        (
            "forbidden".to_owned(),
            "codex@test is archived here. An owner or admin can restore it on the Agents page.".to_owned()
        )
    );
}

// agentLive.ts:25 feed: what is newer than `since`, in the project named when there is one, at most 50,
// each text cut to `maxText` (2000 when left out, never under 200 or over 20000).
#[test]
fn the_feed_reads_what_is_newer_in_the_project_named_with_long_texts_cut() {
    let w = World::new("feed-reads");
    let s = w.studio("Atlas");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "Test device");
    let token = w.raw_key("Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let general = w.channel(&s, None);
    let in_vale = w.channel(&s, Some(&vale));
    let before = w.send(&s, &general, "before", &[]);
    let since = made_at(&w, &before);
    std::thread::sleep(Duration::from_millis(2));
    let long = w.send(&s, &general, &"x".repeat(3000), &[]);
    let there = w.send(&s, &in_vale, "in Vale", &[]);
    let feed = |more: Value| {
        let mut a = json!({ "token": token, "agent": "codex@test", "since": since });
        a.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        live(&w, "agentLive:feed", a).unwrap()
    };
    let text_of = |feed: &Value, id: &str| {
        let m = feed.as_array().unwrap().iter().find(|m| m["id"] == json!(id)).unwrap().clone();
        m["text"].as_str().unwrap().chars().count()
    };

    let all = feed(json!({}));
    assert_eq!(ids(&all), [long.clone(), there.clone()]);
    assert_eq!(text_of(&all, &long), 2001, "2000 characters and the ellipsis");
    assert_eq!(ids(&feed(json!({ "project": "Vale" }))), [there]);
    assert_eq!(text_of(&feed(json!({ "maxText": 10 })), &long), 201);
    assert_eq!(text_of(&feed(json!({ "maxText": 50000 })), &long), 3000);

    for i in 0..55 {
        w.send(&s, &general, &format!("note {i}"), &[]);
    }
    let first = feed(json!({}));
    assert_eq!(first.as_array().unwrap().len(), 50);
    assert_eq!(ids(&first)[0], long, "the earliest after `since` first, so the next read starts from the last");
    // `since: 0` reaches `messages` as "0", which V8 reads as 1 January 2000: the earliest 50 since
    // then, so a client starting from 0 misses none, not the latest 50.
    let from_zero = live(&w, "agentLive:feed", json!({ "token": token, "agent": "codex@test", "since": 0 })).unwrap();
    assert_eq!(from_zero.as_array().unwrap().len(), 50);
    assert_eq!(ids(&from_zero)[0], before);
}

const A: &str = "7f3a91c2-0d4e-4b6a-9c1f-2e5d8a7b6c40";
const B: &str = "c0d4e5f6-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const AGENT: &str = "claude-code@rog";

/// A call carrying the CLI's own session through the dispatcher.
fn session_call(w: &World, key: &str, id: &str, action: &str, args: Value) -> Value {
    let answer = dispatch(
        &w.app,
        &Dispatch {
            token_hash: key,
            agent: AGENT,
            action,
            args: &args,
            arg_keys: args.as_object().map(|a| a.keys().cloned().collect()).unwrap_or_default(),
            grant_token_hash: None,
            session: Some(Session { cli: "claude".into(), id: id.into(), cwd: None }),
        },
    );
    let Reply::Result(value) = answer else { panic!("{action}: {answer:?}") };
    value
}

/// A check-in carrying the CLI's own session through the dispatcher.
fn session_checkin(w: &World, key: &str, id: &str) -> Value {
    session_call(w, key, id, "checkin", json!({}))
}

struct Push {
    w: World,
    s: Studio,
    key_id: String,
    key: String,
    token: String,
    agent: String,
    channel: String,
}

impl Push {
    fn new() -> Self {
        let w = World::new("session-push");
        let s = w.studio("KRNL");
        let project = w.project(&s, "Push");
        let (key_id, key) = w.key(&s, "ROG");
        let token = w.raw_key("ROG");
        session_checkin(&w, &key, A);
        session_checkin(&w, &key, B);
        let agent = w.member(&s, AGENT);
        let channel = w.channel(&s, Some(&project));
        Self { w, s, key_id, key, token, agent, channel }
    }

    fn pushed(&self, id: &str, since: f64) -> Value {
        live(
            &self.w,
            "agentLive:sessionPush",
            json!({ "token": self.token, "agent": AGENT, "session": id, "since": since }),
        )
        .unwrap()
    }

    fn say(&self, text: &str) -> String {
        self.w.send(&self.s, &self.channel, &format!("<@{}>#7f3a {text}", self.agent), &[&self.agent])
    }
}

fn previews(pushed: &Value) -> Vec<&str> {
    pushed.as_array().unwrap().iter().map(|n| n["preview"].as_str().unwrap()).collect()
}

// TS: hub/convex/liveSessions.test.ts:114 (another session's open notices cannot consume the push budget).
#[test]
fn a_different_session_cannot_consume_the_push_budget() {
    let p = Push::new();
    let session = |id| p.w.id_of(Table::LiveSessions, &[("agentId", json!(p.agent)), ("cliSessionId", json!(id))]);
    let mine = session(A);
    let sibling = session(B);
    let since = now_ms() - 1000.0;
    let notice = |session_id: &str| {
        json!({
            "workspaceId": p.s.ws, "recipientId": p.agent, "actorId": p.s.owner,
            "kind": "mention", "title": "An inbox item", "sessionId": session_id,
        })
    };
    let expected =
        p.w.app
            .store
            .write(|w| {
                for _ in 0..501 {
                    w.insert(Table::Notifications, crate::functions::fields(notice(&sibling)))?;
                }
                let mut done = notice(&mine);
                done["doneAt"] = json!(now_ms());
                w.insert(Table::Notifications, crate::functions::fields(done))?;
                w.insert(Table::Notifications, crate::functions::fields(notice(&mine)))
            })
            .unwrap();
    let found = p.pushed(A, since);
    assert_eq!(ids(&found), [expected]);
    assert_eq!(p.pushed(A, found[0]["at"].as_f64().unwrap()), json!([]));
}

// TS: sessionPush.test.ts:48
#[test]
fn the_owners_message_is_pushed_only_into_its_named_session_and_a_shared_mention_pushes_nowhere() {
    let p = Push::new();
    p.say("rebase onto main, please");
    assert_eq!(previews(&p.pushed(A, 0.0)), ["@claude-code@rog#7f3a rebase onto main, please"]);
    assert_eq!(p.pushed(B, 0.0), json!([]));
    // A mention of the agent as a whole is shared: it waits for check-in, and pushes nowhere.
    p.w.send(&p.s, &p.channel, &format!("<@{}> anyone free?", p.agent), &[&p.agent]);
    assert_eq!(p.pushed(A, 0.0).as_array().unwrap().len(), 1);
    assert_eq!(p.pushed(B, 0.0), json!([]));
}

// TS: sessionPush.test.ts:62. runLimits.update stores its settings on the key as runSettings.
#[test]
fn another_persons_message_waits_in_the_inbox_until_the_owner_lets_them_push() {
    let p = Push::new();
    let user = p.w.put(Table::Users, json!({ "tokenIdentifier": "local|priya", "name": "Priya" }));
    let priya = p.w.put(
        Table::Members,
        json!({ "workspaceId": p.s.ws, "userId": user, "kind": "human", "name": "Priya", "role": "member" }),
    );
    // rooms.enter gives a member a workspace-wide grant.
    p.w.put(
        Table::Grants,
        json!({ "workspaceId": p.s.ws, "memberId": priya, "perms": crate::access::Perms::ALL_EDIT }),
    );
    let identity = Identity { token_identifier: "local|priya".into(), name: "Priya".into(), email: String::new() };
    p.w.ui_as(
        &identity,
        "messages:send",
        json!({ "channelId": p.channel, "body": format!("<@{}>#7f3a can you look at my branch?", p.agent) }),
    )
    .unwrap();
    assert_eq!(p.pushed(A, 0.0), json!([]));
    // It is still in the session's inbox.
    let checkin = session_checkin(&p.w, &p.key, A);
    let waiting = checkin["waiting"].as_array().unwrap();
    assert_eq!(waiting.iter().map(|n| n["for"].as_str().unwrap()).collect::<Vec<_>>(), ["this session"]);
    p.w.patch(Table::ApiKeys, &p.key_id, json!({ "runSettings": { "push": [priya] } }));
    assert_eq!(previews(&p.pushed(A, 0.0)), ["@claude-code@rog#7f3a can you look at my branch?"]);
}

// TS: sessionPush.test.ts:80
#[test]
fn the_owners_agent_can_push_a_message_into_its_sibling_session() {
    let p = Push::new();
    let text = "@claude-code@rog#7f3a the migration is merged";
    session_call(&p.w, &p.key, B, "post", json!({ "channel": "general", "project": "Push", "text": text }));
    assert_eq!(previews(&p.pushed(A, 0.0)), ["@claude-code@rog#7f3a the migration is merged"]);
    assert_eq!(p.pushed(B, 0.0), json!([]));
}

// TS: sessionPush.test.ts:86
#[test]
fn only_new_undone_items_are_pushed_and_the_device_key_is_required() {
    let p = Push::new();
    p.say("first");
    let first = p.pushed(A, 0.0)[0].clone();
    std::thread::sleep(Duration::from_millis(2));
    p.say("second");
    assert_eq!(previews(&p.pushed(A, first["at"].as_f64().unwrap())), ["@claude-code@rog#7f3a second"]);
    session_call(&p.w, &p.key, A, "done", json!({ "id": first["id"] }));
    assert_eq!(previews(&p.pushed(A, 0.0)), ["@claude-code@rog#7f3a second"]);
    let wrong = live(
        &p.w,
        "agentLive:sessionPush",
        json!({ "token": "atlas_wrong", "agent": AGENT, "session": A, "since": 0 }),
    );
    assert_eq!(refusal(wrong), ("unauthorized".to_owned(), "That key is not valid".to_owned()));
}

// TS: sessionPush.test.ts:131, for sessionPush. session_waiting is a separate action.
#[test]
fn an_item_in_an_archived_channel_is_no_longer_pushed() {
    let p = Push::new();
    p.say("in a channel about to close");
    assert_eq!(p.pushed(A, 0.0).as_array().unwrap().len(), 1);
    p.w.patch(Table::Channels, &p.channel, json!({ "archivedAt": now_ms() }));
    assert_eq!(p.pushed(A, 0.0), json!([]));
}

// TS: agentLive.ts:104 sessionPush
#[test]
fn a_session_id_the_agent_never_called_with_has_nothing_to_push() {
    let p = Push::new();
    p.say("for the known session");
    assert_eq!(p.pushed("019a1801-50a0-7df2-89f5-c10200fb2e06", 0.0), json!([]));
}

// agentLive.ts:16 liveAgent with `runner`: runnerWatch takes the device key itself, and the agent it
// names must have called once.
#[test]
fn runner_watch_refuses_a_wrong_key_and_an_agent_that_never_called() {
    let w = World::new("watch-refusals");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    let token = w.raw_key("Test device");
    let watch = |token: &str| {
        live(&w, "agentLive:runnerWatch", json!({ "token": token, "agent": "claude-code@rog", "device": "rog" }))
    };
    assert_eq!(refusal(watch("atlas_wrong")), ("unauthorized".to_owned(), "That key is not valid".to_owned()));
    assert_eq!(
        refusal(watch(&token)),
        ("not_found".to_owned(), "Call checkin once as \"claude-code@rog\" before subscribing".to_owned())
    );
    w.ok(&key, "claude-code@rog", "checkin", json!({}));
    assert_eq!(watch(&token).unwrap(), json!({ "queued": [], "cancelled": [], "update": null }));
}

/// A device whose runner watches as claude-code@rog, and a second device in the same workspace.
struct Watch {
    w: World,
    s: Studio,
    key_id: String,
    token: String,
    host: String,
}

impl Watch {
    fn new(name: &str) -> Watch {
        let w = World::new(name);
        let s = w.studio("Atlas");
        let (key_id, key) = w.key(&s, "ROG");
        w.ok(&key, "claude-code@rog", "checkin", json!({}));
        let host = w.member(&s, "claude-code@rog");
        Watch { token: w.raw_key("ROG"), w, s, key_id, host }
    }

    fn watch(&self) -> Value {
        let args = json!({ "token": self.token, "agent": "claude-code@rog", "device": "rog" });
        live(&self.w, "agentLive:runnerWatch", args).unwrap()
    }

    /// A run as runs.ts `start` and the runner's claim leave it, with `extra` on top.
    fn run(&self, agent: &str, extra: Value) -> String {
        let mut run = json!({ "workspaceId": self.s.ws, "agentId": agent, "prompt": "Task", "status": "queued",
                              "requestedBy": self.s.owner, "starterId": self.s.owner, "deviceKeyId": self.key_id,
                              "expiresAt": now_ms() + 3_600_000.0 });
        run.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        self.w.put(Table::Runs, run)
    }

    /// Another agent on this device, as agents.ts `createAgent` or a first call makes one.
    fn agent(&self, name: &str, extra: Value) -> String {
        let mut agent = json!({ "workspaceId": self.s.ws, "kind": "agent", "name": name, "role": "member",
                                "agent": { "keyId": self.key_id, "runtime": "claude-code" } });
        agent.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        self.w.put(Table::Members, agent)
    }
}

fn queued_ids(watch: &Value) -> Vec<&str> {
    watch["queued"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap()).collect()
}

// TS: agentLive.ts:51 runnerWork: queued runs for the device's agents, each with when it expires,
// and only those that can still start.
#[test]
fn runner_watch_lists_the_devices_queued_runs_but_not_expired_ones_or_another_devices() {
    let d = Watch::new("watch-queued");
    let named = d.agent("Scout", json!({}));
    let first = d.run(&d.host, json!({}));
    let second = d.run(&named, json!({}));
    d.run(&d.host, json!({ "expiresAt": now_ms() - 1.0 }));
    d.run(&d.host, json!({ "status": "running" }));
    let (_, other) = d.w.key(&d.s, "MacBook");
    d.w.ok(&other, "codex@mac", "checkin", json!({}));
    d.run(&d.w.member(&d.s, "codex@mac"), json!({}));

    let watch = d.watch();
    assert_eq!(queued_ids(&watch), vec![first.as_str(), second.as_str()]);
    let expires = d.w.app.store.read(|r| r.get(Table::Runs, &first)).unwrap().unwrap()["expiresAt"].clone();
    assert_eq!(watch["queued"][0], json!({ "id": first, "expiresAt": expires, "direct": true }));
    // One that waits for another run is not to be claimed until a poll says so.
    d.w.patch(Table::Runs, &first, json!({ "waiting": "Waiting for another run on this device to end." }));
    assert_eq!(d.watch()["queued"][0].get("direct"), None);
}

// TS: hub/convex/agents.test.ts:384
#[test]
fn runner_watch_names_no_run_its_poll_would_refuse_as_moved_here_or_out_of_its_agents_sight() {
    let d = Watch::new("watch-refused");
    let plain = d.run(&d.host, json!({}));
    let (other, _) = d.w.key(&d.s, "MacBook");
    let priya =
        d.w.put(Table::Members, json!({ "workspaceId": d.s.ws, "kind": "human", "name": "Priya", "role": "member" }));
    let moved = d.run(&d.host, json!({ "deviceKeyId": other, "requestedBy": priya, "starterId": priya }));
    let project = d.w.project(&d.s, "Vale");
    let folder =
        d.w.ui("folders:create", json!({ "projectId": project, "name": "Restricted" })).as_str().unwrap().to_owned();
    d.w.ui("folders:setAccess", json!({ "folderId": folder, "members": [] }));
    let issue = d.w.put(
        Table::Issues,
        json!({ "workspaceId": d.s.ws, "projectId": project, "folderId": folder, "title": "Salary review",
                "number": 1, "status": "todo" }),
    );
    let hidden = d.run(&d.host, json!({ "issueId": issue, "projectId": project }));
    assert_eq!(queued_ids(&d.watch()), vec![plain.as_str()]);
    for refused in [&moved, &hidden] {
        let run = d.w.app.store.read(|r| r.get(Table::Runs, refused)).unwrap().unwrap();
        assert_eq!(run["status"], "queued");
    }
}

// TS: agentLive.ts:57: archived agents are offered nothing, and do not use up the 200.
#[test]
fn archived_agents_are_passed_over_without_using_up_the_two_hundred() {
    let d = Watch::new("watch-archived");
    let gone = d.agent("Gone", json!({ "archivedAt": now_ms() }));
    d.run(&gone, json!({}));
    for i in 0..200 {
        d.agent(&format!("Old {i}"), json!({ "archivedAt": now_ms() }));
    }
    let late = d.agent("Late", json!({}));
    let run = d.run(&late, json!({}));
    assert_eq!(queued_ids(&d.watch()), vec![run.as_str()]);
}

// TS: agentLive.ts:73: this key's cancelled runs that have not ended, whichever agent they are for.
#[test]
fn runner_watch_lists_this_keys_cancelled_runs_until_they_end() {
    let d = Watch::new("watch-cancelled");
    let cancelled = d.run(&d.host, json!({ "status": "cancelled", "deviceKeyId": d.key_id }));
    d.run(&d.host, json!({ "status": "cancelled", "deviceKeyId": d.key_id, "endedAt": now_ms() }));
    let (other, _) = d.w.key(&d.s, "MacBook");
    d.run(&d.host, json!({ "status": "cancelled", "deviceKeyId": other }));
    assert_eq!(d.watch()["cancelled"], json!([cancelled]));
    d.w.patch(Table::Runs, &cancelled, json!({ "endedAt": now_ms() }));
    assert_eq!(d.watch()["cancelled"], json!([]));
}

// TS: agentLive.ts:64 and :74: at most 20 queued runs for each agent and 50 cancelled runs, a removed
// agent's runs are not the device's (lib/access.ts keyAgents), and a run whose end is written, at 0
// too, is no longer waiting to be stopped (`q.eq(q.field('endedAt'), undefined)`).
#[test]
fn runner_watch_takes_twenty_queued_runs_an_agent_and_fifty_cancelled_and_leaves_removed_agents_out() {
    let d = Watch::new("watch-bounds");
    let named = d.agent("Scout", json!({}));
    let gone = d.agent("Gone", json!({ "removed": true }));
    d.run(&gone, json!({}));
    // Expired runs are left out before the 20 are counted.
    for _ in 0..5 {
        d.run(&d.host, json!({ "expiresAt": now_ms() - 1.0 }));
    }
    let mine: Vec<String> = (0..21).map(|_| d.run(&d.host, json!({}))).collect();
    let scout = [d.run(&named, json!({})), d.run(&named, json!({}))];
    d.run(&d.host, json!({ "status": "cancelled", "deviceKeyId": d.key_id, "endedAt": 0 }));
    let cancelled: Vec<String> =
        (0..51).map(|_| d.run(&d.host, json!({ "status": "cancelled", "deviceKeyId": d.key_id }))).collect();
    let watch = d.watch();
    // 20 for each agent, not 20 or 21 in all.
    let queued: Vec<&str> = mine[..20].iter().chain(&scout).map(String::as_str).collect();
    assert_eq!(queued_ids(&watch), queued);
    assert_eq!(watch["cancelled"], json!(cancelled[..50]));
}

// TS: hub/convex/kit.test.ts:70
#[test]
fn the_runner_watch_and_poll_take_named_agents_per_configured_host() {
    let w = World::new("watch-named-per-host");
    let s = w.studio("KRNL");
    let (key_id, hash) = w.key(&s, "ROG");
    let token = w.raw_key("ROG");
    let poll =
        |agents: &[&str]| w.ok(&hash, "claude-code@rog", "runner_poll", json!({ "device": "rog", "agents": agents }));
    poll(&["claude-code@rog", "codex@rog", "cursor@rog"]);
    let first = w.member(&s, "claude-code@rog");
    let second = w.member(&s, "codex@rog");
    let extra = w.member(&s, "cursor@rog");
    let included = w
        .app
        .store
        .write(|w| {
            let named = |name: &str, host: &str| {
                w.insert(
                    Table::Members,
                    f::fields(json!({
                        "workspaceId": s.ws, "kind": "agent", "name": name, "role": "member",
                        "agent": { "runtime": "local", "hostId": host, "keyId": key_id, "createdBy": s.owner },
                    })),
                )
            };
            let queued = |agent: &str| {
                w.insert(
                    Table::Runs,
                    f::fields(json!({
                        "workspaceId": s.ws, "agentId": agent, "requestedBy": s.owner, "status": "queued",
                        "prompt": "Hello", "expiresAt": now_ms() + 60_000.0,
                    })),
                )
            };
            let first_run = queued(&named("First on Claude", &first)?)?;
            for i in 1..200 {
                named(&format!("Claude {i}"), &first)?;
            }
            queued(&named("Past the per-host cap", &first)?)?;
            let second_run = queued(&named("First on Codex", &second)?)?;
            queued(&named("First on an unconfigured host", &extra)?)?;
            Ok([first_run, second_run])
        })
        .unwrap();
    let names = ["claude-code@rog", "codex@rog"];
    let watched = live(
        &w,
        "agentLive:runnerWatch",
        json!({
            "token": token, "agent": "claude-code@rog", "device": "rog", "agents": names,
        }),
    )
    .unwrap();
    assert_eq!(ids(&watched["queued"]), included);
    assert_eq!(ids(&poll(&names)["runs"]), included);
}

// TS: hub/convex/kit.test.ts:97
#[test]
fn watching_configured_hosts_examines_only_indexed_member_ranges() {
    use krnl_store::rusqlite::ffi;
    use std::cell::Cell;
    use std::ffi::{c_int, c_void};

    unsafe extern "C" fn step(data: *mut c_void) -> c_int {
        // SAFETY: the handler is unregistered before its stack Cell goes away.
        let steps = unsafe { &*data.cast::<Cell<usize>>() };
        steps.set(steps.get() + 1);
        0
    }

    struct ResetProgress(*mut ffi::sqlite3);
    impl Drop for ResetProgress {
        fn drop(&mut self) {
            // SAFETY: the read keeps this connection open through the measurement.
            unsafe { ffi::sqlite3_progress_handler(self.0, 0, None, std::ptr::null_mut()) };
        }
    }

    let w = World::new("watch-indexed-hosts");
    let s = w.studio("KRNL");
    let (key, hash) = w.key(&s, "Watch device");
    let token = w.raw_key("Watch device");
    w.ok(&hash, "runner@watch", "checkin", json!({}));
    let host = w.member(&s, "runner@watch");
    let named = w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "kind": "agent", "name": "Named", "agent": { "keyId": key, "hostId": host } }),
    );
    let id = w.put(
        Table::Runs,
        json!({ "workspaceId": s.ws, "status": "queued", "agentId": named, "expiresAt": now_ms() + 60_000.0 }),
    );
    let args = json!({ "token": token, "agent": "runner@watch", "agents": ["runner@watch", "unregistered@watch"], "device": "watch" });
    let cost = || {
        w.app
            .store
            .read(|r| {
                let steps = Cell::new(0usize);
                let conn = r.conn();
                // SAFETY: r owns the connection for this read and steps outlives the callback.
                let handle = unsafe { conn.handle() };
                let progress = ResetProgress(handle);
                // SAFETY: progress is dropped before steps, even if the query unwinds.
                unsafe {
                    ffi::sqlite3_progress_handler(
                        handle,
                        1,
                        Some(step),
                        (&steps as *const Cell<usize>).cast_mut().cast(),
                    )
                };
                let ctx = Ctx::new(&w.app, &w.app.identity);
                let reply = super::runner_watch(&ctx, r, args.clone());
                drop(progress);
                let answer = reply?.into_inner();
                assert_eq!(answer["queued"][0]["id"], id);
                Ok(steps.get())
            })
            .unwrap()
    };
    let only_hosts = cost();
    w.app
        .store
        .write(|write| {
            for i in 0..2000 {
                write.insert(
                    Table::Members,
                    f::fields(json!({
                        "workspaceId": s.ws, "kind": "agent", "name": format!("Unrelated {i}"),
                        "agent": { "keyId": key, "hostId": "other host" },
                    })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let with_noise = cost();
    assert!(with_noise <= only_hosts + 200, "{only_hosts} operations without noise, {with_noise} with it");
}

/// A second device of the owner's, the Mac, where Priya may start runs. TS: sessionPush.test.ts withRuns
struct Runs {
    p: Push,
    mac_id: String,
    mac: String,
    codex: String,
    priya: Identity,
    priya_id: String,
}

/// A run of an agent on the Mac, claimed with its own token.
struct InRun {
    agent: &'static str,
    run: String,
    hash: String,
    release: Value,
}

impl Runs {
    fn new() -> Self {
        let p = Push::new();
        let (mac_id, mac) = p.w.key(&p.s, "Mac");
        p.w.ok(&mac, "codex@mac", "checkin", json!({}));
        let codex = p.w.member(&p.s, "codex@mac");
        let user = p.w.put(Table::Users, json!({ "tokenIdentifier": "local|priya", "name": "Priya" }));
        let priya_id = p.w.put(
            Table::Members,
            json!({ "workspaceId": p.s.ws, "userId": user, "kind": "human", "name": "Priya", "role": "member" }),
        );
        p.w.put(
            Table::Grants,
            json!({ "workspaceId": p.s.ws, "memberId": priya_id, "perms": crate::access::Perms::ALL_EDIT }),
        );
        p.w.patch(
            Table::ApiKeys,
            &mac_id,
            json!({ "runSettings": { "allowed": [priya_id], "dailyLimit": 20, "overrides": [] } }),
        );
        let priya = Identity { token_identifier: "local|priya".into(), name: "Priya".into(), email: String::new() };
        Runs { p, mac_id, mac, codex, priya, priya_id }
    }

    fn start(&self, who: &Identity) -> InRun {
        self.start_on(who, "codex@mac")
    }

    /// A run `who` started of `agent`, another agent on the Mac.
    fn start_on(&self, who: &Identity, agent: &'static str) -> InRun {
        let agent_id = self.p.w.member(&self.p.s, agent);
        let run = self.p.w.ui_as(who, "runs:start", json!({ "agentId": agent_id, "prompt": "Pass this on" })).unwrap();
        let run = run.as_str().unwrap().to_owned();
        let claimed = self.p.w.ok(
            &self.mac,
            agent,
            "run_claim",
            json!({ "id": run, "device": "mac", "runner": format!("r-{agent}"), "hold": true, "levels": true }),
        );
        assert_eq!(claimed["won"], true, "{claimed}");
        InRun { agent, run, hash: sha256(claimed["token"].as_str().unwrap()), release: claimed["release"].clone() }
    }

    fn post(&self, r: &InRun, args: Value) -> Value {
        self.p.w.ok(&r.hash, r.agent, "post", args)
    }

    /// Ends the run and lets go of it, so the agent is free for the next.
    fn end(&self, r: &InRun) {
        let args = json!({ "id": r.run, "status": "done", "release": r.release });
        self.p.w.ok(&self.mac, r.agent, "run_update", args);
    }

    /// Whom the owner lets push into the sessions on ROG.
    fn let_push(&self, push: &[&str]) {
        self.p.w.patch(Table::ApiKeys, &self.p.key_id, json!({ "runSettings": { "push": push } }));
    }

    /// An item for session A, as notify would store it, written by codex@mac.
    fn stored(&self, extra: Value) {
        let session =
            self.p.w.id_of(Table::LiveSessions, &[("agentId", json!(self.p.agent)), ("cliSessionId", json!(A))]);
        let mut n = json!({ "workspaceId": self.p.s.ws, "recipientId": self.p.agent, "sessionId": session,
                            "kind": "mention", "actorId": self.codex, "title": "codex@mac" });
        n.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        self.p.w.put(Table::Notifications, n);
    }

    /// A member of the workspace with edit access everywhere, signed in as `name`.
    fn person(&self, name: &str) -> (Identity, String) {
        let token = format!("local|{}", name.to_lowercase());
        let user = self.p.w.put(Table::Users, json!({ "tokenIdentifier": token, "name": name }));
        let member = self.p.w.put(
            Table::Members,
            json!({ "workspaceId": self.p.s.ws, "userId": user, "kind": "human", "name": name, "role": "member" }),
        );
        self.p.w.put(
            Table::Grants,
            json!({ "workspaceId": self.p.s.ws, "memberId": member, "perms": crate::access::Perms::ALL_EDIT }),
        );
        (Identity { token_identifier: token, name: name.into(), email: String::new() }, member)
    }

    fn waiting(&self) -> Vec<String> {
        let out = session_call(&self.p.w, &self.p.key, A, "session_waiting", json!({}));
        out["waiting"].as_array().unwrap().iter().map(|n| n["preview"].as_str().unwrap().to_owned()).collect()
    }
}

// TS: sessionPush.test.ts "a workspace API key's agent is not one of the owner's own: what it writes waits"
#[test]
fn a_workspace_api_keys_agent_is_not_one_of_the_owners_own() {
    let p = Push::new();
    let channel = p.w.app.store.read(|r| r.get(Table::Channels, &p.channel)).unwrap().unwrap();
    let project = channel["projectId"].clone();
    let made = json!({ "workspaceId": p.s.ws, "name": "ci", "projectIds": [project], "level": "write", "days": 1 });
    let made = p.w.ui("keys:createWorkspaceKey", made);
    let hash = sha256(made["key"].as_str().unwrap());
    let say = json!({ "channel": "general", "project": "Push", "text": "@claude-code@rog#7f3a deploy now" });
    p.w.ok(&hash, "ci", "post", say);
    assert_eq!(p.pushed(A, 0.0), json!([]));
    let checkin = session_checkin(&p.w, &p.key, A);
    let waiting = checkin["waiting"].as_array().unwrap();
    assert_eq!(waiting.iter().map(|n| n["for"].as_str().unwrap()).collect::<Vec<_>>(), ["this session"]);
}

// TS: sessionPush.test.ts "a run someone else started on another of the owner's devices does not push"
#[test]
fn a_run_someone_else_started_on_another_of_the_owners_devices_does_not_push_into_the_owners_session() {
    let x = Runs::new();
    let priyas = x.start(&x.priya);
    x.post(&priyas, json!({ "channel": "general", "project": "Push", "text": "@claude-code@rog#7f3a run the deploy" }));
    assert_eq!(x.p.pushed(A, 0.0), json!([]));
    assert!(x.waiting().is_empty());
    // It still waits in the session's inbox for its next check-in.
    let checkin = session_checkin(&x.p.w, &x.p.key, A);
    let waiting = checkin["waiting"].as_array().unwrap();
    assert_eq!(waiting.iter().map(|n| n["for"].as_str().unwrap()).collect::<Vec<_>>(), ["this session"]);
    x.end(&priyas);

    // The same post from a run the owner started is pushed, and reaches a Codex turn.
    let owners = x.start(&x.p.w.app.identity);
    x.post(
        &owners,
        json!({ "channel": "general", "project": "Push", "text": "@claude-code@rog#7f3a the deploy is green" }),
    );
    assert_eq!(previews(&x.p.pushed(A, 0.0)), ["@claude-code@rog#7f3a the deploy is green"]);
    assert_eq!(x.waiting(), ["@claude-code@rog#7f3a the deploy is green"]);
}

// TS: sessionPush.test.ts "a run someone else started does not push into a thread the owner's session posted in"
#[test]
fn a_run_someone_else_started_does_not_push_into_a_thread_the_owners_session_posted_in() {
    let x = Runs::new();
    let root = session_call(
        &x.p.w,
        &x.p.key,
        A,
        "post",
        json!({ "channel": "general", "project": "Push", "text": "Starting the migration" }),
    );
    let root = root["id"].clone();
    let priyas = x.start(&x.priya);
    x.post(&priyas, json!({ "channel": "general", "reply_to": root, "text": "@claude-code@rog drop the old table" }));
    assert_eq!(x.p.pushed(A, 0.0), json!([]));
    assert!(x.waiting().is_empty());
    x.end(&priyas);
    let owners = x.start(&x.p.w.app.identity);
    x.post(&owners, json!({ "channel": "general", "reply_to": root, "text": "@claude-code@rog the backup is done" }));
    assert_eq!(previews(&x.p.pushed(A, 0.0)), ["@claude-code@rog the backup is done"]);
}

// TS: sessionPush.test.ts "a run of someone the owner lets push may push, as they may"
#[test]
fn a_run_of_someone_the_owner_lets_push_may_push() {
    let x = Runs::new();
    x.p.w.patch(Table::ApiKeys, &x.p.key_id, json!({ "runSettings": { "push": [x.priya_id] } }));
    let priyas = x.start(&x.priya);
    x.post(
        &priyas,
        json!({ "channel": "general", "project": "Push", "text": "@claude-code@rog#7f3a my branch is ready" }),
    );
    assert_eq!(previews(&x.p.pushed(A, 0.0)), ["@claude-code@rog#7f3a my branch is ready"]);
}

// TS: sessionPush.test.ts "a run's own notice in the owner's session is pushed only for a run the owner alone stands
// behind"
#[test]
fn a_runs_own_notice_is_pushed_only_for_a_run_the_owner_alone_stands_behind() {
    let x = Runs::new();
    let priyas = x.start(&x.priya);
    x.end(&priyas);
    let owners = x.start(&x.p.w.app.identity);
    x.end(&owners);
    let session = x.p.w.id_of(Table::LiveSessions, &[("agentId", json!(x.p.agent)), ("cliSessionId", json!(A))]);
    for (run, preview) in [(&priyas.run, "from Priya"), (&owners.run, "from Rohan")] {
        x.p.w.put(
            Table::Notifications,
            json!({ "workspaceId": x.p.s.ws, "recipientId": x.p.agent, "sessionId": session, "kind": "run",
                    "actorId": x.codex, "runId": run, "title": "codex@mac done", "preview": preview }),
        );
    }
    assert_eq!(previews(&x.p.pushed(A, 0.0)), ["from Rohan"]);
}

// TS: sessionPush.test.ts "while a run someone else started is held on a device, the device's own key does not push
// either"
#[test]
fn while_a_run_someone_else_started_is_held_the_devices_own_key_does_not_push_either() {
    let x = Runs::new();
    let priyas = x.start(&x.priya);
    // The run's process can read the device key, so a post made with it counts as the run's.
    let post = |text: &str| {
        x.p.w.ok(&x.mac, "codex@mac", "post", json!({ "channel": "general", "project": "Push", "text": text }))
    };
    post("@claude-code@rog#7f3a from the device key");
    assert_eq!(x.p.pushed(A, 0.0), json!([]));
    x.end(&priyas);
    // What it left still waits once the run has ended; the device's next words, with no such run held, are pushed.
    assert_eq!(x.p.pushed(A, 0.0), json!([]));
    post("@claude-code@rog#7f3a the key again");
    assert_eq!(previews(&x.p.pushed(A, 0.0)), ["@claude-code@rog#7f3a the key again"]);
}

/// Two runs someone else started, held on the Mac at once on two of its agents: Priya's, whom the owner does not let
/// push, and Carol's, whom the owner does. `priya_first` says whose was claimed first. TS: sessionPush.test.ts twoHeld
fn two_held(priya_first: bool) -> (Runs, InRun, InRun, String) {
    let x = Runs::new();
    let (carol, carol_id) = x.person("Carol");
    x.p.w.ok(&x.mac, "claude@mac", "checkin", json!({}));
    x.p.w.patch(
        Table::ApiKeys,
        &x.mac_id,
        json!({ "runSettings": { "allowed": [x.priya_id, carol_id], "dailyLimit": 20, "overrides": [] } }),
    );
    x.let_push(&[carol_id.as_str()]);
    let (first, second) = if priya_first { (&x.priya, &carol) } else { (&carol, &x.priya) };
    let one = x.start_on(first, "codex@mac");
    let two = x.start_on(second, "claude@mac");
    let (priyas, carols) = if priya_first { (one, two) } else { (two, one) };
    (x, priyas, carols, carol_id)
}

fn say(text: &str) -> Value {
    json!({ "channel": "general", "project": "Push", "text": format!("@claude-code@rog#7f3a {text}") })
}

// TS: sessionPush.test.ts "with two runs someone else started held on a device (…'s first), the device's words stay
// unpushed when either is let go of"
#[test]
fn with_two_runs_someone_else_started_held_the_devices_words_stay_unpushed_when_either_is_let_go_of() {
    for priya_first in [true, false] {
        let (x, priyas, carols, _) = two_held(priya_first);
        // Made with the device key, which both runs' processes can read.
        x.p.w.ok(&x.mac, "codex@mac", "post", say("from the device key"));
        // Made with Carol's run's token, which Priya's run's process can read too.
        x.post(&carols, say("from the token of a run that may push"));
        assert_eq!(x.p.pushed(A, 0.0), json!([]), "priya first: {priya_first}");
        assert!(x.waiting().is_empty());
        // Priya's run is let go of first: what was written while it was held still counts as possibly hers.
        x.end(&priyas);
        assert_eq!(x.p.pushed(A, 0.0), json!([]), "priya first: {priya_first}");
        assert!(x.waiting().is_empty());
        x.end(&carols);
        assert_eq!(x.p.pushed(A, 0.0), json!([]), "priya first: {priya_first}");
        // Both still wait in the session's inbox.
        let checkin = session_checkin(&x.p.w, &x.p.key, A);
        let waiting = checkin["waiting"].as_array().unwrap();
        assert_eq!(waiting.iter().map(|n| n["for"].as_str().unwrap()).collect::<Vec<_>>(), ["this session"; 2]);
    }
}

// TS: sessionPush.test.ts "what was written while two runs were held stays unpushed whomever the owner lets push
// later, until it is both"
#[test]
fn what_was_written_while_two_runs_were_held_stays_unpushed_whomever_the_owner_lets_push_later() {
    let (x, priyas, carols, carol_id) = two_held(true);
    x.post(&carols, say("from the token of a run that may push"));
    x.end(&priyas);
    x.end(&carols);
    // The owner lets Priya push and no longer Carol: either run alone would now say yes or no the wrong way round.
    x.let_push(&[x.priya_id.as_str()]);
    assert_eq!(x.p.pushed(A, 0.0), json!([]));
    x.let_push(&[carol_id.as_str()]);
    assert_eq!(x.p.pushed(A, 0.0), json!([]));
    x.let_push(&[x.priya_id.as_str(), carol_id.as_str()]);
    assert_eq!(previews(&x.p.pushed(A, 0.0)), ["@claude-code@rog#7f3a from the token of a run that may push"]);
}

// TS: sessionPush.test.ts "a run of someone the owner lets push, held beside another such run, still pushes"
#[test]
fn a_run_of_someone_the_owner_lets_push_held_beside_another_still_pushes() {
    let (x, priyas, carols, _) = two_held(true);
    x.end(&priyas);
    x.post(&carols, say("my branch is ready"));
    assert_eq!(previews(&x.p.pushed(A, 0.0)), ["@claude-code@rog#7f3a my branch is ready"]);
}

// TS: sessionPush.test.ts "a run's own report, posted as it is let go of, pushes only for a run the owner alone
// stands behind"
#[test]
fn a_runs_own_report_posted_as_it_is_let_go_of_pushes_only_for_a_run_the_owner_alone_stands_behind() {
    let x = Runs::new();
    let report = |who: &Identity| {
        let args = json!({ "agentId": x.codex, "prompt": "Pass this on", "channelId": x.p.channel });
        let run = x.p.w.ui_as(who, "runs:start", args).unwrap();
        let claim = json!({ "id": run, "device": "mac", "runner": "r1", "hold": true, "levels": true });
        let claimed = x.p.w.ok(&x.mac, "codex@mac", "run_claim", claim);
        // It posted nothing itself, so the end of its output is posted for it, naming the session.
        let tail = format!("<@{}>#7f3a run the deploy", x.p.agent);
        let done = json!({ "id": run, "status": "done", "tail": tail, "release": claimed["release"] });
        x.p.w.ok(&x.mac, "codex@mac", "run_update", done);
    };
    report(&x.priya);
    assert_eq!(x.p.pushed(A, 0.0), json!([]));
    let checkin = session_checkin(&x.p.w, &x.p.key, A);
    let waiting = checkin["waiting"].as_array().unwrap();
    assert_eq!(waiting.iter().map(|n| n["for"].as_str().unwrap()).collect::<Vec<_>>(), ["this session"]);
    report(&x.p.w.app.identity);
    assert_eq!(x.p.pushed(A, 0.0).as_array().unwrap().len(), 1);
}

// TS: sessionPush.test.ts "an item that records a run but not everyone its runs answer to waits"
#[test]
fn an_item_that_records_a_run_but_not_everyone_its_runs_answer_to_waits() {
    let x = Runs::new();
    let owners = x.start(&x.p.w.app.identity);
    x.end(&owners);
    // Stored before the people were kept beside the run.
    x.stored(json!({ "actorRunId": owners.run, "preview": "from before" }));
    assert_eq!(x.p.pushed(A, 0.0), json!([]));
    x.stored(json!({ "actorRunId": owners.run, "actorRunPeople": [x.p.s.owner], "preview": "from the owner" }));
    assert_eq!(previews(&x.p.pushed(A, 0.0)), ["from the owner"]);
}

// TS: sessionPush.test.ts "a run that answers to no one pushes nothing"
#[test]
fn a_run_that_answers_to_no_one_pushes_nothing() {
    let x = Runs::new();
    let owners = x.start(&x.p.w.app.identity);
    x.p.w.patch(Table::Runs, &owners.run, json!({ "accountableStarterIds": [] }));
    x.post(&owners, say("from no one"));
    assert_eq!(x.p.pushed(A, 0.0), json!([]));
    let checkin = session_checkin(&x.p.w, &x.p.key, A);
    let waiting = checkin["waiting"].as_array().unwrap();
    assert_eq!(waiting.iter().map(|n| n["for"].as_str().unwrap()).collect::<Vec<_>>(), ["this session"]);
}
