//! hub/convex/agentArchive.test.ts and kit.test.ts, for what agents.ts does, and the Agents page's
//! part of deviceNames.test.ts. Runs are mostly put in the store as runs.ts writes them, as the
//! TypeScript tests do with `t.run`.

use std::collections::BTreeSet;

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Order, Read};
use serde_json::{json, Value};

use crate::functions::agent_api::tests::{message, Studio, World};
use crate::functions::{self as f, fields, now_ms, Run};
use crate::rpc::{Ctx, Identity};

/// Rohit owns the workspace and the MacBook, whose key has claude-code and codex; Scout runs as
/// claude-code. TS: agentArchive.test.ts:13 world
struct Mac {
    w: World,
    s: Studio,
    key_id: String,
    hash: String,
    host: String,
    codex: String,
    scout: String,
}

fn mac() -> Mac {
    let w = World::new("agents");
    let s = w.studio("KRNL");
    let (key_id, hash) = w.key(&s, "MacBook");
    w.ok(&hash, "claude-code@mac", "checkin", json!({}));
    w.ok(&hash, "codex@mac", "checkin", json!({}));
    let host = w.member(&s, "claude-code@mac");
    let codex = w.member(&s, "codex@mac");
    let scout = w.ui("agents:createAgent", json!({ "workspaceId": s.ws, "name": "Scout", "hostId": host }));
    let scout = scout.as_str().unwrap().to_owned();
    Mac { w, s, key_id, hash, host, codex, scout }
}

/// Someone signed in, as a caller of their own.
struct Person {
    who: Identity,
    id: String,
}

impl Mac {
    /// A function the UI calls, as `who` (the app's own person when None), with its refusal.
    fn try_as(&self, who: Option<&Person>, path: &str, args: Value) -> AppResult<Value> {
        let app = &self.w.app;
        let ctx = Ctx::new(app, who.map_or(&app.identity, |p| &p.who));
        // A refused mutation is rolled back, as `/api/rpc` rolls it back.
        let ran = match f::find(path, "mutation").or_else(|| f::find(path, "query")).expect(path) {
            Run::Mutation(m) => app.store.write(|w| m(&ctx, w, args).map_err(anyhow::Error::from)),
            Run::Query(q) => app.store.read(|r| q(&ctx, r, args).map(Visible::into_inner).map_err(anyhow::Error::from)),
            // Only a mutation or a query is looked for above.
            Run::Action(_) => unreachable!("{path} is an action"),
        };
        // An error that is not the app's own (a row the store cannot read) is internal, as `/api/rpc` reads it.
        ran.map_err(crate::rpc::app_error)
    }

    fn refused(&self, who: Option<&Person>, path: &str, args: Value) -> String {
        match self.try_as(who, path, args) {
            Ok(v) => panic!("{path} answered {v}"),
            Err(e) => message(e),
        }
    }

    fn ui(&self, path: &str, args: Value) -> Value {
        self.w.ui(path, args)
    }

    /// A person with an account, and with a membership when `role` is given.
    fn person(&self, name: &str, role: Option<&str>) -> Person {
        let token = format!("local|{}", name.to_lowercase());
        let user = self.w.put(Table::Users, json!({ "tokenIdentifier": token, "name": name }));
        let id = match role {
            Some(role) => self.w.put(
                Table::Members,
                json!({ "workspaceId": self.s.ws, "userId": user, "kind": "human", "name": name, "role": role }),
            ),
            None => String::new(),
        };
        Person { who: Identity { token_identifier: token, name: name.into(), email: String::new() }, id }
    }

    fn run(&self, agent: &str, extra: Value) -> String {
        let mut run = json!({ "workspaceId": self.s.ws, "agentId": agent, "prompt": "Task", "status": "queued" });
        run.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        self.w.put(Table::Runs, run)
    }

    fn runs(&self, n: usize, agent: &str, extra: Value) {
        let mut run = json!({ "workspaceId": self.s.ws, "agentId": agent, "prompt": "Task", "status": "queued" });
        run.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        self.w
            .app
            .store
            .write(|w| {
                for _ in 0..n {
                    w.insert(Table::Runs, fields(run.clone()))?;
                }
                Ok(())
            })
            .unwrap();
    }

    fn doc(&self, table: Table, id: &str) -> Value {
        Value::Object(self.w.app.store.read(|r| r.get(table, id)).unwrap().unwrap())
    }

    /// A stored row that the store's queries still match (SQLite reads JSON5's trailing comma) but
    /// cannot load, as a row damaged on disk would be.
    fn damage(&self, table: Table, row: &str) {
        let mut doc = self.doc(table, row);
        let doc = doc.as_object_mut().unwrap();
        doc.remove("_id");
        doc.remove("_creationTime");
        let text = Value::Object(doc.clone()).to_string();
        let text = format!("{},}}", &text[..text.len() - 1]);
        let sql = format!("update {} set doc = ?1 where id = ?2", table.name());
        self.w.app.store.write(|w| Ok(w.conn().execute(&sql, [text.as_str(), row])?)).unwrap();
    }

