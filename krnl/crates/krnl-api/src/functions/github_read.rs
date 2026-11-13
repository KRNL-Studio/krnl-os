//! github.ts:1363-1420, the public changelog read only. GitHub configuration, OAuth, polling,
//! webhooks and writes are not ported here. Retained release rows stay inert in importedRows.

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{table_number_of, AppError, AppResult, Table};
use krnl_store::rusqlite::{params_from_iter, types::Value as Sql};
use krnl_store::{kept_field, Read};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::issues::{key_of, readable_project, Readable};
use super::js::js_number;
use super::paging::PageOpts;
use super::{str_of, Functions, Run};
use crate::rpc::{Ctx, Reply};

#[cfg(test)]
mod tests;

pub const FUNCTIONS: Functions = &[("github:changelog", Run::Query(changelog))];
const TABLE: &str = "changelogEntries";
const TABLE_NUMBER: u32 = 10184;
const PAGE_MAX: usize = 1000;
const BATCH: usize = 500;

// Owner-specific virtual columns, not stored data. Direct column tuple comparisons let SQLite
// seek on all ordering keys, which a tuple of JSON expressions cannot do.
const PUBLISHED_TYPE: &str = "github_changelog_published_type";
const PUBLISHED_VALUE: &str = "github_changelog_published_value";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Args {
    project_id: String,
    pagination_opts: PageOpts,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    workspace_id: String,
    project_id: String,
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

struct Retained {
    id: String,
    created: f64,
    entry: Entry,
}

/// A cursor carries every ordering key, so deletion of its row never loses its position. Its
/// namespace and both owners prevent reuse on another query, workspace or project.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Cursor {
    query: String,
    workspace: String,
    project: String,
    published: f64,
    created: f64,
    id: String,
}

impl Cursor {
    fn of(row: &Retained, workspace: &str, project: &str) -> Self {
        Self {
            query: "github:changelog/1".into(),
            workspace: workspace.into(),
            project: project.into(),
            published: row.entry.published_at,
            created: row.created,
            id: row.id.clone(),
        }
    }

    fn encode(&self) -> AppResult<String> {
        Ok(serde_json::to_string(self).map_err(anyhow::Error::from)?)
    }
}

fn place(text: Option<&str>, workspace: &str, project: &str) -> AppResult<Option<Cursor>> {
    match text {
        None | Some("" | "_end_cursor") => Ok(None),
        Some(text) => {
            let cursor: Cursor =
                serde_json::from_str(text).map_err(|_| AppError::BadArgs("Cannot read the changelog cursor".into()))?;
            if cursor.query != "github:changelog/1"
                || cursor.workspace != workspace
                || cursor.project != project
                || !cursor.published.is_finite()
                || !cursor.created.is_finite()
                || table_number_of(&cursor.id) != Some(TABLE_NUMBER)
            {
                return Err(AppError::BadArgs("Cannot read the changelog cursor".into()));
            }
            Ok(Some(cursor))
        }
    }
}

fn ordered_keys() -> String {
    format!("({PUBLISHED_TYPE}), ({PUBLISHED_VALUE}), created, id")
}

/// One bounded seek in the kept index. Only SQL expressions are assembled; every value, including
/// the table and both owners, is bound. A cursor or endCursor uses the same tuple as ORDER BY.
fn batch_sql(
    workspace: &str,
    project: &str,
    after: Option<&Cursor>,
    end: Option<&Cursor>,
    limit: usize,
) -> (String, Vec<Sql>) {
    let mut values = vec![Sql::Text(TABLE.into()), Sql::Text(workspace.into()), Sql::Text(project.into())];
    let mut sql = format!(
        "select id, created, doc from importedRows where tbl = ?1 and workspaceId = ?2
         and ({}) = ?3 and ({}) = ?2",
        kept_field("projectId"),
        kept_field("workspaceId"),
    );
    for (cursor, comparison) in [(after, "<"), (end, ">=")] {
        if let Some(cursor) = cursor {
            let n = values.len();
            sql.push_str(&format!(" and ({}) {comparison} (2, ?{}, ?{}, ?{})", ordered_keys(), n + 1, n + 2, n + 3));
            values.extend([Sql::Real(cursor.published), Sql::Real(cursor.created), Sql::Text(cursor.id.clone())]);
        }
    }
    sql.push_str(&format!(
        " order by ({PUBLISHED_TYPE}) desc, ({PUBLISHED_VALUE}) desc, created desc, id desc limit ?{}",
        values.len() + 1,
    ));
    values.push(Sql::Integer(limit as i64));
    (sql, values)
}

