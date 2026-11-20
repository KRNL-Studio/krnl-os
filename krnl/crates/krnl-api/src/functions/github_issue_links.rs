//! github.ts:1325-1361: an issue's links to GitHub, read without making them live GitHub work.
//! Repository configuration, webhook producers and polling are outside this read.

use std::cmp::Ordering;
use std::collections::HashMap;

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Index, Order, Read};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::issues::readable_issue;
use super::js::js_number;
use super::{Functions, Run};
use crate::rpc::{Ctx, Reply};

#[cfg(test)]
mod tests;

pub const FUNCTIONS: Functions = &[("github:issueLinks", Run::Query(issue_links))];
/// TS: github.ts:1325 LINKS_SHOWN
const LINKS_SHOWN: usize = 50;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Args {
    issue_id: String,
}

/// A row as `link` (github.ts:1310-1323) reads it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Link {
    #[serde(rename = "_id")]
    pub(crate) id: String,
    pub(crate) kind: String,
    pub(crate) repo: String,
    pub(crate) title: String,
    pub(crate) url: String,
    pub(crate) at: f64,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) number: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) sha: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) author: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) state: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) branch: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) checks: Option<String>,
}

/// TS: github.ts:1328 linksOf. The issue's newest links by creation, by `by_issueId` desc, then by `at`.
pub(crate) fn links_of(r: &Read, issue: &str) -> AppResult<Vec<Link>> {
    let range = Index::get(Table::GithubLinks, "by_issueId")?.eq("issueId", issue);
    // The issue's proof covers each of its links.
    let anyone = Viewer { user_id: String::new(), memberships: HashMap::new() };
    let rows = r.walk(&range, Order::Desc, None)?.visible_take(&anyone, &|_: &Viewer, _: &Doc| true, LINKS_SHOWN);
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(serde_json::from_value::<Link>(Value::Object(row.into_inner())).map_err(anyhow::Error::from)?);
    }
    // A stable sort, as Array.prototype.sort is: links at the same moment keep their creation order.
    out.sort_by(|a, b| b.at.partial_cmp(&a.at).unwrap_or(Ordering::Equal));
    Ok(out)
}

fn projected(l: Link) -> Value {
    let mut out = json!({
        "_id": l.id, "kind": l.kind, "repo": l.repo, "title": l.title, "url": l.url,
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
    let Some((_, issue)) = readable_issue(ctx, r, &issue_id)? else {
        return Ok(Visible::<Value>::empty().map(|_| json!([])));
    };
    let links = links_of(r, &issue_id)?;
    // The issue's proof covers the links made for it.
    Ok(issue.map(|_| json!(links.into_iter().map(projected).collect::<Vec<_>>())))
}