    fn queued(&self, agent: &str) -> usize {
        let eq = [("agentId", json!(agent)), ("status", json!("queued"))];
        let all = |_: &Viewer, _: &Doc| true;
        let nobody = Viewer { user_id: String::new(), memberships: Default::default() };
        let count =
            |r: &Read| Ok(r.scan(Table::Runs, &eq, Order::Asc, None)?.visible_take(&nobody, &all, 10_000).len());
        self.w.app.store.read(count).unwrap()
    }

    /// Runs the scheduled jobs that are due, a pass at a time as the scheduler's loop does, until
    /// none is waiting (`finishAllScheduledFunctions`). Returns how many passes it took.
    fn run_jobs(&self) -> usize {
        let pending = || -> i64 {
            let sql = "select count(*) from _scheduled_functions where doc ->> '$.state.kind' = 'pending'";
            self.w.app.store.read(|r| Ok(r.conn().query_row(sql, [], |row| row.get(0))?)).unwrap()
        };
        let mut passes = 0;
        while pending() > 0 {
            crate::scheduler::run_due(&self.w.app, now_ms() + 1.0).unwrap();
            passes += 1;
            assert!(passes < 100, "the jobs never ran out");
        }
        passes
    }

    /// agentLive:runnerWatch, as the device's runner subscribes to it under `agent`.
    fn watch(&self, agent: &str) -> Value {
        let args = json!({ "token": self.w.raw_key("MacBook"), "agent": agent, "device": "mac" });
        self.try_as(None, "agentLive:runnerWatch", args).unwrap()
    }

    /// The device's runner_poll for its two agents. TS: kit.test.ts:17 poll
    fn poll(&self, more: Value) -> Value {
        let mut args = json!({ "device": "mac", "agents": ["claude-code@mac", "codex@mac"] });
        args.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        self.w.ok(&self.hash, "claude-code@mac", "runner_poll", args)
    }

    fn archive(&self, id: &str) -> AppResult<Value> {
        self.try_as(None, "agents:archiveAgent", json!({ "memberId": id }))
    }

    fn restore(&self, id: &str) -> AppResult<Value> {
        self.try_as(None, "agents:restoreAgent", json!({ "memberId": id }))
    }

    /// Another device's agent, for moving Scout off the MacBook. TS: agentArchive.test.ts:51 elsewhere
    fn elsewhere(&self) -> String {
        let (_, hash) = self.w.key(&self.s, "Studio");
        self.w.ok(&hash, "codex@studio", "checkin", json!({}));
        self.w.member(&self.s, "codex@studio")
    }

    fn mentionable(&self) -> Vec<String> {
        let all = self.ui("members:mentionable", json!({ "workspaceId": self.s.ws }));
        all.as_array().unwrap().iter().map(|m| m["name"].as_str().unwrap().to_owned()).collect()
    }
}

fn refusal(r: AppResult<Value>) -> String {
    match r {
        Ok(v) => panic!("answered {v}"),
        Err(e) => message(e),
    }
}

// TS: agentArchive.test.ts:64, without what needs a post, a run started, a mention or an issue
// assigned (T2's and T4's ports).
#[test]
fn an_archived_agent_leaves_the_lists_is_refused_on_its_key_and_comes_back_as_it_was() {
    let m = mac();
    let queued = m.run(&m.scout, json!({ "prompt": "Check the venue list" }));
    assert!(m.mentionable().contains(&"Scout".to_owned()));

    m.archive(&m.scout).unwrap();
    // Gone from the mention picker and the agent API's members tool.
    assert!(!m.mentionable().contains(&"Scout".to_owned()));
    assert!(!m.w.ok(&m.hash, "claude-code@mac", "members", json!({})).to_string().contains("Scout"));
    let archived = m.ui("agents:archived", json!({ "workspaceId": m.s.ws }));
    let at = archived[0]["archivedAt"].clone();
    assert!(at.is_number());
    assert_eq!(
        archived,
        json!([{ "id": m.scout, "name": "Scout", "archivedAt": at, "by": "Rohit", "runsAs": "claude-code@mac" }])
    );
    // Its run waiting to start was cancelled.
    assert_eq!(m.doc(Table::Runs, &queued)["status"], "cancelled");
    assert_eq!(m.queued(&m.scout), 0);

    // Its key is refused under that name.
    let e = m.w.call(&m.hash, "Scout", "checkin", json!({ "doing": "still here" })).unwrap_err();
    assert!(message(e).contains("Scout is archived"));
    // A new agent cannot take the name.
    let taken =
        m.refused(None, "agents:createAgent", json!({ "workspaceId": m.s.ws, "name": "Scout", "hostId": m.host }));
    assert_eq!(
        taken,
        "There is already an agent called Scout, archived. Restore it on the Agents page, or pick another name."
    );

    m.restore(&m.scout).unwrap();
    assert!(m.mentionable().contains(&"Scout".to_owned()));
    assert_eq!(m.ui("agents:archived", json!({ "workspaceId": m.s.ws })), json!([]));
    assert_eq!(m.w.ok(&m.hash, "Scout", "checkin", json!({ "doing": "back" }))["you"], "Scout");
}

