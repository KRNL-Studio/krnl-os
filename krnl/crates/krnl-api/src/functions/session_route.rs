//! lib/sessionRoute.ts: which of an agent's sessions an inbox item is for (KOB-13). The first that
//! applies and is still live wins:
//!
//! 1. the session a mention named, `@claude-code@rog#7f3a`;
//! 2. the session holding the claim on the issue the item is about;
//! 3. the session that last posted in the thread the item is about.
//!
//! Otherwise the item is the agent's, shared: every session sees it at check-in, and the first to
//! mark it done takes it. A session that has ended, or has not been heard from for as long as a
//! claim lasts, is passed over, so its items reach a session that is there.

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Order, Read};
use serde_json::{json, Value};

use super::js::truthy;
use super::scan::take_visible;
use super::{now_ms, str_of};
use crate::access::foreign_starters;
use crate::rpc::Ctx;

/// shared/claims.ts `CLAIM_LAPSE_MS`: how long a claim, and a session, lasts without a word.
const CLAIM_LAPSE_MS: f64 = 30.0 * 60_000.0;

/// What an item is about, as far as routing goes (`sessionFor`'s `n`).
#[derive(Clone, Copy, Default)]
pub(crate) struct About<'a> {
    pub session_id: Option<&'a str>,
    pub issue_id: Option<&'a str>,
    pub message_id: Option<&'a str>,
}

/// JavaScript's `if (!id)` for an optional id.
fn given(id: Option<&str>) -> Option<&str> {
    id.filter(|id| !id.is_empty())
}

/// `live`: the session, if it is the agent's and is still there.
pub(crate) fn live(r: &Read, agent_id: &str, id: Option<&str>) -> AppResult<Option<String>> {
    let Some(id) = given(id) else { return Ok(None) };
    let Some(s) = r.get(Table::LiveSessions, id)? else { return Ok(None) };
    let seen = s.get("lastSeenAt").and_then(Value::as_f64).is_some_and(|at| now_ms() - at < CLAIM_LAPSE_MS);
    let there = s.get("agentId") == Some(&json!(agent_id)) && s.get("endedAt").is_none() && seen;
    Ok(there.then(|| id.to_string()))
}

/// `lastInThread`: the session of the agent that last posted in the thread a message is in.
fn last_in_thread(r: &Read, viewer: &Viewer, agent_id: &str, message_id: &str) -> AppResult<Option<String>> {
    let m = r.get(Table::Messages, message_id)?;
    let root_id = m.as_ref().and_then(|m| m.get("parentId").filter(|p| !p.is_null()).or_else(|| m.get("_id")));
    let Some(root_id) = root_id.and_then(Value::as_str).filter(|id| !id.is_empty()) else { return Ok(None) };
    // Its newest reply in the thread, looking back over the last 100; else the root, if it started the thread.
    let mine = |r: &Doc| r.get("authorId") == Some(&json!(agent_id)) && r.get("sessionId").is_some();
    let replies = r.scan(Table::Messages, &[("parentId", json!(root_id))], Order::Desc, None)?;
    let (rows, _) = take_visible(replies, viewer, 1, &|_: &Viewer, row: &Doc| mine(row), Some(100));
    let found = match rows.into_iter().next() {
        Some(row) => Some(Visible::into_inner(row)),
        None => r.get(Table::Messages, root_id)?,
    };
    Ok(found.filter(|f| mine(f)).and_then(|f| f.get("sessionId").and_then(Value::as_str).map(str::to_string)))
}

