//! The port of issueBulk.ts: changing many issues at once (KOB-52), and Undo for it. Each issue is changed as it
//! would be alone, through the same `update_issue`, with its own checks and its own lines on its activity; one that
//! cannot be changed is skipped and said why, and never fails the rest. Who hears of the change is told once, at the
//! end (`tell_all`), including background jobs past BULK_MAX (KOB-153). Moving issues to another project is
//! issue_bulk_move.rs.

use std::collections::HashSet;

use krnl_core::access::{check, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{json, Value};

use super::args::{args, id_arg, nullable, optional, required};
use super::issues::{
    runs_to_start, status_arg, tell_all, update_issue_told_checked, Finished, Given, Told, UpdateIssueArgs,
};
use super::js::{js_number, js_trim, truthy};
use super::prosemirror::{take_rows, unique_row};
use super::{fields, now_ms, str_of, Functions, Job, Jobs, Run};
use crate::access::{access, member_of, require_member, viewer_for, Feature, Level, Place};
use crate::rpc::{Ctx, Reply};
use crate::scheduler::run_after;
use crate::App;

pub const FUNCTIONS: Functions = &[
    ("issueBulk:update", Run::Mutation(update)),
    ("issueBulk:undo", Run::Mutation(undo)),
    ("issueBulk:start", Run::Mutation(start)),
    ("issueBulk:undoJob", Run::Mutation(undo_job)),
    ("issueBulk:job", Run::Query(job)),
];

pub const JOBS: Jobs = &[("issueBulk:work", Job::Mutation(work)), ("issueBulk:forget", Job::Mutation(forget))];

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
#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Fields {
    pub(crate) status: String,
    #[serde(serialize_with = "serialise_number")]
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
#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UndoItem {
    pub(crate) issue_id: String,
    pub(crate) before: Fields,
    pub(crate) after: Fields,
    #[serde(serialize_with = "serialise_number")]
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
    let mut done = change_issues(ctx, w, me, &change, &ids, &mut told, false)?;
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
    scheduled: bool,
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
        let check = |issue: &Doc, patch: &Doc| {
            if patch.contains_key("labels") {
                // Retained labels are borrowed even when normalisation changes their bytes.
                // Fresh job strings keep hosted cleanup; removals cannot select an old alias.
                for label in Fields::of(issue).labels.into_iter().filter(|l| l.contains('\0')) {
                    let normalized = js_trim(&label).to_lowercase();
                    let changed_carry = !off.contains(&normalized) && normalized != label;
                    let clean = label.replace('\0', "");
                    let removed_alias =
                        scheduled && (off.contains(&normalized) || off.contains(&js_trim(&clean).to_lowercase()));
                    if changed_carry || removed_alias {
                        krnl_store::validate_borrowed_json(&json!(label))?;
                    }
                }
            }
            Ok(())
        };
        if let Err(e) = update_issue_told_checked(ctx, w, me, &a, told, check) {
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
        let borrowed = before.to_json();
        let check = |_: &Doc, patch: &Doc| {
            // Only before fields actually written are consumed. Unchanged labels and
            // fields normalised to a no-op must not reject an otherwise safe Undo.
            for (field, value) in borrowed.as_object().expect("the before fields are an object") {
                if patch.contains_key(field) {
                    krnl_store::validate_borrowed_json(value)?;
                }
            }
            Ok(())
        };
        match update_issue_told_checked(ctx, w, me, &back, told, check) {
            Ok(()) => restored += 1,
            Err(e) => skipped.push(Skip { issue_id: item.issue_id.clone(), reason: reason(e)? }),
        }
    }
    Ok(Restored { restored, kept, skipped })
}

// TS: hub/shared/bulk.ts:5
const BULK_JOB_MAX: usize = 5000;

// TS: hub/convex/issueBulk.ts:212
const JOB_KEPT_MS: f64 = 24.0 * 60.0 * 60_000.0;

// TS: hub/convex/issueBulk.ts:215 (ToldIds)
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ToldIds {
    assigned: Vec<AssignedIds>,
    done: Vec<DoneIds>,
}

// TS: hub/convex/issueBulk.ts:215
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AssignedIds {
    assignee_id: String,
    issue_id: String,
    key: String,
}

// TS: hub/convex/issueBulk.ts:215
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DoneIds {
    issue_id: String,
    key: String,
}

// TS: hub/convex/issueBulk.ts:216 (toldIds)
fn told_ids(t: &Told) -> ToldIds {
    ToldIds {
        assigned: t
            .assigned
            .iter()
            .map(|x| AssignedIds {
                assignee_id: str_of(&x.assignee, "_id").to_owned(),
                issue_id: str_of(&x.issue, "_id").to_owned(),
                key: x.key.clone(),
            })
            .collect(),
        done: t
            .done
            .iter()
            .map(|x| DoneIds { issue_id: str_of(&x.issue, "_id").to_owned(), key: x.key.clone() })
            .collect(),
    }
}