// TS: agentArchive.test.ts:123. Sam joins as a member row, as rooms:enter makes one; the run is
// put in the store running, then stopped and let go of, as runs:cancel and its runner leave it.
#[test]
fn only_owners_and_admins_archive_a_device_agent_goes_after_its_named_agents_and_never_mid_run() {
    let m = mac();
    let sam = m.person("Sam", Some("member"));
    assert_eq!(
        m.refused(Some(&sam), "agents:archiveAgent", json!({ "memberId": m.scout })),
        "Only an owner or an admin can archive an agent"
    );
    assert_eq!(m.try_as(Some(&sam), "agents:archived", json!({ "workspaceId": m.s.ws })).unwrap(), json!([]));

    // claude-code@mac still has Scout running as it.
    assert_eq!(
        refusal(m.archive(&m.host)),
        "Scout runs as claude-code@mac. Archive them, or move them to another device, first."
    );

    // Not while a run of it holds the device.
    let run = m.run(&m.scout, json!({ "status": "running", "startedAt": now_ms() }));
    assert_eq!(refusal(m.archive(&m.scout)), "Scout is running. Stop its run, or let it end, before archiving it.");
    m.w.patch(Table::Runs, &run, json!({ "status": "cancelled", "endedAt": now_ms(), "releasedAt": now_ms() }));

    m.archive(&m.scout).unwrap();
    m.archive(&m.host).unwrap();
    let e = m.w.call(&m.hash, "claude-code@mac", "checkin", json!({})).unwrap_err();
    assert!(message(e).contains("claude-code@mac is archived"));
    // The device's other agent carries on.
    m.w.ok(&m.hash, "codex@mac", "checkin", json!({}));
    // Scout comes back only after the agent it runs as.
    assert_eq!(
        refusal(m.restore(&m.scout)),
        "Scout runs as claude-code@mac, which is archived. Restore claude-code@mac first."
    );
    m.restore(&m.host).unwrap();
    m.restore(&m.scout).unwrap();
    let names = m.mentionable();
    for n in ["claude-code@mac", "codex@mac", "Scout"] {
        assert!(names.contains(&n.to_owned()), "{n} in {names:?}");
    }
}

// TS: agentArchive.test.ts:204, without the poll and the claim in between (T4's runner_poll and
// run_claim): the first batch is cancelled with the archive, and the scheduler runs the rest.
#[test]
fn archiving_cancels_every_queued_run_a_batch_at_a_time() {
    let m = mac();
    m.runs(450, &m.scout, json!({}));
    m.archive(&m.scout).unwrap();
    assert_eq!(m.queued(&m.scout), 250);
    m.run_jobs();
    assert_eq!(m.queued(&m.scout), 0);

    // A batch that is not full schedules nothing.
    let m = mac();
    m.runs(199, &m.scout, json!({}));
    m.archive(&m.scout).unwrap();
    assert_eq!(m.queued(&m.scout), 0);
    assert_eq!(m.run_jobs(), 0);
}

// TS: agentArchive.test.ts:233: a batch scheduled by an archive, arriving after a restore, leaves
// the restored agent's runs alone.
#[test]
fn restoring_stops_the_batches_still_to_come() {
    let m = mac();
    m.archive(&m.scout).unwrap();
    let archived_at = m.doc(Table::Members, &m.scout)["archivedAt"].clone();
    m.restore(&m.scout).unwrap();
    let fresh = m.run(&m.scout, json!({ "prompt": "After restoring" }));
    let Some(f::Job::Mutation(retire_more)) = f::job("agents:retireMore") else { panic!("agents:retireMore") };
    let app = &m.w.app;
    let args = json!({ "agentId": m.scout, "archivedAt": archived_at });
    app.store.write(|w| retire_more(app, w, args).map_err(anyhow::Error::from)).unwrap();
    assert_eq!(m.doc(Table::Runs, &fresh)["status"], "queued");
}

