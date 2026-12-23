//! The supported runner cases from sealedRuns.test.ts, agentApi.test.ts and agentRuns.test.ts.

use std::ffi::{c_int, c_uint, c_void, CStr};
use std::sync::atomic::{AtomicUsize, Ordering};

use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::{ffi, Connection};
use krnl_store::Doc;
use serde_json::{json, Value};

use super::super::tests::{message, Studio, World};
use crate::access::{foreign_run, held_runs, perms_for, run_starters, seal_to};
use crate::functions::agent_api::{handle_call, Call};
use crate::functions::agent_dispatch::{dispatch, Dispatch, Reply, Session};
use crate::functions::keys::sha256;
use crate::functions::world::person;
use crate::functions::{fields, now_ms};
use crate::rpc::Ctx;
use crate::Identity;

const RUNNER: &str = "claude-code@mac";
const SCOUT: &str = "cursor@mac";
const CODEX: &str = "codex@mac";

struct People {
    rohan: String,
    priya: String,
    sam: String,
    scout: String,
    codex: String,
}

struct Claimed {
    token: String,
    release: Option<String>,
}

struct SamDevice {
    id: String,
    key: String,
}

struct Sealed {
    w: World,
    s: Studio,
    res: String,
    sam: Identity,
    ids: People,
    key_id: String,
    key: String,
    hash: String,
    admin_folder: String,
    doc: String,
    issue: Value,
}

// TS: hub/convex/sealedRuns.test.ts:13
impl Sealed {
    fn new(name: &str) -> Self {
        let w = World::new(name);
        let s = w.studio("KRNL");
        let res = w.project(&s, "ResumeGuru");
        let invite = w.ui("rooms:createCode", json!({ "workspaceId": s.ws }));
        let priya = person("priya");
        let sam = person("sam");
        for who in [&priya, &sam] {
            w.ui_as(who, "users:ensure", json!({})).unwrap();
            w.ui_as(who, "rooms:enter", json!({ "code": invite["display"] })).unwrap();
        }
        let made = w.ui("keys:create", json!({ "workspaceId": s.ws, "label": "MacBook" }));
        let key_id = made["id"].as_str().unwrap().to_owned();
        let key = made["key"].as_str().unwrap().to_owned();
        let hash = sha256(&key);
        for agent in [RUNNER, SCOUT, CODEX] {
            w.ok(&hash, agent, "checkin", json!({}));
        }
        let ids = People {
            rohan: w.member(&s, "Rohan"),
            priya: w.member(&s, "Priya"),
            sam: w.member(&s, "Sam"),
            scout: w.member(&s, SCOUT),
            codex: w.member(&s, CODEX),
        };
        w.ui(
            "runLimits:update",
            json!({
                "keyId": key_id,
                "settings": { "allowed": [ids.priya, ids.sam], "dailyLimit": 20, "overrides": [] },
            }),
        );
        let admin_folder =
            w.ui("folders:create", json!({ "projectId": res, "name": "Admin" })).as_str().unwrap().to_owned();
        w.ui("folders:setAccess", json!({ "folderId": admin_folder, "members": [ids.priya, ids.scout] }));
        // docs:create is not ported. These cases only need its id for a refused call, not its content.
        let doc = w.put(
            Table::Docs,
            json!({
                "workspaceId": s.ws, "projectId": res, "folderId": admin_folder,
                "title": "Salaries", "type": "note", "createdBy": ids.priya,
            }),
        );
        let issue = w
            .ui_as(
                &priya,
                "issues:create",
                json!({
                    "projectId": res, "folderId": admin_folder, "title": "Salary review",
                }),
            )
            .unwrap();
        Self { w, s, res, sam, ids, key_id, key, hash, admin_folder, doc, issue }
    }

    fn start(&self, who: &Identity, args: Value) -> String {
        self.w.ui_as(who, "runs:start", args).unwrap().as_str().unwrap().to_owned()
    }

    fn start_owner(&self, args: Value) -> String {
        self.w.ui("runs:start", args).as_str().unwrap().to_owned()
    }

    fn runner(&self, action: &str, args: Value) -> Value {
        self.w.ok(&self.hash, RUNNER, action, args)
    }

    fn raw(&self, bearer: &str, action: &str, args: Value, agent: Option<&str>) -> AppResult<Value> {
        self.w.call(&sha256(bearer), agent.unwrap_or_default(), action, args)
    }

    fn run_of(&self, id: &str) -> Doc {
        self.w.app.store.read(|r| r.get(Table::Runs, id)).unwrap().unwrap()
    }

    fn claim(&self, id: &str) -> Claimed {
        let run = self.run_of(id);
        let foreign = foreign_run(&run, &fields(json!({ "createdBy": self.ids.rohan })));
        let won = self
            .runner("run_claim", json!({ "id": id, "device": "mac", "runner": "r1", "hold": true, "levels": true }));
        assert_eq!(won["won"], true);
        let token = won["token"].as_str().unwrap().to_owned();
        assert!(token.starts_with("atlasrun_"));
        let release = won.get("release").map(|r| r.as_str().unwrap().to_owned());
        if foreign {
            assert!(release.as_ref().unwrap().starts_with("atlasrel_"));
        } else {
            assert!(release.is_none());
        }
        Claimed { token, release }
    }

    // TS: hub/convex/sealedRuns.test.ts:451
    fn sams_device(&self) -> SamDevice {
        self.w.ui("members:setRole", json!({ "memberId": self.ids.sam, "role": "admin" }));
        let other =
            self.w.ui_as(&self.sam, "keys:create", json!({ "workspaceId": self.s.ws, "label": "Sam box" })).unwrap();
        let key = other["key"].as_str().unwrap().to_owned();
        for name in ["codex@sam", "claude-code@sam"] {
            self.raw(&key, "checkin", json!({}), Some(name)).unwrap();
        }
        let id = other["id"].as_str().unwrap().to_owned();
        let agent = self.w.member(&self.s, "codex@sam");
        self.w
            .ui_as(
                &self.sam,
                "runLimits:update",
                json!({
                    "keyId": id,
                    "settings": { "allowed": [self.ids.rohan, self.ids.priya], "dailyLimit": 20, "overrides": [] },
                }),
            )
            .unwrap();
        self.w.ui("members:setRole", json!({ "memberId": self.ids.sam, "role": "member" }));
        let source = self.start_owner(json!({ "agentId": agent, "prompt": "go" }));
        let claimed = self
            .raw(
                &key,
                "run_claim",
                json!({
                    "id": source, "device": "sam", "hold": true, "levels": true,
                }),
                Some("codex@sam"),
            )
            .unwrap();
        assert_eq!(claimed["won"], true);
        assert!(claimed["release"].as_str().unwrap().starts_with("atlasrel_"));
        SamDevice { id, key }
    }
}

fn refusal(result: AppResult<Value>, code: &str, expected: Option<&str>) {
    match result {
        Err(AppError::App { code: got, message }) => {
            assert_eq!(got, code);
            if let Some(expected) = expected {
                assert_eq!(message, expected);
            }
        }
        other => panic!("expected {code}, got {other:?}"),
    }
}

// TS: hub/convex/agentApi.test.ts:53
#[test]
fn a_device_cannot_claim_another_keys_run_or_finish_an_unclaimed_run() {
    let w = World::new("runner-device-boundaries");
    let s = w.studio("Atlas");
    let first = w.ui("keys:create", json!({ "workspaceId": s.ws, "label": "First device" }));
    let second = w.ui("keys:create", json!({ "workspaceId": s.ws, "label": "Second device" }));
    let h1 = sha256(first["key"].as_str().unwrap());
    let h2 = sha256(second["key"].as_str().unwrap());
    w.ok(&h1, "codex@one", "checkin", json!({}));
    w.ok(&h2, "codex@two", "checkin", json!({}));
    let agent = w.member(&s, "codex@one");
    let run = w.ui("runs:start", json!({ "agentId": agent, "prompt": "Test the runner" }));
    let claimed = w.call(&h2, "codex@two", "run_claim", json!({ "id": run, "device": "two" }));
    assert!(message(claimed.unwrap_err()).contains("No such run"));
    let finished = w.call(&h1, "codex@one", "run_update", json!({ "id": run, "status": "done" }));
    assert!(message(finished.unwrap_err()).contains("No such run"));
}

