//! hub/convex/liveSessions.test.ts and KOB-237's mention routing and live claim checks.

use std::sync::Arc;

use krnl_core::access::Visible;
use krnl_core::Table;
use krnl_store::{Doc, Scopes};
use serde_json::{json, Value};

use crate::functions::agent_api::tests::{sha256, World};
use crate::functions::agent_dispatch::{dispatch, Dispatch, Reply, Session};
use crate::functions::{find, now_ms, Run};
use crate::rpc::{Ctx, Identity};

const A: &str = "7f3a91c2-0d4e-4b6a-9c1f-2e5d8a7b6c40";
const B: &str = "7f3a0b11-9e2d-4c3f-8a5b-1d6e7f8a9b20";
const AGENT: &str = "claude-code@rog";

/// A call carrying the CLI's own session, through the dispatcher as `/api/agent` does.
fn session_call(w: &World, key: &str, action: &str, id: &str, cwd: Option<&str>) -> Reply {
    dispatch(
        &w.app,
        &Dispatch {
            token_hash: key,
            agent: AGENT,
            action,
            args: &json!({}),
            arg_keys: Vec::new(),
            grant_token_hash: None,
            session: Some(Session { cli: "claude".into(), id: id.into(), cwd: cwd.map(str::to_owned) }),
        },
    )
}

fn row(w: &World, id: &str) -> Doc {
    w.first(Table::LiveSessions, &[("cliSessionId", json!(id))]).unwrap()
}

fn mine(w: &World, workspace: &str) -> Value {
    w.ui("liveSessions:mine", json!({ "workspaceId": workspace }))
}

// TS: liveSessions.test.ts:30
#[test]
fn two_sessions_on_one_key_have_one_agent_and_distinct_short_handles_with_only_folder_names() {
    let w = World::new("sessions-two");
    let s = w.studio("KRNL");
    w.project(&s, "KRNL OS");
    let (_, key) = w.key(&s, "ROG");
    assert!(matches!(session_call(&w, &key, "checkin", A, Some("/home/rohan/Coding/atlas")), Reply::Result(_)));
    // A read is a query and cannot write, so the session is noted before it.
    assert!(matches!(session_call(&w, &key, "issues", B, Some("what-changed")), Reply::Result(_)));

    assert_eq!(w.app.store.read(|r| r.count(Table::LiveSessions, &[])).unwrap(), 2);
    let agent = w.member(&s, AGENT);
    assert_eq!(row(&w, A)["agentId"], json!(agent));
    assert_eq!(row(&w, B)["agentId"], json!(agent));
    let members = w.ui("members:list", json!({ "workspaceId": s.ws }));
    let agents: Vec<_> = members.as_array().unwrap().iter().filter(|m| m["member"]["kind"] == "agent").collect();
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0]["member"]["name"], AGENT);

    let listed = mine(&w, &s.ws);
    let listed = listed.as_array().unwrap();
    let by_handle = |handle: &str| listed.iter().find(|s| s["handle"] == handle).unwrap();
    assert_eq!(listed.len(), 2);
    // B starts like A, so its handle is one character longer.
    assert_eq!(by_handle("7f3a")["cli"], "claude");
    // Only the folder's name is kept, never its path.
    assert_eq!(by_handle("7f3a")["cwd"], "atlas");
    assert_eq!(by_handle("7f3a0")["cwd"], "what-changed");
    assert!(!json!(listed).to_string().contains("/home/rohan"));
}

