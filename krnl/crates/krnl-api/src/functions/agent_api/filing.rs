//! Filing issues and ticking their checklists (hub/convex/agentApi.ts:1725-1816, :1934-1955).
//! A batch is one write, so any refusal rolls back its projects, audit parents and findings too.

use std::collections::HashMap;

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Write};
use serde_json::{json, Value};

use super::args::{fewer, flag, issue_ref, need_max, optional_ref, shown, status_arg, str, Args, TEXT_MAX};
use super::checklist::checklist_of;
use super::names::{folder_for, issue_for, member_for, project_for, workspace_projects};
use super::shapes::{checklist_out, iso};
use super::writes::{labels_arg, plain, priority_arg};
use super::Verified;
use crate::access::access;
use crate::functions::colors::pick_color;
use crate::functions::duplicates::{duplicates_of, open_titles, words_of, Candidate};
use crate::functions::issues::{
    add_activity, check_item, create_issue, key_of_issue, lands_in, triage_is_on, CheckItemArgs, CreateIssueArgs,
};
use crate::functions::js::{js_slice, js_trim};
use crate::functions::project_keys::{insert_project, NewProject};
use crate::functions::{now_ms, str_of};
use crate::rpc::Ctx;

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

// TS: hub/convex/agentApi.ts:107 (ISSUE_ENTRY), :109 (AUDIT_LOOSE_MAX)
const ISSUE_ENTRY: [&str; 12] = [
    "project",
    "title",
    "description",
    "assignee",
    "priority",
    "due",
    "labels",
    "status",
    "folder",
    "create_project",
    "parent",
    "not_duplicate",
];
const AUDIT_LOOSE_MAX: usize = 5;

/// The existing finder handles names, visibility and suggestions. Only an unknown name may create.
// TS: hub/convex/agentApi.ts:443 (projectFor, create branch)
fn project_with_create(ctx: &Ctx, w: &Write, me: &Doc, reference: &str, create: bool) -> AppResult<Doc> {
    match project_for(ctx, w, me, Some(reference)) {
        Ok(Some(project)) => return Ok(project),
        Err(e @ AppError::App { code: "not_found", .. }) if create => {
            let lower = js_trim(reference).to_lowercase();
            if workspace_projects(w, str_of(me, "workspaceId"), 500)?.iter().any(|p| {
                id(p) == reference
                    || str_of(p, "name").to_lowercase() == lower
                    || str_of(p, "key").to_lowercase() == lower
            }) {
                return Err(e);
            }
        }
        Err(e) => return Err(e),
        Ok(None) => unreachable!("a required project reference is non-empty"),
    }
    if str_of(me, "role") == "guest" {
        return Err(AppError::app("forbidden", "This agent cannot create projects"));
    }
    insert_project(
        w,
        str_of(me, "workspaceId"),
        js_slice(js_trim(reference), 80),
        pick_color(reference),
        NewProject::default(),
    )
}

/// Only application refusals get a batch prefix; internal errors retain their cause.
fn about<T>(batch: bool, n: usize, result: AppResult<T>) -> AppResult<T> {
    result.map_err(|e| match e {
        AppError::App { code, message } if batch => AppError::app(code, format!("issues[{n}]: {message}")),
        AppError::AppWithData { code, message, .. } if batch => AppError::app(code, format!("issues[{n}]: {message}")),
        other => other,
    })
}

struct Entry {
    n: usize,
    project: Doc,
    args: CreateIssueArgs,
    waits: bool,
    not_duplicate: bool,
}

