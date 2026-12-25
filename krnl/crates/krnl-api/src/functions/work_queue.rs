//! The work queue: a bounded view of existing issues, each with a time budget, an attempt limit, dependencies and an
//! independent human reviewer. Shared attempts can queue an associated run through the authority. The states
//! that still hold an issue are in `work_queue_state` (lib/workQueueState.ts).
//!
//! `list_work`, `claim_work` and `submit_work` take the member acting, for the agent API (agentApi.ts) to call as
//! today's does.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use krnl_core::access::{Viewer, Visible, Walk};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::sync_authority_store::{Action, AuthorityPin, Phase};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::agents::{authority_command, authority_digest, authority_id, local_authority, run_resource};
use super::args::{args, id_arg, optional};
use super::issues::{add_activity, update_issue, UpdateIssueArgs};
use super::js::{js_len, js_number, js_number_text, js_slice, js_trim, truthy};
use super::notify::{acting_runs, notify, Notice};
use super::runs::{summon, SummonArgs};
use super::scan::take_visible;
use super::work_queue_state::{queue_state, OPEN_JOB_STATES};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access, assert_can_at, in_workspace, member_of, require_member, viewer_for, Feature, Level, Place,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("workQueue:list", Run::Query(list)),
    ("workQueue:configure", Run::Mutation(configure)),
    ("workQueue:claim", Run::Mutation(claim)),
    ("workQueue:submit", Run::Mutation(submit)),
    ("workQueue:review", Run::Mutation(review)),
    ("workQueue:recover", Run::Mutation(recover)),
];

const JOBS: usize = 100;
const SCAN: usize = 1000;
/// Listed after the open states: open work first, then the most recently closed (`LISTED`).
const CLOSED_JOB_STATES: [&str; 2] = ["accepted", "canceled"];

fn fail<T>(code: &'static str, message: impl Into<String>) -> AppResult<T> {
    Err(AppError::app(code, message))
}

/// The working revision identifies one attempt, including one authority reservation.
fn attempt_resource(issue: &str, revision: u64) -> String {
    format!("work-queue:{issue}:attempt:{revision}")
}

fn authority_revision(revision: Option<f64>) -> AppResult<u64> {
    revision
        .filter(|n| whole(*n) && (1.0..9_007_199_254_740_991.0).contains(n))
        .map(|n| n as u64)
        .ok_or_else(|| AppError::app("bad_request", "A shared queue call requires a valid job revision"))
}

struct QueueRequest<'a> {
    issue: &'a str,
    operation: &'static str,
    revision: u64,
    resource: &'a str,
    action: Action,
}

impl<'a> QueueRequest<'a> {
    fn control(issue: &'a str, operation: &'static str, revision: u64) -> Self {
        Self { issue, operation, revision, resource: "", action: Action::Control }
    }

    fn execute(
        self,
        w: &Write,
        pin: AuthorityPin,
        me: &Doc,
        parameters: impl Serialize,
        effect: impl FnOnce() -> AppResult<Value>,
    ) -> AppResult<Value> {
        let Self { issue, operation, revision, resource, action } = self;
        let control;
        let resource = if resource.is_empty() {
            control = format!("work-queue:{issue}");
            control.as_str()
        } else {
            resource
        };
        let member = str_of(me, "_id");
        let caller = authority_digest(("queue-member", member))?;
        // The old human and agent APIs already supply the expected revision. It is also
        // the stable idempotency key for one operation by that authenticated member.
        let request = authority_id(("work-queue", operation, issue, revision, member))?;
        let result =
            authority_command(w, pin, (request, caller), resource.as_bytes(), action, (operation, parameters), |_| {
                effect()
            })?;
        Ok(result.reply.result)
    }
}

fn opt_str<'d>(d: &'d Doc, field: &str) -> Option<&'d str> {
    d.get(field).and_then(Value::as_str)
}

/// A number field as JavaScript computes and compares with it: a missing one is `undefined`, which acts as NaN.
fn num(d: &Doc, field: &str) -> f64 {
    d.get(field).and_then(Value::as_f64).unwrap_or(f64::NAN)
}

/// `Number.isInteger`.
fn whole(n: f64) -> bool {
    n.is_finite() && n.fract() == 0.0
}

/// `${project.key}-${issue.number}`.
fn key_of(project: &Doc, issue: &Doc) -> String {
    let number = issue.get("number").and_then(Value::as_f64).map(js_number_text);
    format!("{}-{}", str_of(project, "key"), number.unwrap_or_else(|| "undefined".into()))
}

/// The issues a job depends on.
fn depends_on(job: &Doc) -> Vec<&str> {
    let ids = job.get("dependsOn").and_then(Value::as_array);
    ids.map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default()
}

/// `{ ...job, ...set }`. A field set to undefined (null here) is left out of the job, as Convex leaves it out.
fn with(job: &Doc, set: Value) -> Value {
    let mut next = job.clone();
    for (k, v) in fields(set) {
        if v.is_null() {
            next.remove(&k);
        } else {
            next.insert(k, v);
        }
    }
    Value::Object(next)
}

/// What `updateIssue` is asked to change, as today's object literal (`{ status: 'todo', assigneeId: workerId ?? null
/// }`): an `assigneeId` of null unassigns.
fn change(issue_id: &str, mut a: Value) -> AppResult<UpdateIssueArgs> {
    a["issueId"] = json!(issue_id);
    args(a)
}

/* ------------------------------------------------------------------ the queue's rows */

/// The jobs in one state in a project (`jobsIn`), in the order they were made. The project's other issues are not read.
// TS: hub/convex/workQueue.ts:22
pub(crate) fn jobs_in<'r, 'c>(
    r: &'r Read<'c>,
    project_id: &str,
    state: &str,
    order: Order,
) -> AppResult<Walk<impl Iterator<Item = Doc> + use<'r, 'c>>> {
    let index = Index::get(Table::Issues, "by_projectId_and_queueState")?;
    Ok(r.walk(&index.eq("projectId", project_id).eq("workQueue.state", state), order, None)?)
}

/// `jobsIn(…).take(n)`, for the queue's own bookkeeping (how many are open, which depend on an issue). They go into no
/// reply, so no viewer's access applies.
pub(crate) fn take_jobs(r: &Read, project_id: &str, state: &str, n: usize) -> AppResult<Vec<Doc>> {
    let anyone = Viewer { user_id: String::new(), memberships: HashMap::new() };
    let rows = jobs_in(r, project_id, state, Order::Asc)?.visible_take(&anyone, &|_: &Viewer, _: &Doc| true, n);
    Ok(rows.into_iter().map(Visible::into_inner).collect())
}

/// `takeVisible` with a `keep` that asks the access model, which can fail. The walk ends at the first check that fails
/// and the call fails with it, as an `await` in today's loop would, and only rows in the viewer's workspace are shown.
fn take_asked<I: Iterator<Item = Doc>>(
    rows: Walk<I>,
    viewer: &Viewer,
    limit: usize,
    ask: impl Fn(&Doc) -> AppResult<bool>,
    budget: usize,
) -> AppResult<(Vec<Visible<Doc>>, bool)> {
    let failed: RefCell<Option<AppError>> = RefCell::new(None);
    let rows = rows.take_while(|_| failed.borrow().is_none());
    let keep = |v: &Viewer, issue: &Doc| {
        in_workspace(v, issue)
            && ask(issue).unwrap_or_else(|e| {
                failed.borrow_mut().get_or_insert(e);
                false
            })
    };
    let found = take_visible(rows, viewer, limit, &keep, Some(budget));
    match failed.into_inner() {
        Some(e) => Err(e),
        None => Ok(found),
    }
}

/* ------------------------------------------------------------------ who may do what */

/// The issue, in the member's workspace, where they may edit (or only view) it.
// TS: hub/convex/workQueue.ts:27
fn issue_for(ctx: &Ctx, r: &Read, me: &Doc, id: &str, edit: bool) -> AppResult<Doc> {
    let found = r.get(Table::Issues, id)?.filter(|i| i.get("workspaceId") == me.get("workspaceId"));
    let Some(issue) = found else { return fail("not_found", "No such issue") };
    let need = if edit { Level::Edit } else { Level::View };
    assert_can_at(ctx, r, me, &Place::of(&issue), Feature::Issues, need, "issue")?;
    Ok(issue)
}

fn human(me: &Doc) -> AppResult<()> {
    if str_of(me, "kind") != "human" {
        return fail("forbidden", "A person must configure and review the work queue");
    }
    Ok(())
}

const JOB_CHANGED: &str = "The job changed. Refresh before trying again";

/// The issue's job, at the revision the caller saw when one is given.
// TS: hub/convex/workQueue.ts:36
fn job_of(issue: &Doc, revision: Option<f64>) -> AppResult<Doc> {
    let Some(job) = issue.get("workQueue").and_then(Value::as_object) else {
        return fail("bad_request", "This issue is not in the work queue");
    };
    if revision.is_some_and(|r| r != num(job, "revision")) {
        return fail("conflict", JOB_CHANGED);
    }
    Ok(job.clone())
}

/// A worker or (for `reviewer`) the human reviewer: active in the issue's workspace, and able to edit it.
// TS: hub/convex/workQueue.ts:43
fn participant(ctx: &Ctx, r: &Read, issue: &Doc, id: &str, reviewer: bool) -> AppResult<Doc> {
    let member = r.get(Table::Members, id)?.filter(|m| {
        !truthy(m.get("removed"))
            && m.get("workspaceId") == issue.get("workspaceId")
            && !(reviewer && str_of(m, "kind") != "human")
    });
    let Some(member) = member else {
        return fail(
            "bad_request",
            if reviewer { "Choose an active human reviewer" } else { "Choose an active worker" },
        );
    };
    assert_can_at(ctx, r, &member, &Place::of(issue), Feature::Issues, Level::Edit, "issue")?;
    Ok(member)
}