// TS: liveSessions.test.ts:52
#[test]
fn a_session_is_one_row_and_is_written_again_only_after_two_minutes_or_a_folder_change() {
    let w = World::new("sessions-heartbeat");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "ROG");
    assert!(matches!(session_call(&w, &key, "checkin", A, Some("atlas")), Reply::Result(_)));
    let first = row(&w, A);
    assert!(matches!(session_call(&w, &key, "issues", A, Some("atlas")), Reply::Result(_)));
    assert!(matches!(session_call(&w, &key, "checkin", A, Some("atlas")), Reply::Result(_)));
    let again = row(&w, A);
    assert_eq!(w.app.store.read(|r| r.count(Table::LiveSessions, &[])).unwrap(), 1);
    assert_eq!(again["_id"], first["_id"]);
    assert_eq!(again["handle"], "7f3a");
    assert_eq!(again["lastSeenAt"], first["lastSeenAt"]);

    // Two minutes on, or in another folder, it is written again.
    let before = first["lastSeenAt"].as_f64().unwrap() - 3.0 * 60_000.0;
    w.patch(Table::LiveSessions, first["_id"].as_str().unwrap(), json!({ "lastSeenAt": before }));
    assert!(matches!(session_call(&w, &key, "issues", A, Some("atlas")), Reply::Result(_)));
    assert!(row(&w, A)["lastSeenAt"].as_f64().unwrap() > before);
    assert!(matches!(session_call(&w, &key, "issues", A, Some("krnl-os")), Reply::Result(_)));
    assert_eq!(row(&w, A)["cwd"], "krnl-os");
}

/// The session as it would be after a long silence, which nobody is told of.
fn long_silent(w: &World, id: &str) {
    let id = str_id(&row(w, id));
    w.app.store.write(|tx| tx.note_seen(Table::LiveSessions, &id, &["lastSeenAt"], &json!(1))).unwrap();
}

#[test]
fn a_session_that_calls_again_is_no_reason_for_a_whole_backup_and_any_other_change_is() {
    let mut w = World::new("sessions-seen");
    // As a hosted core keeps its journal. The full one logs the moment too, which counts as a change.
    Arc::get_mut(&mut w.app).unwrap().store.stop_recording_legacy_ops().unwrap();
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "ROG");
    session_call(&w, &key, "checkin", A, Some("atlas"));
    w.app.store.watch_pages().unwrap();
    let only_seen = |cwd: &str| {
        long_silent(&w, A);
        let (mark, ()) = w.app.store.between_writes(|| Ok(())).unwrap();
        assert!(matches!(session_call(&w, &key, "heartbeat", A, Some(cwd)), Reply::Result(_)));
        assert!(row(&w, A)["lastSeenAt"].as_f64().unwrap() > 1.0);
        w.app.store.only_seen_since(mark).unwrap()
    };
    assert!(only_seen("atlas"));
    assert!(!only_seen("krnl-os"), "it moved to another folder");
    assert!(only_seen("krnl-os"));
    w.patch(Table::LiveSessions, &str_id(&row(&w, A)), json!({ "endedAt": now_ms() }));
    assert!(!only_seen("krnl-os"), "it had ended and is back");
    assert!(row(&w, A).get("endedAt").is_none());
}

#[test]
fn a_session_that_calls_again_wakes_its_owners_list_and_not_the_agents_other_sessions() {
    let w = World::new("sessions-wake");
    let s = w.studio("KRNL");
    let (key_id, key) = w.key(&s, "ROG");
    for id in [A, B] {
        session_call(&w, &key, "checkin", id, Some("atlas"));
    }
    let ctx = Ctx::new(&w.app, &w.app.identity);
    let reads = |path: &str, args: Value| {
        let Some(Run::Query(q)) = find(path, "query") else { panic!("{path}") };
        w.app.store.read_tracked(|r| Ok(q(&ctx, r, args).map(Visible::into_inner)?)).unwrap().1
    };
    let push = json!({ "token": w.raw_key("ROG"), "agent": AGENT, "session": A, "since": 0 });
    let (push, list) =
        (reads("agentLive:sessionPush", push), reads("liveSessions:mine", json!({ "workspaceId": s.ws })));
    // What a read or an action tells once it has succeeded (agent_dispatch.rs `answer`).
    let calls = |id: &str, cwd: &str| {
        let session = Session { cli: "claude".into(), id: id.into(), cwd: Some(cwd.into()) };
        let call = w.app.store.write_tracked(|tx| Ok(super::seen(&ctx, tx, &key, AGENT, &session)?));
        call.unwrap().1
    };
    let wakes = |told: &Scopes, reads: &Scopes| {
        told.0.iter().any(|(scope, tables)| reads.0.get(scope).is_some_and(|read| !read.is_disjoint(tables)))
    };

    long_silent(&w, B);
    let again = calls(B, "atlas");
    assert!(!wakes(&again, &push));
    assert!(wakes(&again, &list));
    let mut told = vec![format!("id:{key_id}"), format!("id:{}", s.owner), format!("ws:{}", s.ws)];
    told.sort();
    assert_eq!(again.0.keys().cloned().collect::<Vec<_>>(), told);

    // Everything else about a session still reaches them all.
    let moved = calls(B, "krnl-os");
    w.patch(Table::LiveSessions, &str_id(&row(&w, B)), json!({ "endedAt": now_ms() }));
    let back = calls(B, "krnl-os");
    let new = calls("c0d4e5f6-1a2b-4c3d-8e9f-0a1b2c3d4e5f", "atlas");
    for (what, told) in [("another folder", moved), ("back again", back), ("a new session", new)] {
        assert!(wakes(&told, &push) && wakes(&told, &list), "{what}");
    }
}