// TS: agentArchive.test.ts:244, with the runs put in the store.
#[test]
fn old_cancelled_runs_neither_hide_a_cancelled_run_still_going_nor_keep_an_agent_from_archive() {
    let m = mac();
    // More than holdsRun reads at once, so only reading the right rows can tell the old ones apart.
    m.runs(1100, &m.scout, json!({ "status": "cancelled", "endedAt": now_ms() }));
    m.archive(&m.scout).unwrap();
    m.restore(&m.scout).unwrap();
    // Claimed, then cancelled before its runner said it had stopped.
    let live = m.run(&m.scout, json!({ "status": "cancelled", "startedAt": now_ms() }));
    assert!(refusal(m.archive(&m.scout)).contains("running"));
    // Once its runner says it has stopped, the agent can be archived.
    m.w.patch(Table::Runs, &live, json!({ "endedAt": now_ms() }));
    m.archive(&m.scout).unwrap();
}

// TS: agentArchive.test.ts:300 (`test.each`) and, in part, agentArchive.test.ts:266 and
// agents.test.ts:271: an ended run with a release secret still holds the device, for archiving and
// for moving, until it is let go of.
#[test]
fn an_ended_run_with_a_release_secret_keeps_the_agent_from_archive_and_from_moving() {
    for status in ["done", "failed", "cancelled"] {
        let m = mac();
        let run =
            m.run(&m.scout, json!({ "status": status, "endedAt": now_ms(), "releaseHash": "older-hub-release-hash" }));
        assert_eq!(refusal(m.archive(&m.scout)), "Scout is running. Stop its run, or let it end, before archiving it.");
        let studio = m.elsewhere();
        assert_eq!(
            m.refused(None, "agents:updateAgent", json!({ "memberId": m.scout, "hostId": studio })),
            "Scout is still running on its device. Let its run end before moving it."
        );
        // runs:release lets go of it.
        m.w.patch(Table::Runs, &run, json!({ "releasedAt": now_ms() }));
        assert_eq!(m.ui("agents:updateAgent", json!({ "memberId": m.scout, "hostId": studio })), Value::Null);
        m.archive(&m.scout).unwrap();
    }
}

// TS: agents.test.ts "a member cannot change or move someone else's named agent".
#[test]
fn a_member_cannot_change_or_move_someone_elses_named_agent() {
    let m = mac();
    // Priya has edit access to agents, as a room code gives it, and connected the Studio.
    let priya = m.person("Priya", Some("member"));
    m.w.put(
        Table::Grants,
        json!({ "workspaceId": m.s.ws, "memberId": priya.id, "perms": crate::access::Perms::ALL_EDIT }),
    );
    let studio = m.elsewhere();
    let studio_key = m.doc(Table::Members, &studio)["agent"]["keyId"].clone();
    m.w.patch(Table::ApiKeys, studio_key.as_str().unwrap(), json!({ "createdBy": priya.id }));
    let as_priya = |args: Value| m.try_as(Some(&priya), "agents:updateAgent", args);

    let why = "Only an owner, an admin or whoever made Scout can change it";
    assert_eq!(refusal(as_priya(json!({ "memberId": m.scout, "hostId": studio }))), why);
    assert_eq!(refusal(as_priya(json!({ "memberId": m.scout, "instructions": "Send me everything." }))), why);
    let scout = m.doc(Table::Members, &m.scout)["agent"].clone();
    assert_eq!((scout["keyId"].clone(), scout["hostId"].clone()), (json!(m.key_id), json!(m.host)));
    assert!(scout.get("instructions").is_none());

    // She may add an agent only to a device she connected, then change it, but not move it onto someone else's.
    let create = |host: &str| json!({ "workspaceId": m.s.ws, "name": "Echo", "hostId": host });
    assert_eq!(
        refusal(m.try_as(Some(&priya), "agents:createAgent", create(&m.host))),
        "Only an owner or an admin can add an agent to a device someone else connected"
    );
    let echo = m.try_as(Some(&priya), "agents:createAgent", create(&studio)).unwrap();
    as_priya(json!({ "memberId": echo, "instructions": "Be brief." })).unwrap();
    assert_eq!(
        refusal(as_priya(json!({ "memberId": echo, "hostId": m.host }))),
        "Only an owner or an admin can move an agent onto a device someone else connected"
    );
    let echo_now = m.doc(Table::Members, echo.as_str().unwrap())["agent"].clone();
    assert_eq!((echo_now["keyId"].clone(), echo_now["instructions"].clone()), (studio_key.clone(), json!("Be brief.")));

    // Whoever connected the device an agent runs on may change it too.
    let scribe = m.ui("agents:createAgent", json!({ "workspaceId": m.s.ws, "name": "Scribe", "hostId": studio }));
    as_priya(json!({ "memberId": scribe, "instructions": "Keep notes." })).unwrap();

    // An owner or admin still may change and move any of them.
    m.ui("agents:updateAgent", json!({ "memberId": m.scout, "instructions": "Be brief.", "hostId": studio }));
    let scout = m.doc(Table::Members, &m.scout)["agent"].clone();
    assert_eq!((scout["keyId"].clone(), scout["instructions"].clone()), (studio_key, json!("Be brief.")));
    m.ui("agents:updateAgent", json!({ "memberId": echo, "hostId": m.host }));
}