/// Whether a dependency has yet to pass review.
// TS: hub/convex/workQueue.ts:50
fn blocked(ctx: &Ctx, r: &Read, me: &Doc, issue: &Doc, job: &Doc) -> AppResult<bool> {
    for id in depends_on(job) {
        // Removed dependencies and revoked access fail closed without exposing titles.
        let Some(dependency) = r.get(Table::Issues, id)? else { return Ok(true) };
        if dependency.get("projectId") != issue.get("projectId")
            || dependency.get("folderId") != issue.get("folderId")
            || !access(ctx, r, me).can(&Place::of(&dependency), Feature::Issues, Level::View)?
            || queue_state(&dependency) != Some("accepted")
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn activity(w: &Write, me: &Doc, issue_id: &str, body: &str) -> AppResult<()> {
    add_activity(w, issue_id, str_of(me, "_id"), "change", body)
}

/* ------------------------------------------------------------------ the list */

fn listed(rows: Vec<Visible<Value>>, truncated: bool) -> Visible<Value> {
    Visible::from_rows(rows).flatten().map(|rows| json!({ "rows": rows, "truncated": truncated }))
}

/// A project's jobs the member may see: open ones first, oldest first, then the most recently closed, at most JOBS of
/// them, each with its key, worker, reviewer and whether it waits on a dependency.
// TS: hub/convex/workQueue.ts:69
pub(crate) fn list_work(ctx: &Ctx, r: &Read, me: &Doc, project_id: &str) -> Reply {
    let Some(project) = r.get(Table::Projects, project_id)? else { return Ok(listed(Vec::new(), false)) };
    let ac = access(ctx, r, me);
    if project.get("workspaceId") != me.get("workspaceId") || ac.perms(Some(project_id))?.issues < Level::View {
        return Ok(listed(Vec::new(), false));
    }
    let viewer = viewer_for(me);
    let mut visible: Vec<Visible<Doc>> = Vec::new();
    let mut truncated = false;
    for state in OPEN_JOB_STATES.into_iter().chain(CLOSED_JOB_STATES) {
        let closed = CLOSED_JOB_STATES.contains(&state);
        let walk = jobs_in(r, project_id, state, if closed { Order::Desc } else { Order::Asc })?;
        let can = |issue: &Doc| ac.can(&Place::of(issue), Feature::Issues, Level::View);
        let (found, more) = take_asked(walk, &viewer, JOBS - visible.len(), can, SCAN)?;
        visible.extend(found);
        if more {
            truncated = true;
            break;
        }
    }
    let mut rows = Vec::new();
    for issue in visible {
        let job = issue.get().get("workQueue").and_then(Value::as_object).cloned().unwrap_or_default();
        let owner = match opt_str(issue.get(), "assigneeId") {
            Some(id) => r.get(Table::Members, id)?,
            None => None,
        };
        let reviewer = r.get(Table::Members, str_of(&job, "reviewerId"))?;
        let name = |m: Option<Doc>, none: &str| {
            m.and_then(|m| opt_str(&m, "name").map(str::to_owned)).unwrap_or_else(|| none.to_owned())
        };
        let (owner, reviewer) = (name(owner, "Unassigned"), name(reviewer, "Reviewer unavailable"));
        let blocked = blocked(ctx, r, me, issue.get(), &job)?;
        let key = key_of(&project, issue.get());
        let projected = super::issues::project_issue_family(r, &ac, issue.get())?;
        rows.push(issue.map(
            |_| json!({ "blocked": blocked, "issue": projected, "key": key, "owner": owner, "reviewer": reviewer }),
        ));
    }
    Ok(listed(rows, truncated))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    project_id: String,
}

// TS: hub/convex/workQueue.ts:108
pub fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ListArgs { project_id } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    let Some(project) = r.get(Table::Projects, &project_id)? else { return Ok(listed(Vec::new(), false)) };
    match member_of(ctx, r, str_of(&project, "workspaceId"))? {
        Some(me) => list_work(ctx, r, &me, &project_id),
        None => Ok(listed(Vec::new(), false)),
    }
}

/* ------------------------------------------------------------------ joining the queue */

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfigureArgs {
    issue_id: String,
    reviewer_id: String,
    #[serde(default, deserialize_with = "optional")]
    worker_id: Option<String>,
    depends_on: Vec<String>,
    budget_minutes: f64,
    max_attempts: f64,
}

/// Puts an unstarted issue in the queue, once: its reviewer, its worker (or its assignee), the jobs it waits on, its
/// time budget per attempt and its attempt limit.
// TS: hub/convex/workQueue.ts:129
pub fn configure(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: ConfigureArgs = args(a)?;
    id_arg(&a.issue_id, Table::Issues, "issueId")?;
    id_arg(&a.reviewer_id, Table::Members, "reviewerId")?;
    if let Some(id) = &a.worker_id {
        id_arg(id, Table::Members, "workerId")?;
    }
    for id in &a.depends_on {
        id_arg(id, Table::Issues, "dependsOn")?;
    }
    let Some(issue) = w.get(Table::Issues, &a.issue_id)? else { return fail("not_found", "No such issue") };
    let me = require_member(ctx, w, str_of(&issue, "workspaceId"))?;
    human(&me)?;
    let issue_id = str_of(&issue, "_id");
    issue_for(ctx, w, &me, issue_id, true)?;
    let apply = || configure_job(ctx, w, &me, &issue, &a);
    if let Some(pin) = local_authority(w, str_of(&issue, "workspaceId"))? {
        return QueueRequest::control(issue_id, "configure", 0).execute(w, pin, &me, &a, apply);
    }
    apply()
}

fn configure_job(ctx: &Ctx, w: &Write, me: &Doc, issue: &Doc, a: &ConfigureArgs) -> AppResult<Value> {
    let issue_id = str_of(issue, "_id");
    if truthy(issue.get("workQueue")) || !["todo", "backlog"].contains(&str_of(issue, "status")) {
        return fail("conflict", "Only an unstarted issue can join the queue, once");
    }
    if !whole(a.budget_minutes) || a.budget_minutes < 5.0 || a.budget_minutes > 240.0 {
        return fail("bad_request", "Time budget must be 5 to 240 whole minutes");
    }
    if !whole(a.max_attempts) || a.max_attempts < 1.0 || a.max_attempts > 5.0 {
        return fail("bad_request", "Attempt limit must be 1 to 5");
    }
    let distinct: HashSet<&str> = a.depends_on.iter().map(String::as_str).collect();
    if a.depends_on.len() > 10 || distinct.len() != a.depends_on.len() {
        return fail("bad_request", "Choose at most 10 distinct dependencies");
    }
    // Only open jobs use capacity. Closed jobs stay listed but never block new work.
    let mut open = 0;
    for state in OPEN_JOB_STATES {
        open += take_jobs(w, str_of(issue, "projectId"), state, JOBS - open + 1)?.len();
        if open >= JOBS {
            return fail(
                "bad_request",
                format!("This project already has {JOBS} open queue jobs. Finish or cancel one first"),
            );
        }
    }
    participant(ctx, w, issue, &a.reviewer_id, true)?;
    let worker_id = a.worker_id.clone().or_else(|| opt_str(issue, "assigneeId").map(str::to_owned));
    if let Some(id) = &worker_id {
        participant(ctx, w, issue, id, false)?;
    }
    if worker_id.as_deref() == Some(a.reviewer_id.as_str()) {
        return fail("bad_request", "Worker and reviewer must be different people");
    }
    // Dependencies already exist in the queue. Immutable edges cannot form cycles.
    for id in &a.depends_on {
        let dependency = issue_for(ctx, w, me, id, false)?;
        if !truthy(dependency.get("workQueue"))
            || dependency.get("projectId") != issue.get("projectId")
            || dependency.get("folderId") != issue.get("folderId")
        {
            return fail("bad_request", "Dependencies must already be queued in the same project and folder");
        }
    }
    let job = json!({
        "dependsOn": a.depends_on,
        "reviewerId": a.reviewer_id,
        "budgetMinutes": js_number(a.budget_minutes),
        "maxAttempts": js_number(a.max_attempts),
        "attempts": 0,
        "revision": 1,
        "state": "queued",
    });
    w.patch(Table::Issues, issue_id, fields(json!({ "workQueue": job })))?;
    // The patch comes first, so the job is open when the issue moves: `from_queue` lets the move through.
    update_issue(ctx, w, me, &change(issue_id, json!({ "status": "todo", "assigneeId": worker_id }))?, true, None)?;
    let budget = js_number_text(a.budget_minutes);
    let attempts = js_number_text(a.max_attempts);
    activity(
        w,
        me,
        issue_id,
        &format!("added to the work queue: {budget} minutes per attempt, at most {attempts} attempts"),
    )?;
    Ok(Value::Null)
}

/* ------------------------------------------------------------------ claiming */

/// The worker takes a queued job for one attempt, which ends when its time budget does.
// TS: hub/convex/workQueue.ts:192
pub(crate) fn claim_work(ctx: &Ctx, w: &Write, me: &Doc, issue_id: &str, revision: Option<f64>) -> AppResult<Value> {
    claim_work_bound(ctx, w, me, issue_id, revision, None)
}

pub(crate) fn claim_work_bound(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    issue_id: &str,
    revision: Option<f64>,
    run: Option<&str>,
) -> AppResult<Value> {
    let issue = issue_for(ctx, w, me, issue_id, true)?;
    let Some(pin) = local_authority(w, str_of(&issue, "workspaceId"))? else {
        return claim_job(ctx, w, me, &issue, revision, || Ok(None));
    };
    let revision = authority_revision(revision)?;
    claim_at_authority(ctx, w, me, &issue, pin, revision, run.map_or(ClaimBinding::Manual, ClaimBinding::Run))
}

#[derive(Clone, Copy, Serialize)]
enum ClaimBinding<'a> {
    Manual,
    Run(&'a str),
    StartAgent,
}

fn claim_at_authority(
    ctx: &Ctx,
    w: &Write,
    caller: &Doc,
    issue: &Doc,
    pin: AuthorityPin,
    revision: u64,
    binding: ClaimBinding<'_>,
) -> AppResult<Value> {
    let issue_id = str_of(issue, "_id");
    // A stored receipt bypasses claim_job. It only confirms the attempt while it is live.
    let job = job_of(issue, None)?;
    let current = num(&job, "revision");
    let live =
        current == (revision + 1) as f64 && str_of(&job, "state") == "working" && num(&job, "expiresAt") > now_ms();
    if current != revision as f64 && !live {
        return fail("conflict", JOB_CHANGED);
    }
    let resource = attempt_resource(issue_id, revision + 1);
    QueueRequest {
        issue: issue_id, operation: "claim", revision, resource: &resource,
        action: Action::Reserve { expected_generation: 0 },
    }.execute(w, pin, caller, binding, || {
        let worker = if matches!(binding, ClaimBinding::StartAgent) {
            human(caller)?;
            let assignee = opt_str(issue, "assigneeId")
                .ok_or_else(|| AppError::app("bad_request", "Assign the job to an agent first"))?;
            let worker = participant(ctx, w, issue, assignee, false)?;
            if str_of(&worker, "kind") != "agent" {
                return fail("bad_request", "Assign the job to an agent first");
            }
            worker
        } else {
            caller.clone()
        };
        claim_job(ctx, w, &worker, issue, Some(revision as f64), || match binding {
            ClaimBinding::Manual => Ok(None),
            ClaimBinding::Run(id) => {
                let run = w.get(Table::Runs, id)?;
                if !run.is_some_and(|run| run_belongs(&run, issue, &worker)) {
                    return fail("bad_request", "The run must belong to this worker and issue");
                }
                Ok(Some(id.to_owned()))
            }
            ClaimBinding::StartAgent => {
                let run = summon(ctx, w, caller, &SummonArgs {
                    agent_id: str_of(&worker, "_id").to_owned(),
                    project_id: opt_str(issue, "projectId").map(str::to_owned),
                    issue_id: Some(issue_id.to_owned()),
                    prompt: format!("This queue attempt is reserved. Use work_result with revision {} to submit the result for independent review.", revision + 1),
                    ..SummonArgs::default()
                }, None)?.map_err(|refusal| refusal.into_error())?;
                Ok(Some(run))
            }
        })
    })
}

fn claim_job(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    issue: &Doc,
    revision: Option<f64>,
    bind: impl FnOnce() -> AppResult<Option<String>>,
) -> AppResult<Value> {
    let issue_id = str_of(issue, "_id");
    let job = job_of(issue, revision)?;
    let me_id = str_of(me, "_id");
    if str_of(&job, "state") != "queued" {
        return fail("conflict", "This job is already claimed or awaiting review");
    }
    if opt_str(issue, "assigneeId").is_some_and(|a| !a.is_empty() && a != me_id) {
        return fail("conflict", "This job belongs to another worker");
    }
    if opt_str(&job, "reviewerId") == Some(me_id) {
        return fail("forbidden", "The reviewer cannot implement this job");
    }
    if num(&job, "attempts") >= num(&job, "maxAttempts") {
        return fail("conflict", "Attempt limit reached. A person must cancel this job and scope a new issue");
    }
    participant(ctx, w, issue, str_of(&job, "reviewerId"), true)?;
    if blocked(ctx, w, me, issue, &job)? {
        return fail("conflict", "Dependencies must pass independent review first");
    }
    let run = bind()?;
    let expires_at = now_ms() + num(&job, "budgetMinutes") * 60_000.0;
    update_issue(ctx, w, me, &change(issue_id, json!({ "assigneeId": me_id, "status": "in_progress" }))?, true, None)?;
    let (revision, attempt) = (num(&job, "revision") + 1.0, num(&job, "attempts") + 1.0);
    let next = with(
        &job,
        json!({
            "state": "working",
            "revision": js_number(revision),
            "attempts": js_number(attempt),
            "claimedBy": me_id,
            "expiresAt": js_number(expires_at),
            "summary": null,
            "pullRequest": null,
            "evidenceUrl": null,
            "runId": run,
            "reviewNote": null,
            "reviewedAt": null,
        }),
    );
    w.patch(Table::Issues, issue_id, fields(json!({ "workQueue": next })))?;
    let ends = iso_string(expires_at);
    activity(w, me, issue_id, &format!("claimed work queue attempt {}; budget ends {ends}", js_number_text(attempt)))?;
    let mut reply = json!({ "revision": js_number(revision), "expiresAt": js_number(expires_at) });
    if let Some(run) = run {
        reply["runId"] = json!(run);
    }
    Ok(reply)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClaimArgs {
    issue_id: String,
    revision: f64,
    #[serde(default)]
    start_agent: bool,
}

// TS: hub/convex/workQueue.ts:228
pub fn claim(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: ClaimArgs = args(a)?;
    id_arg(&a.issue_id, Table::Issues, "issueId")?;
    let Some(issue) = w.get(Table::Issues, &a.issue_id)? else { return fail("not_found", "No such issue") };
    let me = require_member(ctx, w, str_of(&issue, "workspaceId"))?;
    if !a.start_agent {
        return claim_work(ctx, w, &me, &a.issue_id, Some(a.revision));
    }
    let issue = issue_for(ctx, w, &me, &a.issue_id, true)?;
    human(&me)?;
    let pin = local_authority(w, str_of(&issue, "workspaceId"))?
        .ok_or_else(|| AppError::app("bad_request", "Starting a queue agent requires a shared workspace"))?;
    let revision = authority_revision(Some(a.revision))?;
    claim_at_authority(ctx, w, &me, &issue, pin, revision, ClaimBinding::StartAgent)
}

/* ------------------------------------------------------------------ submitting */

/// `new Date(ms).toISOString()`, for a time in range: whole milliseconds, read as `new Date` reads them.
fn iso_string(ms: f64) -> String {
    let ms = ms as i64;
    let (days, in_day) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // Days since 1970 to a civil date (Howard Hinnant's `civil_from_days`).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    // Years past four digits are written with a sign and six, as toISOString writes them.
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else {
        format!("{}{:06}", if year < 0 { '-' } else { '+' }, year.abs())
    };
    let (h, m, s, milli) = (in_day / 3_600_000, in_day / 60_000 % 60, in_day / 1000 % 60, in_day % 1000);
    format!("{year}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{milli:03}Z")
}

/// A link as `new URL` reads it (the WHATWG URL standard, which the `url` crate implements), kept as its `href`: HTTPS,
/// with no user name or password, and at most 2,000 characters as given.
// TS: hub/convex/workQueue.ts:238
fn https(raw: &str) -> AppResult<String> {
    let bad = || fail("bad_request", "Use a valid HTTPS evidence link");
    let Ok(url) = url::Url::parse(raw) else { return bad() };
    if js_len(raw) > 2000
        || url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some_and(|p| !p.is_empty())
    {
        return bad();
    }
    Ok(url.as_str().to_owned())
}

/// `/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/[1-9]\d*$/`.
fn github_pull(link: &str) -> bool {
    let Some(rest) = link.strip_prefix("https://github.com/") else { return false };
    match rest.split('/').collect::<Vec<_>>().as_slice() {
        [owner, repo, "pull", n] => {
            !owner.is_empty()
                && !repo.is_empty()
                && n.starts_with(|c: char| ('1'..='9').contains(&c))
                && n.bytes().all(|b| b.is_ascii_digit())
        }
        _ => false,
    }
}

/// What the worker hands in: a summary, the pull request and a link to the evidence, and the run that did it if any.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SubmitArgs {
    pub(crate) issue_id: String,
    pub(crate) revision: f64,
    pub(crate) summary: String,
    pub(crate) pull_request: String,
    pub(crate) evidence_url: String,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) run_id: Option<String>,
}