// TS: hub/convex/issueBulk.ts:221 (piecesOf)
fn pieces_of(r: &Read, job_id: &str, pieces: usize) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::IssueBulkPieces, "by_jobId_and_index")?.eq("jobId", json!(job_id));
    Ok(take_rows(r.walk(&range, Order::Asc, None)?, pieces))
}

// TS: hub/convex/issueBulk.ts:232
struct Piece {
    issue_ids: Vec<String>,
    undo: Option<String>,
}

// TS: hub/convex/issueBulk.ts:228 (makeJob)
fn make_job(w: &Write, me: &Doc, job: Value, pieces: Vec<Piece>) -> AppResult<String> {
    let mut row = fields(json!({
        "workspaceId": me["workspaceId"], "by": me["_id"],
        "pieces": pieces.len(), "phase": "change", "next": 0,
        "processed": 0, "updated": 0, "kept": 0, "skipped": 0,
        "updatedAt": js_number(now_ms()),
    }));
    row.extend(fields(job));
    let job_id = w.insert(Table::IssueBulkJobs, row)?;
    for (index, piece) in pieces.into_iter().enumerate() {
        let mut row = fields(json!({ "jobId": job_id, "index": index, "issueIds": piece.issue_ids }));
        if let Some(undo) = piece.undo {
            row.insert("undo".into(), json!(undo));
        }
        w.insert(Table::IssueBulkPieces, row)?;
    }
    run_after(w, 0.0, "issueBulk:work", json!({ "jobId": job_id }))?;
    Ok(job_id)
}

// TS: hub/convex/schema.ts:325-332
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JobChange {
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
}

impl JobChange {
    fn into_bulk(self) -> BulkUpdate {
        BulkUpdate {
            status: self.status,
            priority: self.priority,
            assignee_id: self.assignee_id,
            due_date: self.due_date,
            add_labels: self.add_labels,
            remove_labels: self.remove_labels,
            ..BulkUpdate::default()
        }
    }
}

// TS: hub/convex/issueBulk.ts:253 (start)
fn start(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let parsed: UpdateArgs = args(a.clone())?;
    id_arg(&parsed.workspace_id, Table::Workspaces, "workspaceId")?;
    for id in &parsed.issue_ids {
        id_arg(id, Table::Issues, "issueIds")?;
    }
    if let Some(Some(id)) = &parsed.assignee_id {
        id_arg(id, Table::Members, "assigneeId")?;
    }
    if let Some(s) = &parsed.status {
        status_arg(s)?;
    }
    let mut change = fields(a);
    for key in ["workspaceId", "issueIds", "runs"] {
        change.remove(key);
    }
    let bulk = args::<JobChange>(Value::Object(change.clone()))?.into_bulk();
    let me = require_member(ctx, w, &parsed.workspace_id)?;
    nothing_to_change(&bulk)?;
    let mut seen = HashSet::new();
    let unique: Vec<_> = parsed.issue_ids.into_iter().filter(|id| seen.insert(id.clone())).collect();
    if unique.len() > BULK_JOB_MAX {
        return Err(AppError::app(
            "bad_request",
            format!("Change at most {BULK_JOB_MAX} issues at once, not {}", unique.len()),
        ));
    }
    // Order parents last across all pieces, and check runs before any change.
    let mut parents = Vec::new();
    let mut others = Vec::new();
    let mut given = Told::default();
    let assignee =
        bulk.assignee_id.as_ref().and_then(Option::as_ref).map(|id| w.get(Table::Members, id)).transpose()?.flatten();
    for id in unique {
        let issue = w.get(Table::Issues, &id)?;
        if issue.as_ref().is_some_and(|i| truthy(i.get("children"))) {
            parents.push(id);
        } else {
            others.push(id);
        }
        if let (Some(assignee), Some(issue)) = (&assignee, issue) {
            if str_of(&issue, "workspaceId") == parsed.workspace_id && issue.get("assigneeId") != assignee.get("_id") {
                given.assigned.push(Given { assignee: assignee.clone(), issue, key: String::new() });
            }
        }
    }
    if parsed.runs.is_some_and(|runs| runs_to_start(&me, &given) as f64 > runs) {
        return Err(AppError::app(
            "conflict",
            "Some of these issues are in other folders now, so this would start more runs. Look again.",
        ));
    }
    others.extend(parents);
    let pieces = others.chunks(BULK_MAX).map(|ids| Piece { issue_ids: ids.to_vec(), undo: None }).collect();
    Ok(json!(make_job(w, &me, json!({ "kind": "update", "change": change, "total": others.len() }), pieces)?))
}