// TS: hub/convex/sealedRuns.test.ts:305
#[test]
fn an_old_kits_runner_waits_for_foreign_runs_while_the_owners_runs_still_go() {
    let f = Sealed::new("runner-old-kit");
    let old = json!({ "device": "mac", "agents": [RUNNER, SCOUT, CODEX] });
    let sam_run = f.start(&f.sam, json!({ "agentId": f.ids.codex, "prompt": "look around" }));
    let mine = f.start_owner(json!({ "agentId": f.ids.scout, "prompt": "tidy up" }));
    let offered = f.runner("runner_poll", old.clone());
    assert_eq!(offered["runs"].as_array().unwrap().iter().map(|r| &r["id"]).collect::<Vec<_>>(), vec![&json!(mine)]);
    assert_eq!(
        f.runner("run_claim", json!({ "id": sam_run, "device": "mac", "runner": "old" })),
        json!({ "won": false, "status": "queued" })
    );
    let run = f.run_of(&sam_run);
    assert_eq!(run["status"], "queued");
    assert_eq!(run["waiting"], "Waiting for this device's kit to update: its runner is older than sealed runs.");
    let listed = f.w.ui_as(&f.sam, "runs:list", json!({ "workspaceId": f.s.ws })).unwrap();
    let shown = listed.as_array().unwrap().iter().find(|r| r["run"]["_id"] == sam_run).unwrap();
    assert!(shown["run"]["waiting"].as_str().unwrap().contains("kit to update"));
    assert_eq!(f.runner("run_claim", json!({ "id": mine, "device": "mac", "runner": "old" }))["won"], true);
    f.runner("run_update", json!({ "id": mine, "status": "done" }));
    let offered = f.runner(
        "runner_poll",
        json!({ "device": "mac", "agents": [RUNNER, SCOUT, CODEX], "sealed": true, "levels": true }),
    );
    assert_eq!(offered["runs"].as_array().unwrap().iter().map(|r| &r["id"]).collect::<Vec<_>>(), vec![&json!(sam_run)]);
    f.claim(&sam_run);
    assert!(!f.run_of(&sam_run).contains_key("waiting"));
}

// TS: hub/convex/sealedRuns.test.ts:323
#[test]
fn an_old_kits_runner_gets_the_owners_run_behind_twenty_foreign_runs() {
    let f = Sealed::new("runner-old-kit-window");
    let sam_run = f.start(&f.sam, json!({ "agentId": f.ids.codex, "prompt": "look around" }));
    let mut copy = f.run_of(&sam_run);
    copy.remove("_id");
    copy.remove("_creationTime");
    f.w.app
        .store
        .write(|w| {
            for _ in 0..19 {
                w.insert(Table::Runs, copy.clone())?;
            }
            Ok(())
        })
        .unwrap();
    let mine = f.start_owner(json!({ "agentId": f.ids.codex, "prompt": "tidy up" }));
    let offered = f.runner("runner_poll", json!({ "device": "mac", "agents": [RUNNER, CODEX] }));
    assert_eq!(offered["runs"].as_array().unwrap().iter().map(|r| &r["id"]).collect::<Vec<_>>(), vec![&json!(mine)]);
}

// TS: hub/convex/sealedRuns.test.ts:351
#[test]
fn polling_keeps_quiet_owner_and_foreign_claims_held() {
    let f = Sealed::new("runner-sweep-heartbeat");
    let fresh = f.start_owner(json!({ "agentId": f.ids.codex, "prompt": "quiet work" }));
    f.claim(&fresh);
    let now = now_ms();
    let (foreign, cancelled) = f.w.app.store.write(|w| {
        w.patch(Table::Runs, &fresh, fields(json!({ "startedAt": 1, "heartbeatAt": now - 5.0 * 60.0 * 60_000.0, "unstarted": null })))?;
        let foreign = w.insert(Table::Runs, fields(json!({
            "workspaceId": f.s.ws, "agentId": f.ids.scout, "requestedBy": f.ids.sam, "starterId": f.ids.sam,
            "deviceKeyId": f.key_id, "heldOn": f.key_id, "releaseHash": "held", "status": "cancelled",
            "prompt": "x", "heartbeatAt": 1, "expiresAt": 3,
        })))?;
        for _ in 0..50 {
            w.insert(Table::Runs, fields(json!({
                "workspaceId": f.s.ws, "agentId": f.ids.scout, "requestedBy": f.ids.rohan, "starterId": f.ids.rohan,
                "deviceKeyId": f.key_id, "status": "cancelled", "prompt": "ended", "heartbeatAt": 1, "endedAt": 2, "expiresAt": 3,
            })))?;
            w.insert(Table::Runs, fields(json!({
                "workspaceId": f.s.ws, "agentId": f.ids.scout, "requestedBy": f.ids.rohan, "starterId": f.ids.rohan,
                "deviceKeyId": f.key_id, "status": "running", "prompt": "fresh", "heartbeatAt": now, "expiresAt": now + 1000.0,
            })))?;
        }
        let cancelled = w.insert(Table::Runs, fields(json!({
            "workspaceId": f.s.ws, "agentId": f.ids.scout, "requestedBy": f.ids.rohan, "starterId": f.ids.rohan,
            "deviceKeyId": f.key_id, "heldOn": f.key_id, "status": "cancelled", "prompt": "x",
            "heartbeatAt": now - 7.0 * 60.0 * 60_000.0, "expiresAt": 3,
        })))?;
        Ok((foreign, cancelled))
    }).unwrap();
    f.runner("runner_poll", json!({ "device": "mac", "agents": [CODEX], "sealed": true, "levels": true }));
    assert_eq!(f.run_of(&fresh)["status"], "running");
    let ended = f.run_of(&cancelled);
    assert_eq!(ended["status"], "cancelled");
    assert!(!ended.contains_key("endedAt"));
    assert!(!ended.contains_key("releasedAt"));
    let held = f.run_of(&foreign);
    assert_eq!(held["status"], "cancelled");
    assert_eq!(held["heldOn"], f.key_id);
    assert!(!held.contains_key("releasedAt"));
}

// TS: hub/convex/sealedRuns.test.ts:390
#[test]
fn a_run_token_only_works_on_its_claiming_device_and_before_key_revocation() {
    let f = Sealed::new("runner-token-device");
    f.w.ui("members:setRole", json!({ "memberId": f.ids.sam, "role": "admin" }));
    let other = f.w.ui_as(&f.sam, "keys:create", json!({ "workspaceId": f.s.ws, "label": "Sam box" })).unwrap();
    f.raw(other["key"].as_str().unwrap(), "checkin", json!({}), Some("codex@sam")).unwrap();
    let run = f.start(&f.sam, json!({ "agentId": f.ids.codex, "prompt": "go" }));
    let claimed = f.claim(&run);
    refusal(
        f.raw(&claimed.token, "checkin", json!({}), Some("codex@sam")),
        "forbidden",
        Some("This run is codex@mac; it cannot act as codex@sam"),
    );
    let mut agent = f.w.app.store.read(|r| r.get(Table::Members, &f.ids.codex)).unwrap().unwrap()["agent"].clone();
    agent["keyId"] = other["id"].clone();
    f.w.patch(Table::Members, &f.ids.codex, json!({ "agent": agent }));
    refusal(
        f.raw(&claimed.token, "doc_read", json!({ "id": f.doc }), None),
        "unauthorized",
        Some("This run has ended; its token no longer works"),
    );
    agent["keyId"] = json!(f.key_id);
    f.w.patch(Table::Members, &f.ids.codex, json!({ "agent": agent }));
    f.raw(&claimed.token, "checkin", json!({}), None).unwrap();
    f.w.ui("keys:revoke", json!({ "keyId": f.key_id }));
    refusal(f.raw(&claimed.token, "checkin", json!({}), None), "unauthorized", None);
}

