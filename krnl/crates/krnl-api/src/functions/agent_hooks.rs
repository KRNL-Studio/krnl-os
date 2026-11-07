//! The port of lib/agentHooks.ts, so far what the runner and the queue call: liveRunOf, onIssueOfAnother,
//! batchLeft and tellLeft. cover and onAgentAddressed come with the mention hooks (KOB-329).

use std::cell::{Cell, RefCell};

use krnl_core::access::Viewer;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Write};
use serde_json::Value;

use super::js::{js_number, truthy};
use super::notify::{notify, Notice};
use super::runs::{anyone, comes_before, id, order_of, text};
use super::str_of;
use crate::access::{access, Feature, Level, Place};
use crate::rpc::Ctx;

// TS: hub/shared/bulk.ts:2
const BULK_MAX: usize = 500;

// Remove a row once its run ends or disappears, so later walks only have live runs to read.
// TS: hub/convex/lib/agentHooks.ts:200
fn live_run_of(w: &Write, x: &Doc) -> AppResult<Option<Doc>> {
    let run = w.get(Table::Runs, str_of(x, "runId"))?;
    if run.as_ref().is_some_and(|run| matches!(str_of(run, "status"), "queued" | "running")) {
        return Ok(run);
    }
    w.delete(Table::RunIssues, id(x))?;
    Ok(None)
}