// TS: hub/convex/issueBulk.ts:300 (go)
fn go(w: &Write, job_id: &str, job: &Doc, patch: Value) -> AppResult<Value> {
    let mut patch = fields(patch);
    let done = patch.get("phase").unwrap_or(&job["phase"]) == "done";
    patch.insert("updatedAt".into(), js_number(now_ms()));
    w.patch(Table::IssueBulkJobs, job_id, patch)?;
    let (delay, path) = if done { (JOB_KEPT_MS, "issueBulk:forget") } else { (0.0, "issueBulk:work") };
    run_after(w, delay, path, json!({ "jobId": job_id }))?;
    Ok(Value::Null)
}

// TS: hub/convex/issueBulk.ts:294, 406
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JobArgs {
    job_id: String,
}

// TS: hub/convex/issueBulk.ts:293 (work)
fn work(app: &App, w: &Write, a: Value) -> AppResult<Value> {
    let JobArgs { job_id } = args(a)?;
    id_arg(&job_id, Table::IssueBulkJobs, "jobId")?;
    let Some(job) = w.get(Table::IssueBulkJobs, &job_id)?.filter(|j| j["phase"] != "done") else {
        return Ok(Value::Null);
    };
    let me = w.get(Table::Members, str_of(&job, "by"))?;
    let go = |patch| go(w, &job_id, &job, patch);
    let Some(me) = me.filter(|m| !truthy(m.get("removed"))) else { return go(json!({ "phase": "done" })) };
    // Access and changes use the stored member, as internal work has no caller.
    let ctx = Ctx::new(app, &app.identity);
    let updating = job["kind"] == "update";
    let pieces = number(&job, "pieces") as usize;
    if job["phase"] == "tell" {
        let mut told = Told::default();
        for piece in pieces_of(w, &job_id, pieces)? {
            let ids: ToldIds = serde_json::from_str(
                piece.get("told").and_then(Value::as_str).unwrap_or("{\"assigned\":[],\"done\":[]}"),
            )?;
            for AssignedIds { assignee_id, issue_id, key } in ids.assigned {
                let assignee = w.get(Table::Members, &assignee_id)?;
                let issue = w.get(Table::Issues, &issue_id)?;
                if let (Some(assignee), Some(issue)) = (assignee, issue) {
                    told.assigned.push(Given { assignee, issue, key });
                }
            }
            for DoneIds { issue_id, key } in ids.done {
                if let Some(issue) = w.get(Table::Issues, &issue_id)? {
                    told.done.push(Finished { issue, key });
                }
            }
        }
        tell_all(&ctx, w, &me, &told, updating)?;
        return go(if updating { json!({ "phase": "seen", "next": 0 }) } else { json!({ "phase": "done" }) });
    }
    let next = number(&job, "next");
    let range = Index::get(Table::IssueBulkPieces, "by_jobId_and_index")?
        .eq("jobId", json!(job_id))
        .eq("index", js_number(next));
    let Some(piece) = unique_row(w, &range)? else { return go(json!({ "phase": "done" })) };
    let piece_id = str_of(&piece, "_id");
    let last = next + 1.0 >= pieces as f64;
    if job["phase"] == "seen" {
        let mut undo: Vec<UndoItem> = serde_json::from_str(piece.get("undo").and_then(Value::as_str).unwrap_or("[]"))?;
        note_seen(w, &mut undo)?;
        w.patch(Table::IssueBulkPieces, piece_id, fields(json!({ "undo": serde_json::to_string(&undo)? })))?;
        return go(if last { json!({ "phase": "done" }) } else { json!({ "next": js_number(next + 1.0) }) });
    }
    let mut told = Told::default();
    let mut more = fields(json!({ "next": js_number(if last { 0.0 } else { next + 1.0 }) }));
    if last {
        more.insert("phase".into(), json!("tell"));
    }
    if updating {
        let change = args::<JobChange>(job.get("change").cloned().unwrap_or(json!({})))?.into_bulk();
        let ids: Vec<String> = serde_json::from_value(piece["issueIds"].clone())?;
        let done = change_issues(&ctx, w, &me, &change, &ids, &mut told, true)?;
        w.patch(
            Table::IssueBulkPieces,
            piece_id,
            fields(json!({
                "undo": serde_json::to_string(&done.undo)?, "told": serde_json::to_string(&told_ids(&told))?,
            })),
        )?;
        more.extend(fields(json!({
            "processed": js_number(number(&job, "processed") + ids.len() as f64),
            "updated": js_number(number(&job, "updated") + done.updated as f64),
            "skipped": js_number(number(&job, "skipped") + done.skipped.len() as f64),
        })));
    } else {
        let items: Vec<UndoItem> = serde_json::from_str(piece.get("undo").and_then(Value::as_str).unwrap_or("[]"))?;
        let done = restore_issues(&ctx, w, &me, &items, &mut told)?;
        w.patch(Table::IssueBulkPieces, piece_id, fields(json!({ "told": serde_json::to_string(&told_ids(&told))? })))?;
        more.extend(fields(json!({
            "processed": js_number(number(&job, "processed") + items.len() as f64),
            "updated": js_number(number(&job, "updated") + done.restored as f64),
            "kept": js_number(number(&job, "kept") + done.kept as f64),
            "skipped": js_number(number(&job, "skipped") + done.skipped.len() as f64),
        })));
    }
    go(Value::Object(more))
}

