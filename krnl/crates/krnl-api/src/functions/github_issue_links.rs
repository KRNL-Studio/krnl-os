//! github.ts:1310-1361: read retained links without making them live GitHub work.
//! Repository configuration, webhook producers and polling are outside this read.

use std::cmp::Ordering;

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{table_number_of, AppResult, Table};
use krnl_store::{kept_field, Read};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::issues::readable_project;
use super::js::js_number;
use super::{str_of, Functions, Run};
use crate::access::in_workspace;
use crate::rpc::{Ctx, Reply};

#[cfg(test)]
mod tests;

pub const FUNCTIONS: Functions = &[("github:issueLinks", Run::Query(issue_links))];
const TABLE: &str = "githubLinks";
const TABLE_NUMBER: u32 = 10182;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Args {
    issue_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Link {
    workspace_id: String,
    issue_id: String,
    kind: String,
    repo: String,
    title: String,
    url: String,
    at: f64,
    #[serde(default, deserialize_with = "optional")]
    number: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    sha: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    author: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    state: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    branch: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    checks: Option<String>,
}

struct Retained {
    id: String,
    link: Link,
}

fn links_sql() -> String {
    format!(
        "select id, doc from importedRows where tbl = ?1 and workspaceId = ?2
         and ({}) = ?3 and ({}) = ?2 order by created desc, id desc limit 50",
        kept_field("issueId"),
        kept_field("workspaceId"),
    )
}

fn retained(r: &Read, workspace: &str, issue: &str) -> AppResult<Vec<Retained>> {
    let mut statement = r.conn().prepare_cached(&links_sql()).map_err(anyhow::Error::from)?;
    let mut rows = statement.query([TABLE, workspace, issue]).map_err(anyhow::Error::from)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(anyhow::Error::from)? {
        let id: String = row.get(0).map_err(anyhow::Error::from)?;
        let doc: String = row.get(1).map_err(anyhow::Error::from)?;
        let link: Link = serde_json::from_str(&doc).map_err(anyhow::Error::from)?;
        if table_number_of(&id) != Some(TABLE_NUMBER) || !link.at.is_finite() {
            return Err(anyhow::anyhow!("Invalid retained GitHub link").into());
        }
        out.push(Retained { id, link });
    }
    // TS takes 50 in descending creation order first. This stable sort keeps that order on equal at.
    out.sort_by(|a, b| b.link.at.partial_cmp(&a.link.at).unwrap_or(Ordering::Equal));
    Ok(out)
}

fn projected(row: Retained) -> Value {
    let l = row.link;
    let mut out = json!({
        "_id": row.id, "kind": l.kind, "repo": l.repo, "title": l.title, "url": l.url,
        "at": js_number(l.at),
    });
    if let Some(number) = l.number {
        out["number"] = js_number(number);
    }
    for (key, value) in
        [("sha", l.sha), ("author", l.author), ("state", l.state), ("branch", l.branch), ("checks", l.checks)]
    {
        if let Some(value) = value {
            out[key] = json!(value);
        }
    }
    out
}

// TS: github.ts:55-62, :1352-1361. The current issue controls access, not the link's historical project.
fn issue_links(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let Args { issue_id } = args(a)?;
    id_arg(&issue_id, Table::Issues, "issueId")?;
    let Some(issue) = r.get(Table::Issues, &issue_id)? else {
        return Ok(Visible::<Value>::empty().map(|_| json!([])));
    };
    let Some(p) = readable_project(ctx, r, str_of(&issue, "projectId"))? else {
        return Ok(Visible::<Value>::empty().map(|_| json!([])));
    };
    if !p.ac.open(issue.get("folderId").and_then(Value::as_str))? {
        return Ok(Visible::<Value>::empty().map(|_| json!([])));
    }
    let Some(issue) = check(&p.viewer, issue, &in_workspace) else {
        return Ok(Visible::<Value>::empty().map(|_| json!([])));
    };
    let workspace = str_of(p.project.get(), "workspaceId");
    let mut out = Vec::new();
    for row in retained(r, workspace, &issue_id)? {
        let row = check(&p.viewer, row, &|_: &Viewer, row: &Retained| {
            row.link.workspace_id == workspace && row.link.issue_id == issue_id
        })
        .ok_or_else(|| anyhow::anyhow!("Retained GitHub link owner changed"))?;
        out.push(row.map(projected));
    }
    Ok(issue.zip(Visible::from_rows(out).flatten()).map(|(_, links)| json!(links)))
}