/// `sessionFor`: the agent's session an item about `n` is for, if one is.
pub(crate) fn session_for(r: &Read, viewer: &Viewer, agent_id: &str, n: About) -> AppResult<Option<String>> {
    if let Some(named) = live(r, agent_id, n.session_id)? {
        return Ok(Some(named));
    }
    if let Some(issue_id) = given(n.issue_id) {
        let claim = r.get(Table::Issues, issue_id)?.and_then(|issue| issue.get("claim").cloned());
        let holder = match claim {
            Some(c) if c.get("memberId") == Some(&json!(agent_id)) => {
                live(r, agent_id, c.get("sessionId").and_then(Value::as_str))?
            }
            _ => None,
        };
        if holder.is_some() {
            return Ok(holder);
        }
    }
    if let Some(message_id) = given(n.message_id) {
        return live(r, agent_id, last_in_thread(r, viewer, agent_id, message_id)?.as_deref());
    }
    Ok(None)
}

/// `mayPush` for a stored item, now: `may_push_item`, and `held_starters_may_push` for the device its actor is on.
pub(crate) fn may_push(ctx: &Ctx, r: &Read, key: &Doc, n: &Doc) -> AppResult<bool> {
    let actor = n.get("actorId").and_then(Value::as_str);
    Ok(may_push_item(r, key, n)? && held_starters_may_push(ctx, r, key, actor)?)
}

/// `mayPush` for a stored item, from what it holds: who acted, the run they wrote in, and for a run's own
/// notice, that run.
pub(crate) fn may_push_item(r: &Read, key: &Doc, n: &Doc) -> AppResult<bool> {
    let text = |field: &str| n.get(field).and_then(Value::as_str);
    let own = if text("kind") == Some("run") { text("runId") } else { None };
    let people: Option<Vec<String>> = n
        .get("actorRunPeople")
        .and_then(Value::as_array)
        .map(|ids| ids.iter().map(|id| id.as_str().unwrap_or_default().to_owned()).collect());
    let recorded = Recorded { run_id: text("actorRunId").map(str::to_owned), people };
    may_push_from(r, key, text("actorId"), &recorded, own)
}

/// Whether `id` may push into the sessions on `key`: its owner, or someone the owner turned push on for.
fn pushes(key: &Doc, id: &str) -> bool {
    key.get("createdBy") == Some(&json!(id))
        || key
            .get("runSettings")
            .and_then(|s| s.get("push"))
            .and_then(Value::as_array)
            .is_some_and(|p| p.iter().any(|x| x == id))
}

/// While a run someone else started is held on the device an agent is on, its process can call with the device
/// key (docs/folders.md), so each of that run's starters must be someone who may push too. True for a person, or
/// an agent on no device. TS: lib/sessionRoute.ts mayPush
pub(crate) fn held_starters_may_push(ctx: &Ctx, r: &Read, key: &Doc, actor_id: Option<&str>) -> AppResult<bool> {
    let Some(actor) = given(actor_id).map(|id| r.get(Table::Members, id)).transpose()?.flatten() else {
        return Ok(true);
    };
    let key_id = given(actor.get("agent").and_then(|g| g.get("keyId")).and_then(Value::as_str));
    let Some(actor_key) = key_id
        .filter(|_| actor.get("kind") == Some(&json!("agent")))
        .map(|k| r.get(Table::ApiKeys, k))
        .transpose()?
        .flatten()
    else {
        return Ok(true);
    };
    Ok(foreign_starters(ctx, r, &actor_key)?.iter().all(|s| s.as_ref().is_some_and(|s| pushes(key, str_of(s, "_id")))))
}