/// The current worker hands in the attempt's result before its budget ends, and the reviewer hears of it.
// TS: hub/convex/workQueue.ts:249
pub(crate) fn submit_work(ctx: &Ctx, w: &Write, me: &Doc, a: &SubmitArgs) -> AppResult<Value> {
    let issue = issue_for(ctx, w, me, &a.issue_id, true)?;
    let Some(pin) = local_authority(w, str_of(&issue, "workspaceId"))? else {
        return submit_job(ctx, w, me, &issue, a, false);
    };
    let revision = authority_revision(Some(a.revision))?;
    let resource = attempt_resource(&a.issue_id, revision);
    let held = w
        .authority_reservation(pin.workspace, resource.as_bytes())?
        .ok_or_else(|| AppError::app("conflict", "This queue attempt is stale"))?;
    QueueRequest {
        issue: &a.issue_id,
        operation: "submit",
        revision,
        resource: &resource,
        action: Action::CancelUnstarted(held.fence),
    }
    .execute(w, pin, me, a, || submit_job(ctx, w, me, &issue, a, true))
}

fn run_belongs(run: &Doc, issue: &Doc, worker: &Doc) -> bool {
    run.get("workspaceId") == issue.get("workspaceId")
        && run.get("issueId") == issue.get("_id")
        && run.get("agentId") == worker.get("_id")
}