// TS: hub/convex/sealedRuns.test.ts:416
#[test]
fn a_run_token_stays_sealed_to_its_run_for_the_whole_request() {
    let f = Sealed::new("runner-seal-request");
    let run = f.start(&f.sam, json!({ "agentId": f.ids.codex, "prompt": "go" }));
    f.claim(&run);
    let starters =
        f.w.app
            .store
            .write(|w| {
                w.patch(Table::Runs, &run, fields(json!({ "releasedAt": now_ms(), "heldOn": null })))?;
                let run = w.get(Table::Runs, &run)?.unwrap();
                let agent = w.get(Table::Members, &f.ids.codex)?.unwrap();
                let ctx = Ctx::new(&f.w.app, &f.w.app.identity);
                seal_to(&ctx, &agent, &run);
                let again = w.get(Table::Members, &f.ids.codex)?.unwrap();
                perms_for(&ctx, w, &again, None)?;
                Ok(run_starters(&ctx, w, &again)?
                    .into_iter()
                    .map(|m| m.map(|m| m["_id"].clone()).unwrap_or(Value::Null))
                    .collect::<Vec<_>>())
            })
            .unwrap();
    assert_eq!(starters, vec![json!(f.ids.sam)]);
}

// TS: hub/convex/sealedRuns.test.ts:497
#[test]
fn foreign_holds_remain_indexed_when_the_quota_starter_becomes_the_device_owner() {
    let f = Sealed::new("runner-foreign-index");
    let source = f.sams_device();
    let summoned = f.raw(&source.key, "summon", json!({ "to": SCOUT, "prompt": "go" }), Some("codex@sam")).unwrap();
    let run = summoned["run"].as_str().unwrap().to_owned();
    let mut agent = f.w.app.store.read(|r| r.get(Table::Members, &f.ids.scout)).unwrap().unwrap()["agent"].clone();
    agent["keyId"] = json!(source.id);
    f.w.patch(Table::Members, &f.ids.scout, json!({ "agent": agent }));
    let claimed = f
        .raw(
            &source.key,
            "run_claim",
            json!({ "id": run, "device": "sam", "hold": true, "levels": true }),
            Some("codex@sam"),
        )
        .unwrap();
    assert_eq!(claimed["won"], true);
    assert!(claimed["release"].as_str().unwrap().starts_with("atlasrel_"));
    let held = f.run_of(&run);
    assert_eq!(held["starterId"], f.ids.sam);
    assert_eq!(held["deviceKeyId"], source.id);
    assert_eq!(held["heldOn"], source.id);
    assert_eq!(held["foreignHold"], true);
    let held_ids =
        f.w.app
            .store
            .read(|r| {
                let ctx = Ctx::new(&f.w.app, &f.w.app.identity);
                Ok(held_runs(&ctx, r, &source.id)?.unwrap().iter().map(|r| r["_id"].clone()).collect::<Vec<_>>())
            })
            .unwrap();
    assert!(held_ids.contains(&json!(run)));
    f.w.patch(Table::Runs, &run, json!({ "heartbeatAt": 1 }));
    f.raw(
        &source.key,
        "runner_poll",
        json!({ "device": "sam", "agents": ["codex@sam"], "sealed": true, "levels": true }),
        Some("codex@sam"),
    )
    .unwrap();
    let held = f.run_of(&run);
    assert_eq!(held["status"], "running");
    assert_eq!(held["foreignHold"], true);
    assert_eq!(held["heldOn"], source.id);
}

// TS: hub/convex/agents.test.ts:363 (a requeued run keeps its device).
#[test]
fn a_requeued_run_keeps_its_key_and_rearms_the_queue_check() {
    let f = Sealed::new("runner-requeued-device");
    let run = f.start_owner(json!({ "agentId": f.ids.codex, "prompt": "Go" }));
    f.claim(&run);
    f.w.patch(Table::Runs, &run, json!({ "startedAt": now_ms() - 31.0 * 60_000.0 }));
    f.runner("runner_poll", json!({ "device": "mac", "agents": [CODEX], "sealed": true, "levels": true }));
    let queued = f.run_of(&run);
    assert_eq!(queued["status"], "queued");
    assert_eq!(queued["deviceKeyId"], f.key_id);
    let at = queued["requeuedAt"].clone();
    assert!(at.is_number());
    let scheduled =
        f.w.app
            .store
            .read(|r| {
                let jobs = r.scan(
                    Table::ScheduledFunctions,
                    &[("name", json!("runs:checkQueued"))],
                    krnl_store::Order::Asc,
                    None,
                )?;
                Ok(crate::functions::prosemirror::take_rows(jobs, 100)
                    .iter()
                    .any(|job| job["args"][0]["runId"] == run && job["args"][0]["requeuedAt"] == at))
            })
            .unwrap();
    assert!(scheduled);
    f.w.ui("keys:revoke", json!({ "keyId": f.key_id }));
    assert_eq!(f.run_of(&run)["status"], "failed");
    assert_eq!(f.run_of(&run)["tail"], "Not started: its device was disconnected.");
}

// TS: hub/convex/sealedRuns.test.ts:519. Its last line, that scout still reads the Admin doc, is left out:
// docs:create is not ported, so there is no doc here to read.
#[test]
fn an_owners_agent_summoning_another_of_their_agents_stays_an_owner_run() {
    let f = Sealed::new("runner-owner-summon");
    let queued = f.w.ok(&f.hash, SCOUT, "summon", json!({ "to": CODEX, "prompt": "tidy up" }));
    let run = queued["run"].as_str().unwrap().to_owned();
    let row = f.run_of(&run);
    assert_eq!(
        (&row["requestedBy"], &row["starterId"], &row["requesterOwnerId"], &row["accountableStarterIds"]),
        (&json!(f.ids.scout), &json!(f.ids.rohan), &json!(f.ids.rohan), &json!([f.ids.rohan]))
    );
    assert!(f.claim(&run).release.is_none());
    assert!(!f.run_of(&run).contains_key("heldOn"));
}

// TS: hub/convex/sealedRuns.test.ts:552
#[test]
fn a_queued_run_waits_until_people_behind_other_held_runs_can_see_it() {
    let f = Sealed::new("runner-device-visibility");
    let sam_run = f.start(&f.sam, json!({ "agentId": f.ids.codex, "prompt": "look around" }));
    let held = f.claim(&sam_run);
    let mine =
        f.start_owner(json!({ "agentId": f.ids.scout, "prompt": "Review the salaries", "issueId": f.issue["id"] }));
    let agents = json!({ "device": "mac", "agents": [RUNNER, SCOUT, CODEX] });
    let watch = || f.w.ui("agentLive:runnerWatch", json!({ "token": f.key, "agent": RUNNER, "device": "mac" }));
    let claim = |id: &str| {
        f.raw(&f.key, "run_claim", json!({ "id": id, "device": "mac", "hold": true, "levels": true }), Some(RUNNER))
    };
    assert_eq!(watch()["queued"], json!([]));
    assert_eq!(f.runner("runner_poll", agents.clone())["runs"], json!([]));
    assert!(matches!(claim(&mine), Err(AppError::App { code: "not_found", .. })));
    assert_eq!(f.run_of(&mine)["status"], "queued");
    f.runner("run_update", json!({ "id": sam_run, "status": "done", "release": held.release }));
    assert_eq!(watch()["queued"][0]["id"], mine);
    let offered = f.runner("runner_poll", agents);
    assert_eq!(offered["runs"].as_array().unwrap().iter().map(|r| &r["id"]).collect::<Vec<_>>(), vec![&json!(mine)]);
    f.claim(&mine);
    let later = f.start(&f.sam, json!({ "agentId": f.ids.codex, "prompt": "look again" }));
    assert!(matches!(claim(&later), Err(AppError::App { code: "not_found", .. })));
}