// TS: liveSessions.test.ts:71. agent_dispatch.rs already checks the malformed object shapes.
#[test]
fn no_session_adds_none_and_a_non_cli_id_is_refused_without_adding_a_session() {
    let w = World::new("sessions-id");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "ROG");
    assert!(matches!(w.dispatch(&key, AGENT, "checkin", json!({})), Reply::Result(_)));
    assert_eq!(
        session_call(&w, &key, "checkin", "x/../y", None),
        Reply::Refused {
            code: "bad_request".into(),
            message: "session.id must be the CLI’s own session id".into(),
            status: 400,
            retry_after: None,
        }
    );
    assert_eq!(w.app.store.read(|r| r.count(Table::LiveSessions, &[])).unwrap(), 0);
}

// TS: liveSessions.test.ts:93
#[test]
fn only_the_device_owner_is_shown_its_sessions() {
    let w = World::new("sessions-owner");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "ROG");
    assert!(matches!(session_call(&w, &key, "checkin", A, Some("atlas")), Reply::Result(_)));
    let sam = w.put(Table::Users, json!({ "tokenIdentifier": "local|sam", "name": "Sam" }));
    w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "userId": sam, "kind": "human", "name": "Sam", "role": "admin" }),
    );
    let sam = Identity { token_identifier: "local|sam".into(), name: "Sam".into(), email: String::new() };
    assert_eq!(mine(&w, &s.ws).as_array().unwrap().len(), 1);
    assert_eq!(w.ui_as(&sam, "liveSessions:mine", json!({ "workspaceId": s.ws })).unwrap(), json!([]));
}

// TS: liveSessions.test.ts:109. The live run is put in the store as run_claim writes it.
#[test]
fn a_run_with_its_own_token_records_no_session() {
    let w = World::new("sessions-run");
    let s = w.studio("KRNL");
    let (key_id, key) = w.key(&s, "ROG");
    w.ok(&key, AGENT, "checkin", json!({}));
    let agent = w.member(&s, AGENT);
    let token_hash = sha256("atlas_sessions_run");
    let now = now_ms();
    w.put(
        Table::Runs,
        json!({ "workspaceId": s.ws, "agentId": agent, "deviceKeyId": key_id, "status": "running",
            "tokenHash": token_hash, "startedAt": now, "heartbeatAt": now, "requestedBy": s.owner,
            "starterId": s.owner, "level": "edit" }),
    );
    assert!(matches!(session_call(&w, &token_hash, "checkin", A, None), Reply::Result(_)));
    assert_eq!(w.app.store.read(|r| r.count(Table::LiveSessions, &[])).unwrap(), 0);
}

