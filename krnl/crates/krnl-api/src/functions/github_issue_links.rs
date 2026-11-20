//! github.ts:1325-1361: read retained links without making them live GitHub work.
//! Repository configuration, webhook producers and polling are outside this read.

use std::cmp::Ordering;

use krnl_core::access::Visible;
use krnl_core::parents::is_id_of_table;
use krnl_core::{AppResult, Table};
use krnl_store::{kept_field, Read};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::issues::readable_issue;
use super::js::js_number;
use super::{str_of, Functions, Run};
use crate::rpc::{Ctx, Reply};

#[cfg(test)]
mod tests;

pub const FUNCTIONS: Functions = &[("github:issueLinks", Run::Query(issue_links))];
const TABLE: &str = "githubLinks";
/// TS: github.ts:1325 LINKS_SHOWN
const LINKS_SHOWN: usize = 50;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Args {
    issue_id: String,
}

/// A kept row as `link` (github.ts:1310-1323) reads it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Link {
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

/// TS: github.ts:1328 linksOf. The issue's newest links by creation, by `by_issueId` desc, then by `at`.
/// The table, workspace and kept issueId are the prefix of the kept rows' index (`importedRows_by_issueId`).
fn links_of(r: &Read, workspace: &str, issue: &str) -> AppResult<Vec<(String, Link)>> {
    let sql = format!(
        "select id, doc from importedRows where tbl = ?1 and workspaceId = ?2 and ({}) = ?3
         order by created desc, id desc limit {LINKS_SHOWN}",
        kept_field("issueId"),
    );
    let mut statement = r.conn().prepare_cached(&sql).map_err(anyhow::Error::from)?;
    let mut rows = statement.query([TABLE, workspace, issue]).map_err(anyhow::Error::from)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(anyhow::Error::from)? {
        let id: String = row.get(0).map_err(anyhow::Error::from)?;
        let doc: String = row.get(1).map_err(anyhow::Error::from)?;
        let link: Link = serde_json::from_str(&doc).map_err(anyhow::Error::from)?;
        if !is_id_of_table(&id, TABLE) {
            return Err(anyhow::anyhow!("A kept GitHub link has an id of another table: {id}").into());
        }
        out.push((id, link));
    }
    // A stable sort, as Array.prototype.sort is: links at the same moment keep their creation order.
    out.sort_by(|(_, a), (_, b)| b.at.partial_cmp(&a.at).unwrap_or(Ordering::Equal));
    Ok(out)
}

fn projected((id, l): (String, Link)) -> Value {
    let mut out = json!({
        "_id": id, "kind": l.kind, "repo": l.repo, "title": l.title, "url": l.url,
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

// TS: github.ts:55-62 (readable), :1352-1361 (issueLinks). The issue's current project decides access,
// not the project a link was made in.
fn issue_links(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let Args { issue_id } = args(a)?;
    id_arg(&issue_id, Table::Issues, "issueId")?;
    let Some((p, issue)) = readable_issue(ctx, r, &issue_id)? else {
        return Ok(Visible::<Value>::empty().map(|_| json!([])));
    };
    let links = links_of(r, str_of(p.project.get(), "workspaceId"), &issue_id)?;
    // The issue's proof covers the links made for it.
    Ok(issue.map(|_| json!(links.into_iter().map(projected).collect::<Vec<_>>())))
}