// TS: hub/convex/agents.test.ts:295 (KOB-384).
#[test]
fn a_claim_sent_again_with_its_nonce_wins_again_only_until_launch_authorisation() {
    let f = Sealed::new("runner-claim-nonce");
    let run = f.start_owner(json!({ "agentId": f.ids.scout, "prompt": "Scout the plan" }));
    let claim = || {
        let a = json!({ "id": run, "device": "mac", "runner": "r1", "hold": true, "levels": true, "nonce": "nonce-a" });
        f.runner("run_claim", a)
    };
    let first = claim();
    assert_eq!(first["won"], true);
    // The answer was lost on its way back: the same nonce gets the same win and token.
    let second = claim();
    assert_eq!(second["won"], true);
    assert!(second["token"] == first["token"]);
    let hash = |answer: &Value| json!(sha256(answer["token"].as_str().unwrap()));
    assert_eq!(f.run_of(&run)["tokenHash"], hash(&second));
    f.runner("run_update", json!({ "id": run, "nonce": "nonce-a", "launch": true }));
    f.runner("run_update", json!({ "id": run, "nonce": "nonce-a", "tail": "working" }));
    assert_eq!(claim(), json!({ "won": false, "status": "running" }));
    assert_eq!(f.run_of(&run)["tokenHash"], hash(&second));
}

// TS: hub/convex/claims.test.ts:137, 202 (KOB-514).
#[test]
fn only_the_run_that_holds_a_claim_can_move_it_or_release_it_with_a_result() {
    let f = Sealed::new("runner-scoped-claim");
    let issue = f.w.ui("issues:create", json!({ "projectId": f.res, "title": "Check claim identity" }));
    let key = issue["key"].clone();
    let run = f.start_owner(json!({ "agentId": f.ids.codex, "prompt": "Check the claim" }));
    let held = f.claim(&run);
    let as_run = |action, args| f.raw(&held.token, action, args, None).unwrap();
    let as_session = |action, args: Value| {
        dispatch(
            &f.w.app,
            &Dispatch {
                token_hash: &f.hash,
                agent: CODEX,
                action,
                args: &args,
                arg_keys: vec![],
                grant_token_hash: None,
                session: Some(Session {
                    cli: "claude".into(),
                    id: "c0d4e5f6-1a2b-4c3d-8e9f-0a1b2c3d4e5f".into(),
                    cwd: None,
                }),
            },
        )
    };
    as_run("issue_update", json!({ "id": key, "claim": true }));
    assert!(matches!(as_session("issue_update", json!({ "id": key, "claim": true })),
        Reply::Refused { code, .. } if code == "conflict"));
    refusal(f.w.call(&f.hash, CODEX, "issue_update", json!({ "id": key, "status": "done" })), "conflict", None);
    assert_eq!(as_run("issue_update", json!({ "id": key, "status": "in_review" }))["status"], "in_review");
    let result = json!({ "text": "Work is done.", "kind": "result", "issue": key });
    assert!(matches!(as_session("post", result.clone()), Reply::Result(_)));
    let claim = || f.w.app.store.read(|r| r.get(Table::Issues, issue["id"].as_str().unwrap())).unwrap().unwrap();
    assert_eq!(claim()["claim"]["runId"], run);
    as_run("post", result);
    assert!(claim().get("claim").is_none());
}

// TS: hub/convex/sealedRuns.test.ts:98 (KOB-516).
#[test]
fn a_run_cannot_mark_its_hidden_notices_done_or_reopen_them() {
    let f = Sealed::new("hidden-done");
    let run = f.start(&f.sam, json!({ "agentId": f.ids.scout, "prompt": "Review the inbox" }));
    let held = f.claim(&run);
    for done in [true, false] {
        let original = (!done).then_some(123);
        let notice = f.w.put(
            Table::Notifications,
            json!({
                "workspaceId": f.s.ws, "recipientId": f.ids.scout, "kind": "comment",
                "title": "A private issue", "issueId": f.issue["id"], "doneAt": original,
            }),
        );
        refusal(
            f.raw(&held.token, "done", json!({ "id": notice, "done": done }), None),
            "not_found",
            Some("No such inbox item"),
        );
        let bulk = f.raw(&held.token, "done", json!({ "ids": [notice], "done": done }), None).unwrap();
        assert_eq!(bulk[if done { "done" } else { "reopened" }], 0);
        let row = f.w.app.store.read(|r| r.get(Table::Notifications, &notice)).unwrap().unwrap();
        assert_eq!(row.get("doneAt").and_then(Value::as_i64), original);
    }
}

// TS: hub/convex/sealedRuns.test.ts:114 (KOB-516).
#[test]
fn a_card_move_into_a_tight_gap_keeps_hidden_cards_in_order() {
    let f = Sealed::new("hidden-rank");
    let above = f.w.ui("issues:create", json!({ "projectId": f.res, "title": "Above" }));
    let moving = f.w.ui("issues:create", json!({ "projectId": f.res, "title": "Moving" }));
    let below = f.w.ui("issues:create", json!({ "projectId": f.res, "title": "Below" }));
    let another = f.w.ui("issues:create", json!({ "projectId": f.res, "title": "Another hidden card" }));
    let row = |i: &Value| f.w.app.store.read(|r| r.get(Table::Issues, i["id"].as_str().unwrap())).unwrap().unwrap();
    f.w.patch(Table::Issues, another["id"].as_str().unwrap(), json!({ "folderId": row(&f.issue)["folderId"] }));
    let hidden_rank = 1024.0 + 1024.0 * f64::EPSILON;
    for (issue, rank) in
        [(&above, 1024.0), (&f.issue, hidden_rank), (&another, 2048.0), (&below, 3072.0), (&moving, 4096.0)]
    {
        f.w.patch(Table::Issues, issue["id"].as_str().unwrap(), json!({ "rank": rank }));
    }
    f.w.ok(&f.hash, CODEX, "issue_update", json!({ "id": moving["key"], "after": above["key"] }));
    let ranks = [&above, &moving, &f.issue, &another, &below].map(|i| row(i)["rank"].as_f64().unwrap());
    assert!(ranks.windows(2).all(|pair| pair[0] < pair[1]));
    for (issue, rank) in [(&f.issue, 2048), (&another, 2050), (&moving, 2500)] {
        f.w.patch(Table::Issues, issue["id"].as_str().unwrap(), json!({ "rank": rank }));
    }
    let before = row(&moving);
    f.w.ok(&f.hash, CODEX, "issue_update", json!({ "id": moving["key"], "after": above["key"] }));
    assert_eq!(row(&moving), before);
}

// TS: hub/convex/liveSessions.test.ts:94 (KOB-516).
#[test]
fn a_refused_call_leaves_the_session_heartbeat_unchanged() {
    use crate::functions::agent_limits::{limit, Limit};
    let f = Sealed::new("refused-heartbeat");
    let cli_session = "c0d4e5f6-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
    let call = |hash, agent, action, args: Value| {
        dispatch(
            &f.w.app,
            &Dispatch {
                token_hash: hash,
                agent,
                action,
                args: &args,
                arg_keys: vec![],
                grant_token_hash: None,
                session: Some(Session { cli: "claude".into(), id: cli_session.into(), cwd: None }),
            },
        )
    };
    assert!(matches!(call(&f.hash, CODEX, "checkin", json!({})), Reply::Result(_)));
    let session = || f.w.first(Table::LiveSessions, &[("cliSessionId", json!(cli_session))]).unwrap();
    let old = now_ms() - 3.0 * 60_000.0;
    f.w.patch(Table::LiveSessions, session()["_id"].as_str().unwrap(), json!({ "lastSeenAt": old }));
    let change = json!({ "id": "MISSING-1", "status": "done" });
    assert!(matches!(call(&f.hash, CODEX, "issue_update", change.clone()), Reply::Refused { status: 404, .. }));
    assert_eq!(session()["lastSeenAt"], old);
    let read_only = f.w.ui(
        "keys:createWorkspaceKey",
        json!({
            "workspaceId": f.s.ws, "name": "Reader", "projectIds": [f.res], "level": "read", "days": 1,
        }),
    );
    let read_hash = sha256(read_only["key"].as_str().unwrap());
    assert!(matches!(call(&read_hash, "Reader", "issue_update", change), Reply::Refused { status: 403, .. }));
    assert_eq!(f.w.app.store.read(|r| r.count(Table::LiveSessions, &[])).unwrap(), 1);
    for _ in 0..60 {
        limit(Limit::AgentRead, &f.hash).unwrap();
    }
    assert!(matches!(call(&f.hash, CODEX, "issues", json!({})), Reply::Refused { status: 429, .. }));
    assert_eq!(session()["lastSeenAt"], old);
}

