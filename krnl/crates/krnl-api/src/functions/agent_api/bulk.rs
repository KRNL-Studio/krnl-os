//! The agent API's changes to many issues at once (KOB-148): issue_update with ids, issue_undo for what it
//! returned, and issue_move. Each goes through issueBulk's updateManyFor, undoManyFor and moveManyFor (issue_bulk.rs,
//! issue_bulk_move.rs), so an agent changes each issue as it would alone, and one it cannot change is skipped and said
//! why. TS: agentApi.ts:811-893, :1908, :1921

use std::collections::{HashMap, HashSet};

use krnl_core::access::Visible;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Map, Value};

use super::args::{fewer, need, status_arg, str, Args, STATUS, TEXT_MAX};
use super::names::{folder_for, issue_for, member_for, project_for};
use super::writes::{issue_key, link_mentions, plain, priority_arg};
use super::Verified;
use crate::access::{access, Feature, Level, Place};
use crate::functions::issue_bulk::{undo_many_for, update_many_for, BulkUpdate, Fields, UndoItem, BULK_MAX};
use crate::functions::issue_bulk_move::{move_many_for, Moves, MOVE_MAX};
use crate::functions::issues::comment_on;
use crate::functions::str_of;
use crate::rpc::Ctx;

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

/// The issues a call names in ids, as the agent may see each (KOB-148): each once, with its key. One it cannot find
/// is skipped, as the bulk bar skips one it cannot change, and never fails the rest.
// TS: hub/convex/agentApi.ts:813 (issuesNamed)
struct Named {
    found: Vec<Doc>,
    skipped: Vec<Value>,
    key_of: HashMap<String, String>,
}

fn issues_named(ctx: &Ctx, r: &Read, me: &Doc, a: &Args, max: usize) -> AppResult<Named> {
    let ids = match a.get("ids") {
        Some(Value::Array(ids)) if !ids.is_empty() && ids.iter().all(|x| x.as_str().is_some_and(|s| !s.is_empty())) => {
            ids
        }
        _ => return Err(bad("ids must be a list of issue keys or ids, like [\"VAL-3\", \"VAL-4\"]")),
    };
    fewer("ids", ids.len(), max)?;
    let ac = access(ctx, r, me);
    let mut named = Named { found: Vec::new(), skipped: Vec::new(), key_of: HashMap::new() };
    let mut asked = HashSet::new();
    for reference in ids.iter().filter_map(Value::as_str).filter(|x| asked.insert(*x)) {
        match issue_for(r, &ac, me, reference) {
            Ok(issue) => {
                if named.key_of.contains_key(id(&issue)) {
                    continue;
                }
                named.key_of.insert(id(&issue).to_owned(), issue_key(r, &issue)?);
                named.found.push(issue);
            }
            Err(AppError::App { .. } | AppError::AppWithData { .. }) => {
                named.skipped.push(json!({ "issue": reference, "reason": "no such issue here" }));
            }
            Err(e) => return Err(e),
        }
    }
    Ok(named)
}

/// What issue_update takes for many issues at once, as the bulk bar sets them (KOB-148).
// TS: hub/convex/agentApi.ts:834 (MANY)
const MANY: [&str; 8] = ["ids", "status", "priority", "assignee", "due", "add_labels", "remove_labels", "comment"];