fn submit_job(ctx: &Ctx, w: &Write, me: &Doc, issue: &Doc, a: &SubmitArgs, shared: bool) -> AppResult<Value> {
    let job = job_of(issue, Some(a.revision))?;
    let me_id = str_of(me, "_id");
    if str_of(&job, "state") != "working"
        || opt_str(&job, "claimedBy") != Some(me_id)
        || opt_str(issue, "assigneeId") != Some(me_id)
    {
        return fail("forbidden", "Only the current worker can submit this result");
    }
    if !truthy(job.get("expiresAt")) || num(&job, "expiresAt") <= now_ms() {
        return fail("conflict", "This attempt has expired. Ask a person to recover the job");
    }
    let summary = js_trim(&a.summary);
    if summary.is_empty() || js_len(summary) > 4000 {
        return fail("bad_request", "Give a result summary of at most 4,000 characters");
    }
    let pull_request = https(&a.pull_request)?;
    if !github_pull(&pull_request) {
        return fail("bad_request", "Use a GitHub pull request link");
    }
    let evidence_url = https(&a.evidence_url)?;
    if shared && a.run_id.as_deref() != opt_str(&job, "runId") {
        return fail("conflict", "The submitted run must match this attempt");
    }
    if let Some(run_id) = a.run_id.as_deref().filter(|id| !id.is_empty()) {
        let run = w.get(Table::Runs, run_id)?;
        let theirs = run.is_some_and(|run| run_belongs(&run, issue, me));
        if !theirs {
            return fail("bad_request", "The run must belong to this worker and issue");
        }
    }
    let issue_id = str_of(issue, "_id");
    update_issue(ctx, w, me, &change(issue_id, json!({ "status": "in_review" }))?, true, None)?;
    let next = with(
        &job,
        json!({
            "state": "in_review",
            "revision": js_number(num(&job, "revision") + 1.0),
            "summary": summary,
            "pullRequest": pull_request,
            "evidenceUrl": evidence_url,
            "runId": a.run_id,
        }),
    );
    w.patch(Table::Issues, issue_id, fields(json!({ "workQueue": next })))?;
    let body = format!("submitted for independent review: {summary}\nPR: {pull_request}\nEvidence: {evidence_url}");
    activity(w, me, issue_id, &body)?;
    // `(await ctx.db.get('projects', issue.projectId))!`: today's backend fails here, as a server error, for an issue
    // whose project has gone.
    let Some(project) = w.get(Table::Projects, str_of(issue, "projectId"))? else {
        return Err(AppError::Internal(anyhow::anyhow!("Cannot read properties of null (reading 'key')")));
    };
    let notice = Notice {
        workspace_id: str_of(issue, "workspaceId").to_owned(),
        kind: "comment",
        actor_id: Some(me_id.to_owned()),
        actor_runs: acting_runs(ctx, w, me)?,
        title: format!("{} ready for review", key_of(&project, issue)),
        preview: Some(js_slice(summary, 300).to_owned()),
        issue_id: Some(issue_id.to_owned()),
        ..Notice::default()
    };
    notify(w, &viewer_for(me), str_of(&job, "reviewerId"), notice)?;
    Ok(Value::Null)
}

// TS: hub/convex/workQueue.ts:307
pub fn submit(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: SubmitArgs = args(a)?;
    id_arg(&a.issue_id, Table::Issues, "issueId")?;
    if let Some(id) = &a.run_id {
        id_arg(id, Table::Runs, "runId")?;
    }
    let Some(issue) = w.get(Table::Issues, &a.issue_id)? else { return fail("not_found", "No such issue") };
    submit_work(ctx, w, &require_member(ctx, w, str_of(&issue, "workspaceId"))?, &a)
}

/* ------------------------------------------------------------------ reviewing and recovering */

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewArgs {
    issue_id: String,
    revision: f64,
    accept: bool,
    note: String,
}

/// The assigned reviewer, a person who did not do the work, accepts the result (the issue is done) or asks for
/// changes (the job is queued again).
// TS: hub/convex/workQueue.ts:324
pub fn review(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: ReviewArgs = args(a)?;
    id_arg(&a.issue_id, Table::Issues, "issueId")?;
    let Some(issue) = w.get(Table::Issues, &a.issue_id)? else { return fail("not_found", "No such issue") };
    let me = require_member(ctx, w, str_of(&issue, "workspaceId"))?;
    human(&me)?;
    let issue_id = str_of(&issue, "_id");
    issue_for(ctx, w, &me, issue_id, true)?;
    let pin = local_authority(w, str_of(&issue, "workspaceId"))?;
    let apply = || review_job(ctx, w, &me, &issue, &a, pin);
    if let Some(pin) = pin {
        let revision = authority_revision(Some(a.revision))?;
        return QueueRequest::control(issue_id, "review", revision).execute(w, pin, &me, &a, apply);
    }
    apply()
}