// TS: hub/convex/agents.test.ts:334,389
#[test]
fn only_unapproved_launches_are_swept_and_an_old_nonce_cannot_launch_or_end_the_new_claim() {
    let f = Sealed::new("runner-launch-authorisation");
    let started = f.start(&f.sam, json!({ "agentId": f.ids.scout, "prompt": "first" }));
    let pending = f.start_owner(json!({ "agentId": f.ids.codex, "prompt": "second" }));
    let legacy = f.start_owner(json!({ "agentId": f.ids.scout, "prompt": "legacy" }));
    let claim = |id: &str, nonce: &str| {
        f.runner(
            "run_claim",
            json!({
                "id": id, "nonce": nonce, "device": "mac", "runner": "r1", "hold": true, "levels": true,
                "authorize": true,
            }),
        )
    };
    let grant = |id: &str, nonce: &str| json!({ "id": id, "nonce": nonce, "launch": true });
    assert_eq!(claim(&started, "first")["won"], true);
    assert_eq!(f.runner("run_update", grant(&started, "first")), json!({ "launched": true }));
    assert_eq!(f.runner("run_update", grant(&started, "first")), json!({ "launched": false }));
    assert_eq!(claim(&started, "first"), json!({ "won": false, "status": "running" }));
    assert_eq!(claim(&pending, "pending")["won"], true);
    f.claim(&legacy);
    f.w.patch(Table::Runs, &legacy, json!({ "launchState": null, "claimNonceHash": null }));
    // Simulate 31 minutes without a report or a service restart losing any live presence.
    f.w.app
        .store
        .write(|w| {
            for id in [&started, &pending, &legacy] {
                w.patch(Table::Runs, id, fields(json!({ "startedAt": now_ms() - 31.0 * 60_000.0 })))?;
            }
            Ok(())
        })
        .unwrap();
    f.runner("runner_poll", json!({ "device": "mac", "agents": [RUNNER, CODEX] }));
    assert_eq!(f.run_of(&started)["status"], "running");
    assert_eq!(f.run_of(&started)["launchState"], "authorized");
    assert_eq!(f.run_of(&started)["heldOn"], f.key_id);
    assert_eq!(f.run_of(&legacy)["status"], "running");
    assert_eq!(f.run_of(&pending)["status"], "queued");
    assert_eq!(claim(&pending, "new")["won"], true);
    for args in [grant(&pending, "pending"), json!({ "id": pending, "nonce": "pending", "status": "failed" })] {
        refusal(f.w.call(&f.hash, RUNNER, "run_update", args), "not_found", Some("No such run"));
    }
    assert_eq!(f.runner("run_update", grant(&pending, "new")), json!({ "launched": true }));
}

// TS: hub/convex/agents.test.ts:413
#[test]
fn launch_recovery_reports_a_hold_without_releasing_it_or_overwriting_a_final_tail() {
    let f = Sealed::new("runner-recovery");
    let id = f.start(&f.sam, json!({ "agentId": f.ids.scout, "prompt": "recover" }));
    let claim = f.runner(
        "run_claim",
        json!({
            "id": id, "nonce": "recovery", "device": "mac", "runner": "r1", "hold": true,
            "levels": true, "authorize": true,
        }),
    );
    let notice = "The runner restarted while work may still be active.";
    let recover = || f.runner("run_update", json!({ "id": id, "nonce": "recovery", "recover": true, "tail": notice }));
    assert_eq!(recover(), json!({ "held": false }));
    assert_eq!(
        f.runner("run_update", json!({ "id": id, "nonce": "recovery", "launch": true })),
        json!({ "launched": true })
    );
    f.runner("run_update", json!({ "id": id, "nonce": "recovery", "tail": "work so far" }));
    assert_eq!(recover(), json!({ "held": true }));
    assert_eq!(recover(), json!({ "held": true }));
    let row = f.run_of(&id);
    assert_eq!(row["tail"], format!("work so far\n{notice}"));
    assert_eq!(row["heldOn"], f.key_id);
    f.runner(
        "run_update",
        json!({
            "id": id, "nonce": "recovery", "status": "done", "tail": "all done", "release": claim["release"],
        }),
    );
    assert_eq!(recover(), json!({ "held": false }));
    assert_eq!(f.run_of(&id)["tail"], "all done");
}

// KOB-496: a run's writes reach only where its starters can, as its reads do (lib/access.ts), and
// what it says is recorded against it.
#[test]
fn a_run_writes_only_inside_the_folders_its_starters_can_see() {
    let f = Sealed::new("runner-writes-scope");
    let key = f.issue["key"].clone();
    let hidden = Some("No issue \"RES-1\". Use a key like VAL-12.");
    let sams = f.start(&f.sam, json!({ "agentId": f.ids.scout, "prompt": "tidy the salaries" }));
    let held = f.claim(&sams);
    // Sam is not on Admin's list, so his run on scout cannot write there, though scout is.
    for (action, args) in [
        ("issue_comment", json!({ "id": key, "text": "seen it" })),
        ("issue_update", json!({ "id": key, "claim": true })),
        ("post", json!({ "text": "About the salaries", "issue": key })),
    ] {
        refusal(f.raw(&held.token, action, args, None), "not_found", hidden);
    }
    // While it is held, scout on the device key is cut to Sam too.
    refusal(f.w.call(&f.hash, SCOUT, "issue_comment", json!({ "id": key, "text": "seen it" })), "not_found", hidden);
    // Where Sam can see, it writes, and its post is the run's own, so the run's end posts no fallback for it.
    let posted = f
        .raw(&held.token, "post", json!({ "text": "Tidied.", "project": "ResumeGuru", "kind": "result" }), None)
        .unwrap();
    let m = f.w.app.store.read(|r| r.get(Table::Messages, posted["id"].as_str().unwrap())).unwrap().unwrap();
    assert_eq!((&m["authorId"], &m["runId"]), (&json!(f.ids.scout), &json!(sams)));
    assert!(m.get("sessionId").is_none());
    f.runner("run_update", json!({ "id": sams, "status": "done", "release": held.release }));
    let activity =
        f.w.app.store.read(|r| r.count(Table::IssueActivity, &[("issueId", f.issue["id"].clone())])).unwrap();

    // Priya is on the list: her run on scout comments, and its claim names the run.
    let priya = crate::functions::world::person("priya");
    let priyas = f.start(&priya, json!({ "agentId": f.ids.scout, "prompt": "review the salaries" }));
    let hers = f.claim(&priyas);
    assert_eq!(
        f.raw(&hers.token, "issue_comment", json!({ "id": key, "text": "Looked" }), None).unwrap(),
        json!({ "ok": true })
    );
    let claimed = f.raw(&hers.token, "issue_update", json!({ "id": key, "claim": true }), None).unwrap();
    assert_eq!(claimed["assignee"], SCOUT);
    let issue = f.w.app.store.read(|r| r.get(Table::Issues, f.issue["id"].as_str().unwrap())).unwrap().unwrap();
    assert_eq!((&issue["claim"]["memberId"], &issue["claim"]["runId"]), (&json!(f.ids.scout), &json!(priyas)));
    let after = f.w.app.store.read(|r| r.count(Table::IssueActivity, &[("issueId", f.issue["id"].clone())])).unwrap();
    assert!(after > activity);
    // Admin has no channel of its own, so even her run cannot post about it anywhere wider.
    refusal(f.raw(&hers.token, "post", json!({ "text": "Done", "issue": key }), None), "bad_request", None);
    // Nor can a run's token mark another member's inbox item done.
    let theirs = f.w.first(Table::Notifications, &[("recipientId", json!(f.ids.priya))]).unwrap();
    refusal(f.raw(&hers.token, "done", json!({ "id": theirs["_id"] }), None), "not_found", Some("No such inbox item"));
}