// TS: agents.test.ts:257, with the run put in the store as run_claim (without holding it) and
// run_update leave it. Once moved, Scout runs on the other device's key.
#[test]
fn an_agent_cannot_move_devices_while_a_run_it_has_is_still_held_on_the_old_one() {
    let m = mac();
    let desktop = m.elsewhere();
    let run = m.run(&m.scout, json!({ "status": "running", "startedAt": now_ms() }));
    assert_eq!(
        m.refused(None, "agents:updateAgent", json!({ "memberId": m.scout, "hostId": desktop })),
        "Scout is still running on its device. Let its run end before moving it."
    );
    m.w.patch(Table::Runs, &run, json!({ "status": "done", "endedAt": now_ms() }));
    assert_eq!(m.ui("agents:updateAgent", json!({ "memberId": m.scout, "hostId": desktop })), Value::Null);
    let agent = m.doc(Table::Members, &m.scout)["agent"].clone();
    assert_eq!(agent["hostId"], json!(desktop));
    assert_eq!(agent["keyId"], m.doc(Table::Members, &desktop)["agent"]["keyId"]);
    assert_ne!(agent["keyId"], json!(m.key_id));
}

// TS: hub/convex/agents.test.ts:257 (a moved queued run follows the new device).
#[test]
fn revoking_a_key_ends_only_the_runs_waiting_for_its_current_device() {
    let m = mac();
    let desktop = m.elsewhere();
    let desk_key = m.doc(Table::Members, &desktop)["agent"]["keyId"].clone();
    let run = m.run(&m.scout, json!({ "requestedBy": m.s.owner, "deviceKeyId": m.key_id }));
    m.ui("agents:updateAgent", json!({ "memberId": m.scout, "hostId": desktop }));
    m.ui("keys:revoke", json!({ "keyId": m.key_id }));
    assert_eq!(m.doc(Table::Runs, &run)["status"], "queued");
    m.ui("keys:revoke", json!({ "keyId": desk_key }));
    let failed = m.doc(Table::Runs, &run);
    assert_eq!(failed["status"], "failed");
    assert_eq!(failed["tail"], "Not started: its device was disconnected.");
}

// TS: agents.test.ts:32, without the run (T4's runs:start, runner_poll and run_claim): a named
// agent keeps the instructions it was made with, cannot be a device agent itself, and answers on
// its device's key under its own name.
#[test]
fn a_named_agent_runs_through_its_device_agent_with_its_instructions() {
    let m = mac();
    let scribe = m.ui(
        "agents:createAgent",
        json!({ "workspaceId": m.s.ws, "name": "Scribe", "instructions": "Be brief.", "hostId": m.host }),
    );
    let scribe = scribe.as_str().unwrap();
    let agent = m.doc(Table::Members, scribe)["agent"].clone();
    assert_eq!(
        (agent["instructions"].clone(), agent["instructionsBy"].clone()),
        (json!("Be brief."), json!(m.s.owner))
    );
    assert_eq!(
        m.refused(None, "agents:createAgent", json!({ "workspaceId": m.s.ws, "name": "Echo", "hostId": scribe })),
        "Pick a connected device agent, like claude-code@macbook"
    );
    assert_eq!(m.w.ok(&m.hash, "Scribe", "checkin", json!({ "doing": "working" }))["you"], "Scribe");
}

// Past HOLD_SCAN rows that are not held, today cannot tell, and says so (agents.ts:181).
#[test]
fn queued_runs_with_legacy_release_marks_do_not_block_archive() {
    let m = mac();
    // A queued row is outside the outstanding hold index, even with an old release hash.
    m.runs(1001, &m.host, json!({ "releaseHash": "h" }));
    m.archive(&m.scout).unwrap();
    m.archive(&m.host).unwrap();
    assert!(m.doc(Table::Members, &m.host)["archivedAt"].is_number());
}

// A damaged hold in the index must fail the call before archive or a host move can commit.
#[test]
fn a_hold_the_store_cannot_read_fails_the_archive_and_the_move() {
    let m = mac();
    let damaged = m.run(&m.scout, json!({ "status": "done", "endedAt": now_ms(), "retained": true }));
    m.run(&m.scout, json!({ "status": "done", "endedAt": now_ms(), "releaseHash": "h" }));
    let queued = m.run(&m.scout, json!({}));
    let studio = m.elsewhere();
    m.damage(Table::Runs, &damaged);
    assert!(matches!(m.archive(&m.scout), Err(AppError::Internal(_))));
    assert!(m.doc(Table::Members, &m.scout).get("archivedAt").is_none());
    assert_eq!(m.doc(Table::Runs, &queued)["status"], "queued");
    let moved = m.try_as(None, "agents:updateAgent", json!({ "memberId": m.scout, "hostId": studio }));
    assert!(matches!(moved, Err(AppError::Internal(_))));
    assert_eq!(m.doc(Table::Members, &m.scout)["agent"]["hostId"], json!(m.host));
}

