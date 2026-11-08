//! The port of issueBulk.ts: changing many issues at once (KOB-52), and Undo for it. Each issue is changed as it
//! would be alone, through the same `update_issue`, with its own checks and its own lines on its activity; one that
//! cannot be changed is skipped and said why, and never fails the rest. Who hears of the change is told once, at the
//! end (`tell_all`). A change past BULK_MAX (the background job) is not ported yet; moving issues to another project
//! is issue_bulk_move.rs.

use std::collections::HashSet;

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, nullable, optional, required};
use super::issues::{runs_to_start, status_arg, tell_all, update_issue_told, Told, UpdateIssueArgs};
use super::js::{js_number, js_trim, truthy};
use super::{str_of, Functions, Run};
use crate::access::{access, require_member, Feature, Level, Place};
use crate::rpc::Ctx;

pub const FUNCTIONS: Functions =
    &[("issueBulk:update", Run::Mutation(update)), ("issueBulk:undo", Run::Mutation(undo))];

/// The most issues one bulk change takes in a call (KOB-52).
// TS: hub/shared/bulk.ts:2
pub(crate) const BULK_MAX: usize = 500;

/// One issue left as it was, and why.
pub(crate) struct Skip {
    pub(crate) issue_id: String,
    pub(crate) reason: String,
}

impl Skip {
    pub(crate) fn to_json(&self) -> Value {
        json!({ "issueId": self.issue_id, "reason": self.reason })
    }
}

/// What an issue's bulk change can set, as it was or as it is now.
// TS: hub/convex/issueBulk.ts:35 (fields)
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Fields {
    pub(crate) status: String,
    pub(crate) priority: f64,
    #[serde(deserialize_with = "required")]
    pub(crate) assignee_id: Option<String>,
    #[serde(deserialize_with = "required")]
    pub(crate) due_date: Option<String>,
    pub(crate) labels: Vec<String>,
}

/// The fields one bulk change sets, in the order today's backend lists them.
#[derive(Clone, Copy)]
enum Field {
    Status,
    Priority,
    AssigneeId,
    DueDate,
    Labels,
}

// TS: hub/convex/issueBulk.ts:43 (FIELDS)
const FIELDS: [Field; 5] = [Field::Status, Field::Priority, Field::AssigneeId, Field::DueDate, Field::Labels];

impl Fields {
    // TS: hub/convex/issueBulk.ts:44 (fieldsOf)
    fn of(i: &Doc) -> Fields {
        let text = |f: &str| i.get(f).and_then(Value::as_str).map(str::to_owned);
        let labels = i.get("labels").and_then(Value::as_array);
        Fields {
            status: str_of(i, "status").to_owned(),
            priority: i.get("priority").and_then(Value::as_f64).unwrap_or(0.0),
            assignee_id: text("assigneeId"),
            due_date: text("dueDate"),
            labels: labels.into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect(),
        }
    }

    /// Whether one field is the same in both. Labels are the same in the same order.
    // TS: hub/convex/issueBulk.ts:51 (same)
    fn same(&self, other: &Fields, f: Field) -> bool {
        match f {
            Field::Status => self.status == other.status,
            Field::Priority => self.priority == other.priority,
            Field::AssigneeId => self.assignee_id == other.assignee_id,
            Field::DueDate => self.due_date == other.due_date,
            Field::Labels => self.labels == other.labels,
        }
    }

    /// The validators' checks on a field set a caller sent: a status of an issue and a member's id.
    fn check(&self) -> AppResult<()> {
        status_arg(&self.status)?;
        if let Some(id) = &self.assignee_id {
            id_arg(id, Table::Members, "assigneeId")?;
        }
        Ok(())
    }

    fn to_json(&self) -> Value {
        json!({
            "status": self.status,
            "priority": js_number(self.priority),
            "assigneeId": self.assignee_id,
            "dueDate": self.due_date,
            "labels": self.labels,
        })
    }
}

/// One issue's part of a bulk change, for Undo: its fields before and after, and its revision after.
// TS: hub/convex/issueBulk.ts:54 (undoItem)
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UndoItem {
    pub(crate) issue_id: String,
    pub(crate) before: Fields,
    pub(crate) after: Fields,
    pub(crate) seen: f64,
}