// TS: hub/convex/agentApi.ts:1725 (issue_add)
pub(super) fn issue_add(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let batch = a.get("issues").and_then(Value::as_array);
    if let Some(items) = batch {
        fewer("issues", items.len(), 50).map_err(|e| match e {
            AppError::App { code, message } => AppError::app(code, format!("{message}. Send them in smaller batches.")),
            other => other,
        })?;
    }
    let single = Value::Object(a.clone());
    let items = batch.map(Vec::as_slice).unwrap_or(std::slice::from_ref(&single));
    let ac = access(ctx, w, me);
    let triage = triage_is_on(w, str_of(me, "workspaceId"))?;
    let mut entries = Vec::new();
    for (n, item) in items.iter().enumerate() {
        let item = item.as_object().ok_or_else(|| bad(format!("issues[{n}] must be an object")))?;
        if batch.is_some() {
            let odd: Vec<_> = item.keys().filter(|k| !ISSUE_ENTRY.contains(&k.as_str())).map(String::as_str).collect();
            if !odd.is_empty() {
                return Err(bad(format!("issues[{n}] takes {}; not {}", ISSUE_ENTRY.join(", "), odd.join(", "))));
            }
        }
        let mut merged = a.clone();
        merged.extend(item.clone());
        entries.push(about(
            batch.is_some(),
            n,
            (|| {
                let reference = str(&merged, "project", TEXT_MAX)?.ok_or_else(|| bad("project is required"))?;
                let project = project_with_create(ctx, w, me, reference, flag(&merged, "create_project", false)?)?;
                let folder = folder_for(&ac, Some(&project), str(&merged, "folder", 200)?)?;
                let assignee = member_for(w, me, str(&merged, "assignee", TEXT_MAX)?)?;
                let parent_ref = optional_ref(&merged, "parent", 200)?;
                let parent = parent_ref.map(|p| issue_for(w, &ac, me, p)).transpose()?;
                let args = CreateIssueArgs {
                    parent_id: parent.as_ref().map(|p| id(p).to_owned()),
                    project_id: id(&project).to_owned(),
                    folder_id: folder.as_ref().map(|f| id(f).to_owned()),
                    title: need_max(&merged, "title", 300)?.to_owned(),
                    description: str(&merged, "description", TEXT_MAX)?.map(str::to_owned),
                    status: status_arg(&merged)?.map(str::to_owned),
                    priority: priority_arg(&merged)?,
                    assignee_id: assignee.as_ref().map(|m| id(m).to_owned()),
                    due_date: str(&merged, "due", 10)?.map(str::to_owned),
                    labels: labels_arg(&merged)?,
                };
                let waits =
                    lands_in(me, args.status.as_deref().unwrap_or("todo"), assignee.is_some(), parent.as_ref(), triage)
                        == "triage";
                Ok(Entry { n, project, args, waits, not_duplicate: flag(&merged, "not_duplicate", false)? })
            })(),
        )?);
    }
    let source = match str(a, "source", 100)?.map(js_trim).filter(|s| !s.is_empty()) {
        Some(source) => source.to_owned(),
        None => format!("{}, {}", str_of(me, "name"), &iso(now_ms())?[..10]),
    };
    let mut loose: Vec<(String, Vec<usize>)> = Vec::new();
    for (index, e) in entries.iter().enumerate().filter(|(_, e)| e.waits && e.args.parent_id.is_none()) {
        if let Some((_, group)) = loose.iter_mut().find(|(p, _)| p == id(&e.project)) {
            group.push(index);
        } else {
            loose.push((id(&e.project).to_owned(), vec![index]));
        }
    }
    let mut filed_under = HashMap::new();
    for (project_id, group) in loose {
        if group.len() <= AUDIT_LOOSE_MAX {
            continue;
        }
        let parent = create_issue(ctx, w, me, &CreateIssueArgs {
            project_id,
            title: format!("{source}: findings"),
            description: Some(format!("{} findings {} filed at once. Accepting or declining this issue does the same to the findings still waiting with it; each can also be triaged on its own.", group.len(), str_of(me, "name"))),
            ..Default::default()
        })?;
        for index in group {
            entries[index].args.parent_id = Some(parent.id.clone());
            filed_under.insert(entries[index].n, parent.key.clone());
        }
    }
    let mut open: HashMap<String, Vec<Candidate>> = HashMap::new();
    let mut made = Vec::new();
    for e in entries {
        let result = (|| {
            if !open.contains_key(id(&e.project)) {
                open.insert(id(&e.project).to_owned(), open_titles(w, &ac, &e.project)?);
            }
            let candidates = open.get_mut(id(&e.project)).expect("the project's titles were read");
            let alike = duplicates_of(&e.args.title, candidates, e.args.parent_id.as_deref());
            if !alike.is_empty() && !e.not_duplicate {
                let titles = alike.iter().map(|c| format!("{} \"{}\"", c.key, c.title)).collect::<Vec<_>>().join(", ");
                return Err(AppError::app(
                    "conflict",
                    format!(
                    "\"{}\" looks like {titles}. Comment there instead, or pass not_duplicate: true to file it anyway.",
                    e.args.title
                ),
                ));
            }
            let r = create_issue(ctx, w, me, &e.args)?;
            if !alike.is_empty() {
                let keys = alike.iter().map(|c| c.key.as_str()).collect::<Vec<_>>().join(", ");
                add_activity(w, &r.id, id(me), "change", &format!("filed it although it looks like {keys}"))?;
            }
            candidates.push(Candidate {
                id: r.id.clone(),
                key: r.key.clone(),
                title: e.args.title.clone(),
                words: words_of(&e.args.title),
            });
            let issue = w.get(Table::Issues, &r.id)?.expect("the filed issue exists");
            let mut out = json!({ "id": r.id, "key": r.key });
            if str_of(&issue, "status") == "triage" {
                out["status"] = json!("triage");
            }
            if let Some(parent) = filed_under.get(&e.n) {
                out["parent"] = json!(parent);
            }
            Ok(out)
        })();
        made.push(about(batch.is_some(), e.n, result)?);
    }
    Ok(plain(json!(made)))
}