/// `mayPush`: whether an item's sender may push into the device owner's running sessions (KOB-15):
/// the owner, the owner's own agents, or someone the owner turned push on for. An item a run wrote,
/// or a run's own notice, is pushed only when every person the run answers to is one of those
/// people, as a run resumes an interactive session only for its owner (docs/folders.md). Anyone
/// else's items wait in the inbox.
pub(crate) fn may_push_from(
    r: &Read,
    key: &Doc,
    actor_id: Option<&str>,
    recorded: &Recorded,
    own_run: Option<&str>,
) -> AppResult<bool> {
    let Some(actor_id) = given(actor_id) else { return Ok(false) };
    // Everyone any run it may have been written in answers to must be someone who may push. An item that records a
    // run but no one those runs answer to waits: it is from before they were kept, or its runs answer to no one.
    let recorded_run = given(recorded.run_id.as_deref());
    let people = recorded.people.as_deref().unwrap_or_default();
    if (recorded_run.is_some() && people.is_empty()) || !people.iter().all(|id| pushes(key, id)) {
        return Ok(false);
    }
    for run_id in [recorded_run, own_run].into_iter().filter_map(given) {
        let Some(run) = r.get(Table::Runs, run_id)? else { return Ok(false) };
        if !run_pushes(key, &run) {
            return Ok(false);
        }
    }
    if pushes(key, actor_id) {
        return Ok(true);
    }
    let actor = r.get(Table::Members, actor_id)?;
    let actor_key = match actor.as_ref().filter(|a| a.get("kind") == Some(&json!("agent"))) {
        Some(a) => match given(a.get("agent").and_then(|g| g.get("keyId")).and_then(Value::as_str)) {
            Some(key_id) => r.get(Table::ApiKeys, key_id)?,
            None => None,
        },
        None => None,
    };
    // The owner's own agents: those on a device the owner connected. A workspace API key's agent answers to whoever
    // holds the key, not to the owner who made it (KOB-144).
    Ok(actor_key.is_some_and(|k| {
        !truthy(k.get("invited")) && !truthy(k.get("scope")) && k.get("createdBy") == key.get("createdBy")
    }))
}

/// Whether what a run wrote may be pushed into the sessions on `key`: it answers to someone, and everyone it
/// answers to may push. A run that names no one answers to no one who may. TS: lib/sessionRoute.ts runPushes
fn run_pushes(key: &Doc, run: &Doc) -> bool {
    let people: Vec<String> = answers_to(run).into_iter().filter(|id| !id.is_empty()).collect();
    !people.is_empty() && people.iter().all(|id| pushes(key, id))
}

/// What an item records of the runs it may have been written in (notify.rs, `runs_behind`).
#[derive(Default)]
pub(crate) struct Recorded {
    /// One run: whose people may not all push, when there is such a run, otherwise the first.
    pub run_id: Option<String>,
    /// Everyone any of the runs answers to.
    pub people: Option<Vec<String>>,
}

/// What an item records of the runs it may have been written in, for push into the sessions on `key`: everyone any of
/// them answers to, and one run, whose people may not all push when there is such a run, otherwise the first. So the
/// check at push time errs only towards refusing, whichever of them wrote it, whichever is let go of first, and
/// whomever the owner lets push later. TS: lib/sessionRoute.ts recordedFrom
pub(crate) fn recorded_from(key: Option<&Doc>, runs: &[Doc]) -> Recorded {
    let Some(first) = runs.first() else { return Recorded::default() };
    let run = key.and_then(|key| runs.iter().find(|run| !run_pushes(key, run))).unwrap_or(first);
    let mut people: Vec<String> = Vec::new();
    for id in runs.iter().flat_map(answers_to).filter(|id| !id.is_empty()) {
        if !people.contains(&id) {
            people.push(id);
        }
    }
    Recorded { run_id: Some(str_of(run, "_id").to_owned()), people: Some(people) }
}

