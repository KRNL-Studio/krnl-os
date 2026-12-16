//! Agent API parity for work.rs. work_queue.rs already tests the queue's own operations;
//! these cases reach them through the agent caller and its verified run credential.

use krnl_core::{AppError, Table};
use krnl_store::Doc;
use serde_json::{json, Value};

use super::tests::{message, sha256, Studio, World};
use crate::functions::now_ms;

const BOT: &str = "codex@test";
const RUNNER: &str = "claude@test";

fn row(w: &World, table: Table, id: &str) -> Doc {
    w.app.store.read(|r| r.get(table, id)).unwrap().unwrap()
}

fn refused(w: &World, key: &str, action: &str, args: Value, code: &str, expected: &str) {
    match w.call(key, BOT, action, args) {
        Err(AppError::App { code: got, message }) => assert_eq!((got, message.as_str()), (code, expected)),
        other => panic!("{action}: expected {code}: {expected}, got {other:?}"),
    }
}

fn agents(w: &World, s: &Studio) -> String {
    let (_, key) = w.key(s, "Synthetic device");
    for name in [BOT, RUNNER] {
        w.ok(&key, name, "checkin", json!({}));
    }
    key
}

fn start(w: &World, agent: &str, extra: Value) -> String {
    let mut args = json!({ "agentId": agent, "prompt": "Draft the plan" });
    args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    w.ui("runs:start", args).as_str().unwrap().to_owned()
}

fn result(id: &str, revision: Value) -> Value {
    json!({ "id": id, "revision": revision, "summary": "Passed synthetic checks",
        "pull_request": "https://github.com/a/b/pull/1", "evidence_url": "https://example.com/evidence" })
}

fn configure(w: &World, s: &Studio, issue: &str, worker: &str, dependencies: Value) {
    w.ui(
        "workQueue:configure",
        json!({ "issueId": issue, "reviewerId": s.owner, "workerId": worker,
        "dependsOn": dependencies, "budgetMinutes": 5, "maxAttempts": 1 }),
    );
}