// TS: hub/convex/agentRuns.test.ts:134, on scout rather than the runner's own agent.
#[test]
fn a_run_that_posted_its_own_result_gets_no_fallback_however_busy_the_channel() {
    let f = Sealed::new("runner-own-result");
    let general = f.w.id_of(
        Table::Channels,
        &[("workspaceId", json!(f.s.ws)), ("projectId", json!(f.res)), ("name", json!("general"))],
    );
    let run = f.start_owner(json!({ "agentId": f.ids.scout, "prompt": "Tidy the copy", "channelId": general }));
    let held = f.claim(&run);
    f.raw(
        &held.token,
        "post",
        json!({ "project": "ResumeGuru", "text": "Done: the copy is tidy.", "kind": "result" }),
        None,
    )
    .unwrap();
    let other = f.w.send(&f.s, &general, "Unrelated thread", &[]);
    for i in 0..120 {
        f.w.put(
            Table::Messages,
            json!({ "workspaceId": f.s.ws, "channelId": general, "parentId": other, "authorId": f.ids.rohan,
                    "body": format!("reply {i}"), "kind": "note", "mentions": [] }),
        );
    }
    f.runner("run_update", json!({ "id": run, "status": "done", "exit": 0 }));
    let fallbacks = f
        .w
        .app
        .store
        .read(|r| {
            let walk = r.scan(Table::Messages, &[("channelId", json!(general))], krnl_store::Order::Asc, None)?;
            let rows = crate::functions::agent_api::names::decide(walk, 500);
            Ok(rows.iter().filter(|m| m["body"].as_str().is_some_and(|b| b.contains("posted nothing itself"))).count())
        })
        .unwrap();
    assert_eq!(fallbacks, 0);
}

struct FolderQueries<'a> {
    conn: &'a Connection,
    count: Box<AtomicUsize>,
}

impl<'a> FolderQueries<'a> {
    fn start(conn: &'a Connection) -> Self {
        let guard = Self { conn, count: Box::new(AtomicUsize::new(0)) };
        // SAFETY: the boxed counter stays at this address until Drop removes the callback.
        let rc = unsafe {
            ffi::sqlite3_trace_v2(
                conn.handle(),
                ffi::SQLITE_TRACE_STMT,
                Some(count_folder_queries),
                (&*guard.count as *const AtomicUsize).cast_mut().cast(),
            )
        };
        assert_eq!(rc, ffi::SQLITE_OK);
        guard
    }
}

impl Drop for FolderQueries<'_> {
    fn drop(&mut self) {
        // SAFETY: the connection outlives the guard; remove its callback before freeing the counter.
        unsafe {
            ffi::sqlite3_trace_v2(self.conn.handle(), 0, None, std::ptr::null_mut());
        }
    }
}

unsafe extern "C" fn count_folder_queries(
    event: c_uint,
    context: *mut c_void,
    _: *mut c_void,
    sql: *mut c_void,
) -> c_int {
    if event != ffi::SQLITE_TRACE_STMT || context.is_null() || sql.is_null() {
        return 0;
    }
    // SAFETY: SQLite supplies a nul-terminated SQL string for this event, valid during the callback.
    let sql = unsafe { CStr::from_ptr(sql.cast()) }.to_bytes();
    let table = b" from folders ";
    if sql.starts_with(b"select id, created, doc") && sql.windows(table.len()).any(|part| part == table) {
        // SAFETY: the guard owns this boxed counter and unregisters the callback before dropping it.
        unsafe { &*context.cast::<AtomicUsize>() }.fetch_add(1, Ordering::Relaxed);
    }
    0
}

// TS: hub/convex/sealedRuns.test.ts:580
#[test]
fn runner_poll_reads_the_folders_once_however_many_runs_are_queued() {
    let f = Sealed::new("runner-folder-reads");
    for i in 0..8 {
        let folder = f
            .w
            .ui("folders:create", json!({ "projectId": f.res, "parentId": f.admin_folder, "name": format!("F{i}") }));
        let issue =
            f.w.ui("issues:create", json!({ "projectId": f.res, "folderId": folder, "title": format!("Task {i}") }));
        f.start_owner(json!({ "agentId": f.ids.scout, "prompt": format!("task {i}"), "issueId": issue["id"] }));
    }
    let hash = sha256(&f.key);
    let args = json!({ "device": "mac", "agents": [RUNNER, SCOUT], "authorize": true });
    let (out, reads) =
        f.w.app
            .store
            .write(|w| {
                let queries = FolderQueries::start(w.conn());
                let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
                let ctx = Ctx::new(&f.w.app, &nobody);
                let call = Call { token_hash: &hash, agent: RUNNER, action: "runner_poll", args: &args, session: None };
                let out = handle_call(&ctx, w, &call, || Ok(()))?.into_inner();
                Ok((out, queries.count.load(Ordering::Relaxed)))
            })
            .unwrap();
    assert_eq!(out["runs"].as_array().unwrap().len(), 8);
    assert_eq!(reads, 1);
}

