//! hub/convex/agentLive.ts's feed: the feed parts of the TypeScript tests that read it
//! (agentApi.test.ts:134 is with the rest of that test in agent_api/tests.rs), and agentLive.ts's
//! own rules. Rows the core has no function for yet (keys, folders, runs) are put in the store as
//! today's functions write them, as the TypeScript tests do with `t.run`.

use std::time::Duration;

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use serde_json::{json, Value};

use crate::functions::agent_api::tests::{sha256, World};
use crate::functions::{self as f, Run};
use crate::rpc::Ctx;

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

// agentLive.ts:85 sessionPush reads `liveSessions` by session, which comes with KOB-237. Until then the
// key is still checked as today, and then it says it is not ported.
#[test]
fn session_push_checks_the_key_then_says_it_is_not_ported() {
    let w = World::new("feed-push");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    let token = w.raw_key("Test device");
    w.ok(&key, "claude-code@rog", "checkin", json!({}));
    let push = |token: &str| {
        live(
            &w,
            "agentLive:sessionPush",
            json!({ "token": token, "agent": "claude-code@rog", "session": "A", "since": 0 }),
        )
    };
    assert_eq!(refusal(push("atlas_wrong")), ("unauthorized".to_owned(), "That key is not valid".to_owned()));
    assert!(matches!(push(&token), Err(AppError::Unported(what)) if what.starts_with("agentLive:sessionPush")));
}

// agentLive.ts:37 runnerWatch: the runner subscribes to it. Its work (runnerWork) comes with KOB-359;
// until then the key is checked as today, and then it says it is not ported rather than that the
// function does not exist.
#[test]
fn runner_watch_checks_the_key_then_says_it_is_not_ported() {
    let w = World::new("feed-runner");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    let token = w.raw_key("Test device");
    w.ok(&key, "claude-code@rog", "checkin", json!({}));
    let watch = |token: &str| {
        live(&w, "agentLive:runnerWatch", json!({ "token": token, "agent": "claude-code@rog", "device": "rog" }))
    };
    assert_eq!(refusal(watch("atlas_wrong")), ("unauthorized".to_owned(), "That key is not valid".to_owned()));
    assert!(matches!(watch(&token), Err(AppError::Unported(what)) if what.starts_with("agentLive:runnerWatch")));
}