// TS: hub/convex/agentParity.test.ts:66
#[test]
fn an_agent_cancels_a_run_it_may_manage_once_and_no_run_it_may_not() {
    let w = World::new("work-cancel");
    let s = w.studio("KRNL");
    let key = agents(&w, &s);
    let runner = w.member(&s, RUNNER);
    let first = start(&w, &runner, json!({}));
    assert_eq!(w.ok(&key, BOT, "run_cancel", json!({ "id": first })), json!({ "cancelled": true }));
    assert_eq!(row(&w, Table::Runs, &first)["status"], "cancelled");
    assert_eq!(w.ok(&key, BOT, "run_cancel", json!({ "id": first })), json!({ "cancelled": false }));

    let second = start(&w, &runner, json!({}));
    w.ui(
        "members:setAccess",
        json!({ "memberId": w.member(&s, BOT), "perms": {
        "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "view" } }),
    );
    refused(&w, &key, "run_cancel", json!({ "id": second }), "forbidden", "You need edit access to agents here");
    assert_eq!(row(&w, Table::Runs, &second)["status"], "queued");

    let elsewhere = w.studio("Private");
    let (_, other_key) = w.key(&elsewhere, "Private device");
    w.ok(&other_key, "codex@priya", "checkin", json!({}));
    let hidden = start(&w, &w.member(&elsewhere, "codex@priya"), json!({}));
    for id in [hidden.as_str(), "not-an-id"] {
        let err = w.call(&key, RUNNER, "run_cancel", json!({ "id": id })).unwrap_err();
        assert_eq!(message(err), "No such run");
    }
    assert_eq!(row(&w, Table::Runs, &hidden)["status"], "queued");
}

// TS: hub/convex/agentParity.test.ts:1310
#[test]
fn a_run_from_a_channel_in_a_project_being_deleted_cannot_be_cancelled_by_id() {
    let w = World::new("work-deleting-project");
    let s = w.studio("KRNL");
    let key = agents(&w, &s);
    let project = w.project(&s, "Going");
    let channel = w.ui("channels:create", json!({ "workspaceId": s.ws, "projectId": project, "name": "plans" }));
    let run = start(&w, &w.member(&s, RUNNER), json!({ "channelId": channel }));
    w.patch(Table::Projects, &project, json!({ "deletingAt": now_ms() }));
    assert!(!w.ok(&key, BOT, "runs", json!({})).as_array().unwrap().iter().any(|r| r["id"] == run));
    refused(&w, &key, "run_cancel", json!({ "id": run }), "not_found", "No such run");
    assert_eq!(row(&w, Table::Runs, &run)["status"], "queued");
}

// TS: hub/convex/agentParity.test.ts:1323
#[test]
fn runs_an_agent_cannot_see_never_push_one_it_can_out_of_its_list() {
    let w = World::new("work-visible-runs");
    let s = w.studio("KRNL");
    let key = agents(&w, &s);
    let runner = w.member(&s, RUNNER);
    let project = w.project(&s, "Launch");
    let shut = w.ui("folders:create", json!({ "projectId": project, "name": "Private" }));
    w.ui("folders:setAccess", json!({ "folderId": shut, "members": [s.owner, runner] }));
    let seen = start(&w, &runner, json!({ "projectId": project }));
    let hidden = w.issue(&s, json!({ "projectId": project, "folderId": shut, "title": "Private work" }));
    for _ in 0..21 {
        start(&w, &runner, json!({ "projectId": project, "issueId": hidden["id"] }));
    }
    let listed = w.ok(&key, BOT, "runs", json!({}));
    assert_eq!(listed.as_array().unwrap().iter().map(|r| r["id"].clone()).collect::<Vec<_>>(), vec![json!(seen)]);
    assert_eq!(row(&w, Table::Runs, &seen)["status"], "queued");
}

// TS: hub/convex/workQueue.test.ts:166. The queue's direct operations are already covered in
// work_queue.rs::tests::an_agent_claims_and_submits_without_gaining_review_authority_or_bypassing_queue_rules.
// This repeats the agent API steps with real credentials; the person's review is setup for their final state.
#[test]
fn real_agent_api_claims_and_submits_without_gaining_review_authority_or_bypassing_queue_rules() {
    let w = World::new("work-agent-queue");
    let s = w.studio("Queue test");
    let project = w.project(&s, "Queue");
    let key = agents(&w, &s);
    w.ok(&key, BOT, "runner_poll", json!({ "device": "synthetic", "agents": [BOT], "sealed": true, "levels": true }));
    let member = w.member(&s, BOT);
    let issue = w.issue(&s, json!({ "projectId": project, "title": "Agent job" }));
    let id = issue["id"].as_str().unwrap();
    configure(&w, &s, id, &member, json!([]));
    assert_eq!(w.app.store.read(|r| r.count(Table::Runs, &[("issueId", json!(id))])).unwrap(), 0);
    let run = start(&w, &member, json!({ "issueId": id, "projectId": project }));
    let claimed = w.ok(
        &key,
        BOT,
        "run_claim",
        json!({ "id": run, "device": "synthetic", "runner": "queue-test", "hold": true, "levels": true }),
    );
    assert_eq!(claimed["won"], true);
    let token_hash = sha256(claimed["token"].as_str().unwrap());
    w.ok(&token_hash, BOT, "issue_update", json!({ "id": id, "claim": true }));
    let list = w.ok(&key, BOT, "work_queue", json!({ "project": project }));
    assert_eq!(list["rows"][0]["issue"]["workQueue"]["revision"], 2);
    assert!(message(w.call(&key, BOT, "issue_update", json!({ "id": id, "status": "done" })).unwrap_err())
        .contains("Work queue"));
    let mut bad = result(id, json!(2));
    bad["evidence_url"] = json!("javascript:alert(1)");
    refused(&w, &key, "work_result", bad, "bad_request", "Use a valid HTTPS evidence link");
    assert_eq!(w.ok(&token_hash, BOT, "work_result", result(id, json!(2))), Value::Null);
    let saved = row(&w, Table::Issues, id);
    assert_eq!(saved["workQueue"]["runId"], run);
    assert_eq!(saved["workQueue"]["revision"], 3);
    assert_eq!(saved["workQueue"]["summary"], "Passed synthetic checks");
    assert_eq!(saved["workQueue"]["pullRequest"], "https://github.com/a/b/pull/1");
    assert_eq!(saved["workQueue"]["evidenceUrl"], "https://example.com/evidence");
    assert_eq!(saved["status"], "in_review");
    let notice = w
        .first(
            Table::Notifications,
            &[("recipientId", json!(s.owner)), ("issueId", json!(id)), ("kind", json!("comment"))],
        )
        .unwrap();
    assert_eq!(notice["preview"], "Passed synthetic checks");
    assert!(message(w.call(&key, BOT, "work_review", json!({ "id": id, "accept": true })).unwrap_err())
        .starts_with("Unknown action"));
    w.ui(
        "workQueue:review",
        json!({ "issueId": id, "revision": 3, "accept": true, "note": "Independently inspected" }),
    );
    assert_eq!(row(&w, Table::Issues, id)["status"], "done");
    w.ok(&key, BOT, "run_update", json!({ "id": run, "status": "done", "exit": 0 }));

    let dependency = w.issue(&s, json!({ "projectId": project, "title": "Unreviewed dependency" }));
    configure(&w, &s, dependency["id"].as_str().unwrap(), &member, json!([]));
    let blocked = w.issue(&s, json!({ "projectId": project, "title": "Blocked agent job" }));
    configure(&w, &s, blocked["id"].as_str().unwrap(), &member, json!([dependency["id"]]));
    assert!(message(
        w.call(&key, BOT, "issue_update", json!({ "id": blocked["id"], "claim": true, "take_over": true }))
            .unwrap_err()
    )
    .contains("Dependencies"));
    assert_eq!(row(&w, Table::Issues, blocked["id"].as_str().unwrap())["workQueue"]["state"], "queued");
}

#[test]
fn an_agent_cannot_claim_a_retry_with_the_previous_queue_revision() {
    let w = World::new("work-claim-revision");
    let s = w.studio("Queue test");
    let key = agents(&w, &s);
    let issue = w.issue(&s, json!({ "projectId": w.project(&s, "Queue"), "title": "Agent job" }));
    let id = issue["id"].as_str().unwrap();
    w.ui(
        "workQueue:configure",
        json!({ "issueId": id, "reviewerId": s.owner, "dependsOn": [], "budgetMinutes": 5, "maxAttempts": 2 }),
    );
    w.ok(&key, BOT, "issue_update", json!({ "id": id, "claim": true }));
    w.ok(&key, BOT, "work_result", result(id, json!(2)));
    w.ui("workQueue:review", json!({ "issueId": id, "revision": 3, "accept": false, "note": "Try again" }));

    let claim = |revision: Value| json!({ "id": id, "claim": true, "revision": revision });
    let job = || row(&w, Table::Issues, id)["workQueue"].clone();
    let before = job();
    refused(&w, &key, "issue_update", claim(json!(1)), "conflict", "The job changed. Refresh before trying again");
    for invalid in [Value::Null, json!("4"), json!(0), json!(1.5), json!(9_007_199_254_740_992_u64)] {
        refused(&w, &key, "issue_update", claim(invalid), "bad_request", "revision must be the current job revision");
    }
    assert_eq!(job(), before);
    let reply = w.dispatch(&key, BOT, "issue_update", claim(before["revision"].clone()));
    assert!(matches!(reply, crate::functions::agent_dispatch::Reply::Result(_)), "{reply:?}");
    assert_eq!(job()["attempts"], 2);
}

#[test]
fn work_arguments_refuse_in_typescripts_order_before_touching_the_job() {
    let w = World::new("work-arguments");
    let s = w.studio("KRNL");
    let project = w.project(&s, "Queue");
    let key = agents(&w, &s);
    let issue = w.issue(&s, json!({ "projectId": project, "title": "Not queued" }));
    let id = issue["id"].as_str().unwrap();
    for (action, field, max) in
        [("work_queue", "project", 20000), ("work_result", "id", 20000), ("run_cancel", "id", 20000)]
    {
        refused(&w, &key, action, json!({}), "bad_request", &format!("{field} is required"));
        refused(&w, &key, action, json!({ field: 7 }), "bad_request", &format!("{field} must be text"));
        refused(
            &w,
            &key,
            action,
            json!({ field: "x".repeat(max + 1) }),
            "bad_request",
            &format!("{field} is 20,001 characters; the limit is 20,000"),
        );
    }
    refused(
        &w,
        &key,
        "work_queue",
        json!({ "project": "Missing" }),
        "not_found",
        "No project \"Missing\". The projects tool lists them.",
    );
    assert_eq!(w.ok(&key, BOT, "work_queue", json!({ "project": project })), json!({ "rows": [], "truncated": false }));
    refused(
        &w,
        &key,
        "work_result",
        json!({ "id": "missing", "revision": "bad" }),
        "not_found",
        "No issue \"missing\". Use a key like VAL-12.",
    );
    for revision in [Value::Null, json!("2"), json!(2.5), json!(true), json!([]), json!({})] {
        refused(
            &w,
            &key,
            "work_result",
            result(id, revision),
            "bad_request",
            "revision must be the current job revision",
        );
    }
    refused(&w, &key, "work_result", json!({ "id": id }), "bad_request", "revision must be the current job revision");
    for (field, max, counts) in [
        ("summary", 4000, "4,001 characters; the limit is 4,000"),
        ("pull_request", 2000, "2,001 characters; the limit is 2,000"),
        ("evidence_url", 2000, "2,001 characters; the limit is 2,000"),
    ] {
        for value in [Value::Null, json!(7), json!("x".repeat(max + 1))] {
            let expected = if value.is_null() {
                format!("{field} is required")
            } else if value.is_number() {
                format!("{field} must be text")
            } else {
                format!("{field} is {counts}")
            };
            let mut args = result(id, json!(1));
            args[field] = value;
            refused(&w, &key, "work_result", args, "bad_request", &expected);
        }
    }
    refused(&w, &key, "work_result", result(id, json!(1)), "bad_request", "This issue is not in the work queue");
    assert!(row(&w, Table::Issues, id).get("workQueue").is_none());
}

#[test]
fn runs_refuse_bad_filters_and_run_ids_and_read_without_a_write() {
    let w = World::new("work-filters");
    let s = w.studio("KRNL");
    let key = agents(&w, &s);
    refused(&w, &key, "runs", json!({ "to": 7, "status": 7 }), "bad_request", "to must be text");
    refused(
        &w,
        &key,
        "runs",
        json!({ "to": "Nobody", "status": 7 }),
        "not_found",
        "Nobody called \"Nobody\" here. The members tool lists who is.",
    );
    refused(&w, &key, "runs", json!({ "status": 7 }), "bad_request", "status must be text");
    refused(
        &w,
        &key,
        "runs",
        json!({ "status": "x".repeat(21) }),
        "bad_request",
        "status is 21 characters; the limit is 20",
    );
    refused(
        &w,
        &key,
        "runs",
        json!({ "to": "x".repeat(20001) }),
        "bad_request",
        "to is 20,001 characters; the limit is 20,000",
    );
    for id in ["not-a-run".to_owned(), s.ws.clone(), krnl_core::id::new_id(Table::Runs)] {
        refused(&w, &key, "run_cancel", json!({ "id": id }), "not_found", "No such run");
    }
    assert_eq!(w.ok(&key, BOT, "runs", json!({ "status": "unknown" })), json!([]));
    for (action, args) in [("runs", json!({})), ("work_queue", json!({ "project": w.project(&s, "Empty") }))] {
        w.app
            .store
            .read(|r| {
                let ctx = crate::rpc::Ctx::new(&w.app, &w.app.identity);
                let call = super::Call { token_hash: &key, agent: BOT, action, args: &args, session: None };
                match super::handle_read(&ctx, r, &call).unwrap() {
                    super::Answered::Done(_) => (),
                    _ => panic!("already registered"),
                }
                Ok(())
            })
            .unwrap();
    }
}

#[test]
fn runs_keep_the_response_shape_and_limit_each_status_before_the_final_thirty() {
    let w = World::new("work-run-shape");
    let s = w.studio("KRNL");
    let key = agents(&w, &s);
    let runner = w.member(&s, RUNNER);
    let run = start(&w, &runner, json!({}));
    assert_eq!(
        w.ok(&key, BOT, "runs", json!({ "to": RUNNER })),
        json!([
            { "id": run, "to": RUNNER, "status": "queued" }
        ])
    );
    w.patch(
        Table::Runs,
        &run,
        json!({ "status": "done", "device": "test", "exit": 0,
        "startedAt": 1_793_892_337_880_i64, "depth": 2, "requestedBy": s.owner, "parentRunId": run,
        "tail": format!("{}{}", "discard".repeat(100), "é".repeat(500)) }),
    );
    // TS: hub/convex/lib/access.ts, runLineage refuses a chain that never reaches a root.
    assert_eq!(w.ok(&key, BOT, "runs", json!({ "to": RUNNER, "status": "done" })), json!([]));
    let bot = w.member(&s, BOT);
    let parent = start(&w, &bot, json!({}));
    w.patch(Table::Runs, &parent, json!({ "status": "done" }));
    w.patch(Table::Runs, &run, json!({ "parentRunId": parent }));
    assert_eq!(
        w.ok(&key, BOT, "runs", json!({ "to": RUNNER, "status": "done" })),
        json!([
            { "id": run, "to": RUNNER, "status": "done", "device": "test", "exit": 0,
              "started": "2026-11-05T15:25:37.880Z", "handOff": "2 of 3", "by": "Rohit", "fromRun": parent,
              "tail": "é".repeat(500) }
        ])
    );
    w.patch(Table::Runs, &run, json!({ "startedAt": 0, "depth": 0, "tail": "" }));
    let zero = w.ok(&key, BOT, "runs", json!({ "to": RUNNER }));
    assert_eq!(zero[0]["started"], 0);
    assert_eq!(zero[0]["tail"], "");
    assert!(zero[0].get("handOff").is_none());
    for status in ["queued", "running", "done", "failed", "cancelled"] {
        w.patch(Table::Runs, &run, json!({ "status": status }));
        let found = w.ok(&key, BOT, "runs", json!({ "to": RUNNER, "status": status }));
        assert_eq!(found.as_array().unwrap().len(), 1);
        assert_eq!(found[0]["status"], status);
    }
    w.patch(Table::Runs, &run, json!({ "status": "done" }));

    let (queued, done) = w
        .app
        .store
        .write(|wr| {
            let mut groups = Vec::new();
            for status in ["queued", "done"] {
                let mut ids = Vec::new();
                for _ in 0..25 {
                    ids.push(wr.insert(
                        Table::Runs,
                        crate::functions::fields(json!({
                            "workspaceId": s.ws, "agentId": bot, "status": status, "prompt": "Other work",
                            "requestedBy": s.owner
                        })),
                    )?);
                }
                groups.push(ids);
            }
            Ok((groups.remove(0), groups.remove(0)))
        })
        .unwrap();
    let ids = |v: Value| v.as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!(
        ids(w.ok(&key, BOT, "runs", json!({ "to": BOT, "status": "queued" }))),
        queued.iter().rev().take(20).cloned().collect::<Vec<_>>()
    );
    let expected = done.iter().rev().take(20).chain(queued.iter().rev().take(10)).cloned().collect::<Vec<_>>();
    assert_eq!(ids(w.ok(&key, BOT, "runs", json!({ "to": BOT }))), expected);
    assert_eq!(ids(w.ok(&key, BOT, "runs", json!({ "to": RUNNER }))), vec![run]);
}

#[test]
fn runs_stop_after_five_hundred_candidates_for_each_status() {
    let w = World::new("work-run-budget");
    let s = w.studio("KRNL");
    let key = agents(&w, &s);
    let project = w.project(&s, "Private work");
    let runner = w.member(&s, RUNNER);
    start(&w, &runner, json!({}));
    let folder = w.ui("folders:create", json!({ "projectId": project, "name": "Private" }));
    w.ui("folders:setAccess", json!({ "folderId": folder, "members": [s.owner, runner] }));
    let hidden = w.issue(&s, json!({ "projectId": project, "folderId": folder, "title": "Private work" }));
    w.app
        .store
        .write(|wr| {
            for _ in 0..500 {
                wr.insert(Table::Runs, crate::functions::fields(json!({
                    "workspaceId": s.ws, "agentId": runner, "projectId": project, "issueId": hidden["id"], "status": "queued", "prompt": "Hidden"
            })))?;
            }
            Ok(())
        })
        .unwrap();
    assert_eq!(w.ok(&key, BOT, "runs", json!({ "status": "queued" })), json!([]));
    let visible = start(&w, &runner, json!({}));
    assert_eq!(
        w.ok(&key, BOT, "runs", json!({ "status": "queued" })),
        json!([
            { "id": visible, "to": RUNNER, "status": "queued" }
        ])
    );
}

#[test]
fn work_result_preserves_the_core_refusals_and_ignores_a_run_supplied_in_args() {
    let w = World::new("work-submit-refusals");
    let s = w.studio("KRNL");
    let project = w.project(&s, "Queue");
    let key = agents(&w, &s);
    let issue = w.issue(&s, json!({ "projectId": project, "title": "Agent job" }));
    let id = issue["id"].as_str().unwrap();
    configure(&w, &s, id, &w.member(&s, BOT), json!([]));
    refused(&w, &key, "work_result", result(id, json!(0)), "conflict", "The job changed. Refresh before trying again");
    refused(
        &w,
        &key,
        "work_result",
        result(id, json!(1)),
        "forbidden",
        "Only the current worker can submit this result",
    );
    w.ok(&key, BOT, "issue_update", json!({ "id": id, "claim": true }));
    let claimed = row(&w, Table::Issues, id)["workQueue"].clone();
    let mut expired = claimed.clone();
    expired["expiresAt"] = json!(1);
    w.patch(Table::Issues, id, json!({ "workQueue": expired }));
    refused(
        &w,
        &key,
        "work_result",
        result(id, json!(2)),
        "conflict",
        "This attempt has expired. Ask a person to recover the job",
    );
    w.patch(Table::Issues, id, json!({ "workQueue": claimed }));
    for (field, value, expected) in [
        ("summary", "   ", "Give a result summary of at most 4,000 characters"),
        ("pull_request", "http://github.com/a/b/pull/1", "Use a valid HTTPS evidence link"),
        ("pull_request", "https://example.com/pull/1", "Use a GitHub pull request link"),
        ("evidence_url", "https://user:password@example.com", "Use a valid HTTPS evidence link"),
    ] {
        let mut args = result(id, json!(2));
        args[field] = json!(value);
        refused(&w, &key, "work_result", args, "bad_request", expected);
        assert_eq!(row(&w, Table::Issues, id)["workQueue"]["state"], "working");
    }
    w.ok(&key, BOT, "runner_poll", json!({ "device": "synthetic", "agents": [BOT], "sealed": true, "levels": true }));
    let unrelated = start(&w, &w.member(&s, BOT), json!({ "projectId": project }));
    let run =
        w.ok(&key, BOT, "run_claim", json!({ "id": unrelated, "device": "synthetic", "hold": true, "levels": true }));
    assert_eq!(run["won"], true);
    refused(
        &w,
        &sha256(run["token"].as_str().unwrap()),
        "work_result",
        result(id, json!(2)),
        "bad_request",
        "The run must belong to this worker and issue",
    );
    let mut args = result(id, json!(2));
    args["run_id"] = json!(unrelated);
    assert_eq!(w.ok(&key, BOT, "work_result", args), Value::Null);
    let saved = row(&w, Table::Issues, id);
    assert_eq!(saved["workQueue"]["state"], "in_review");
    assert!(saved["workQueue"].get("runId").is_none());
}