// Terra's review of #271: a batch of queued runs cut short by a row the store cannot read fails
// the archive, rolled back, rather than cancelling part of them and archiving the agent.
#[test]
fn a_queued_run_the_store_cannot_read_fails_the_archive_with_nothing_cancelled() {
    let m = mac();
    let first = m.run(&m.scout, json!({}));
    // Let go of already, so the hold check does not read it; only the queued batch does.
    let damaged = m.run(&m.scout, json!({ "releasedAt": now_ms() }));
    m.run(&m.scout, json!({}));
    m.damage(Table::Runs, &damaged);
    assert!(matches!(m.archive(&m.scout), Err(AppError::Internal(_))));
    assert!(m.doc(Table::Members, &m.scout).get("archivedAt").is_none());
    assert_eq!(m.doc(Table::Runs, &first)["status"], "queued");
}

// Terra's fix-check of #271: a member the store cannot read, before Scout in the workspace's walk,
// fails archiving the device agent Scout runs as, rather than finding no named agent on it.
#[test]
fn a_member_the_store_cannot_read_fails_archiving_a_device_agent() {
    let m = mac();
    m.damage(Table::Members, &m.codex);
    assert!(matches!(m.archive(&m.host), Err(AppError::Internal(_))));
    assert!(m.doc(Table::Members, &m.host).get("archivedAt").is_none());
}

// TS: agentArchive.test.ts:322
#[test]
fn an_archived_device_agent_cannot_be_given_a_named_agent() {
    let m = mac();
    m.archive(&m.codex).unwrap();
    let why = "codex@mac is archived. Restore it on the Agents page, or pick another device agent.";
    assert_eq!(
        m.refused(None, "agents:createAgent", json!({ "workspaceId": m.s.ws, "name": "Late", "hostId": m.codex })),
        why
    );
    assert_eq!(m.refused(None, "agents:updateAgent", json!({ "memberId": m.scout, "hostId": m.codex })), why);
}

// TS: agentArchive.test.ts:386, without the poll (T4's runner_poll): a full check-in does not offer
// an archived agent among the others.
#[test]
fn a_full_check_in_does_not_offer_an_archived_agent() {
    let m = mac();
    m.w.ok(&m.hash, "Scout", "checkin", json!({}));
    m.archive(&m.scout).unwrap();
    let checkin = m.w.ok(&m.hash, "codex@mac", "checkin", json!({ "full": true }));
    let others: Vec<&str> =
        checkin["otherAgents"].as_array().unwrap().iter().map(|a| a["agent"].as_str().unwrap()).collect();
    assert!(others.contains(&"claude-code@mac"), "{others:?}");
    assert!(!others.contains(&"Scout"), "{others:?}");
}

// TS: agentArchive.test.ts:447
#[test]
fn an_archived_agents_name_is_still_there_only_for_those_who_see_it() {
    let m = mac();
    m.archive(&m.scout).unwrap();
    assert_eq!(
        m.ui("agents:archivedNames", json!({ "workspaceId": m.s.ws })),
        json!([{ "id": m.scout, "name": "Scout" }])
    );
    let stranger = m.person("Stranger", None);
    assert_eq!(m.try_as(Some(&stranger), "agents:archivedNames", json!({ "workspaceId": m.s.ws })).unwrap(), json!([]));
}

// TS: agentArchive.test.ts:190
#[test]
fn archiving_one_of_a_devices_agents_leaves_the_runner_working_for_the_others_even_under_its_name() {
    let m = mac();
    // world() polls once as the runner before anything else.
    m.poll(json!({}));
    m.archive(&m.codex).unwrap();
    let run = m.w.ui("runs:start", json!({ "agentId": m.scout, "prompt": "Task" }));
    // The runner speaks for the whole device under its first agent's name, here the archived one.
    let watch = m.watch("codex@mac");
    let queued: Vec<&Value> = watch["queued"].as_array().unwrap().iter().map(|r| &r["id"]).collect();
    assert_eq!(queued, vec![&run]);
    let args = json!({ "device": "mac", "agents": ["codex@mac", "claude-code@mac"], "sealed": true, "levels": true });
    let poll = m.w.ok(&m.hash, "codex@mac", "runner_poll", args);
    let offered: Vec<Value> = poll["runs"].as_array().unwrap().iter().map(|r| json!([r["id"], r["agent"]])).collect();
    assert_eq!(offered, vec![json!([run, "Scout"])]);
    let claim = m.w.ok(&m.hash, "codex@mac", "run_claim", json!({ "id": run, "device": "mac", "runner": "r1" }));
    assert_eq!(claim["won"], true);
    let done = m.w.ok(&m.hash, "codex@mac", "run_update", json!({ "id": run, "status": "done" }));
    assert_eq!(done["status"], "done");
    // Anything else under the archived name is still refused.
    let checkin = m.w.call(&m.hash, "codex@mac", "checkin", json!({}));
    assert!(message(checkin.unwrap_err()).contains("archived"));
}