// TS: hub/convex/agentRuns.test.ts:175
#[test]
fn thread_returns_the_newest_replies_of_a_long_thread() {
    let w = World::new("runner-thread");
    let s = w.studio("KRNL");
    let project = w.project(&s, "ResumeGuru");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(
        &key,
        "claude-code@mac",
        "runner_poll",
        json!({ "device": "mac", "agents": ["claude-code@mac", "cursor@mac", "codex@mac"], "sealed": true, "levels": true }),
    );
    let general = w.channel(&s, Some(&project));
    let root = w.ui("messages:send", json!({ "channelId": general, "body": "Long one" }));
    w.app
        .store
        .write(|write| {
            for i in 0..230 {
                write.insert(
                    Table::Messages,
                    fields(json!({
                        "workspaceId": s.ws, "channelId": general, "parentId": root, "authorId": s.owner,
                        "body": format!("reply {i}"), "kind": "note", "mentions": [],
                    })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let thread = w.ok(&key, "cursor@mac", "thread", json!({ "id": root }));
    let texts: Vec<&str> = thread.as_array().unwrap().iter().map(|m| m["text"].as_str().unwrap()).collect();
    assert_eq!(texts[0], "Long one");
    assert_eq!(texts.last(), Some(&"reply 229"));
    assert_eq!(texts[1], "reply 30");
}

// TS: hub/convex/handoffs.test.ts:346
#[test]
fn removing_an_agent_fails_its_queued_requests() {
    let f = Sealed::new("runner-member-end");
    let asked = f.w.ok(&f.hash, SCOUT, "summon", json!({ "to": CODEX, "prompt": "check the changelog" }));
    let id = asked["run"].as_str().unwrap();
    let queued = f.run_of(id);
    assert_eq!(queued["status"], "queued");
    assert_eq!(queued["requestedBy"], f.ids.scout);
    f.w.ui("members:remove", json!({ "memberId": f.ids.scout }));
    let failed = f.run_of(id);
    assert_eq!(failed["status"], "failed");
    assert_eq!(failed["tail"], "Not started: whoever asked for it left the workspace.");
}

// TS: hub/convex/handoffs.test.ts:355, :447
#[test]
fn issue_less_work_from_a_missing_starter_is_hidden_and_retired_by_poll() {
    let f = Sealed::new("runner-asker-gone");
    let queued = f.w.ok(&f.hash, CODEX, "summon", json!({ "to": RUNNER, "prompt": "tidy up" }));
    let left = queued["run"].as_str().unwrap();
    f.w.patch(Table::Members, &f.ids.codex, json!({ "removed": true }));
    let claim =
        f.raw(&f.key, "run_claim", json!({ "id": left, "device": "mac", "hold": true, "levels": true }), Some(RUNNER));
    assert!(matches!(claim, Err(AppError::App { code: "not_found", .. })));
    assert_eq!(f.run_of(left)["status"], "queued");
    assert_eq!(
        f.w.ui("agentLive:runnerWatch", json!({ "device": "mac", "agent": RUNNER, "token": f.key }))["queued"],
        json!([])
    );
    let offered =
        f.runner("runner_poll", json!({ "device": "mac", "agents": [RUNNER], "sealed": true, "levels": true }));
    assert_eq!(offered["runs"], json!([]));
    let failed = f.run_of(left);
    assert_eq!(failed["status"], "failed");
    assert_eq!(failed["tail"], "Not started: whoever asked for it left the workspace.");
}

// TS: hub/convex/agents.test.ts:311
#[test]
fn installed_kits_can_receive_updates_and_report_legacy_claims_but_cannot_claim() {
    let f = Sealed::new("runner-old-kit-protocol");
    let call = |action, args| f.w.call_wire(&f.hash, RUNNER, action, args).unwrap();
    let poll = || call("runner_poll", json!({ "device": "mac", "agents": [RUNNER, CODEX], "kit": "old" }));
    let id = f.start_owner(json!({ "agentId": f.ids.codex, "prompt": "Keep queued" }));
    assert_eq!(poll()["runs"], json!([]));
    let message = "Update this device’s kit to start runs.";
    assert_eq!(
        call("run_claim", json!({ "id": id, "device": "mac", "nonce": "legacy-nonce" })),
        json!({ "won": false, "status": "queued", "reason": message })
    );
    let list = f.w.ui("members:list", json!({ "workspaceId": f.s.ws }));
    let codex = list.as_array().unwrap().iter().find(|m| m["member"]["_id"] == f.ids.codex).unwrap();
    assert_eq!(codex["status"]["doing"], message);
    f.w.ui("agents:requestKitUpdate", json!({ "memberId": f.ids.codex }));
    assert!(poll()["update"].is_number());
    f.w.patch(Table::Runs, &id, json!({ "status": "running", "deviceKeyId": f.key_id, "unstarted": true }));
    assert_eq!(call("run_update", json!({ "id": id })), json!({ "status": "running", "acted": true }));
    assert_eq!(call("run_update", json!({ "id": id, "status": "done" })), json!({ "status": "done" }));
}

// TS: hub/convex/agents.test.ts:331
#[test]
fn a_quiet_owner_run_stays_held_after_six_hours_and_can_be_released() {
    let f = Sealed::new("runner-quiet-owner-hold");
    let id = f.start_owner(json!({ "agentId": f.ids.codex, "prompt": "Keep held" }));
    let nonce = "owner-launch";
    let claim = f.runner("run_claim", json!({ "id": id, "device": "mac", "authorize": true, "nonce": nonce }));
    assert_eq!(claim["won"], true);
    assert_eq!(
        f.runner("run_update", json!({ "id": id, "nonce": nonce, "launch": true })),
        json!({ "launched": true })
    );
    f.w.patch(Table::Runs, &id, json!({ "heartbeatAt": now_ms() - 7.0 * 60.0 * 60_000.0 }));
    f.runner("runner_poll", json!({ "device": "mac", "agents": [CODEX] }));
    let devices = f.w.ui("runLimits:devices", json!({ "workspaceId": f.s.ws }));
    let run = &devices[0]["held"]["runs"][0];
    assert_eq!(
        (&run["runId"], &run["foreign"], &run["quiet"], &run["status"]),
        (&json!(id), &json!(false), &json!(true), &json!("running"))
    );
    assert!(!f.run_of(&id).contains_key("releasedAt"));
    f.w.ui("runs:cancel", json!({ "runId": id }));
    assert_eq!(f.w.ui("runs:releaseDevice", json!({ "keyId": f.key_id })), json!(1));
    assert!(f.run_of(&id)["releasedAt"].is_number());
}

// TS: hub/convex/agents.test.ts:282
#[test]
fn a_delayed_claim_retry_preserves_the_winning_credentials() {
    let f = Sealed::new("runner-stable-claim-secrets");
    let id = f.start(&f.sam, json!({ "agentId": f.ids.scout, "prompt": "Work once" }));
    let claim = |nonce| {
        f.runner(
            "run_claim",
            json!({ "id": id, "device": "mac", "hold": true, "levels": true, "authorize": true, "nonce": nonce }),
        )
    };
    let first = claim("nonce-a");
    assert_eq!(first["won"], true);
    assert!(claim("nonce-a") == first);
    assert_eq!(claim("nonce-b"), json!({ "won": false, "status": "running" }));
    assert_eq!(
        f.runner("run_update", json!({ "id": id, "nonce": "nonce-a", "launch": true })),
        json!({ "launched": true })
    );
    f.raw(first["token"].as_str().unwrap(), "checkin", json!({}), Some(SCOUT)).unwrap();
    f.runner("run_update", json!({ "id": id, "nonce": "nonce-a", "status": "done", "release": first["release"] }));
    assert_eq!(f.run_of(&id)["status"], "done");
    assert!(f.run_of(&id)["releasedAt"].is_number());
}

// TS: hub/convex/agents.test.ts:460
#[test]
fn claim_of_a_run_that_became_hidden_returns_the_missing_run_response() {
    let f = Sealed::new("hidden-run-claim");
    let run = f.start_owner(json!({ "agentId": f.ids.scout, "prompt": "Private work", "issueId": f.issue["id"] }));
    f.w.ui("folders:setAccess", json!({ "folderId": f.admin_folder, "members": [] }));
    let claim = |id: &str| {
        f.raw(&f.key, "run_claim", json!({ "id": id, "device": "mac", "hold": true, "levels": true }), Some(RUNNER))
    };
    for id in ["missing", &run] {
        assert!(matches!(claim(id), Err(AppError::App { code: "not_found", message }) if message == "No such run"));
    }
    assert_eq!(f.run_of(&run)["status"], "queued");
    assert_eq!(
        f.runner("runner_poll", json!({ "device": "mac", "agents": [SCOUT], "sealed": true, "levels": true }))["runs"],
        json!([])
    );
    assert_eq!(f.run_of(&run)["status"], "failed");
    assert!(matches!(claim(&run), Err(AppError::App { code: "not_found", message }) if message == "No such run"));
}

// TS: hub/convex/handoffs.test.ts:420
#[test]
fn a_lost_claim_stays_held_after_its_requesting_agent_leaves() {
    let f = Sealed::new("lost-claim-asker-gone");
    let run = f.start(&f.sam, json!({ "agentId": f.ids.scout, "prompt": "Look around" }));
    f.w.patch(Table::Runs, &run, json!({ "requestedBy": f.ids.codex }));
    let claim = || {
        f.raw(
            &f.key,
            "run_claim",
            json!({ "id": run, "device": "mac", "nonce": "lost", "hold": true, "levels": true }),
            Some(RUNNER),
        )
    };
    assert_eq!(claim().unwrap()["won"], true);
    let before = f.run_of(&run);
    f.w.ui("members:remove", json!({ "memberId": f.ids.codex }));
    assert!(matches!(claim(), Err(AppError::App { code: "not_found", .. })));
    let row = f.run_of(&run);
    assert_eq!(row["status"], "running");
    assert_eq!(row["unstarted"], true);
    for field in ["heldOn", "tokenHash", "releaseHash"] {
        assert_eq!(row[field], before[field]);
    }
}

// TS: hub/convex/handoffs.test.ts:435
#[test]
fn removing_a_device_owner_ends_requests_from_agents_moved_onto_the_device() {
    let f = Sealed::new("removed-device-owner-requests");
    f.sams_device();
    let source = f.w.member(&f.s, RUNNER);
    let destination = f.w.member(&f.s, "codex@sam");
    let named = f.w.ui("agents:createAgent", json!({ "workspaceId": f.s.ws, "name": "Delegate", "hostId": source }));
    f.w.ui("members:setAccess", json!({ "memberId": named, "perms": crate::access::Perms::ALL_EDIT }));
    let asked = f.w.ok(&f.hash, "Delegate", "summon", json!({ "to": SCOUT, "prompt": "Review the log" }));
    let run = asked["run"].as_str().unwrap();
    let queued = f.run_of(run);
    assert_eq!(queued["requesterOwnerId"], f.ids.rohan);
    assert_eq!(queued["requestedBy"], named);
    f.w.ui("agents:updateAgent", json!({ "memberId": named, "hostId": destination }));
    f.w.ui("members:remove", json!({ "memberId": f.ids.sam }));
    let row = f.run_of(run);
    assert_eq!(row["status"], "failed");
    assert_eq!(row["tail"], "Not started: whoever asked for it left the workspace.");
}

// TS: hub/convex/agents.test.ts:560
#[test]
fn a_finished_owner_run_with_unverified_cleanup_is_held_for_signed_in_release() {
    let f = Sealed::new("retained-owner-cleanup");
    let id = f.start_owner(json!({ "agentId": f.ids.scout, "prompt": "Keep held until confirmed" }));
    let nonce = "unverified-cleanup";
    assert_eq!(f.runner("run_claim", json!({ "id": id, "device": "mac", "nonce": nonce }))["won"], true);
    assert_eq!(f.runner("run_update", json!({ "id": id, "nonce": nonce, "launch": true }))["launched"], true);
    let tail = "Could not verify that every process stopped. The run is held.";
    let mut report = json!({ "id": id, "nonce": nonce, "status": "failed", "tail": tail, "retain": true });
    assert_eq!(f.runner("run_update", report.clone())["status"], "failed");
    report.as_object_mut().unwrap().remove("retain");
    f.runner("run_update", report);
    let held = f.run_of(&id);
    assert!(held["endedAt"].is_number());
    assert_eq!(held["retained"], true);
    assert!(!held.contains_key("releasedAt"));
    let devices = f.w.ui("runLimits:devices", json!({ "workspaceId": f.s.ws }));
    assert_eq!(devices[0]["held"]["runs"][0]["runId"], id);
    f.w.app
        .store
        .write(|w| {
            for _ in 0..1100 {
                w.insert(Table::Runs, fields(json!({
                "workspaceId": f.s.ws, "agentId": f.ids.scout, "deviceKeyId": f.key_id,
                "requestedBy": held["requestedBy"], "status": "done", "prompt": "x", "endedAt": 1, "expiresAt": 2,
            })))?;
            }
            Ok(())
        })
        .unwrap();
    let holds = f.w.ui("runLimits:releaseHolds", json!({ "workspaceId": f.s.ws }));
    assert_eq!(holds["runs"].as_array().unwrap().len(), 1);
    assert_eq!(holds["runs"][0]["runId"], id);
    assert!(matches!(
        f.w.ui_as(&f.w.app.identity, "agents:archiveAgent", json!({ "memberId": f.ids.scout })),
        Err(AppError::App { code: "conflict", message, .. }) if message.contains("is running")
    ));
    f.w.ui("runs:release", json!({ "runId": id }));
    assert!(f.run_of(&id)["releasedAt"].is_number());
    f.w.ui("agents:archiveAgent", json!({ "memberId": f.ids.scout }));
}

// TS: hub/convex/agents.test.ts:479
#[test]
fn a_repaired_device_owner_can_release_the_revoked_keys_hold() {
    let f = Sealed::new("revoked-key-hold");
    let id = f.start(&f.sam, json!({ "agentId": f.ids.scout, "prompt": "Hold across pairing" }));
    let nonce = "old-device-claim";
    let claimed =
        f.runner("run_claim", json!({ "id": id, "device": "mac", "nonce": nonce, "hold": true, "levels": true }));
    assert_eq!(claimed["won"], true);
    assert_eq!(f.runner("run_update", json!({ "id": id, "nonce": nonce, "launch": true }))["launched"], true);
    f.w.ui("keys:revoke", json!({ "keyId": f.key_id }));
    let pairing = f.w.ui("keys:startPairing", json!({ "workspaceId": f.s.ws, "label": "MacBook" }));
    let replacement =
        f.w.app
            .store
            .write(|w| {
                Ok(crate::functions::keys::redeem_pairing(
                    w,
                    None,
                    json!({ "code": pairing["code"], "device": "mac", "found": [] }),
                    None,
                )?)
            })
            .unwrap();
    assert_eq!(replacement["ok"], true);
    refusal(
        f.raw(
            replacement["key"].as_str().unwrap(),
            "run_update",
            json!({ "id": id, "nonce": nonce, "status": "done", "release": claimed["release"] }),
            Some(RUNNER),
        ),
        "not_found",
        Some("No such run"),
    );
    let args = json!({ "workspaceId": f.s.ws });
    let holds = f.w.ui("runLimits:releaseHolds", args.clone());
    let old = &holds["runs"][0];
    assert_eq!((&old["keyId"], &old["disconnected"], &old["runId"]), (&json!(f.key_id), &json!(true), &json!(id)));
    let for_sam = f.w.ui_as(&f.sam, "runLimits:releaseHolds", args.clone()).unwrap();
    assert_eq!(for_sam["runs"], json!([]));
    f.w.ui("runs:release", json!({ "runId": id }));
    assert!(f.run_of(&id)["releasedAt"].is_number());
    assert_eq!(f.w.ui("runLimits:releaseHolds", args)["runs"], json!([]));
}

// TS: hub/convex/agents.test.ts:502
#[test]
fn cancellation_before_the_permit_atomically_ends_the_attempt_and_releases_the_hold() {
    let f = Sealed::new("cancel-before-permit");
    let id = f.start(&f.sam, json!({ "agentId": f.ids.scout, "prompt": "Cancel before launch" }));
    let nonce = "before-permit";
    let claimed =
        f.runner("run_claim", json!({ "id": id, "device": "mac", "hold": true, "levels": true, "nonce": nonce }));
    assert_eq!(claimed["won"], true);
    f.w.ui_as(&f.sam, "runs:cancel", json!({ "runId": id })).unwrap();
    for _ in 0..2 {
        assert_eq!(
            f.runner("run_update", json!({ "id": id, "nonce": nonce, "launch": true })),
            json!({ "launched": false, "cancelled": true })
        );
    }
    let run = f.run_of(&id);
    assert!(run["endedAt"].is_number());
    assert!(run["releasedAt"].is_number());
    assert!(!run.contains_key("heldOn"));
}

#[test]
fn a_desktop_runner_can_go_offline_and_return_before_its_heartbeat_expires() {
    let f = Sealed::new("runner-farewell");
    let poll = || f.runner("runner_poll", json!({"device":"mac", "agents":[CODEX], "authorize":true}));
    let key = || f.w.ui("keys:list", json!({"workspaceId":f.s.ws}))[0].clone();
    poll();
    assert!(key()["runnerStopped"].is_null());
    let reply = f.runner("runner_poll", json!({"device":"mac","stopped":[CODEX]}));
    assert_eq!(reply["runs"], json!([]));
    assert_eq!(key()["runnerStopped"], true);
    assert!(key()["lastUsedAt"].is_number());
    let status = || f.w.first(Table::AgentStatus, &[("memberId", json!(f.ids.codex))]).unwrap();
    assert_eq!(status()["runner"], false);
    poll();
    assert_eq!(status()["runner"], true);
    assert!(key()["runnerStopped"].is_null());
}
