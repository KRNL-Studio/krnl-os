//! What the GitHub and releases functions share about their tables: a workspace's installations of the GitHub
//! App, a project's repositories and the one a name picks, and the feeds a repository sends to what changed?
//! with the changes on their way there. TS: hub/convex/lib/releaseFeeds.ts:1-66, hub/convex/github.ts:37, :64-74 and
//! :843-856.

use std::collections::{HashMap, HashSet};

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, IndexRange, Order, Read, Write};
use serde_json::{json, Value};

use super::js::{js_number, js_trim};
use super::{fields, now_ms, str_of};

/// The most products one repository sends to in a workspace (KOB-44). TS: lib/releaseFeeds.ts:6
pub(crate) const FEEDS_PER_REPO: usize = 50;
/// The most changes one feed keeps on their way to what changed?, waiting and stopped together.
/// TS: lib/releaseFeeds.ts:8
pub(crate) const QUEUE_MAX: usize = 100;
/// How long after a try began it may still reach what changed? when nothing answered it. TS: lib/releaseFeeds.ts:20
pub(crate) const SENDING_MS: f64 = 15.0 * 60_000.0;
/// TS: github.ts:37
pub(crate) const REPOS_PER_PROJECT: usize = 20;
/// How many of a workspace's installations are read. TS: github.ts:68 `.take(20)`
const INSTALLATIONS_READ: usize = 20;

/// The first `n` rows of `range` in `order`. They are the functions' own bookkeeping, so no viewer's access applies.
pub(crate) fn take(r: &Read, range: &IndexRange, order: Order, n: usize) -> AppResult<Vec<Doc>> {
    let anyone = Viewer { user_id: String::new(), memberships: HashMap::new() };
    let (rows, _) = r.walk(range, order, None)?.visible_page(&anyone, &|_: &Viewer, _: &Doc| true, n);
    Ok(rows.into_iter().map(Visible::into_inner).collect())
}

fn range(table: Table, index: &str) -> AppResult<&'static Index> {
    Ok(Index::get(table, index)?)
}

/// The changes a feed has waiting, or stopped, at most QUEUE_MAX of each. TS: lib/releaseFeeds.ts:11-15 queued
pub(crate) fn queued(r: &Read, feed_id: &str, state: &str) -> AppResult<Vec<Doc>> {
    let range = range(Table::ReleaseFeedQueue, "by_feedId_and_state")?.eq("feedId", feed_id).eq("state", state);
    take(r, &range, Order::Asc, QUEUE_MAX)
}

/// Until when a change may still be on its way to one of the project's products (KOB-35): None once none can.
/// TS: lib/releaseFeeds.ts:23-31 sending
pub(crate) fn sending(r: &Read, project_id: &str) -> AppResult<Option<f64>> {
    let range = range(Table::ReleaseSends, "by_projectId_and_until")?
        .eq("projectId", project_id)
        .gt("until", js_number(now_ms()));
    let last = take(r, &range, Order::Desc, 1)?;
    Ok(last.first().and_then(|s| s.get("until")).and_then(Value::as_f64))
}

/// Stops one feed, with the changes it had on their way. TS: lib/releaseFeeds.ts:34-47 dropFeed
pub(crate) fn drop_feed(w: &Write, feed: &Doc) -> AppResult<()> {
    let feed_id = str_of(feed, "_id");
    let waiting = queued(w, feed_id, "waiting")?;
    for row in waiting.iter().chain(&queued(w, feed_id, "stopped")?) {
        w.delete(Table::ReleaseFeedQueue, str_of(row, "_id"))?;
    }
    // A waiting change may be on its way now. Its try has a record of its own unless an earlier version began it,
    // so a waiting change holds the project's deletion as long as a try would.
    if !waiting.is_empty() {
        w.insert(
            Table::ReleaseSends,
            fields(json!({
                "workspaceId": feed.get("workspaceId"),
                "projectId": feed.get("projectId"),
                "until": js_number(now_ms() + SENDING_MS),
            })),
        )?;
    }
    w.delete(Table::ReleaseFeeds, feed_id)?;
    Ok(())
}

/// Disconnects a repository from its project, with what it sends to the project's products.
/// TS: lib/releaseFeeds.ts:50-57 dropRepo
pub(crate) fn drop_repo(w: &Write, id: &str) -> AppResult<()> {
    let feeds = range(Table::ReleaseFeeds, "by_githubRepoId_and_productId")?.eq("githubRepoId", id);
    for feed in take(w, &feeds, Order::Asc, FEEDS_PER_REPO)? {
        drop_feed(w, &feed)?;
    }
    w.delete(Table::GithubRepos, id)?;
    Ok(())
}

/// Stops every repository sending to a product the project no longer links. TS: lib/releaseFeeds.ts:60-66
/// dropProductFeeds
pub(crate) fn drop_product_feeds(w: &Write, project_id: &str, product_id: &str) -> AppResult<()> {
    let feeds = range(Table::ReleaseFeeds, "by_projectId_and_productId")?
        .eq("projectId", project_id)
        .eq("productId", product_id);
    for feed in take(w, &feeds, Order::Asc, FEEDS_PER_REPO)? {
        drop_feed(w, &feed)?;
    }
    Ok(())
}

/// A workspace's installations of the GitHub App. TS: github.ts:64-68 installations
pub(crate) fn installations(r: &Read, workspace_id: &str) -> AppResult<Vec<Doc>> {
    let range = range(Table::GithubInstallations, "by_workspaceId")?.eq("workspaceId", workspace_id);
    take(r, &range, Order::Asc, INSTALLATIONS_READ)
}