// TS: hub/convex/agentApi.ts:1934 (issue_check)
pub(super) fn issue_check(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let ac = access(ctx, w, me);
    let issue = issue_for(w, &ac, me, issue_ref(a)?)?;
    let items = checklist_of(issue.get("description").and_then(Value::as_str));
    let which = a.get("item").unwrap_or(&Value::Null);
    let index = match which {
        Value::Number(n) if n.as_f64().is_some_and(|n| n.fract() == 0.0) => n.as_f64().unwrap() - 1.0,
        Value::String(s) if !js_trim(s).is_empty() => {
            let normal = s
                .split(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase();
            items.iter().position(|x| x.to_lowercase() == normal).map_or(-1.0, |i| i as f64)
        }
        _ => return Err(bad("item must be the item's number in the \"Done when\" list (1 is the first) or its text")),
    };
    if items.is_empty() {
        return Err(bad(
            "This issue has no \"Done when\" list. Its description needs a \"Done when:\" line with bullets under it.",
        ));
    }
    if index < 0.0 || index >= items.len() as f64 {
        return Err(bad(format!(
            "No item {} in the \"Done when\" list. It has {}; read the issue to see them.",
            shown(which),
            items.len()
        )));
    }
    if a.get("done").is_some_and(|v| !v.is_boolean()) {
        return Err(bad("done must be true or false"));
    }
    check_item(
        ctx,
        w,
        me,
        id(&issue),
        &CheckItemArgs {
            index,
            text: items[index as usize].clone(),
            done: a.get("done") != Some(&Value::Bool(false)),
            reference: str(a, "ref", 300)?.map(str::to_owned),
        },
    )?;
    let now = w.get(Table::Issues, id(&issue))?.expect("the checked issue exists");
    Ok(plain(json!({ "key": key_of_issue(w, &now)?, "checklist": checklist_out(w, &now)? })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_prefixes_preserve_refusal_codes_and_leave_internal_errors_alone() {
        let e = about::<()>(true, 2, Err(AppError::Internal(anyhow::anyhow!("store failed")))).unwrap_err();
        assert!(matches!(e, AppError::Internal(_)));
        let e = about::<()>(
            true,
            2,
            Err(AppError::AppWithData {
                code: "conflict",
                message: "changed".into(),
                data: vec![("revision", json!(3))],
            }),
        )
        .unwrap_err();
        assert!(matches!(e, AppError::App { code: "conflict", message } if message == "issues[2]: changed"));
    }
}