/// issue_update with ids: each issue changed as it would be alone, one that cannot be is skipped and said why.
// TS: hub/convex/agentApi.ts:837 (updateMany)
pub(super) fn update_many(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, verified: &Verified) -> AppResult<Visible<Value>> {
    let r: &Read = w;
    let other: Vec<&str> = a.keys().map(String::as_str).filter(|k| !MANY.contains(k) && !k.starts_with("__")).collect();
    if !other.is_empty() {
        return Err(bad(format!(
            "With ids, issue_update changes status, priority, assignee, due and labels (add_labels, remove_labels), and comments. Change {} one issue at a time.",
            other.join(", ")
        )));
    }
    let labels = |k: &str| -> AppResult<Option<Vec<String>>> {
        match a.get(k) {
            None => Ok(None),
            Some(Value::Array(items)) if items.iter().all(Value::is_string) => {
                Ok(Some(items.iter().filter_map(Value::as_str).map(str::to_owned).collect()))
            }
            Some(_) => Err(bad(format!("{k} must be a list of labels"))),
        }
    };
    let comment = str(a, "comment", TEXT_MAX)?;
    let named = issues_named(ctx, r, me, a, BULK_MAX)?;
    let assignee_ref = if a.get("assignee") == Some(&Value::Null) { None } else { Some(str(a, "assignee", TEXT_MAX)?) };
    // The fields in the order today's call reads them, so the first refusal is the same one.
    let status = status_arg(a)?;
    let priority = priority_arg(a)?;
    let assignee_id = match assignee_ref {
        None => Some(None),
        // memberFor answers a member or refuses; it names none only when given none.
        Some(Some(m)) => member_for(r, me, Some(m))?.map(|m| Some(id(&m).to_owned())),
        Some(None) => None,
    };
    let due_date =
        if a.get("due") == Some(&Value::Null) { Some(None) } else { str(a, "due", 10)?.map(|d| Some(d.to_owned())) };
    let change = BulkUpdate {
        issue_ids: named.found.iter().map(|i| id(i).to_owned()).collect(),
        status: status.map(str::to_owned),
        priority,
        assignee_id,
        due_date,
        add_labels: labels("add_labels")?,
        remove_labels: labels("remove_labels")?,
        runs: None,
        session_id: verified.session.clone(),
        run_id: verified.run.clone(),
    };
    let fields = change.status.is_some()
        || change.priority.is_some()
        || change.assignee_id.is_some()
        || change.due_date.is_some()
        || change.add_labels.is_some()
        || change.remove_labels.is_some();
    if !fields && comment.is_none() {
        return Err(bad(
            "Choose what to change: status, priority, assignee, due, add_labels, remove_labels or comment",
        ));
    }
    let found = change.issue_ids.clone();
    let (mut undo, skipped) = if fields && !found.is_empty() {
        let done = update_many_for(ctx, w, me, change)?;
        (done.undo, done.skipped)
    } else {
        (Vec::new(), Vec::new())
    };
    if let Some(comment) = comment {
        let refused: HashSet<&str> = skipped.iter().map(|x| x.issue_id.as_str()).collect();
        let body = link_mentions(r, me, comment)?;
        for issue_id in found.iter().filter(|i| !refused.contains(i.as_str())) {
            comment_on(ctx, w, me, issue_id, &body)?;
        }
        // The comment is part of this change, so Undo does not take it for something done since.
        for item in &mut undo {
            let issue = w.get(Table::Issues, &item.issue_id)?.expect("an issue it changed is there");
            item.seen = issue.get("revision").and_then(Value::as_f64).unwrap_or(0.0);
        }
    }
    let key = |issue_id: &str| named.key_of.get(issue_id).map_or(Value::Null, |k| json!(k));
    let mut all_skipped = named.skipped.clone();
    all_skipped.extend(skipped.iter().map(|x| json!({ "issue": key(&x.issue_id), "reason": x.reason })));
    let mut out = Map::new();
    out.insert("updated".into(), Value::Array(undo.iter().map(|u| key(&u.issue_id)).collect()));
    out.insert("skipped".into(), Value::Array(all_skipped));
    if !undo.is_empty() {
        out.insert("undo".into(), Value::Array(undo.iter().map(UndoItem::to_json).collect()));
    }
    Ok(plain(Value::Object(out)))
}

/// The fields an undo list's item may hold. TS: agentApi.ts:875 (UNDO_FIELDS)
const UNDO_FIELDS: [&str; 5] = ["status", "priority", "assigneeId", "dueDate", "labels"];