// TS: messages.ts:154 sessionHandle and lib/notify.ts:25 notify. KOB-237's routed mention check.
#[test]
fn a_message_naming_a_handle_routes_the_agents_notice_to_that_session() {
    let w = World::new("sessions-mention");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "ROG");
    assert!(matches!(session_call(&w, &key, "checkin", A, None), Reply::Result(_)));
    let agent = w.member(&s, AGENT);
    let message = w.send(&s, &w.channel(&s, None), &format!("<@{agent}>#7f3a review this"), &[&agent]);
    let notice =
        w.first(Table::Notifications, &[("recipientId", json!(agent)), ("messageId", json!(message))]).unwrap();
    assert_eq!(notice["sessionId"], row(&w, A)["_id"]);
}

// TS: liveSessions.ts:119 claimedBy and agentApi.ts:1861, which records the session's issueId.
#[test]
fn mine_lists_the_sessions_live_claim_and_omits_it_after_the_claim_lapses() {
    let w = World::new("sessions-claim");
    let s = w.studio("KRNL");
    let project = w.project(&s, "KRNL OS");
    let (_, key) = w.key(&s, "ROG");
    assert!(matches!(session_call(&w, &key, "checkin", A, None), Reply::Result(_)));
    let agent = w.member(&s, AGENT);
    let session = row(&w, A);
    let id = session["_id"].as_str().unwrap();
    let issue = w.ui("issues:create", json!({ "projectId": project, "title": "Keep the claim" }));
    let issue_id = issue["id"].as_str().unwrap();
    let now = now_ms();
    w.patch(Table::Issues, issue_id, json!({ "claim": { "memberId": agent, "at": now, "sessionId": id } }));
    w.patch(Table::LiveSessions, id, json!({ "issueId": issue_id }));
    assert_eq!(
        mine(&w, &s.ws)[0]["issue"],
        json!({ "_id": issue_id, "projectId": project, "key": issue["key"], "title": "Keep the claim" })
    );
    w.patch(Table::LiveSessions, id, json!({ "lastSeenAt": now - 31.0 * 60_000.0 }));
    w.patch(
        Table::Issues,
        issue_id,
        json!({ "claim": { "memberId": agent, "at": now - 32.0 * 60_000.0, "sessionId": id } }),
    );
    let listed = mine(&w, &s.ws);
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert!(listed[0].get("issue").is_none());
}

// TS: liveSessions.ts:122. A session's issue is shown only while its owner may see issues there (kob-455).
#[test]
fn mine_omits_the_claimed_issue_when_the_owner_has_no_issues_access_there() {
    let w = World::new("sessions-claim-access");
    let s = w.studio("KRNL");
    let project = w.project(&s, "KRNL OS");
    let (_, key) = w.key(&s, "ROG");
    assert!(matches!(session_call(&w, &key, "checkin", A, None), Reply::Result(_)));
    let agent = w.member(&s, AGENT);
    let session = row(&w, A);
    let id = session["_id"].as_str().unwrap();
    let issue = w.ui("issues:create", json!({ "projectId": project, "title": "Held by a session" }));
    let issue_id = issue["id"].as_str().unwrap();
    w.patch(Table::Issues, issue_id, json!({ "claim": { "memberId": agent, "at": now_ms(), "sessionId": id } }));
    // The device is Sam's, who is no admin.
    let sam = crate::functions::world::person("sam");
    let code = w.ui("rooms:createCode", json!({ "workspaceId": s.ws }));
    w.ui_as(&sam, "users:ensure", json!({})).unwrap();
    w.ui_as(&sam, "rooms:enter", json!({ "code": code["display"] })).unwrap();
    let sam_id = w.member(&s, "Sam");
    w.patch(Table::LiveSessions, id, json!({ "issueId": issue_id, "ownerId": sam_id }));
    let shown = || w.ui_as(&sam, "liveSessions:mine", json!({ "workspaceId": s.ws })).unwrap();
    let perms =
        |issues: &str| json!({ "chat": "edit", "issues": issues, "docs": "edit", "boards": "edit", "agents": "edit" });
    w.ui("members:setAccess", json!({ "memberId": sam_id, "perms": perms("view") }));
    assert_eq!(shown()[0]["issue"]["title"], "Held by a session");
    w.ui("members:setAccess", json!({ "memberId": sam_id, "perms": perms("none") }));
    let listed = shown();
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert!(listed[0].get("issue").is_none());
}