impl UndoItem {
    pub(crate) fn to_json(&self) -> Value {
        json!({
            "issueId": self.issue_id,
            "before": self.before.to_json(),
            "after": self.after.to_json(),
            "seen": js_number(self.seen),
        })
    }

    /// The validators' checks on an item a caller sent back.
    fn check(&self) -> AppResult<()> {
        id_arg(&self.issue_id, Table::Issues, "issueId")?;
        self.before.check()?;
        self.after.check()
    }
}

/// Why one issue of many was left as it was: what changing it alone would have said, though never more than that
/// the person cannot edit it. Anything but a refusal is a fault, and fails the whole call.
// TS: hub/convex/issueBulk.ts:59 (reason)
pub(crate) fn reason(e: AppError) -> AppResult<String> {
    match e {
        AppError::App { code, message } | AppError::AppWithData { code, message, .. } => {
            Ok(if code == "not_found" || code == "forbidden" { "you can’t edit it".into() } else { message })
        }
        e => Err(e),
    }
}

/// Each id once, in the order first given, at most BULK_MAX.
// TS: hub/convex/issueBulk.ts:66 (idsOf)
pub(crate) fn ids_of(ids: &[String]) -> AppResult<Vec<String>> {
    let mut seen = HashSet::new();
    let unique: Vec<String> = ids.iter().filter(|id| seen.insert(id.as_str())).cloned().collect();
    if unique.len() > BULK_MAX {
        return Err(AppError::app(
            "bad_request",
            format!("Change at most {BULK_MAX} issues at once, not {}", unique.len()),
        ));
    }
    Ok(unique)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateArgs {
    workspace_id: String,
    issue_ids: Vec<String>,
    #[serde(default, deserialize_with = "optional")]
    status: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    priority: Option<f64>,
    #[serde(default, deserialize_with = "nullable")]
    assignee_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable")]
    due_date: Option<Option<String>>,
    #[serde(default, deserialize_with = "optional")]
    add_labels: Option<Vec<String>>,
    #[serde(default, deserialize_with = "optional")]
    remove_labels: Option<Vec<String>>,
    /// The most runs the person agreed to start (RunConfirm). Issues filed elsewhere since would start more.
    #[serde(default, deserialize_with = "optional")]
    runs: Option<f64>,
}

/// Sets the same things on many issues. Labels can be added or taken off, leaving the others an issue has. Returns
/// each changed issue as it was and as it is now, for Undo.
// TS: hub/convex/issueBulk.ts:74 (update)
fn update(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: UpdateArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    for id in &a.issue_ids {
        id_arg(id, Table::Issues, "issueIds")?;
    }
    if let Some(Some(id)) = &a.assignee_id {
        id_arg(id, Table::Members, "assigneeId")?;
    }
    if let Some(s) = &a.status {
        status_arg(s)?;
    }
    let me = require_member(ctx, w, &a.workspace_id)?;
    let change = BulkUpdate {
        issue_ids: a.issue_ids,
        status: a.status,
        priority: a.priority,
        assignee_id: a.assignee_id,
        due_date: a.due_date,
        add_labels: a.add_labels,
        remove_labels: a.remove_labels,
        runs: a.runs,
        session_id: None,
    };
    let done = update_many_for(ctx, w, &me, change)?;
    Ok(json!({
        "updated": done.updated,
        "skipped": done.skipped.iter().map(Skip::to_json).collect::<Vec<_>>(),
        "undo": done.undo.iter().map(UndoItem::to_json).collect::<Vec<_>>(),
    }))
}

/// A bulk change (TS `BulkUpdate`): the issues, what to set on each, and the session making it when an agent does.
#[derive(Default)]
pub(crate) struct BulkUpdate {
    pub(crate) issue_ids: Vec<String>,
    pub(crate) status: Option<String>,
    pub(crate) priority: Option<f64>,
    pub(crate) assignee_id: Option<Option<String>>,
    pub(crate) due_date: Option<Option<String>>,
    pub(crate) add_labels: Option<Vec<String>>,
    pub(crate) remove_labels: Option<Vec<String>>,
    pub(crate) runs: Option<f64>,
    pub(crate) session_id: Option<String>,
}

/// What a bulk change did: how many issues it changed, those it skipped, and each changed one for Undo.
pub(crate) struct Updated {
    pub(crate) updated: usize,
    pub(crate) skipped: Vec<Skip>,
    pub(crate) undo: Vec<UndoItem>,
}

/// The bulk bar's changes, for the browser and for agents over the API (KOB-148), each issue as `me` would change it
/// alone.
// TS: hub/convex/issueBulk.ts:104 (updateManyFor)
pub(crate) fn update_many_for(ctx: &Ctx, w: &Write, me: &Doc, change: BulkUpdate) -> AppResult<Updated> {
    let mut told = Told::default();
    let ids = ids_of(&change.issue_ids)?;
    let mut done = change_issues(ctx, w, me, &change, &ids, &mut told)?;
    if change.runs.is_some_and(|runs| runs_to_start(me, &told) as f64 > runs) {
        return Err(AppError::app(
            "conflict",
            "Some of these issues are in other folders now, so this would start more runs. Look again.",
        ));
    }
    tell_all(ctx, w, me, &told, true)?;
    // Read once everything this change does is done: an assignment's run can write on an issue's activity too.
    note_seen(w, &mut done.undo)?;
    Ok(done)
}

/// Each issue as `me` would change it alone, saying who to tell in `told`.
// TS: hub/convex/issueBulk.ts:116 (changeIssues)
fn change_issues(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    change: &BulkUpdate,
    ids: &[String],
    told: &mut Told,
) -> AppResult<Updated> {
    nothing_to_change(change)?;
    let add = change.add_labels.as_deref().unwrap_or_default();
    let off: HashSet<String> = change.remove_labels.iter().flatten().map(|l| js_trim(l).to_lowercase()).collect();
    let mut skipped = Vec::new();
    let mut undo = Vec::new();
    // Parents go last, so closing a parent together with its sub-issues is not refused for them (KOB-127).
    let mut parents = Vec::new();
    for id in ids {
        if w.get(Table::Issues, id)?.is_some_and(|i| truthy(i.get("children"))) {
            parents.push(id);
        }
    }
    let ordered = ids.iter().filter(|id| !parents.contains(id)).chain(parents.iter().copied());
    for issue_id in ordered {
        let was = w.get(Table::Issues, issue_id)?;
        let mut a = UpdateIssueArgs {
            issue_id: issue_id.clone(),
            status: change.status.clone(),
            priority: change.priority,
            assignee_id: change.assignee_id.clone(),
            due_date: change.due_date.clone(),
            session_id: change.session_id.clone(),
            ..UpdateIssueArgs::default()
        };
        if let Some(was) = &was {
            if !add.is_empty() || !off.is_empty() {
                let now = Fields::of(was).labels;
                let all = now.into_iter().chain(add.iter().cloned());
                a.labels = Some(all.filter(|l| !off.contains(&js_trim(l).to_lowercase())).collect());
            }
        }
        if let Err(e) = update_issue_told(ctx, w, me, &a, false, None, Some(&mut *told)) {
            skipped.push(Skip { issue_id: issue_id.clone(), reason: reason(e)? });
            continue;
        }
        let before = Fields::of(&was.expect("an issue it changed was there"));
        let after = Fields::of(&w.get(Table::Issues, issue_id)?.expect("the changed issue exists"));
        if FIELDS.iter().any(|f| !before.same(&after, *f)) {
            undo.push(UndoItem { issue_id: issue_id.clone(), before, after, seen: 0.0 });
        }
    }
    Ok(Updated { updated: undo.len(), skipped, undo })
}

// TS: hub/convex/issueBulk.ts:149 (nothingToChange)
fn nothing_to_change(change: &BulkUpdate) -> AppResult<()> {
    let set = change.status.is_none()
        && change.priority.is_none()
        && change.assignee_id.is_none()
        && change.due_date.is_none()
        && change.session_id.is_none();
    let labels = |l: &Option<Vec<String>>| l.as_ref().is_some_and(|l| !l.is_empty());
    if set && !labels(&change.add_labels) && !labels(&change.remove_labels) {
        return Err(AppError::app("bad_request", "Choose what to change"));
    }
    Ok(())
}

/// Each changed issue's revision once the change is done, so Undo can tell an issue anything has happened on since.
// TS: hub/convex/issueBulk.ts:154 (noteSeen)
pub(crate) fn note_seen(w: &Write, undo: &mut [UndoItem]) -> AppResult<()> {
    for item in undo {
        let issue = w.get(Table::Issues, &item.issue_id)?;
        item.seen = issue.and_then(|i| i.get("revision").and_then(Value::as_f64)).unwrap_or(0.0);
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UndoArgs {
    workspace_id: String,
    items: Vec<UndoItem>,
}

/// Puts back what a bulk change set, issue by issue, through the same `update_issue`, so it can do no more than
/// changing the issue would. An issue anything has happened on since is kept as it is, and counted.
// TS: hub/convex/issueBulk.ts:160 (undo)
fn undo(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: UndoArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    for item in &a.items {
        item.check()?;
    }
    let me = require_member(ctx, w, &a.workspace_id)?;
    let done = undo_many_for(ctx, w, &me, &a.items)?;
    Ok(json!({
        "restored": done.restored,
        "kept": done.kept,
        "skipped": done.skipped.iter().map(Skip::to_json).collect::<Vec<_>>(),
    }))
}

/// What an Undo did: how many issues it put back, how many changes it kept because the issue changed since, and the
/// issues it could not change.
pub(crate) struct Restored {
    pub(crate) restored: usize,
    pub(crate) kept: usize,
    pub(crate) skipped: Vec<Skip>,
}

// TS: hub/convex/issueBulk.ts:169 (undoManyFor)
pub(crate) fn undo_many_for(ctx: &Ctx, w: &Write, me: &Doc, items: &[UndoItem]) -> AppResult<Restored> {
    if items.len() > BULK_MAX {
        return Err(AppError::app(
            "bad_request",
            format!("Undo at most {BULK_MAX} issues at once, not {}", items.len()),
        ));
    }
    let mut told = Told::default();
    let result = restore_issues(ctx, w, me, items, &mut told)?;
    // Undo starts no run: nobody was asked about one (an agent given its issues back hears in its inbox).
    tell_all(ctx, w, me, &told, false)?;
    Ok(result)
}

// TS: hub/convex/issueBulk.ts:178 (restoreIssues)
fn restore_issues(ctx: &Ctx, w: &Write, me: &Doc, items: &[UndoItem], told: &mut Told) -> AppResult<Restored> {
    let mut skipped = Vec::new();
    let mut restored = 0;
    let mut kept = 0;
    let ac = access(ctx, w, me);
    for item in items {
        let issue = w.get(Table::Issues, &item.issue_id)?;
        // Nothing about an issue is read before the person is known to be able to change it, and a missing issue is
        // refused in the same words, so Undo says nothing about one they cannot see.
        let editable = match &issue {
            Some(i) if str_of(i, "workspaceId") == str_of(me, "workspaceId") => {
                ac.can(&Place::of(i), Feature::Issues, Level::Edit)?
            }
            _ => false,
        };
        let Some(issue) = issue.filter(|_| editable) else {
            skipped.push(Skip { issue_id: item.issue_id.clone(), reason: "you can’t edit it".into() });
            continue;
        };
        let changed: Vec<Field> = FIELDS.into_iter().filter(|f| !item.before.same(&item.after, *f)).collect();
        // A field changed away and back again looks untouched, so any later activity on the issue keeps all of it.
        let revision = issue.get("revision").and_then(Value::as_f64).unwrap_or(0.0);
        let now = Fields::of(&issue);
        if revision != item.seen || changed.iter().any(|f| !now.same(&item.after, *f)) {
            kept += changed.len();
            continue;
        }
        if changed.is_empty() {
            continue;
        }
        let before = &item.before;
        let mut back = UpdateIssueArgs { issue_id: item.issue_id.clone(), ..UpdateIssueArgs::default() };
        for f in &changed {
            match f {
                Field::Status => back.status = Some(before.status.clone()),
                Field::Priority => back.priority = Some(before.priority),
                Field::AssigneeId => back.assignee_id = Some(before.assignee_id.clone()),
                Field::DueDate => back.due_date = Some(before.due_date.clone()),
                Field::Labels => back.labels = Some(before.labels.clone()),
            }
        }
        match update_issue_told(ctx, w, me, &back, false, None, Some(&mut *told)) {
            Ok(()) => restored += 1,
            Err(e) => skipped.push(Skip { issue_id: item.issue_id.clone(), reason: reason(e)? }),
        }
    }
    Ok(Restored { restored, kept, skipped })
}
