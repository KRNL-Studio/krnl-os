//! github.ts:1377-1416, the public changelog read only. GitHub configuration, OAuth, polling,
//! webhooks and writes are not ported here. Retained release rows stay inert in importedRows.

use krnl_core::access::Visible;
use krnl_core::parents::is_id_of_table;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::{params_from_iter, types::Value as Sql};
use krnl_store::{kept_field, Read};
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
const TABLE: &str = "changelogEntries";
/// The engine reads an index with an end cursor in batches of this many rows (runtime.ts:920).
const BATCH: usize = 500;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Args {
    project_id: String,
    pagination_opts: PageOpts,
}

/// A kept row as `entryOut` (github.ts:1363-1374) reads it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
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

/// The keys of `by_projectId_and_publishedAt` for one row: projectId, publishedAt, _creationTime, _id.
struct Keys {
    project: String,
    published: f64,
    created: f64,
    id: String,
}

impl Keys {
    /// The engine's cursor: each index key of the last row read, as JSON (runtime.ts:877 encodeCursor).
    fn encode(&self) -> String {
        json!([
            json!(self.project).to_string(),
            js_number(self.published).to_string(),
            js_number(self.created).to_string(),
            json!(self.id).to_string(),
        ])
        .to_string()
    }

    fn decode(text: &str) -> Option<Keys> {
        let [project, published, created, id]: [String; 4] = serde_json::from_str(text).ok()?;
        Some(Keys {
            project: serde_json::from_str(&project).ok()?,
            published: serde_json::from_str(&published).ok()?,
            created: serde_json::from_str(&created).ok()?,
            id: serde_json::from_str(&id).ok()?,
        })
    }
}

/// Where a cursor points. None, "" and "_end_cursor" point nowhere (runtime.ts:911); the engine fails
/// the query on a cursor it cannot read.
fn place(cursor: Option<&str>) -> AppResult<Option<Keys>> {
    match cursor {
        None | Some("" | "_end_cursor") => Ok(None),
        Some(c) => Keys::decode(c).map(Some).ok_or_else(|| AppError::BadArgs(format!("cannot read the cursor {c:?}"))),
    }
}

/// One batch of the project's kept releases, newest first, after `after` and at or before `end` in
/// the index's order. The table, workspace and kept projectId are the prefix of the kept rows' index
/// (`importedRows_by_projectId`).
fn batch(
    r: &Read,
    workspace: &str,
    project: &str,
    after: Option<&Keys>,
    end: Option<&Keys>,
    limit: usize,
) -> AppResult<Vec<(Keys, Entry)>> {
    let published = kept_field("publishedAt");
    let keys = format!("({}), ({published}), created, id", kept_field("projectId"));
    let mut values = vec![Sql::Text(TABLE.into()), Sql::Text(workspace.into()), Sql::Text(project.into())];
    let mut sql = format!(
        "select id, created, doc from importedRows where tbl = ?1 and workspaceId = ?2 and ({}) = ?3",
        kept_field("projectId")
    );
    for (bound, comparison) in [(after, "<"), (end, ">=")] {
        if let Some(k) = bound {
            let n = values.len();
            sql.push_str(&format!(" and ({keys}) {comparison} (?{}, ?{}, ?{}, ?{})", n + 1, n + 2, n + 3, n + 4));
            values.extend([
                Sql::Text(k.project.clone()),
                Sql::Real(k.published),
                Sql::Real(k.created),
                Sql::Text(k.id.clone()),
            ]);
        }
    }
    sql.push_str(&format!(" order by ({published}) desc, created desc, id desc limit ?{}", values.len() + 1));
    values.push(Sql::Integer(limit as i64));
    let mut statement = r.conn().prepare_cached(&sql).map_err(anyhow::Error::from)?;
    let mut rows = statement.query(params_from_iter(values)).map_err(anyhow::Error::from)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(anyhow::Error::from)? {
        let id: String = row.get(0).map_err(anyhow::Error::from)?;
        let created: f64 = row.get(1).map_err(anyhow::Error::from)?;
        let doc: String = row.get(2).map_err(anyhow::Error::from)?;
        let entry: Entry = serde_json::from_str(&doc).map_err(anyhow::Error::from)?;
        if !is_id_of_table(&id, TABLE) {
            return Err(anyhow::anyhow!("A kept release has an id of another table: {id}").into());
        }
        out.push((Keys { project: project.to_owned(), published: entry.published_at, created, id }, entry));
    }
    Ok(out)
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
    let workspace = str_of(p.project.get(), "workspaceId");
    let mut after = place(opts.cursor.as_deref())?;
    let end = place(opts.end_cursor.as_deref())?;
    let limit = (opts.num_items.ceil() as usize).clamp(1, PAGE_MAX);
    let mut page = Vec::new();
    let (done, cursor) = loop {
        let size = if end.is_some() { BATCH } else { limit + 1 };
        let mut rows = batch(r, workspace, &project_id, after.as_ref(), end.as_ref(), size)?;
        let more = if end.is_some() { rows.len() == BATCH } else { rows.len() > limit };
        if end.is_none() && more {
            rows.pop();
        }
        for (keys, e) in rows {
            let mut issues = Vec::new();
            for id in &e.issue_ids {
                let Some(issue) = r.get(Table::Issues, id)? else { continue };
                if str_of(&issue, "projectId") != project_id
                    || !p.ac.open(issue.get("folderId").and_then(Value::as_str))?
                {
                    continue;
                }
                let field = |key: &str| issue.get(key).cloned().unwrap_or(Value::Null);
                issues.push(json!({
                    "_id": field("_id"), "key": key_of(p.project.get(), &issue),
                    "title": field("title"), "status": field("status"),
                }));
            }
            let mut out = json!({
                "_id": keys.id, "repo": e.repo, "tag": e.tag, "name": e.name, "notes": e.notes,
                "url": e.url, "prerelease": e.prerelease, "publishedAt": js_number(e.published_at), "issues": issues,
            });
            if let Some(author) = e.author {
                out["author"] = json!(author);
            }
            page.push(out);
            after = Some(keys);
        }
        if end.is_some() {
            if more {
                continue;
            }
            break (false, opts.end_cursor.clone().unwrap_or_default());
        }
        break (
            !more,
            if more { after.as_ref().expect("a full page has a last row").encode() } else { "_end_cursor".into() },
        );
    };
    // The project's readable proof covers its releases and the issues they name that the reader can open.
    Ok(p.project.map(|_| json!({ "page": page, "isDone": done, "continueCursor": cursor })))
}