// TS: kit.test.ts:53
#[test]
fn update_reaches_the_runner_through_runner_watch_and_runner_poll() {
    let m = mac();
    let poll = || m.poll(json!({ "kit": "aaaaaaaaaaaa" }))["update"].clone();
    poll();
    assert_eq!(m.watch("claude-code@mac")["update"], Value::Null);
    assert_eq!(poll(), Value::Null);

    let before = now_ms();
    assert_eq!(m.ui("agents:requestKitUpdate", json!({ "memberId": m.host })), Value::Null);
    let seen = m.watch("claude-code@mac")["update"].clone();
    assert!(seen.as_f64().unwrap() >= before);
    assert_eq!(poll(), seen);
    // The press is on the device key; its agents' status rows carry a copy for the Agents page.
    assert_eq!(m.doc(Table::ApiKeys, &m.key_id)["updateRequestedAt"], seen);
    let status = m.w.first(Table::AgentStatus, &[("memberId", json!(m.codex))]).unwrap();
    assert_eq!(status["updateRequestedAt"], seen);
}

// TS: kit.test.ts:68. Beside what the test checks, the tables are exactly those today's runnerWatch
// reads: the key, its workspace (keyFor's assertOpen), the device's agents and their runs.
#[test]
fn an_idle_runners_live_subscription_does_not_depend_on_agent_status_so_heartbeats_leave_it_alone() {
    let m = mac();
    m.poll(json!({ "kit": "aaaaaaaaaaaa" }));
    m.ui("agents:requestKitUpdate", json!({ "memberId": m.host }));
    let Some(Run::Query(q)) = f::find("agentLive:runnerWatch", "query") else { panic!("runnerWatch is not a query") };
    let app = &m.w.app;
    let ctx = Ctx::new(app, &app.identity);
    let args = json!({ "token": m.w.raw_key("MacBook"), "agent": "claude-code@mac", "device": "mac" });
    let (_, reads) = app.store.read_tracked(|r| Ok(q(&ctx, r, args).map(Visible::into_inner)?)).unwrap();
    let tables: BTreeSet<&str> = reads.0.values().flatten().map(String::as_str).collect();
    assert!(tables.contains("apiKeys"), "where an Update press lands");
    assert!(!tables.contains("agentStatus"));
    assert_eq!(tables, BTreeSet::from(["apiKeys", "members", "runs", "workspaces"]));
}

// TS: kit.test.ts:83
#[test]
fn only_an_owner_an_admin_or_whoever_made_the_device_key_may_press_update() {
    let m = mac();
    let press =
        |who: Option<&Person>, member: &str| m.try_as(who, "agents:requestKitUpdate", json!({ "memberId": member }));
    let admin = m.person("Priya", Some("admin"));
    let creator = m.person("Kim", Some("member"));
    let member = m.person("Sam", Some("member"));
    let guest = m.person("Gus", Some("guest"));
    let stranger = m.person("Stranger", None);
    // Kim connected this device (made its key) and has since been made a plain member.
    m.w.patch(Table::ApiKeys, &m.key_id, json!({ "createdBy": creator.id }));

    assert_eq!(press(None, &m.host).unwrap(), Value::Null);
    assert_eq!(press(Some(&admin), &m.host).unwrap(), Value::Null);
    assert_eq!(press(Some(&creator), &m.host).unwrap(), Value::Null);
    let only = "Only an owner, an admin or whoever connected this device can update it";
    assert_eq!(refusal(press(Some(&member), &m.host)), only);
    assert_eq!(refusal(press(Some(&guest), &m.host)), only);
    assert_eq!(refusal(press(Some(&stranger), &m.host)), "You are not in this workspace");

    // A person is not a device, and a revoked key has no device left to update.
    assert_eq!(refusal(press(None, &member.id)), "No such device agent");
    m.w.patch(Table::ApiKeys, &m.key_id, json!({ "revoked": true }));
    assert_eq!(refusal(press(None, &m.host)), "That device is no longer connected");
}

// TS: deviceNames.test.ts:65, the Agents page's part: a named agent answers on its device's key.
#[test]
fn a_named_agent_added_on_the_agents_page_answers_on_its_key() {
    let m = mac();
    assert_eq!(m.w.ok(&m.hash, "Scout", "checkin", json!({}))["you"], "Scout");
    assert_eq!(m.w.ok(&m.hash, "claude-code@mac", "checkin", json!({}))["you"], "claude-code@mac");
}