/// One item of an undo list, as a bulk issue_update gave it. Anything else is refused: Undo changes issues only
/// through update_issue, which checks each value again.
// TS: hub/convex/agentApi.ts:878 (undoItemOf)
fn undo_item_of(x: &Value) -> AppResult<UndoItem> {
    let bad = || bad("undo must be the undo list a bulk issue_update returned, unchanged");
    let Some(o) = x.as_object() else { return Err(bad()) };
    let issue_id = o.get("issueId").and_then(Value::as_str).filter(|s| is_id_of(s, Table::Issues));
    let seen = o.get("seen").and_then(Value::as_f64).filter(|n| n.is_finite() && n.fract() == 0.0);
    let (Some(issue_id), Some(seen)) = (issue_id, seen) else { return Err(bad()) };
    let side = |f: Option<&Value>| -> AppResult<Fields> {
        let Some(o) = f.and_then(Value::as_object) else { return Err(bad()) };
        if o.keys().any(|k| !UNDO_FIELDS.contains(&k.as_str())) {
            return Err(bad());
        }
        let status = o.get("status").and_then(Value::as_str).filter(|s| STATUS.contains(s));
        let priority = o.get("priority").and_then(Value::as_f64);
        let assignee_id = match o.get("assigneeId") {
            Some(Value::Null) => Some(None),
            Some(Value::String(s)) if is_id_of(s, Table::Members) => Some(Some(s.clone())),
            _ => None,
        };
        let due_date = match o.get("dueDate") {
            Some(Value::Null) => Some(None),
            Some(Value::String(s)) => Some(Some(s.clone())),
            _ => None,
        };
        let labels = match o.get("labels") {
            Some(Value::Array(items)) if items.iter().all(Value::is_string) => {
                Some(items.iter().filter_map(Value::as_str).map(str::to_owned).collect())
            }
            _ => None,
        };
        match (status, priority, assignee_id, due_date, labels) {
            (Some(status), Some(priority), Some(assignee_id), Some(due_date), Some(labels)) => {
                Ok(Fields { status: status.to_owned(), priority, assignee_id, due_date, labels })
            }
            _ => Err(bad()),
        }
    };
    Ok(UndoItem { issue_id: issue_id.to_owned(), before: side(o.get("before"))?, after: side(o.get("after"))?, seen })
}

/// Put back what a bulk issue_update changed, from the undo list it returned (KOB-148). An issue changed since is
/// kept as it is, and counted.
// TS: hub/convex/agentApi.ts:1921 (issue_undo)
pub(super) fn issue_undo(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, verified: &Verified) -> AppResult<Visible<Value>> {
    let r: &Read = w;
    let list = match a.get("undo") {
        Some(Value::Array(list)) if !list.is_empty() => list,
        _ => return Err(bad("undo must be the undo list a bulk issue_update returned")),
    };
    fewer("undo", list.len(), BULK_MAX)?;
    let items = list.iter().map(undo_item_of).collect::<AppResult<Vec<_>>>()?;
    let done = undo_many_for(ctx, w, me, &items, verified)?;
    let ac = access(ctx, r, me);
    let mut skipped = Vec::new();
    for x in &done.skipped {
        let issue = w.get(Table::Issues, &x.issue_id)?;
        let seen = match &issue {
            Some(i) if str_of(i, "workspaceId") == str_of(me, "workspaceId") => {
                ac.can(&Place::of(i), Feature::Issues, Level::View)?
            }
            _ => false,
        };
        let shown = match issue.filter(|_| seen) {
            Some(i) => issue_key(r, &i)?,
            None => x.issue_id.clone(),
        };
        skipped.push(json!({ "issue": shown, "reason": x.reason }));
    }
    Ok(plain(json!({ "restored": done.restored, "kept": done.kept, "skipped": skipped })))
}

/// Move issues to another project, into a folder of it or none. Their old keys keep working (KOB-148).
// TS: hub/convex/agentApi.ts:1918 (issue_move)
pub(super) fn issue_move(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, verified: &Verified) -> AppResult<Visible<Value>> {
    let r: &Read = w;
    let project = project_for(ctx, r, me, Some(need(a, "project")?))?.expect("a project named is found or refused");
    let folder = folder_for(&access(ctx, r, me), Some(&project), str(a, "folder", 200)?)?;
    let named = issues_named(ctx, r, me, a, MOVE_MAX)?;
    let done = if named.found.is_empty() {
        Moves { moved: Vec::new(), skipped: Vec::new() }
    } else {
        let ids: Vec<String> = named.found.iter().map(|i| id(i).to_owned()).collect();
        move_many_for(ctx, w, me, &ids, &project, folder.as_ref().map(id), verified)?
    };
    let key = |issue_id: &str| named.key_of.get(issue_id).map_or(Value::Null, |k| json!(k));
    let mut skipped = named.skipped.clone();
    skipped.extend(done.skipped.iter().map(|x| json!({ "issue": key(&x.issue_id), "reason": x.reason })));
    let moved: Vec<Value> = done.moved.iter().map(|m| json!({ "from": key(&m.issue_id), "to": m.key })).collect();
    Ok(plain(json!({ "moved": moved, "skipped": skipped })))
}