fn batch(
    r: &Read,
    workspace: &str,
    project: &str,
    after: Option<&Cursor>,
    end: Option<&Cursor>,
    limit: usize,
) -> AppResult<Vec<Retained>> {
    let (sql, values) = batch_sql(workspace, project, after, end, limit);
    let mut statement = r.conn().prepare_cached(&sql).map_err(anyhow::Error::from)?;
    let mut rows = statement.query(params_from_iter(values)).map_err(anyhow::Error::from)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(anyhow::Error::from)? {
        let id: String = row.get(0).map_err(anyhow::Error::from)?;
        let created: f64 = row.get(1).map_err(anyhow::Error::from)?;
        let doc: String = row.get(2).map_err(anyhow::Error::from)?;
        let entry: Entry = serde_json::from_str(&doc).map_err(anyhow::Error::from)?;
        if table_number_of(&id) != Some(TABLE_NUMBER) || !created.is_finite() || !entry.published_at.is_finite() {
            return Err(anyhow::anyhow!("Invalid retained changelog ordering keys").into());
        }
        out.push(Retained { id, created, entry });
    }
    Ok(out)
}

fn shown(r: &Read, p: &Readable, row: Retained, workspace: &str, project: &str) -> AppResult<Visible<Value>> {
    // SQL checks these before the limit; the proof checks the same ownership on the retained row.
    let row = check(&p.viewer, row, &|_: &Viewer, row: &Retained| {
        row.entry.workspace_id == workspace && row.entry.project_id == project
    })
    .ok_or_else(|| anyhow::anyhow!("Retained changelog owner changed"))?;
    let mut issues = Vec::new();
    for id in &row.get().entry.issue_ids {
        let Some(issue) = r.get(Table::Issues, id)? else { continue };
        if str_of(&issue, "projectId") != project || !p.ac.open(issue.get("folderId").and_then(Value::as_str))? {
            continue;
        }
        if let Some(issue) =
            check(&p.viewer, issue, &|_: &Viewer, issue: &krnl_store::Doc| str_of(issue, "projectId") == project)
        {
            let key = key_of(p.project.get(), issue.get());
            issues.push(issue.map(|issue| {
                json!({
                    "_id": issue["_id"], "key": key,
                    "title": issue["title"], "status": issue["status"],
                })
            }));
        }
    }
    Ok(row.zip(Visible::from_rows(issues).flatten()).map(|(row, issues)| {
        let e = row.entry;
        let mut out = json!({
            "_id": row.id, "repo": e.repo, "tag": e.tag, "name": e.name, "notes": e.notes,
            "url": e.url, "prerelease": e.prerelease, "publishedAt": js_number(e.published_at), "issues": issues,
        });
        if let Some(author) = e.author {
            out["author"] = json!(author);
        }
        out
    }))
}

// TS: github.ts:55-62 (readable), :1377-1420 (changelog); runtime.ts:902-952 (paginate).
fn changelog(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let Args { project_id, pagination_opts: opts } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    let Some(p) = readable_project(ctx, r, &project_id)? else {
        return Ok(Visible::<Value>::empty().map(|_| json!({ "page": [], "isDone": true, "continueCursor": "" })));
    };
    // Pagination's semantic checks follow the readable gate, as in the hosted handler.
    if !opts.num_items.is_finite() || opts.num_items < 0.0 {
        return Err(AppError::BadArgs("numItems must be a positive number".into()));
    }
    if opts.cursor.as_deref() == Some("_end_cursor") {
        return Ok(
            Visible::<Value>::empty().map(|_| json!({ "page": [], "isDone": true, "continueCursor": "_end_cursor" }))
        );
    }
    let workspace = str_of(p.project.get(), "workspaceId");
    let mut after = place(opts.cursor.as_deref(), workspace, &project_id)?;
    let end = place(opts.end_cursor.as_deref(), workspace, &project_id)?;
    let limit = (opts.num_items.ceil() as usize).clamp(1, PAGE_MAX);
    let mut page = Vec::new();
    let (done, cursor) = loop {
        let mut rows = batch(
            r,
            workspace,
            &project_id,
            after.as_ref(),
            end.as_ref(),
            if end.is_some() { BATCH } else { limit + 1 },
        )?;
        let more = if end.is_some() { rows.len() == BATCH } else { rows.len() > limit };
        if end.is_none() && more {
            rows.pop();
        }
        for row in rows {
            after = Some(Cursor::of(&row, workspace, &project_id));
            page.push(shown(r, &p, row, workspace, &project_id)?);
        }
        if end.is_some() {
            if more {
                continue;
            }
            break (false, opts.end_cursor.clone().unwrap_or_default());
        }
        break (!more, if more { after.as_ref().expect("a non-empty page").encode()? } else { "_end_cursor".into() });
    };
    Ok(Visible::from_rows(page).flatten().map(|page| json!({ "page": page, "isDone": done, "continueCursor": cursor })))
}