/// The repositories connected to a project. TS: github.ts:70-74 projectRepos
pub(crate) fn project_repos(r: &Read, project_id: &str) -> AppResult<Vec<Doc>> {
    let range = range(Table::GithubRepos, "by_projectId")?.eq("projectId", project_id);
    take(r, &range, Order::Asc, REPOS_PER_PROJECT)
}

/// A repository connected to a project, by its full name (owner/name) in any case. TS: github.ts:843-851
/// connectedRepo
pub(crate) fn connected_repo(r: &Read, project_id: &str, name: &str) -> AppResult<Doc> {
    let want = js_trim(name).to_lowercase();
    let repos = project_repos(r, project_id)?;
    if let Some(repo) = repos.iter().find(|r| str_of(r, "fullName").to_lowercase() == want) {
        return Ok(repo.clone());
    }
    let connected = if repos.is_empty() {
        "None is.".to_owned()
    } else {
        format!("Connected: {}.", repos.iter().map(|r| str_of(r, "fullName")).collect::<Vec<_>>().join(", "))
    };
    Err(AppError::app("not_found", format!("{name} is not connected to this project. {connected}")))
}

/// Legacy entry points must wait for the verified sync host to forward controlled writes.
pub(super) fn standalone_write(w: &Write) -> AppResult<()> {
    if w.sync_capture_device_v2()?.is_some() {
        return Err(AppError::app("unavailable", "GitHub writes need the workspace authority"));
    }
    Ok(())
}

pub(super) fn workspace_installation(r: &Read, workspace: &str, installation: f64) -> AppResult<Option<Doc>> {
    let at = range(Table::GithubInstallations, "by_workspaceId_and_installationId")?
        .eq("workspaceId", workspace)
        .eq("installationId", js_number(installation));
    Ok(take(r, &at, Order::Asc, 1)?.pop())
}

pub(super) fn project_repo(r: &Read, project: &str, repo: f64) -> AppResult<Option<Doc>> {
    let at =
        range(Table::GithubRepos, "by_projectId_and_repoId")?.eq("projectId", project).eq("repoId", js_number(repo));
    Ok(take(r, &at, Order::Asc, 1)?.pop())
}

/// The sync host runs this in an authority transaction before enabling these commands.
/// Retain the oldest row IDs. Release feeds are the only typed children of a repository:
/// the links, proposals and changelog refer to the immutable upstream ID.
pub(super) fn preflight(w: &Write, workspace: &str) -> AppResult<()> {
    for table in [Table::GithubInstallations, Table::GithubRepos, Table::GithubStrays] {
        let mut canonical = HashMap::<(String, String), Doc>::new();
        let rows = w.scan(table, &[("workspaceId", json!(workspace))], Order::Asc, None)?;
        for row in crate::access::take(rows, usize::MAX, |_| true) {
            let (scope, upstream) = match table {
                Table::GithubInstallations => (workspace, "installationId"),
                _ => (str_of(&row, "projectId"), "repoId"),
            };
            let Some(upstream) = row.get(upstream).and_then(Value::as_f64) else { continue };
            let key = (scope.to_owned(), js_number(upstream).to_string());
            let Some(oldest) = canonical.get(&key) else {
                canonical.insert(key, row);
                continue;
            };
            let keep = str_of(oldest, "_id");
            let duplicate = str_of(&row, "_id");
            match table {
                Table::GithubRepos => reparent_feeds(w, workspace, scope, keep, duplicate)?,
                Table::GithubInstallations if row.get("suspended") == Some(&Value::Bool(true)) => {
                    w.patch(table, keep, fields(json!({"suspended": true})))?;
                }
                Table::GithubStrays if row.get("dismissed") == Some(&Value::Bool(true)) => {
                    w.patch(table, keep, fields(json!({"dismissed": true})))?;
                }
                _ => (),
            }
            w.delete(table, duplicate)?;
        }
    }
    Ok(())
}

fn reparent_feeds(w: &Write, workspace: &str, project: &str, keep: &str, duplicate: &str) -> AppResult<()> {
    let feeds = range(Table::ReleaseFeeds, "by_githubRepoId_and_productId")?;
    let mut products = HashSet::new();
    for feed in take(w, &feeds.eq("githubRepoId", keep), Order::Asc, usize::MAX)? {
        products.insert(str_of(&feed, "productId").to_owned());
    }
    for feed in take(w, &feeds.eq("githubRepoId", duplicate), Order::Asc, usize::MAX)? {
        if str_of(&feed, "workspaceId") != workspace
            || str_of(&feed, "projectId") != project
            || !products.insert(str_of(&feed, "productId").to_owned())
        {
            return Err(AppError::app("conflict", "Resolve conflicting release feeds before enabling GitHub sync"));
        }
        w.patch(Table::ReleaseFeeds, str_of(&feed, "_id"), fields(json!({"githubRepoId": keep})))?;
    }
    Ok(())
}

/// The `repo` an agent names: a repository's full name, trimmed. TS: github.ts:853-856 repoName, whose
/// `/^[\w.-]+\/[\w.-]+$/` is ASCII: `\w` is letters, digits and `_`.
pub(crate) fn repo_name(a: &Value) -> AppResult<String> {
    let part =
        |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));
    match a.get("repo").and_then(Value::as_str).map(js_trim) {
        Some(repo) if repo.split_once('/').is_some_and(|(owner, name)| part(owner) && part(name)) => {
            Ok(repo.to_owned())
        }
        _ => Err(AppError::app("bad_request", "repo is a repository's full name, like rohit3a/krnl-os")),
    }
}

#[cfg(test)]
mod tests;