/// The people a run answers to: its accountable starters, or for a run from before they were kept,
/// the one who stood behind it (access/runs.rs, `foreign_run`).
fn answers_to(run: &Doc) -> Vec<String> {
    match run.get("accountableStarterIds").and_then(Value::as_array) {
        Some(ids) => ids.iter().map(|i| i.as_str().unwrap_or_default().to_owned()).collect(),
        None => ["requesterOwnerId", "starterId", "requestedBy"]
            .iter()
            .find_map(|f| run.get(*f).and_then(Value::as_str).filter(|s| !s.is_empty()))
            .map(str::to_owned)
            .into_iter()
            .collect(),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use krnl_store::test_support::{test_dir, TempDir};
    use std::collections::HashMap;

    use krnl_store::{Store, Write};

    use super::*;
    use crate::functions::fields;

    /// A store of rows put in directly, as today's tests set them up with `t.run`.
    pub(crate) struct Db {
        store: Store,
        _dir: TempDir,
    }

    impl Db {
        pub(crate) fn new(name: &str) -> Db {
            let dir = test_dir(&format!("krnl-{name}-"));
            Db { store: Store::open_for_test(&dir.path().join("krnl.db"), &[6u8; 32]).unwrap(), _dir: dir }
        }

        pub(crate) fn put(&self, table: Table, v: Value) -> String {
            self.store.write(|w| w.insert(table, fields(v))).unwrap()
        }

        pub(crate) fn patch(&self, table: Table, id: &str, v: Value) {
            self.store.write(|w| w.patch(table, id, fields(v))).unwrap();
        }

        pub(crate) fn get(&self, table: Table, id: &str) -> Option<Doc> {
            self.store.read(|r| r.get(table, id)).unwrap()
        }

        pub(crate) fn read<T>(&self, f: impl FnOnce(&Read) -> AppResult<T>) -> T {
            self.store.read(|r| Ok(f(r))).unwrap().unwrap()
        }

        /// Runs `f` as one change, rolled back if it fails, as a mutation's is.
        pub(crate) fn write<T>(&self, f: impl FnOnce(&Write) -> AppResult<T>) -> T {
            self.store.write(|w| f(w).map_err(anyhow::Error::from)).unwrap()
        }

        pub(crate) fn rows(&self, table: Table, field: &str, value: &str) -> Vec<Doc> {
            let all = |_: &Viewer, _: &Doc| true;
            self.store
                .read(|r| {
                    Ok(r.scan(table, &[(field, json!(value))], Order::Asc, None)?.visible_page(&viewer(), &all, 100))
                })
                .unwrap()
                .0
                .into_iter()
                .map(Visible::into_inner)
                .collect()
        }
    }

    pub(crate) fn viewer() -> Viewer {
        Viewer { user_id: "u".into(), memberships: HashMap::new() }
    }

    /// A workspace with a person, an agent of theirs with two sessions, and a channel.
    pub(crate) struct Room {
        pub ws: String,
        pub rohit: String,
        pub agent: String,
        pub session: String,
        pub other: String,
        pub channel: String,
    }

    pub(crate) fn room(db: &Db) -> Room {
        let ws = db.put(Table::Workspaces, json!({ "name": "Studio" }));
        let rohit =
            db.put(Table::Members, json!({ "workspaceId": ws, "kind": "human", "name": "Rohit", "role": "owner" }));
        let agent = db.put(
            Table::Members,
            json!({ "workspaceId": ws, "kind": "agent", "name": "claude-code@rog", "role": "member" }),
        );
        let session = live_session(db, &ws, &agent, now_ms());
        let other = live_session(db, &ws, &agent, now_ms());
        let channel = db.put(Table::Channels, json!({ "workspaceId": ws, "name": "general" }));
        Room { ws, rohit, agent, session, other, channel }
    }

    pub(crate) fn live_session(db: &Db, ws: &str, agent: &str, last_seen: f64) -> String {
        db.put(
            Table::LiveSessions,
            json!({ "workspaceId": ws, "agentId": agent, "cli": "claude", "cliSessionId": "c", "handle": "7f3a",
                    "startedAt": last_seen, "lastSeenAt": last_seen }),
        )
    }

    fn route(db: &Db, agent: &str, n: About) -> Option<String> {
        db.read(|r| session_for(r, &viewer(), agent, n))
    }

    #[test]
    fn a_named_session_is_used_only_while_it_is_the_agents_and_live() {
        let db = Db::new("route-named");
        let x = room(&db);
        let named = |id: &str| route(&db, &x.agent, About { session_id: Some(id), ..About::default() });
        assert_eq!(named(&x.session), Some(x.session.clone()));
        let lapsed = live_session(&db, &x.ws, &x.agent, now_ms() - CLAIM_LAPSE_MS - 1.0);
        assert_eq!(named(&lapsed), None, "not heard from for as long as a claim lasts");
        let ended = live_session(&db, &x.ws, &x.agent, now_ms());
        db.store.write(|w| w.patch(Table::LiveSessions, &ended, fields(json!({ "endedAt": now_ms() })))).unwrap();
        assert_eq!(named(&ended), None, "ended");
        let theirs = live_session(&db, &x.ws, &x.rohit, now_ms());
        assert_eq!(named(&theirs), None, "another member's");
        assert_eq!(named(""), None);
    }

    #[test]
    fn an_item_about_an_issue_goes_to_the_session_holding_its_claim() {
        let db = Db::new("route-claim");
        let x = room(&db);
        let claim = |member: &str, session: &str| {
            db.put(Table::Issues, json!({ "workspaceId": x.ws, "claim": { "memberId": member, "sessionId": session } }))
        };
        let held = claim(&x.agent, &x.other);
        fn about(issue: &str) -> About<'_> {
            About { issue_id: Some(issue), ..About::default() }
        }
        assert_eq!(route(&db, &x.agent, about(&held)), Some(x.other.clone()));
        let named = About { session_id: Some(&x.session), issue_id: Some(&held), ..About::default() };
        assert_eq!(route(&db, &x.agent, named), Some(x.session.clone()), "a named session comes first");
        let someone_elses = claim(&x.rohit, &x.other);
        assert_eq!(route(&db, &x.agent, about(&someone_elses)), None);
    }

    #[test]
    fn an_item_about_a_thread_goes_to_the_session_that_last_posted_in_it() {
        let db = Db::new("route-thread");
        let x = room(&db);
        let post = |author: &str, parent: Option<&str>, session: Option<&str>| {
            let mut m = json!({ "workspaceId": x.ws, "channelId": x.channel, "authorId": author, "body": "b" });
            if let Some(p) = parent {
                m["parentId"] = json!(p);
            }
            if let Some(s) = session {
                m["sessionId"] = json!(s);
            }
            db.put(Table::Messages, m)
        };
        fn about(m: &str) -> About<'_> {
            About { message_id: Some(m), ..About::default() }
        }
        let root = post(&x.agent, None, Some(&x.session));
        assert_eq!(route(&db, &x.agent, about(&root)), Some(x.session.clone()), "the root, which it started");
        post(&x.agent, Some(&root), Some(&x.other));
        let last = post(&x.rohit, Some(&root), None);
        assert_eq!(route(&db, &x.agent, about(&last)), Some(x.other.clone()), "its newest reply");
        let quiet = post(&x.rohit, None, None);
        post(&x.agent, Some(&quiet), None);
        assert_eq!(route(&db, &x.agent, about(&quiet)), None, "a reply with no session names none");
    }

    #[test]
    fn only_the_owner_their_agents_and_those_they_let_may_push() {
        let db = Db::new("route-push");
        let x = room(&db);
        let sam = db.put(Table::Members, json!({ "workspaceId": x.ws, "kind": "human", "name": "Sam" }));
        let key = |by: &str, extra: Value| {
            let mut k = json!({ "workspaceId": x.ws, "label": "rog", "createdBy": by });
            k.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            db.put(Table::ApiKeys, k)
        };
        let device = db.get(Table::ApiKeys, &key(&x.rohit, json!({ "runSettings": { "push": [] } }))).unwrap();
        let agent_on = |k: &str| {
            db.put(
                Table::Members,
                json!({ "workspaceId": x.ws, "kind": "agent", "name": "a", "agent": { "keyId": k } }),
            )
        };
        let none = Recorded::default();
        let push = |key: &Doc, actor: Option<&str>| db.read(|r| may_push_from(r, key, actor, &none, None));
        assert!(push(&device, Some(&x.rohit)), "the owner");
        assert!(!push(&device, Some(&sam)), "someone else");
        assert!(!push(&device, None));
        let let_in = db.get(Table::ApiKeys, &key(&x.rohit, json!({ "runSettings": { "push": [sam] } }))).unwrap();
        assert!(push(&let_in, Some(&sam)), "someone the owner turned push on for");
        assert!(push(&device, Some(&agent_on(&key(&x.rohit, json!({}))))), "the owner's own agent");
        assert!(!push(&device, Some(&agent_on(&key(&x.rohit, json!({ "invited": true }))))), "an invited key's agent");
        assert!(!push(&device, Some(&agent_on(&key(&sam, json!({}))))), "someone else's agent");
    }

    #[test]
    fn an_item_a_run_wrote_is_pushed_only_when_everyone_the_run_answers_to_may_push() {
        let db = Db::new("route-push-run");
        let x = room(&db);
        let sam = db.put(Table::Members, json!({ "workspaceId": x.ws, "kind": "human", "name": "Sam" }));
        let key = |push: Value| {
            let k =
                json!({ "workspaceId": x.ws, "label": "rog", "createdBy": x.rohit, "runSettings": { "push": push } });
            db.get(Table::ApiKeys, &db.put(Table::ApiKeys, k)).unwrap()
        };
        let device = key(json!([]));
        let mac = db.put(Table::ApiKeys, json!({ "workspaceId": x.ws, "label": "mac", "createdBy": x.rohit }));
        let codex = db.put(
            Table::Members,
            json!({ "workspaceId": x.ws, "kind": "agent", "name": "codex@mac", "agent": { "keyId": mac } }),
        );
        let run = |fields: Value| {
            let mut r = json!({ "workspaceId": x.ws, "agentId": codex, "status": "running", "requestedBy": x.rohit });
            r.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            db.put(Table::Runs, r)
        };
        let rohits = run(json!({ "accountableStarterIds": [x.rohit] }));
        let sams = run(json!({ "requestedBy": sam, "accountableStarterIds": [sam, x.rohit] }));
        let older = run(json!({ "requesterOwnerId": x.rohit }));
        let item = |fields: Value| {
            let mut n = json!({ "kind": "mention", "actorId": codex });
            n.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            n.as_object().unwrap().clone()
        };
        let push = |key: &Doc, n: Value| db.read(|r| may_push_item(r, key, &item(n)));
        let rohit = x.rohit.clone();
        let from = |run: &str, people: &[&str]| json!({ "actorRunId": run, "actorRunPeople": people });
        assert!(push(&device, json!({})), "the owner's own agent, in no run");
        assert!(push(&device, from(&rohits, &[&rohit])), "in a run the owner alone stands behind");
        assert!(push(&device, from(&older, &[&rohit])), "in a run from before starters were kept");
        assert!(!push(&device, from(&sams, &[&sam, &rohit])), "in a run someone else started");
        assert!(!push(&device, from("gone", &[&rohit])), "in a run that is gone");
        assert!(push(&key(json!([sam])), from(&sams, &[&sam, &rohit])), "in a run of someone the owner lets push");
        // Everyone any of the runs it may have been written in answers to, whichever run it records.
        assert!(!push(&device, from(&rohits, &[&rohit, &sam])), "beside a run someone else started");
        assert!(!push(&device, from(&rohits, &[])), "in runs that answer to no one");
        assert!(!push(&device, json!({ "actorRunId": rohits })), "an item from before the people were kept");
        // A run's own notice is the run's words, whoever it names as the actor.
        assert!(!push(&device, json!({ "kind": "run", "runId": sams })), "a notice from a run someone else started");
        assert!(push(&device, json!({ "kind": "run", "runId": rohits })), "a notice from the owner's run");
        assert!(push(&device, json!({ "runId": sams })), "another kind of item only names a run");
    }
}