fn number(row: &Doc, field: &str) -> f64 {
    row[field].as_f64().expect("a stored job number")
}

// JSON.stringify writes whole numbers without a decimal part.
fn serialise_number<S: Serializer>(n: &f64, s: S) -> Result<S::Ok, S::Error> {
    js_number(*n).serialize(s)
}

// TS: hub/convex/issueBulk.ts:358, 382
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkspaceJobArgs {
    workspace_id: String,
    job_id: String,
}

fn workspace_job_args(a: Value) -> AppResult<WorkspaceJobArgs> {
    let a: WorkspaceJobArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    id_arg(&a.job_id, Table::IssueBulkJobs, "jobId")?;
    Ok(a)
}

// TS: hub/convex/issueBulk.ts:357 (undoJob)
fn undo_job(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let WorkspaceJobArgs { workspace_id, job_id } = workspace_job_args(a)?;
    let me = require_member(ctx, w, &workspace_id)?;
    let job = w.get(Table::IssueBulkJobs, &job_id)?;
    let Some(job) = job.filter(|j| j.get("by") == me.get("_id") && j["kind"] == "update") else {
        return Err(AppError::app("not_found", "That change is too old to undo"));
    };
    if job["phase"] != "done" || truthy(job.get("undone")) {
        return Err(AppError::app("conflict", "That change cannot be undone now"));
    }
    w.patch(Table::IssueBulkJobs, &job_id, fields(json!({ "undone": true })))?;
    let mut filled = Vec::new();
    let mut total = 0;
    for p in pieces_of(w, &job_id, number(&job, "pieces") as usize)? {
        let items: Vec<UndoItem> = serde_json::from_str(p.get("undo").and_then(Value::as_str).unwrap_or("[]"))?;
        if !items.is_empty() {
            total += items.len();
            filled.push(Piece {
                issue_ids: items.into_iter().map(|i| i.issue_id).collect(),
                undo: p.get("undo").and_then(Value::as_str).map(str::to_owned),
            });
        }
    }
    Ok(json!(make_job(w, &me, json!({ "kind": "undo", "total": total }), filled)?))
}

// TS: hub/convex/issueBulk.ts:381 (job)
fn job(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let WorkspaceJobArgs { workspace_id, job_id } = workspace_job_args(a)?;
    let me = member_of(ctx, r, &workspace_id)?;
    let j = r.get(Table::IssueBulkJobs, &job_id)?;
    let (Some(me), Some(j)) = (me, j) else { return Ok(Visible::empty()) };
    let Some(j) = check(&viewer_for(&me), j, &|_: &_, j: &Doc| j.get("by") == me.get("_id")) else {
        return Ok(Visible::empty());
    };
    Ok(j.map(|j| {
        json!({
            "kind": j["kind"], "total": j["total"], "processed": j["processed"], "updated": j["updated"],
            "kept": j["kept"], "skipped": j["skipped"], "updatedAt": j["updatedAt"], "finished": j["phase"] == "done",
        })
    }))
}

// TS: hub/convex/issueBulk.ts:405 (forget)
fn forget(_app: &App, w: &Write, a: Value) -> AppResult<Value> {
    let JobArgs { job_id } = args(a)?;
    id_arg(&job_id, Table::IssueBulkJobs, "jobId")?;
    let Some(job) = w.get(Table::IssueBulkJobs, &job_id)? else { return Ok(Value::Null) };
    for piece in pieces_of(w, &job_id, number(&job, "pieces") as usize)? {
        w.delete(Table::IssueBulkPieces, str_of(&piece, "_id"))?;
    }
    w.delete(Table::IssueBulkJobs, &job_id)?;
    Ok(Value::Null)
}
