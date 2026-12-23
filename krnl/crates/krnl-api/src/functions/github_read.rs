//! github.ts:1363-1416, the public changelog read only. GitHub configuration, OAuth, polling,
//! webhooks and writes are not ported here.

use std::collections::HashMap;

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Cursor, Doc, Index, Order, Read};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::issues::{key_of, readable_project};
use super::js::js_number;
use super::paging::{PageOpts, PAGE_MAX};
use super::{str_of, Functions, Run};
use crate::rpc::{Ctx, Reply};

#[cfg(test)]
mod tests;

pub const FUNCTIONS: Functions = &[("github:changelog", Run::Query(changelog))];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Args {
    project_id: String,
    pagination_opts: PageOpts,
}

/// A row as `entryOut` (github.ts:1363-1374) reads it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    #[serde(rename = "_id")]
    id: String,
    repo: String,
    tag: String,
    name: String,
    notes: String,
    url: String,
    #[serde(default, deserialize_with = "optional")]
    author: Option<String>,
    prerelease: bool,
    published_at: f64,
    issue_ids: Vec<String>,
}

/// Where a cursor points. None, "" and "_end_cursor" point nowhere (runtime.ts:911); the engine fails
/// the query on a cursor it cannot read, which here is one without this index's keys: projectId,
/// publishedAt, _creationTime and _id, each as JSON.
fn place(cursor: Option<&str>) -> AppResult<Option<Cursor>> {
    let keys = |c: &str| -> Option<()> {
        let [project, published, created, id]: [String; 4] = serde_json::from_str(c).ok()?;
        serde_json::from_str::<String>(&project).ok()?;
        serde_json::from_str::<f64>(&published).ok()?;
        serde_json::from_str::<f64>(&created).ok()?;
        serde_json::from_str::<String>(&id).ok()?;
        Some(())
    };
    match cursor {
        None | Some("" | "_end_cursor") => Ok(None),
        Some(c) => keys(c)
            .and_then(|()| Cursor::decode(c))
            .map(Some)
            .ok_or_else(|| AppError::BadArgs(format!("cannot read the cursor {c:?}"))),
    }
}

// TS: github.ts:55-62 (readable), :1377-1416 (changelog); runtime.ts:902-949 (queryPage).
fn changelog(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    // `args` checks only the outer object: serde would read `paginationOpts` from an array too.
    if !a.get("paginationOpts").is_some_and(Value::is_object) {
        return Err(AppError::BadArgs("paginationOpts must be an object".into()));
    }
    let Args { project_id, pagination_opts: opts } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    let Some(p) = readable_project(ctx, r, &project_id)? else {
        return Ok(Visible::<Value>::empty().map(|_| json!({ "page": [], "isDone": true, "continueCursor": "" })));
    };
    // Pagination's checks follow the readable gate, as in the hosted handler. The engine lets NaN and
    // Infinity past its check and then fails on the SQL limit they make; this fails on them here.
    if !opts.num_items.is_finite() || opts.num_items < 0.0 {
        return Err(AppError::BadArgs(format!("numItems must be a positive number, not {}", opts.num_items)));
    }
    if opts.cursor.as_deref() == Some("_end_cursor") {
        return Ok(p.project.map(|_| json!({ "page": [], "isDone": true, "continueCursor": "_end_cursor" })));
    }
    let after = place(opts.cursor.as_deref())?;
    let end = place(opts.end_cursor.as_deref())?;
    let range =
        Index::get(Table::ChangelogEntries, "by_projectId_and_publishedAt")?.eq("projectId", project_id.as_str());
    let ix = range.index();
    let end = r.resolve_index_end(&range, Order::Desc, end)?;
    let walk = r.walk(&range, Order::Desc, after.as_ref())?;
    // The project's readable proof covers each of its releases.
    let anyone = Viewer { user_id: String::new(), memberships: HashMap::new() };
    let all = |_: &Viewer, _: &Doc| true;
    let (rows, done, cursor) = match &end {
        // Up to and including the end cursor, however many rows that is.
        Some(end) => (
            walk.take_while(|d| !ix.is_past(d, end, Order::Desc)).visible_take(&anyone, &all, usize::MAX),
            false,
            opts.end_cursor.clone().unwrap_or_default(),
        ),
        // The engine stops once the page holds `numItems` rows, so 1.5 takes 2 and 0 takes 1.
        None => {
            let (rows, more) = walk.visible_page(&anyone, &all, (opts.num_items.ceil() as usize).clamp(1, PAGE_MAX));
            let cursor = match rows.last() {
                Some(last) if more => ix.cursor(last.get()).encode(),
                _ => "_end_cursor".to_owned(),
            };
            (rows, !more, cursor)
        }
    };
    let mut page = Vec::with_capacity(rows.len());
    for row in rows {
        let e: Entry = serde_json::from_value(Value::Object(row.into_inner())).map_err(anyhow::Error::from)?;
        let mut issues = Vec::new();
        for id in &e.issue_ids {
            let Some(issue) = r.get(Table::Issues, id)? else { continue };
            if str_of(&issue, "projectId") != project_id || !p.ac.open(issue.get("folderId").and_then(Value::as_str))? {
                continue;
            }
            let field = |key: &str| issue.get(key).cloned().unwrap_or(Value::Null);
            issues.push(json!({
                "_id": field("_id"), "key": key_of(p.project.get(), &issue),
                "title": field("title"), "status": field("status"),
            }));
        }
        let mut out = json!({
            "_id": e.id, "repo": e.repo, "tag": e.tag, "name": e.name, "notes": e.notes,
            "url": e.url, "prerelease": e.prerelease, "publishedAt": js_number(e.published_at), "issues": issues,
        });
        if let Some(author) = e.author {
            out["author"] = json!(author);
        }
        page.push(out);
    }
    // The project's readable proof covers its releases and the issues they name that the reader can open.
    Ok(p.project.map(|_| json!({ "page": page, "isDone": done, "continueCursor": cursor })))
}