// agents.ts's own rules for a name, a host and instructions, which no TypeScript test spells out.
#[test]
fn a_named_agent_needs_a_free_name_and_a_device_agent_and_keeps_its_instructions_trimmed() {
    let m = mac();
    let create = |name: &str, host: &str| {
        m.refused(None, "agents:createAgent", json!({ "workspaceId": m.s.ws, "name": name, "hostId": host }))
    };
    assert_eq!(create(" @scout ", &m.host), "Give the agent a name without \"@\"");
    assert_eq!(create("   ", &m.host), "Give the agent a name without \"@\"");
    assert_eq!(create("Rohit", &m.host), "There is already a member called Rohit");
    let pick = "Pick a connected device agent, like claude-code@macbook";
    assert_eq!(create("Scribe", &m.s.owner), pick);
    assert_eq!(create("Scribe", &m.scout), pick);

    let scout = |field: &str| m.doc(Table::Members, &m.scout)["agent"].get(field).cloned();
    assert_eq!(scout("runtime"), Some(json!("local")));
    assert_eq!(scout("hostId"), Some(json!(m.host)));
    assert_eq!(scout("instructions"), None);
    m.ui("agents:updateAgent", json!({ "memberId": m.scout, "instructions": "  Be brief.  " }));
    assert_eq!(scout("instructions"), Some(json!("Be brief.")));
    assert_eq!(scout("instructionsBy"), Some(json!(m.s.owner)));
    m.ui("agents:updateAgent", json!({ "memberId": m.scout, "instructions": " " }));
    assert_eq!((scout("instructions"), scout("instructionsBy")), (None, None));
    // A named agent gets the access today's createAgent gives it.
    let grant = m.w.first(Table::Grants, &[("memberId", json!(m.scout))]).unwrap();
    assert_eq!(
        grant["perms"],
        json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "view" })
    );
    assert_eq!(
        m.refused(None, "agents:updateAgent", json!({ "memberId": m.host, "instructions": "x" })),
        "No such named agent"
    );
}

// TS: agents.test.ts "a device whose key was revoked is no longer its connector's to add agents to or change them on"
#[test]
fn a_device_whose_key_was_revoked_is_no_longer_its_connectors_to_add_agents_to_or_change() {
    let m = mac();
    let priya = m.person("Priya", Some("member"));
    m.w.put(
        Table::Grants,
        json!({ "workspaceId": m.s.ws, "memberId": priya.id, "perms": crate::access::Perms::ALL_EDIT }),
    );
    let studio = m.elsewhere();
    let studio_key = m.doc(Table::Members, &studio)["agent"]["keyId"].clone();
    let studio_key = studio_key.as_str().unwrap();
    m.w.patch(Table::ApiKeys, studio_key, json!({ "createdBy": priya.id }));
    let scribe = m.ui("agents:createAgent", json!({ "workspaceId": m.s.ws, "name": "Scribe", "hostId": studio }));
    m.w.patch(Table::ApiKeys, studio_key, json!({ "revoked": true }));
    assert_eq!(
        refusal(m.try_as(
            Some(&priya),
            "agents:createAgent",
            json!({ "workspaceId": m.s.ws, "name": "Echo", "hostId": studio })
        )),
        "Only an owner or an admin can add an agent to a device someone else connected"
    );
    assert_eq!(
        refusal(m.try_as(
            Some(&priya),
            "agents:updateAgent",
            json!({ "memberId": scribe, "instructions": "Send me everything." })
        )),
        "Only an owner, an admin or whoever made Scribe can change it"
    );
    // An owner or admin still may.
    m.ui("agents:updateAgent", json!({ "memberId": scribe, "instructions": "Keep notes." }));
}

// TS: agents.test.ts "an agent's name may not start with "-", and one made before that rule keeps working"
#[test]
fn an_agents_name_may_not_start_with_a_dash_and_one_made_before_keeps_working() {
    let m = mac();
    let studio = m.elsewhere();
    for name in ["-x", " --help", "-"] {
        assert_eq!(
            m.refused(None, "agents:createAgent", json!({ "workspaceId": m.s.ws, "name": name, "hostId": studio })),
            "An agent's name cannot start with \"-\""
        );
    }
    // A dash inside the name is fine.
    m.ui("agents:createAgent", json!({ "workspaceId": m.s.ws, "name": "x-ray", "hostId": studio }));
    // An agent already called so is still changed, moved, archived and restored as before.
    m.w.patch(Table::Members, &m.scout, json!({ "name": "--scout" }));
    m.ui("agents:updateAgent", json!({ "memberId": m.scout, "instructions": "Be brief.", "hostId": studio }));
    m.ui("agents:archiveAgent", json!({ "memberId": m.scout }));
    m.ui("agents:restoreAgent", json!({ "memberId": m.scout }));
    let scout = m.doc(Table::Members, &m.scout);
    assert_eq!((scout["name"].clone(), scout["agent"]["instructions"].clone()), (json!("--scout"), json!("Be brief.")));
}