/// What a session finds waiting at check-in: each item's text, and who it is for.
fn waiting(w: &World, key: &str, id: &str) -> Vec<(String, String)> {
    let Reply::Result(checkin) = session_call(w, key, "checkin", id, None) else { panic!("checkin") };
    checkin["waiting"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| {
            let text = n.get("text").or_else(|| n.get("message").and_then(|m| m.get("text")));
            (text.and_then(Value::as_str).unwrap_or_default().to_owned(), n["for"].as_str().unwrap().to_owned())
        })
        .collect()
}

// TS: sessionInbox.test.ts:53
#[test]
fn a_mention_that_names_a_session_reaches_only_that_session_and_a_plain_one_reaches_both() {
    let w = World::new("sessions-inbox");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "ROG");
    session_call(&w, &key, "checkin", A, None);
    session_call(&w, &key, "checkin", "c0d4e5f6-1a2b-4c3d-8e9f-0a1b2c3d4e5f", None);
    let agent = w.member(&s, AGENT);
    let general = w.channel(&s, None);
    w.send(&s, &general, &format!("<@{agent}>#7f3a can you rebase the claims branch?"), &[&agent]);
    w.send(&s, &general, &format!("<@{agent}> whoever is free: the deploy is at five"), &[&agent]);
    let item = |text: &str, to: &str| (text.to_owned(), to.to_owned());

    assert_eq!(
        waiting(&w, &key, A),
        [
            item("@claude-code@rog whoever is free: the deploy is at five", "every session"),
            item("@claude-code@rog#7f3a can you rebase the claims branch?", "this session"),
        ]
    );
    assert_eq!(
        waiting(&w, &key, "c0d4e5f6-1a2b-4c3d-8e9f-0a1b2c3d4e5f"),
        [item("@claude-code@rog whoever is free: the deploy is at five", "every session")]
    );
}

// TS: sessionInbox.test.ts:99. session_end is not ported, so the session's end is put in the store
// as it writes it, and "later" is the session's lastSeenAt moved back.
#[test]
fn when_a_session_ends_or_goes_quiet_its_items_are_shared_again() {
    const C: &str = "c0d4e5f6-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
    let w = World::new("sessions-shared");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "ROG");
    session_call(&w, &key, "checkin", A, None);
    session_call(&w, &key, "checkin", C, None);
    let agent = w.member(&s, AGENT);
    let general = w.channel(&s, None);
    w.send(&s, &general, &format!("<@{agent}>#7f3a can you rebase the claims branch?"), &[&agent]);
    assert_eq!(waiting(&w, &key, C), []);

    // Quiet for 20 minutes, it is still there.
    let a = str_id(&row(&w, A));
    w.patch(Table::LiveSessions, &a, json!({ "lastSeenAt": now_ms() - 20.0 * 60_000.0 }));
    assert_eq!(waiting(&w, &key, C), []);
    // Ended: the other session sees the item now.
    w.patch(Table::LiveSessions, &a, json!({ "endedAt": now_ms() }));
    let shared = || ("@claude-code@rog#7f3a can you rebase the claims branch?".to_owned(), "every session".to_owned());
    assert_eq!(waiting(&w, &key, C), [shared()]);
    // Quiet for longer than a claim lasts counts as gone too.
    w.patch(Table::LiveSessions, &a, json!({ "endedAt": null, "lastSeenAt": now_ms() - 31.0 * 60_000.0 }));
    assert_eq!(waiting(&w, &key, C), [shared()]);
}

fn str_id(d: &Doc) -> String {
    d["_id"].as_str().unwrap().to_owned()
}