fn review_job(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    issue: &Doc,
    a: &ReviewArgs,
    pin: Option<AuthorityPin>,
) -> AppResult<Value> {
    let issue_id = str_of(issue, "_id");
    let job = job_of(issue, Some(a.revision))?;
    let me_id = str_of(me, "_id");
    if str_of(&job, "state") != "in_review"
        || Some(me_id) != opt_str(&job, "reviewerId")
        || Some(me_id) == opt_str(&job, "claimedBy")
    {
        return fail("forbidden", "Only the independent assigned reviewer can review this result");
    }
    let note = js_trim(&a.note);
    if note.is_empty() || js_len(note) > 2000 {
        return fail("bad_request", "Give a review note of at most 2,000 characters");
    }
    if a.accept && blocked(ctx, w, me, issue, &job)? {
        return fail("conflict", "Dependencies no longer pass review");
    }
    if let Some(pin) = pin {
        settle_attempt_run(w, pin, me, issue, &job)?;
    }
    let status = if a.accept { "done" } else { "todo" };
    update_issue(ctx, w, me, &change(issue_id, json!({ "status": status }))?, true, None)?;
    let next = with(
        &job,
        json!({
            "state": if a.accept { "accepted" } else { "queued" },
            "revision": js_number(num(&job, "revision") + 1.0),
            "reviewedAt": js_number(now_ms()),
            "reviewNote": note,
        }),
    );
    w.patch(Table::Issues, issue_id, fields(json!({ "workQueue": next })))?;
    let what = if a.accept { "accepted the result" } else { "requested changes" };
    activity(w, me, issue_id, &format!("{what}: {note}"))?;
    Ok(Value::Null)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoverArgs {
    issue_id: String,
    revision: f64,
    cancel: bool,
    note: String,
}

/// A person cancels an open job, or queues an expired attempt again.
// TS: hub/convex/workQueue.ts:354
pub fn recover(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: RecoverArgs = args(a)?;
    id_arg(&a.issue_id, Table::Issues, "issueId")?;
    let Some(issue) = w.get(Table::Issues, &a.issue_id)? else { return fail("not_found", "No such issue") };
    let me = require_member(ctx, w, str_of(&issue, "workspaceId"))?;
    human(&me)?;
    let issue_id = str_of(&issue, "_id");
    issue_for(ctx, w, &me, issue_id, true)?;
    let pin = local_authority(w, str_of(&issue, "workspaceId"))?;
    let Some(pin) = pin else {
        return recover_job(ctx, w, &me, &issue, &a, None);
    };
    let revision = authority_revision(Some(a.revision))?;
    let resource = attempt_resource(issue_id, revision);
    let reservation = w.authority_reservation(pin.workspace, resource.as_bytes())?;
    let operation = "recover";
    let request = if let Some(held) = reservation {
        QueueRequest {
            issue: issue_id,
            operation,
            revision,
            resource: &resource,
            action: Action::CancelUnstarted(held.fence),
        }
    } else {
        QueueRequest::control(issue_id, operation, revision)
    };
    request.execute(w, pin, &me, &a, || {
        if reservation.is_none() && str_of(&job_of(&issue, Some(a.revision))?, "state") == "working" {
            return fail("conflict", "This queue attempt has no authority fence");
        }
        recover_job(ctx, w, &me, &issue, &a, Some(pin))
    })
}

fn recover_job(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    issue: &Doc,
    a: &RecoverArgs,
    pin: Option<AuthorityPin>,
) -> AppResult<Value> {
    let issue_id = str_of(issue, "_id");
    let job = job_of(issue, Some(a.revision))?;
    let state = str_of(&job, "state");
    if state == "accepted" || state == "canceled" {
        return fail("conflict", "This job is closed");
    }
    if !a.cancel && (state != "working" || !truthy(job.get("expiresAt")) || num(&job, "expiresAt") > now_ms()) {
        return fail("conflict", "Only an expired attempt can be recovered");
    }
    let note = js_trim(&a.note);
    if note.is_empty() || js_len(note) > 2000 {
        return fail("bad_request", "Give a recovery note of at most 2,000 characters");
    }
    if let Some(pin) = pin {
        settle_attempt_run(w, pin, me, issue, &job)?;
    }
    let status = if a.cancel { "canceled" } else { "todo" };
    update_issue(ctx, w, me, &change(issue_id, json!({ "status": status }))?, true, None)?;
    let next = with(
        &job,
        json!({
            "state": if a.cancel { "canceled" } else { "queued" },
            "revision": js_number(num(&job, "revision") + 1.0),
            "reviewNote": note,
        }),
    );
    w.patch(Table::Issues, issue_id, fields(json!({ "workQueue": next })))?;
    let what = if a.cancel { "canceled the work queue job" } else { "recovered the expired attempt" };
    activity(w, me, issue_id, &format!("{what}: {note}"))?;
    Ok(Value::Null)
}

/// Cancel an unstarted associated run in the queue command's transaction. A started
/// reservation is held until the runner has confirmed stop through R2.
fn settle_attempt_run(w: &Write, pin: AuthorityPin, me: &Doc, issue: &Doc, job: &Doc) -> AppResult<()> {
    let Some(id) = opt_str(job, "runId") else { return Ok(()) };
    let run = w.get(Table::Runs, id)?.ok_or_else(|| AppError::app("conflict", "The attempt's run is unavailable"))?;
    if run.get("workspaceId") != issue.get("workspaceId")
        || run.get("issueId") != issue.get("_id")
        || opt_str(&run, "agentId") != opt_str(job, "claimedBy")
    {
        return fail("conflict", "The attempt's run no longer matches its job");
    }
    let resource = run_resource(&run);
    let cancel = || {
        let now = js_number(now_ms());
        w.patch(
            Table::Runs,
            id,
            fields(json!({
                "status": "cancelled", "endedAt": now, "releasedAt": now,
                "unstarted": null, "heldOn": null, "tokenHash": null, "releaseHash": null,
            })),
        )?;
        Ok(Value::Null)
    };
    match w.authority_reservation(pin.workspace, resource.as_bytes())? {
        Some(held) if held.phase == Phase::Started => {
            return fail("conflict", "The attempt's runner must confirm that it stopped first");
        }
        Some(held) if held.phase == Phase::Reserved => {
            let request = authority_id(("queue-cancel-run", &resource, held.fence))?;
            let claimant = authority_digest(("queue-member", str_of(me, "_id")))?;
            authority_command(
                w,
                pin,
                (request, claimant),
                resource.as_bytes(),
                Action::CancelUnstarted(held.fence),
                (),
                |_| cancel(),
            )?;
        }
        Some(_) | None if str_of(&run, "status") == "queued" => {
            cancel()?;
        }
        None if !truthy(run.get("endedAt")) || crate::access::held_run(&run) => {
            return fail("conflict", "The attempt's runner must confirm that it stopped first");
        }
        Some(_) | None => {}
    }
    Ok(())
}

/// hub/convex/workQueue.test.ts, case by case, on the functions as the UI calls them. People join the workspace as an
/// invite code lets them in (rooms.enter), and rows today's tests set up with `t.run` are put in directly.
/// The agent API case is covered in `agent_api/work_tests.rs`.
#[cfg(test)]
mod tests {
    use krnl_store::test_support::{pages_looked_at, test_dir, TempDir};
    use krnl_store::Store;

    use super::*;
    use crate::access::{seal_to, Perms};
    use crate::functions::{find, work_queue_state::queue_holds};
    use crate::{App, Identity};

    struct World {
        app: App,
        _dir: TempDir,
    }

    /// The workspace today's `world()` makes: its owner (the reviewer), a worker and someone else, all let in to every
    /// area, and a project.
    struct Queue {
        owner: Identity,
        worker: Identity,
        other: Identity,
        ws: String,
        project: String,
        reviewer_id: String,
        worker_id: String,
    }

    fn person(letters: &str) -> Identity {
        Identity {
            token_identifier: format!("test|{letters}"),
            name: letters[..1].to_uppercase() + &letters[1..],
            email: String::new(),
        }
    }

    fn text(v: &Value) -> String {
        v.as_str().unwrap_or_else(|| panic!("not a string: {v}")).to_owned()
    }

    #[track_caller]
    fn ok(r: AppResult<Value>) -> Value {
        r.unwrap_or_else(|e| panic!("refused: {e:?}"))
    }

    /// A refusal saying `like`, as today's `rejects.toThrow(/like/)`.
    #[track_caller]
    fn refused<T: std::fmt::Debug>(r: AppResult<T>, like: &str) {
        match r {
            Err(AppError::App { message, .. }) => assert!(message.contains(like), "{message:?} does not say {like:?}"),
            other => panic!("expected a refusal saying {like:?}, got {other:?}"),
        }
    }

    fn result(issue_id: &str, revision: u32) -> Value {
        json!({
            "issueId": issue_id,
            "revision": revision,
            "summary": "Tests pass; human must inspect evidence.",
            "pullRequest": "https://github.com/example/repo/pull/7",
            "evidenceUrl": "https://example.com/proof/7",
        })
    }

    impl World {
        fn new(name: &str) -> World {
            let dir = test_dir(&format!("krnl-work-queue-{name}-"));
            let store = Store::open_for_test(&dir.path().join("krnl.db"), &[5u8; 32]).unwrap();
            World { _dir: dir, app: App::new(store, person("owner"), None) }
        }

        /// One call as `who`, in a context of its own. A refused change is rolled back, as today's.
        fn call(&self, who: &Identity, path: &str, args: Value) -> AppResult<Value> {
            let ctx = Ctx::new(&self.app, who);
            let run = find(path, "query").or_else(|| find(path, "mutation"));
            match run.unwrap_or_else(|| panic!("{path} is not registered")) {
                Run::Query(q) => self.app.store.read(|r| Ok(q(&ctx, r, args).map(Visible::into_inner))).unwrap(),
                Run::Mutation(m) => self
                    .app
                    .store
                    .write(|w| Ok(m(&ctx, w, args)?))
                    .map_err(|e| e.downcast::<AppError>().unwrap_or_else(AppError::Internal)),
                // Only a query or a mutation is looked for above.
                Run::Action(_) => unreachable!("{path} is an action"),
            }
        }

        /// A change made as `me` itself, as the agent API makes one for an agent.
        fn act(&self, me: &str, f: impl FnOnce(&Ctx, &Write, &Doc) -> AppResult<Value>) -> AppResult<Value> {
            let ctx = Ctx::new(&self.app, &self.app.identity);
            let me = self.row(Table::Members, me);
            self.app
                .store
                .write(|w| Ok(f(&ctx, w, &me)?))
                .map_err(|e| e.downcast::<AppError>().unwrap_or_else(AppError::Internal))
        }

        fn put(&self, table: Table, v: Value) -> String {
            self.app.store.write(|w| w.insert(table, fields(v))).unwrap()
        }

        fn patch(&self, table: Table, id: &str, v: Value) {
            self.app.store.write(|w| w.patch(table, id, fields(v)).map(|_| ())).unwrap();
        }

        fn row(&self, table: Table, id: &str) -> Doc {
            self.app.store.read(|r| r.get(table, id)).unwrap().unwrap()
        }

        fn job(&self, issue: &str) -> Value {
            self.row(Table::Issues, issue)["workQueue"].clone()
        }

        /// Someone entering with the workspace's invite code (rooms.enter): a member, with every area at edit.
        fn enter(&self, who: &Identity, ws: &str) -> String {
            let user = text(&ok(self.call(who, "users:ensure", json!({}))));
            let member = self.put(
                Table::Members,
                json!({ "workspaceId": ws, "kind": "human", "userId": user, "name": who.name, "role": "member" }),
            );
            self.put(Table::Grants, json!({ "workspaceId": ws, "memberId": member, "perms": Perms::ALL_EDIT }));
            member
        }

        /// What members.setAccess sets: a member's workspace-wide levels.
        fn set_access(&self, member: &str, perms: Perms) {
            let grant = self.app.store.read(|r| r.first(Table::Grants, &[("memberId", json!(member))])).unwrap();
            self.patch(Table::Grants, str_of(&grant.unwrap(), "_id"), json!({ "perms": perms }));
        }

        fn queue(&self) -> Queue {
            let owner = self.app.identity.clone();
            ok(self.call(&owner, "users:ensure", json!({})));
            let ws = text(&ok(self.call(&owner, "workspaces:create", json!({ "name": "Queue test" }))));
            let project =
                text(&ok(self.call(&owner, "projects:create", json!({ "workspaceId": ws, "name": "Queue" }))));
            let (worker, other) = (person("worker"), person("other"));
            let worker_id = self.enter(&worker, &ws);
            self.enter(&other, &ws);
            let reviewer_id = text(&ok(self.call(&owner, "workspaces:get", json!({ "workspaceId": ws })))["me"]["_id"]);
            Queue { owner, worker, other, ws, project, reviewer_id, worker_id }
        }

        fn file(&self, q: &Queue, title: &str) -> String {
            text(&ok(self.call(&q.owner, "issues:create", json!({ "projectId": q.project, "title": title })))["id"])
        }

        /// An issue in the queue, given to the worker unless `assigned` is false: five minutes, two attempts.
        fn make(&self, q: &Queue, title: &str, depends_on: &[&str], assigned: bool) -> AppResult<String> {
            let issue = self.file(q, title);
            let mut a = json!({ "issueId": issue, "reviewerId": q.reviewer_id, "dependsOn": depends_on,
                                "budgetMinutes": 5, "maxAttempts": 2 });
            if assigned {
                a["workerId"] = json!(q.worker_id);
            }
            self.call(&q.owner, "workQueue:configure", a)?;
            Ok(issue)
        }

        fn list(&self, who: &Identity, q: &Queue) -> Value {
            ok(self.call(who, "workQueue:list", json!({ "projectId": q.project })))
        }

        fn claim(&self, who: &Identity, issue: &str, revision: u32) -> AppResult<Value> {
            self.call(who, "workQueue:claim", json!({ "issueId": issue, "revision": revision }))
        }

        fn review(&self, who: &Identity, issue: &str, revision: u32, accept: bool, note: &str) -> AppResult<Value> {
            let a = json!({ "issueId": issue, "revision": revision, "accept": accept, "note": note });
            self.call(who, "workQueue:review", a)
        }

        fn recover(&self, q: &Queue, issue: &str, revision: u32, cancel: bool, note: &str) -> AppResult<Value> {
            let a = json!({ "issueId": issue, "revision": revision, "cancel": cancel, "note": note });
            self.call(&q.owner, "workQueue:recover", a)
        }
    }

    fn row<'v>(list: &'v Value, issue: &str) -> &'v Value {
        list["rows"].as_array().unwrap().iter().find(|r| r["issue"]["_id"] == issue).unwrap()
    }

    #[test]
    fn dependencies_unlock_only_after_the_assigned_independent_reviewer_accepts_persisted_evidence() {
        let w = World::new("unlock");
        let q = w.queue();
        let first = w.make(&q, "Implement", &[], true).unwrap();
        let second = w.make(&q, "Integrate", &[&first], true).unwrap();
        refused(w.claim(&q.worker, &second, 1), "Dependencies");
        ok(w.claim(&q.worker, &first, 1));
        refused(w.call(&q.other, "workQueue:submit", result(&first, 2)), "current worker");
        ok(w.call(&q.worker, "workQueue:submit", result(&first, 2)));
        refused(w.review(&q.worker, &first, 3, true, "self"), "independent");
        refused(w.review(&q.other, &first, 3, true, "not assigned"), "independent");
        refused(w.call(&q.owner, "issues:update", json!({ "issueId": first, "status": "done" })), "Work queue");
        refused(w.call(&q.owner, "issues:move", json!({ "issueId": first, "status": "done" })), "Work queue");
        refused(w.claim(&q.worker, &second, 1), "Dependencies");
        ok(w.review(&q.owner, &first, 3, true, "Inspected PR and evidence"));
        let rows = w.list(&q.owner, &q);
        let job = &row(&rows, &first)["issue"]["workQueue"];
        assert_eq!(
            (&job["state"], &job["revision"], &job["pullRequest"], &job["evidenceUrl"]),
            (&json!("accepted"), &json!(4), &result(&first, 2)["pullRequest"], &result(&first, 2)["evidenceUrl"])
        );
        assert_eq!(row(&rows, &second)["blocked"], json!(false));
        ok(w.claim(&q.worker, &second, 1));
        refused(
            w.call(&q.owner, "issues:update", json!({ "issueId": first, "description": "Different scope" })),
            "scope is fixed",
        );
    }

    #[test]
    fn concurrent_claims_have_exactly_one_winner_and_stale_submissions_cannot_overwrite_a_retry() {
        let w = World::new("race");
        let q = w.queue();
        let id = w.make(&q, "Race", &[], false).unwrap();
        let claims = std::thread::scope(|s| {
            let a = s.spawn(|| w.claim(&q.worker, &id, 1));
            let b = s.spawn(|| w.claim(&q.other, &id, 1));
            [a.join().unwrap(), b.join().unwrap()]
        });
        assert_eq!(claims.iter().filter(|c| c.is_ok()).count(), 1, "{claims:?}");
        let winner = if claims[0].is_ok() { &q.worker } else { &q.other };
        ok(w.call(winner, "workQueue:submit", result(&id, 2)));
        ok(w.review(&q.owner, &id, 3, false, "Add failure coverage"));
        ok(w.claim(winner, &id, 4));
        refused(w.call(winner, "workQueue:submit", result(&id, 2)), "changed");
        let job = w.job(&id).as_object().unwrap().clone();
        let expired = with(&job, json!({ "expiresAt": js_number(now_ms() - 1.0) }));
        w.patch(Table::Issues, &id, json!({ "workQueue": expired }));
        refused(w.call(winner, "workQueue:submit", result(&id, 5)), "expired");
        ok(w.recover(&q, &id, 5, false, "Worker exceeded the budget"));
        refused(w.claim(winner, &id, 6), "Attempt limit");
        let issue = ok(w.call(&q.owner, "issues:get", json!({ "issueId": id })));
        let job = &issue["issue"]["workQueue"];
        assert_eq!((&job["attempts"], &job["state"], &job["revision"]), (&json!(2), &json!("queued"), &json!(6)));
    }

    #[test]
    fn queue_operations_enforce_membership_folder_visibility_edit_rights_and_reviewer_liveness() {
        let w = World::new("rules");
        let q = w.queue();
        let id = w.make(&q, "Protected", &[], true).unwrap();
        let view = Perms {
            chat: Level::View,
            issues: Level::View,
            docs: Level::View,
            boards: Level::View,
            agents: Level::None,
        };
        w.set_access(&q.worker_id, view);
        refused(w.claim(&q.worker, &id, 1), "edit access");
        w.set_access(&q.worker_id, Perms { issues: Level::Edit, ..view });
        let folder = w.put(
            Table::Folders,
            json!({ "workspaceId": q.ws, "projectId": q.project, "name": "Private", "order": 1, "restrictedTo": [] }),
        );
        let private = ok(w.call(
            &q.owner,
            "issues:create",
            json!({ "projectId": q.project, "folderId": folder, "title": "Hidden" }),
        ));
        let private = text(&private["id"]);
        let alone = |issue: &str, more: Value| {
            let mut a = json!({ "issueId": issue, "reviewerId": q.reviewer_id, "dependsOn": [], "budgetMinutes": 5,
                                "maxAttempts": 1 });
            a.as_object_mut().unwrap().extend(fields(more));
            w.call(&q.owner, "workQueue:configure", a)
        };
        ok(alone(&private, json!({})));
        let titles: Vec<Value> =
            w.list(&q.worker, &q)["rows"].as_array().unwrap().iter().map(|r| r["issue"]["title"].clone()).collect();
        assert_eq!(titles, [json!("Protected")]);
        refused(w.claim(&q.worker, &private, 1), "No such issue");
        let foreign_ws = text(&ok(w.call(&q.other, "workspaces:create", json!({ "name": "Other" }))));
        let foreign =
            text(&ok(w.call(&q.other, "projects:create", json!({ "workspaceId": foreign_ws, "name": "Other" }))));
        let theirs = ok(w.call(&q.owner, "workQueue:list", json!({ "projectId": foreign })));
        assert_eq!(theirs, json!({ "rows": [], "truncated": false }));
        let unqueued = w.file(&q, "No cycle");
        refused(alone(&unqueued, json!({ "dependsOn": [unqueued] })), "already be queued");
        refused(alone(&unqueued, json!({ "workerId": q.reviewer_id })), "different");
        refused(alone(&unqueued, json!({ "dependsOn": [private] })), "same project and folder");
        w.patch(Table::Members, &q.reviewer_id, json!({ "removed": true }));
        refused(w.claim(&q.worker, &id, 1), "active human reviewer");
    }

    #[test]
    fn an_agent_claims_and_submits_without_gaining_review_authority_or_bypassing_queue_rules() {
        let w = World::new("agent");
        let q = w.queue();
        // An agent on the owner's device, as a runner's poll registers it.
        let key = w.put(
            Table::ApiKeys,
            json!({ "workspaceId": q.ws, "label": "Synthetic device", "tokenHash": "h", "hint": "x",
                    "perms": Perms::ALL_EDIT, "createdBy": q.reviewer_id, "revoked": false }),
        );
        let agent = w.put(
            Table::Members,
            json!({ "workspaceId": q.ws, "kind": "agent", "name": "worker@test", "role": "member",
                    "agent": { "runtime": "local", "createdBy": q.reviewer_id, "keyId": key } }),
        );
        w.put(Table::Grants, json!({ "workspaceId": q.ws, "memberId": agent, "perms": Perms::ALL_EDIT }));
        let issue = w.file(&q, "Agent job");
        let a = json!({ "issueId": issue, "reviewerId": q.reviewer_id, "workerId": agent, "dependsOn": [],
                        "budgetMinutes": 5, "maxAttempts": 1 });
        ok(w.call(&q.owner, "workQueue:configure", a));
        // Joining the queue starts no run.
        let runs = w.app.store.read(|r| r.count(Table::Runs, &[("issueId", json!(issue))])).unwrap();
        assert_eq!(runs, 0);
        let run = w.put(
            Table::Runs,
            json!({ "workspaceId": q.ws, "agentId": agent, "issueId": issue, "projectId": q.project,
                    "status": "running", "requestedBy": q.reviewer_id, "starterId": q.reviewer_id,
                    "prompt": "Implement the bounded queue job and submit evidence for review" }),
        );
        // issue_update { claim: true } on a queued issue.
        ok(w.act(&agent, |ctx, w, me| claim_work(ctx, w, me, &issue, None)));
        let ctx = Ctx::new(&w.app, &w.app.identity);
        let me = w.row(Table::Members, &agent);
        let listed = w.app.store.read(|r| Ok(list_work(&ctx, r, &me, &q.project).map(Visible::into_inner))).unwrap();
        assert_eq!(ok(listed)["rows"][0]["issue"]["workQueue"]["revision"], json!(2));
        refused(
            w.act(&agent, |ctx, w, me| {
                update_issue(ctx, w, me, &change(&issue, json!({ "status": "done" }))?, false, None)
                    .map(|_| Value::Null)
            }),
            "Work queue",
        );
        let submit = |summary: &str, evidence: &str, run_id: Option<&str>| SubmitArgs {
            issue_id: issue.clone(),
            revision: 2.0,
            summary: summary.into(),
            pull_request: "https://github.com/a/b/pull/1".into(),
            evidence_url: evidence.into(),
            run_id: run_id.map(str::to_owned),
        };
        refused(
            w.act(&agent, |ctx, w, me| submit_work(ctx, w, me, &submit("done", "javascript:alert(1)", None))),
            "HTTPS",
        );
        // work_result with the run's own token, which seals the agent to that run.
        let run_row = w.row(Table::Runs, &run);
        ok(w.act(&agent, |ctx, w, me| {
            seal_to(ctx, me, &run_row);
            submit_work(ctx, w, me, &submit("Passed synthetic checks", "https://example.com/evidence", Some(&run)))
        }));
        assert_eq!(w.job(&issue)["runId"], json!(run));
        // The agent API has no review action: only a person reviews, through workQueue:review.
        ok(w.review(&q.owner, &issue, 3, true, "Independently inspected"));
        assert_eq!(ok(w.call(&q.owner, "issues:get", json!({ "issueId": issue })))["issue"]["status"], json!("done"));
        let dependency = w.make(&q, "Unreviewed dependency", &[], true).unwrap();
        let blocked = w.file(&q, "Blocked agent job");
        let a = json!({ "issueId": blocked, "reviewerId": q.reviewer_id, "workerId": agent, "dependsOn": [dependency],
                        "budgetMinutes": 5, "maxAttempts": 1 });
        ok(w.call(&q.owner, "workQueue:configure", a));
        refused(w.act(&agent, |ctx, w, me| claim_work(ctx, w, me, &blocked, None)), "Dependencies");
    }

    #[test]
    fn only_open_jobs_use_capacity_even_in_a_project_with_more_than_a_thousand_issues() {
        let w = World::new("capacity");
        let q = w.queue();
        let seed = w.file(&q, "Seed");
        let mut base = w.row(Table::Issues, &seed);
        base.remove("_id");
        base.remove("_creationTime");
        let copies = |n: u32, from: u32, state: Option<&str>| -> Vec<String> {
            w.app
                .store
                .write(|wr| {
                    let mut ids = Vec::new();
                    for i in 0..n {
                        let mut doc = base.clone();
                        doc.insert("number".into(), json!(from + i));
                        if let Some(state) = state {
                            let job = json!({ "dependsOn": [], "reviewerId": q.reviewer_id, "budgetMinutes": 5,
                                              "maxAttempts": 1, "attempts": 0, "revision": 1, "state": state });
                            doc.insert("workQueue".into(), job);
                        }
                        ids.push(wr.insert(Table::Issues, doc)?);
                    }
                    Ok(ids)
                })
                .unwrap()
        };
        copies(1000, 10_000, None);
        copies(150, 20_000, Some("accepted"));
        w.make(&q, "Still queues", &[], true).unwrap();
        let queued = copies(98, 30_000, Some("queued"));
        w.make(&q, "Hundredth open job", &[], true).unwrap();
        refused(w.make(&q, "One too many", &[], true), "100 open queue jobs");
        ok(w.recover(&q, &queued[0], 1, true, "Out of scope"));
        w.make(&q, "Room again", &[], true).unwrap();
        let list = w.list(&q.owner, &q);
        let rows = list["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 100);
        assert!(rows.iter().all(|r| OPEN_JOB_STATES.contains(&r["issue"]["workQueue"]["state"].as_str().unwrap())));
        assert_eq!(list["truncated"], json!(true));
    }

    #[test]
    fn the_queue_reads_as_much_of_the_file_however_many_other_issues_the_project_has() {
        let w = World::new("others");
        let q = w.queue();
        let jobs = ["One", "Two", "Three"].map(|title| w.make(&q, title, &[], true).unwrap());
        let mut other = w.row(Table::Issues, &w.file(&q, "Not in the queue"));
        other.remove("_id");
        other.remove("_creationTime");
        let looked_with = |others: usize| {
            w.app
                .store
                .write(|t| (0..others).try_for_each(|_| t.insert(Table::Issues, other.clone()).map(drop)))
                .unwrap();
            let ctx = Ctx::new(&w.app, &q.owner);
            let ask = |r: &Read| Ok(pages_looked_at(r, || list(&ctx, r, json!({ "projectId": q.project }))));
            let (listed, looked) = w.app.store.read(ask).unwrap();
            let listed = listed.unwrap().into_inner();
            let ids: Vec<_> = listed["rows"].as_array().unwrap().iter().map(|r| text(&r["issue"]["_id"])).collect();
            assert_eq!(ids, jobs);
            looked
        };
        let (few, many) = (looked_with(20), looked_with(480));
        assert!(
            many < few + few / 2,
            "beside 20 issues it looked at {few} pages of the file, and beside 500 at {many}"
        );
    }

    #[test]
    fn a_live_queue_hears_of_an_issue_that_joins_it() {
        let w = World::new("joins");
        let q = w.queue();
        let issue = w.file(&q, "Later");
        let ctx = Ctx::new(&w.app, &q.owner);
        let (empty, heard) =
            w.app.store.read_tracked(|r| Ok(list(&ctx, r, json!({ "projectId": q.project }))?.into_inner())).unwrap();
        assert_eq!(empty["rows"], json!([]));
        let a = json!({ "issueId": issue, "reviewerId": q.reviewer_id, "dependsOn": [], "budgetMinutes": 5, "maxAttempts": 2 });
        let (_, said) = w.app.store.write_tracked(|t| Ok(configure(&ctx, t, a)?)).unwrap();
        let project = format!("id:{}", q.project);
        assert!(heard.0[&project].contains("issues") && said.0[&project].contains("issues"), "{heard:?} {said:?}");
        assert_eq!(w.list(&q.owner, &q)["rows"].as_array().unwrap().len(), 1);
    }

    /// Today's case calls `folders:file`. This test exercises the `queue_holds` rule that filing uses.
    #[test]
    fn open_queue_work_stays_in_its_folder_and_canceled_work_hands_the_issue_back() {
        let w = World::new("folder");
        let q = w.queue();
        let holds = |id: &str| {
            let issue = w.row(Table::Issues, id);
            w.app.store.read(|r| Ok(queue_holds(r, &issue))).unwrap().unwrap()
        };
        let first = w.make(&q, "Dependency", &[], true).unwrap();
        let second = w.make(&q, "Dependent", &[&first], true).unwrap();
        assert!(holds(&second));
        ok(w.recover(&q, &first, 1, true, "Not needed"));
        // The canceled dependency still anchors the open job that names it.
        assert!(holds(&first));
        ok(w.recover(&q, &second, 1, true, "Blocked for good"));
        assert!(!holds(&second));
        ok(w.call(&q.owner, "issues:update", json!({ "issueId": second, "title": "Rescoped", "status": "todo" })));
        let issue = &ok(w.call(&q.owner, "issues:get", json!({ "issueId": second })))["issue"];
        assert_eq!((&issue["title"], &issue["status"]), (&json!("Rescoped"), &json!("todo")));
    }

    /// The job is open while the queue moves its issue, so each move needs `from_queue` (issues.ts:698): without it,
    /// claiming would be refused as "Use Work queue to claim, review or cancel this issue". Accepting closes it with a
    /// sub-issue still open (issues.ts:719), and so does canceling.
    #[test]
    fn the_queue_moves_its_own_issues_past_the_rules_that_guard_them() {
        let w = World::new("moves");
        let q = w.queue();
        let backlog = ok(w.call(
            &q.owner,
            "issues:create",
            json!({ "projectId": q.project, "title": "Later", "status": "backlog" }),
        ));
        let backlog = text(&backlog["id"]);
        let a = json!({ "issueId": backlog, "reviewerId": q.reviewer_id, "workerId": q.worker_id, "dependsOn": [],
                        "budgetMinutes": 5, "maxAttempts": 2 });
        ok(w.call(&q.owner, "workQueue:configure", a));
        let status = |id: &str| w.row(Table::Issues, id)["status"].clone();
        assert_eq!(status(&backlog), json!("todo"), "joining the queue moves a backlog issue to Todo");
        let claimed = ok(w.claim(&q.worker, &backlog, 1));
        assert_eq!(claimed["revision"], json!(2));
        let issue = w.row(Table::Issues, &backlog);
        assert_eq!((&issue["status"], &issue["assigneeId"]), (&json!("in_progress"), &json!(q.worker_id)));
        let job = w.job(&backlog);
        assert_eq!(
            (&job["state"], &job["attempts"], &job["claimedBy"]),
            (&json!("working"), &json!(1), &json!(q.worker_id))
        );
        assert_eq!(job["expiresAt"], claimed["expiresAt"]);
        // A parent with an open sub-issue: closing it by hand asks for confirmation, the queue's review does not.
        let parent = w.make(&q, "Parent", &[], true).unwrap();
        ok(w.call(&q.owner, "issues:create", json!({ "projectId": q.project, "title": "Child", "parentId": parent })));
        ok(w.claim(&q.worker, &parent, 1));
        ok(w.call(&q.worker, "workQueue:submit", result(&parent, 2)));
        assert_eq!(status(&parent), json!("in_review"));
        ok(w.review(&q.owner, &parent, 3, true, "Inspected"));
        assert_eq!(status(&parent), json!("done"));
        ok(w.recover(&q, &backlog, 2, true, "Not needed after all"));
        assert_eq!(status(&backlog), json!("canceled"));
    }

    #[test]
    fn the_queue_writes_its_lines_and_tells_the_reviewer() {
        let w = World::new("lines");
        let q = w.queue();
        let id = w.make(&q, "Implement", &[], true).unwrap();
        let claimed = ok(w.claim(&q.worker, &id, 1));
        ok(w.call(&q.worker, "workQueue:submit", result(&id, 2)));
        let lines: Vec<String> = w
            .app
            .store
            .read(|r| {
                let all = |_: &Viewer, _: &Doc| true;
                let viewer = Viewer { user_id: String::new(), memberships: HashMap::new() };
                let walk = r.scan(Table::IssueActivity, &[("issueId", json!(id))], Order::Asc, None)?;
                Ok(walk.visible_take(&viewer, &all, 100).into_iter().map(|l| text(&l.get()["body"])).collect())
            })
            .unwrap();
        let ends = iso_string(claimed["expiresAt"].as_f64().unwrap());
        assert_eq!(
            lines,
            [
                "assigned it to Worker".to_owned(),
                "added to the work queue: 5 minutes per attempt, at most 2 attempts".into(),
                "moved it from Todo to In progress".into(),
                format!("claimed work queue attempt 1; budget ends {ends}"),
                "moved it from In progress to In review".into(),
                "submitted for independent review: Tests pass; human must inspect evidence.\nPR: https://github.com/example/repo/pull/7\nEvidence: https://example.com/proof/7".into(),
            ]
        );
        let inbox =
            w.app.store.read(|r| r.first(Table::Notifications, &[("recipientId", json!(q.reviewer_id))])).unwrap();
        let n = inbox.expect("the reviewer is told");
        assert_eq!(
            (&n["kind"], &n["title"], &n["issueId"]),
            (&json!("comment"), &json!("QUE-1 ready for review"), &json!(id))
        );
        assert_eq!(n["preview"], json!("Tests pass; human must inspect evidence."));
    }

    #[test]
    fn links_read_as_new_url_reads_them() {
        assert_eq!(https(" https://GitHub.com:443/a/b/pull/7 ").unwrap(), "https://github.com/a/b/pull/7");
        assert_eq!(https("https://example.com/a b?c d#e f").unwrap(), "https://example.com/a%20b?c%20d#e%20f");
        assert_eq!(https("HTTPS://EXAMPLE.com/%7e").unwrap(), "https://example.com/%7e");
        assert_eq!(https("https://ex\tample.com/\n").unwrap(), "https://example.com/");
        let long = format!("https://example.com/{}", "a".repeat(2000));
        for bad in [
            "javascript:alert(1)",
            "http://example.com",
            "https://user:pw@example.com/x",
            "https://:pw@example.com/",
            "https://u@example.com",
            "https://exa mple.com",
            "not a link",
            long.as_str(),
        ] {
            refused(https(bad), "HTTPS");
        }
        assert!(github_pull("https://github.com/a/b/pull/1"));
        assert!(github_pull("https://github.com/example/repo/pull/7120"));
        for not in [
            "https://github.com/a/b/pull/01",
            "https://github.com/a/b/pull/0",
            "https://github.com/a/b/pull/1/",
            "https://github.com/a/b/pull/1?x",
            "https://github.com//b/pull/1",
            "https://github.com/a/b/pulls/1",
            "https://example.com/a/b/pull/1",
        ] {
            assert!(!github_pull(not), "{not}");
        }
    }

    #[test]
    fn times_read_as_to_iso_string_writes_them() {
        assert_eq!(iso_string(0.0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_string(1_793_892_337_880.0), "2026-11-05T15:25:37.880Z");
        assert_eq!(iso_string(951_782_400_000.0), "2000-02-29T00:00:00.000Z");
        assert_eq!(iso_string(-1.0), "1969-12-31T23:59:59.999Z");
        assert_eq!(iso_string(253_402_300_799_999.0), "9999-12-31T23:59:59.999Z");
        assert_eq!(iso_string(1e15), "+033658-09-27T01:46:40.000Z");
    }
}

#[cfg(test)]
mod shared_tests {
    use super::*;
    use crate::access::Perms;
    use crate::functions::agent_api::tests::{Studio, World};
    use crate::functions::doc_content::tests::activate_shared_baseline;
    use crate::functions::world::person;
    use crate::Identity;

    const BOT: &str = "codex@queue";
    const PIN: AuthorityPin = AuthorityPin { workspace: [11; 32], device: [12; 32], epoch: 1 };

    struct Fixture {
        w: World,
        s: Studio,
        key: String,
        bot: String,
        project: String,
        worker: Identity,
    }

    impl Fixture {
        fn new(name: &str) -> Self {
            let w = World::new(name);
            let s = w.studio("Queue test");
            let project = w.project(&s, "Queue");
            let (_, key) = w.key(&s, "Queue runner");
            w.ok(&key, BOT, "checkin", json!({}));
            let bot = w.member(&s, BOT);
            let code = w.ui("rooms:createCode", json!({"workspaceId":s.ws,"perms":Perms::ALL_EDIT}));
            let worker = person("worker");
            w.ui_as(&worker, "users:ensure", json!({})).unwrap();
            w.ui_as(&worker, "rooms:enter", json!({"code":code["display"]})).unwrap();
            Self { w, s, key, bot, project, worker }
        }

        fn activate(&self, authority: bool) {
            self.w
                .app
                .store
                .write(|tx| {
                    activate_shared_baseline(tx, &self.s.ws, None, [], PIN.device)?;
                    if authority {
                        tx.activate_authority(PIN, PIN.device)?;
                    }
                    Ok(())
                })
                .unwrap();
        }

        fn issue(&self, assigned: bool) -> String {
            let issue = self.w.issue(&self.s, json!({"projectId": self.project, "title":"Ship the queue"}));
            let id = issue["id"].as_str().unwrap();
            let mut configure = json!({
                "issueId":id, "reviewerId":self.s.owner, "dependsOn":[], "budgetMinutes":5, "maxAttempts":3,
            });
            if assigned {
                configure["workerId"] = json!(self.bot);
            }
            self.w.ui("workQueue:configure", configure);
            id.to_owned()
        }

        fn human_claim(&self, issue: &str, revision: u64) -> AppResult<Value> {
            self.w.ui_as(&self.worker, "workQueue:claim", json!({"issueId":issue,"revision":revision}))
        }

        fn agent_claim(&self, issue: &str, revision: u64) -> AppResult<Value> {
            self.w.call(&self.key, BOT, "issue_update", json!({"id":issue,"claim":true,"revision":revision}))
        }

        fn row(&self, table: Table, id: &str) -> Doc {
            self.w.app.store.read(|r| r.get(table, id)).unwrap().unwrap()
        }

        fn reconcile(&self, issue: &str, revision: u64, cancel: bool) -> AppResult<Value> {
            self.w.ui_as(
                &self.w.app.identity,
                "workQueue:recover",
                json!({
                    "issueId":issue, "revision":revision, "cancel":cancel, "note":"Operator decision",
                }),
            )
        }

        fn give_agent_work(&self, issue: &str) -> Value {
            self.w.ui("workQueue:claim", json!({"issueId":issue,"revision":1,"startAgent":true}))
        }

        fn run_claim(&self, run: &str, nonce: &str) -> Value {
            self.w.ok(
                &self.key,
                BOT,
                "run_claim",
                json!({
                    "id":run, "nonce":nonce, "authorityEpoch":PIN.epoch, "generation":0,
                    "hold":true, "levels":true, "device":"queue",
                }),
            )
        }

        fn run_update(&self, run: &str, nonce: &str, fence: &Value, request: u8, values: Value) -> AppResult<Value> {
            let mut a = fields(values);
            a.extend(fields(json!({
                "id":run, "nonce":nonce, "fence":fence, "requestId":hex::encode([request;16]),
            })));
            self.w.call(&self.key, BOT, "run_update", Value::Object(a))
        }
    }

    fn refuses(result: AppResult<Value>, wanted: &str) {
        assert!(matches!(result, Err(AppError::App { code, .. }) if code == wanted), "{result:?}");
    }

    fn work_result(issue: &str, revision: u64) -> Value {
        json!({
            "id":issue, "revision":revision, "summary":"Checked",
            "pull_request":"https://github.com/example/repo/pull/5", "evidence_url":"https://example.com/evidence",
        })
    }

    #[test]
    fn a_shared_claim_receipt_only_confirms_the_live_attempt() {
        let f = Fixture::new("shared-claim-replay");
        f.activate(true);
        let issue = f.issue(false);
        let job = || f.row(Table::Issues, &issue)["workQueue"].clone();
        f.agent_claim(&issue, 1).unwrap();
        let mut first = job();
        f.agent_claim(&issue, 1).unwrap();
        assert_eq!(job(), first);

        first["expiresAt"] = json!(1);
        f.w.patch(Table::Issues, &issue, json!({"workQueue":first}));
        refuses(f.agent_claim(&issue, 1), "conflict");
        f.reconcile(&issue, 2, false).unwrap();
        let queued = job();
        assert_eq!(queued["revision"], 3);
        refuses(f.agent_claim(&issue, 1), "conflict");
        assert_eq!(job(), queued);
        f.agent_claim(&issue, 3).unwrap();
        refuses(f.agent_claim(&issue, 1), "conflict");
        assert_eq!(job()["attempts"], 2);
    }

    #[test]
    fn human_and_agent_use_one_attempt_and_stale_recovery_and_submission_refuse() {
        let f = Fixture::new("shared-queue-race");
        f.activate(true);
        let issue = f.issue(false);
        let [human, agent] = std::thread::scope(|scope| {
            let human = scope.spawn(|| f.human_claim(&issue, 1));
            let agent = scope.spawn(|| f.agent_claim(&issue, 1));
            [human.join().unwrap(), agent.join().unwrap()]
        });
        assert_ne!(human.is_ok(), agent.is_ok());
        let claim_again = |revision| {
            if human.is_ok() {
                f.human_claim(&issue, revision)
            } else {
                f.agent_claim(&issue, revision)
            }
        };
        claim_again(1).unwrap();
        let first = f.row(Table::Issues, &issue)["workQueue"].clone();
        assert_eq!(first["attempts"], 1);
        let mut expired = first;
        expired["expiresAt"] = json!(1);
        f.w.patch(Table::Issues, &issue, json!({"workQueue":expired}));
        f.reconcile(&issue, 2, false).unwrap();
        f.reconcile(&issue, 2, false).unwrap();
        claim_again(3).unwrap();
        refuses(f.reconcile(&issue, 2, true), "conflict");
        refuses(f.w.call(&f.key, BOT, "work_result", work_result(&issue, 2)), "conflict");
        assert_eq!(f.row(Table::Issues, &issue)["workQueue"]["revision"], 4);
    }

    #[test]
    fn starting_a_queue_attempt_requires_permission_on_the_assigned_device() {
        let f = Fixture::new("queue-owner-only");
        f.activate(true);
        let issue = f.issue(true);
        refuses(
            f.w.ui_as(&f.worker, "workQueue:claim", json!({"issueId":issue,"revision":1,"startAgent":true})),
            "forbidden",
        );
        assert_eq!(f.row(Table::Issues, &issue)["workQueue"]["state"], "queued");
        assert!(f.w.first(Table::Runs, &[("issueId", json!(issue))]).is_none());
    }

    #[test]
    fn a_lost_attempt_reply_creates_one_run_and_cancellation_retires_its_unredeemed_fence() {
        let f = Fixture::new("shared-queue-cancel");
        f.activate(true);
        let issue = f.issue(true);
        let claim = f.give_agent_work(&issue);
        assert_eq!(f.give_agent_work(&issue), claim);
        let run = claim["runId"].as_str().unwrap();
        assert_eq!(f.w.app.store.read(|r| r.count(Table::Runs, &[("issueId", json!(issue))])).unwrap(), 1);
        let nonce = "c1954d31-7ecb-4b75-b8a3-a8bc160dcbb6";
        let granted = f.run_claim(run, nonce);
        f.reconcile(&issue, 2, true).unwrap();
        f.reconcile(&issue, 2, true).unwrap();
        assert_eq!(f.row(Table::Runs, run)["status"], "cancelled");
        assert_eq!(f.row(Table::Issues, &issue)["workQueue"]["state"], "canceled");
        refuses(f.run_update(run, nonce, &granted["fence"], 6, json!({"operation":"redeem"})), "conflict");
    }

    #[test]
    fn the_bound_run_submits_once_and_the_reviewer_waits_for_its_stop() {
        let f = Fixture::new("shared-queue-submit");
        f.activate(true);
        let issue = f.issue(true);
        let claim = f.give_agent_work(&issue);
        let run = claim["runId"].as_str().unwrap();
        let nonce = "6a5ae64a-bce4-4575-ab9d-bdd51f060403";
        let granted = f.run_claim(run, nonce);
        let fence = &granted["fence"];
        let started = f.run_update(run, nonce, fence, 7, json!({"operation":"redeem"})).unwrap();
        refuses(f.reconcile(&issue, 2, true), "conflict");
        let evidence = work_result(&issue, 2);
        refuses(f.w.call(&f.key, BOT, "work_result", evidence.clone()), "conflict");
        let token = crate::functions::keys::sha256(started["token"].as_str().unwrap());
        f.w.ok(&token, BOT, "work_result", evidence.clone());
        f.w.ok(&token, BOT, "work_result", evidence);
        let review = || {
            f.w.ui_as(
                &f.w.app.identity,
                "workQueue:review",
                json!({
                    "issueId":issue, "revision":3, "accept":true, "note":"Independent review",
                }),
            )
        };
        refuses(review(), "conflict");
        f.run_update(run, nonce, fence, 8, json!({"status":"done","stopped":true})).unwrap();
        review().unwrap();
        assert_eq!(f.row(Table::Issues, &issue)["workQueue"]["state"], "accepted");
    }

    #[test]
    fn an_offline_shared_profile_refuses_both_claim_paths_and_keeps_ordinary_edits() {
        let f = Fixture::new("shared-queue-offline");
        let issue = f.issue(false);
        f.activate(false);
        refuses(f.human_claim(&issue, 1), "unavailable");
        refuses(f.agent_claim(&issue, 1), "unavailable");
        f.w.ui("issues:update", json!({"issueId":issue,"priority":2}));
        let row = f.row(Table::Issues, &issue);
        assert_eq!(row["workQueue"]["revision"], 1);
        assert_eq!(row["priority"], 2);
    }
}