// TS: hub/convex/lib/agentHooks.ts:219
pub(crate) fn on_issue_of_another(w: &Write, run: &Doc) -> AppResult<bool> {
    let mut mine: Vec<String> = text(run, "issueId").map(str::to_owned).into_iter().collect();
    let viewer = anyone();
    let all = |_: &Viewer, _: &Doc| true;
    let range = Index::get(Table::RunIssues, "by_runId")?.eq("runId", id(run));
    for x in w.walk(&range, Order::Asc, None)?.visible_take(&viewer, &all, BULK_MAX) {
        mine.push(str_of(x.get(), "issueId").to_owned());
    }
    // Every check orders by order, then id, so two runs never wait for each other.
    let ahead = |r: Option<&Doc>| {
        r.is_some_and(|r| {
            id(r) != id(run)
                && (str_of(r, "status") == "running" || (str_of(r, "status") == "queued" && comes_before(r, run)))
        })
    };
    let order = order_of(run);
    for issue_id in mine {
        let runs = |status: &str| {
            Ok::<_, AppError>(
                Index::get(Table::Runs, "by_issueId_and_agentId_and_status_and_order")?
                    .eq("issueId", issue_id.as_str())
                    .eq("agentId", str_of(run, "agentId"))
                    .eq("status", status),
            )
        };
        if !w.walk(&runs("running")?, Order::Asc, None)?.visible_take(&viewer, &all, 1).is_empty() {
            return Ok(true);
        }
        // Later runs wait for this one, so only runs and rows up to its order are read. Ended-run rows
        // are removed as they are passed; reaching the budget waits and lets the next check go further.
        let read = Cell::new(0);
        let queued = runs("queued")?.lte("order", js_number(order));
        let holds = |_: &Viewer, r: &Doc| {
            if ahead(Some(r)) {
                return true;
            }
            read.set(read.get() + 1);
            read.get() >= 500
        };
        if !w.walk(&queued, Order::Asc, None)?.visible_take(&viewer, &holds, 1).is_empty() {
            return Ok(true);
        }
        read.set(0);
        let range = Index::get(Table::RunIssues, "by_issueId_and_agentId_and_runOrder")?
            .eq("issueId", issue_id)
            .eq("agentId", str_of(run, "agentId"))
            .lte("runOrder", js_number(order));
        let failed = RefCell::new(None);
        let holds = |_: &Viewer, x: &Doc| match live_run_of(w, x) {
            Ok(r) => {
                if ahead(r.as_ref()) {
                    return true;
                }
                read.set(read.get() + 1);
                read.get() >= 500
            }
            Err(e) => {
                *failed.borrow_mut() = Some(e);
                true
            }
        };
        let held = !w.walk(&range, Order::Asc, None)?.visible_take(&viewer, &holds, 1).is_empty();
        if let Some(e) = failed.into_inner() {
            return Err(e);
        }
        if held {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The issues a run about several was given besides its first that are left with no run: still its
/// agent's, on no other run of it, and seen by its requester. Called once the run has ended.
/// TS: hub/convex/lib/agentHooks.ts:249
fn batch_left(ctx: &Ctx, w: &Write, run: &Doc, by: &Doc) -> AppResult<Vec<Doc>> {
    let theirs = access(ctx, w, by);
    // Every row is read: a run is given at most BULK_MAX issues (cover).
    let range = Index::get(Table::RunIssues, "by_runId")?.eq("runId", id(run));
    let rows: Vec<Doc> = w
        .walk(&range, Order::Asc, None)?
        .visible_take(&anyone(), &|_: &Viewer, _: &Doc| true, usize::MAX)
        .into_iter()
        .map(|x| x.into_inner())
        .collect();
    let mut out = Vec::new();
    for x in rows {
        let Some(issue) = w.get(Table::Issues, str_of(&x, "issueId"))? else { continue };
        let assignee = issue.get("assigneeId").and_then(Value::as_str);
        if assignee != Some(str_of(run, "agentId")) || text(run, "issueId") == Some(id(&issue)) {
            continue;
        }
        if !theirs.can(&Place::of(&issue), Feature::Issues, Level::View)?
            || on_any_run(w, str_of(run, "agentId"), id(&issue))?
        {
            continue;
        }
        out.push(issue);
    }
    Ok(out)
}

/// Whether a run of this agent waits or goes on this issue, as its first or another of a batch. One
/// past the read budget counts as none: the issue is named as left, since a run given it again only
/// waits behind one there, and an issue left unsaid is lost. TS: hub/convex/lib/agentHooks.ts:265
fn on_any_run(w: &Write, agent_id: &str, issue_id: &str) -> AppResult<bool> {
    let all = |_: &Viewer, _: &Doc| true;
    for status in ["queued", "running"] {
        let runs = Index::get(Table::Runs, "by_issueId_and_agentId_and_status_and_order")?
            .eq("issueId", issue_id)
            .eq("agentId", agent_id)
            .eq("status", status);
        if !w.walk(&runs, Order::Asc, None)?.visible_take(&anyone(), &all, 1).is_empty() {
            return Ok(true);
        }
    }
    // takeVisible(rows, 1, liveRunOf, 500): at most 500 rows are read, and the first live one ends it.
    let range = Index::get(Table::RunIssues, "by_issueId_and_agentId_and_runOrder")?
        .eq("issueId", issue_id)
        .eq("agentId", agent_id);
    let (read, found, failed) = (Cell::new(0), Cell::new(false), RefCell::new(None));
    let stop = |_: &Viewer, x: &Doc| {
        if read.get() >= 500 {
            return true;
        }
        read.set(read.get() + 1);
        match live_run_of(w, x) {
            Ok(Some(_)) => {
                found.set(true);
                true
            }
            Ok(None) => false,
            Err(e) => {
                *failed.borrow_mut() = Some(e);
                true
            }
        }
    };
    w.walk(&range, Order::Asc, None)?.visible_take(&anyone(), &stop, 1);
    if let Some(e) = failed.into_inner() {
        return Err(e);
    }
    Ok(found.get())
}

/// Tells whoever gave a batch run that ended before it started which of its other issues are left
/// with no run, apart from the run, which follows its first issue and may be out of their sight.
/// Starting runs here would start more than they agreed to, as them. Nothing for a run about one
/// issue. TS: hub/convex/lib/agentHooks.ts:286
pub(crate) fn tell_left(ctx: &Ctx, w: &Write, run: &Doc) -> AppResult<()> {
    let by = w.get(Table::Members, str_of(run, "requestedBy"))?;
    let agent = w.get(Table::Members, str_of(run, "agentId"))?;
    let (Some(by), Some(agent)) = (by.filter(|b| !truthy(b.get("removed"))), agent) else { return Ok(()) };
    let left = batch_left(ctx, w, run, &by)?;
    if left.is_empty() {
        return Ok(());
    }
    // The notice names five, and goes out of sight with any of them, as a notice about an issue does.
    let named = &left[..left.len().min(5)];
    let mut keys = Vec::with_capacity(named.len());
    for i in named {
        // TS reads `(await ctx.db.get('projects', i.projectId))!.key`: an issue's project is always there.
        let project = w
            .get(Table::Projects, str_of(i, "projectId"))?
            .ok_or_else(|| AppError::Internal(anyhow::anyhow!("TypeError: Cannot read properties of null")))?;
        let number = i.get("number").and_then(Value::as_f64).map(super::js::js_number_text).unwrap_or_default();
        keys.push(format!("{}-{number}", str_of(&project, "key")));
    }
    let one = left.len() == 1;
    let it = if one { "it" } else { "them" };
    let more = if left.len() > keys.len() { format!(" and {} more", left.len() - keys.len()) } else { String::new() };
    let title = if one { keys[0].clone() } else { format!("{} issues", left.len()) };
    // One opens its issue; several, their project's issues.
    let (issue_id, issue_ids) = if one {
        (Some(id(&named[0]).to_owned()), None)
    } else {
        (None, Some(named.iter().map(|i| id(i).to_owned()).collect()))
    };
    let notice = Notice {
        workspace_id: str_of(run, "workspaceId").to_owned(),
        kind: "run",
        actor_id: Some(id(&agent).to_owned()),
        title: format!("{} has no run for {title}", str_of(&agent, "name")),
        // The way to start one first: a long list is what a preview cuts.
        preview: Some(format!("To start one, unassign {it} and assign {it} again: {}{more}", keys.join(", "))),
        issue_id,
        issue_ids,
        ..Notice::default()
    };
    notify(w, &anyone(), str_of(run, "requestedBy"), notice)
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::functions::agent_api::tests::World;
    use crate::functions::{fields, now_ms};

    struct Fixture {
        w: World,
        ws: String,
        owner: String,
        agent: String,
        other_agent: String,
        a: String,
        b: String,
    }

    impl Fixture {
        fn new(name: &str) -> Self {
            let w = World::new(name);
            let s = w.studio("KRNL");
            let project = w.project(&s, "Vale");
            let agent = w.put(
                Table::Members,
                json!({
                    "workspaceId": s.ws, "kind": "agent", "name": "lead@mac", "role": "member",
                    "agent": { "runtime": "local" },
                }),
            );
            let other_agent = w.put(
                Table::Members,
                json!({
                    "workspaceId": s.ws, "kind": "agent", "name": "scout@mac", "role": "member",
                    "agent": { "runtime": "local" },
                }),
            );
            let a = w.issue(&s, json!({ "projectId": project, "title": "A" }))["id"].as_str().unwrap().to_owned();
            let b = w.issue(&s, json!({ "projectId": project, "title": "B" }))["id"].as_str().unwrap().to_owned();
            Self { w, ws: s.ws, owner: s.owner, agent, other_agent, a, b }
        }

        fn run(&self, issue: &str, agent: &str, order: Option<f64>, status: &str) -> String {
            let mut row = fields(json!({
                "workspaceId": self.ws, "agentId": agent, "requestedBy": self.owner, "issueId": issue,
                "prompt": "Work on the issue", "status": status, "expiresAt": js_number(now_ms() + 3_600_000.0),
            }));
            if let Some(order) = order {
                row.insert("order".into(), js_number(order));
            }
            self.w.put(Table::Runs, Value::Object(row))
        }

        fn row(&self, run: &str) -> Doc {
            self.w.app.store.read(|r| r.get(Table::Runs, run)).unwrap().unwrap()
        }

        fn link(&self, run: &str, issue: &str, run_order: f64, count: usize) {
            let row = self.row(run);
            self.w
                .app
                .store
                .write(|w| {
                    for _ in 0..count {
                        w.insert(
                            Table::RunIssues,
                            fields(json!({
                                "workspaceId": self.ws, "runId": run, "agentId": row["agentId"],
                                "issueId": issue, "runOrder": js_number(run_order),
                            })),
                        )?;
                    }
                    Ok(())
                })
                .unwrap();
        }

        fn links(&self, run: &str) -> u64 {
            self.w.app.store.read(|r| r.count(Table::RunIssues, &[("runId", json!(run))])).unwrap()
        }

        fn waits(&self, run: &str) -> bool {
            self.w
                .app
                .store
                .write(|w| {
                    let run = w.get(Table::Runs, run)?.unwrap();
                    Ok(on_issue_of_another(w, &run)?)
                })
                .unwrap()
        }
    }

    // TS: hub/convex/issueBulk.test.ts:607, adapted.
    #[test]
    fn a_run_waits_for_its_agent_on_its_issue_but_not_another_agent_or_itself() {
        let f = Fixture::new("hooks-running");
        let run = f.run(&f.a, &f.agent, Some(10.0), "queued");
        f.link(&run, &f.a, 10.0, 1);
        assert!(!f.waits(&run));
        f.run(&f.a, &f.other_agent, Some(0.0), "running");
        f.run(&f.b, &f.agent, Some(0.0), "running");
        assert!(!f.waits(&run));
        let running = f.run(&f.a, &f.agent, Some(20.0), "running");
        assert!(f.waits(&run));
        f.w.patch(Table::Runs, &running, json!({ "status": "done", "endedAt": js_number(now_ms()) }));
        assert!(!f.waits(&run));
        assert_eq!(f.links(&run), 1);
    }

    // TS: hub/convex/issueBulk.test.ts:607, adapted.
    #[test]
    fn queued_runs_wait_by_order_then_id() {
        let f = Fixture::new("hooks-queued");
        let first = f.run(&f.a, &f.agent, Some(10.0), "queued");
        let second = f.run(&f.a, &f.agent, Some(20.0), "queued");
        assert!(!f.waits(&first));
        assert!(f.waits(&second));
        f.w.patch(Table::Runs, &second, json!({ "order": 10 }));
        let (before, after) = if first < second { (&first, &second) } else { (&second, &first) };
        assert!(!f.waits(before));
        assert!(f.waits(after));
    }

    // TS: hub/convex/issueBulk.test.ts:607, adapted.
    #[test]
    fn ended_run_issue_rows_are_cleared_across_checks_with_a_read_budget() {
        let f = Fixture::new("hooks-ended-budget");
        let ended = f.run(&f.a, &f.agent, Some(0.0), "cancelled");
        f.link(&ended, &f.b, 0.0, 501);
        let batch = f.run(&f.a, &f.agent, Some(10.0), "queued");
        f.link(&batch, &f.b, 10.0, 1);
        let later = f.run(&f.b, &f.agent, Some(20.0), "queued");
        assert!(f.waits(&later));
        assert_eq!(f.links(&ended), 1);
        assert!(f.waits(&later));
        assert_eq!(f.links(&ended), 0);
        assert_eq!(f.links(&batch), 1);
        f.w.patch(Table::Runs, &batch, json!({ "status": "cancelled", "endedAt": js_number(now_ms()) }));
        assert!(!f.waits(&later));
        assert_eq!(f.links(&batch), 0);
    }

    // TS: hub/convex/issueBulk.test.ts:678, adapted.
    #[test]
    fn newer_runs_and_their_501_later_run_issue_rows_never_hold_a_run_back() {
        let f = Fixture::new("hooks-later-budget");
        let batch = f.run(&f.a, &f.agent, Some(10.0), "queued");
        f.link(&batch, &f.b, 10.0, 1);
        let newer = f.run(&f.b, &f.agent, Some(20.0), "queued");
        f.link(&newer, &f.b, 20.0, 501);
        assert!(!f.waits(&batch));
        assert_eq!(f.links(&newer), 501);
    }

    // TS: hub/convex/issueBulk.test.ts:732, adapted.
    #[test]
    fn runs_wait_by_kept_order_even_when_creation_times_disagree() {
        let f = Fixture::new("hooks-clocks");
        let ahead = now_ms() + 60_000.0;
        let batch = f.run(&f.a, &f.agent, Some(ahead), "queued");
        f.link(&batch, &f.b, ahead, 1);
        let direct = f.run(&f.b, &f.agent, Some(now_ms()), "queued");
        assert!(f.row(&batch)["_creationTime"].as_f64().unwrap() < f.row(&direct)["_creationTime"].as_f64().unwrap());
        assert!(f.waits(&batch));
        assert!(!f.waits(&direct));
        f.w.patch(Table::Runs, &direct, json!({ "status": "done", "endedAt": js_number(now_ms()) }));
        assert!(!f.waits(&batch));
        let after = f.run(&f.b, &f.agent, Some(ahead + 1.0), "queued");
        assert!(!f.waits(&batch));
        assert!(f.waits(&after));
    }

    // TS: hub/convex/issueBulk.test.ts:732, adapted for runs from before order was kept.
    #[test]
    fn a_run_without_order_uses_its_creation_time() {
        let f = Fixture::new("hooks-no-order");
        let first = f.run(&f.a, &f.agent, None, "queued");
        let second = f.run(&f.a, &f.agent, None, "queued");
        assert!(!f.row(&first).contains_key("order"));
        assert!(!f.row(&second).contains_key("order"));
        assert!(!f.waits(&first));
        assert!(f.waits(&second));
        f.w.patch(Table::Runs, &first, json!({ "status": "done" }));
        assert!(!f.waits(&second));
        let created = f.row(&second)["_creationTime"].as_f64().unwrap();
        let before = f.run(&f.a, &f.agent, Some(created - 1.0), "queued");
        assert!(f.waits(&second));
        f.w.patch(Table::Runs, &before, json!({ "status": "done" }));
        f.run(&f.a, &f.agent, Some(created + 1.0), "queued");
        assert!(!f.waits(&second));
    }

    // TS: hub/convex/issueBulk.test.ts:607, adapted.
    #[test]
    fn a_run_checks_the_other_issues_in_its_own_run_issue_rows() {
        let f = Fixture::new("hooks-own-issues");
        let batch = f.run(&f.a, &f.agent, Some(10.0), "queued");
        let running = f.run(&f.b, &f.agent, Some(20.0), "running");
        assert!(!f.waits(&batch));
        f.link(&batch, &f.b, 10.0, 1);
        assert!(f.waits(&batch));
        f.w.patch(Table::Runs, &running, json!({ "status": "done" }));
        assert!(!f.waits(&batch));
        assert_eq!(f.links(&batch), 1);
    }

    // TS: hub/convex/issueBulk.test.ts:607, adapted to all ended statuses and a missing run.
    #[test]
    fn run_issue_rows_of_ended_or_missing_runs_are_removed() {
        let f = Fixture::new("hooks-stale-rows");
        let run = f.run(&f.b, &f.agent, Some(10.0), "queued");
        let mut ended = Vec::new();
        for status in ["done", "failed", "cancelled"] {
            let id = f.run(&f.a, &f.agent, Some(0.0), status);
            f.link(&id, &f.b, 0.0, 1);
            ended.push(id);
        }
        let missing = krnl_core::new_id(Table::Runs);
        f.w.put(
            Table::RunIssues,
            json!({
                "workspaceId": f.ws, "runId": missing, "agentId": f.agent, "issueId": f.b, "runOrder": 0,
            }),
        );
        assert!(!f.waits(&run));
        for id in ended {
            assert_eq!(f.links(&id), 0);
        }
        assert_eq!(f.links(&missing), 0);
    }
}
