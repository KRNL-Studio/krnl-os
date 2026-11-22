//! What the GitHub and releases functions share about their tables: a workspace's installations of the GitHub
//! App, a project's repositories and the one a name picks, and the feeds a repository sends to what changed?
//! with the changes on their way there. TS: hub/convex/lib/releaseFeeds.ts:1-66, hub/convex/github.ts:37, :64-74 and
//! :843-856.

use std::collections::{BTreeMap, HashMap};

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, IndexRange, Order, Read, Write};
use serde_json::{json, Value};

use super::github_lib::{gh, GhError, Init};
use super::js::{js_number, js_number_text, js_trim};
use super::{fields, now_ms, str_of};
use crate::outbound::Outbound;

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
    let at = range(Table::ReleaseFeedQueue, "by_feedId_and_state")?;
    let waiting = take(w, &at.eq("feedId", feed_id).eq("state", "waiting"), Order::Asc, usize::MAX)?;
    let stopped = take(w, &at.eq("feedId", feed_id).eq("state", "stopped"), Order::Asc, usize::MAX)?;
    for row in waiting.iter().chain(&stopped) {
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

/// Repository metadata obtained through a verified connecting person's token.
#[derive(Debug)]
pub(crate) struct VerifiedRepository {
    repo: f64,
    installation: f64,
    full_name: String,
    default_branch: String,
    private: bool,
}

/// The installation's repository list proves that it supplies this repository.
#[allow(dead_code, reason = "called by the H2 host after token and workspace authorization")]
pub(crate) fn verify_repository_installation(
    outbound: &Outbound,
    token: &str,
    installation: f64,
    repo: f64,
) -> AppResult<Option<VerifiedRepository>> {
    let mut page = 1;
    loop {
        let path =
            format!("/user/installations/{}/repositories?per_page=100&page={page}", js_number_text(installation));
        let response = match gh(outbound, &path, token, Init::default()) {
            Ok(response) => response,
            Err(GhError::GitHub { status: 404, .. }) => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let bad = || AppError::app("unavailable", "GitHub did not verify the repository installation");
        let rows = response.get("repositories").and_then(Value::as_array).ok_or_else(bad)?;
        if let Some(row) = rows.iter().find(|r| r.get("id").and_then(Value::as_f64) == Some(repo)) {
            return Ok(Some(VerifiedRepository {
                repo,
                installation,
                full_name: row.get("full_name").and_then(Value::as_str).ok_or_else(bad)?.to_owned(),
                default_branch: row.get("default_branch").and_then(Value::as_str).ok_or_else(bad)?.to_owned(),
                private: row.get("private").and_then(Value::as_bool).ok_or_else(bad)?,
            }));
        }
        if rows.len() < 100 {
            return Ok(None);
        }
        page += 1;
    }
}

/// Reconcile singleton rows in the authority transaction. The original row IDs stay live.
pub(super) fn preflight(w: &Write, workspace: &str, verified: &[VerifiedRepository]) -> AppResult<()> {
    for table in [Table::GithubInstallations, Table::GithubRepos, Table::GithubStrays] {
        let mut groups = BTreeMap::<(String, String), Vec<Doc>>::new();
        let rows = w.scan(table, &[("workspaceId", json!(workspace))], Order::Asc, None)?;
        for row in crate::access::take(rows, usize::MAX, |_| true) {
            let (scope, upstream) = match table {
                Table::GithubInstallations => (workspace, "installationId"),
                _ => (str_of(&row, "projectId"), "repoId"),
            };
            let Some(upstream) = row.get(upstream).and_then(Value::as_f64) else { continue };
            groups.entry((scope.to_owned(), js_number(upstream).to_string())).or_default().push(row);
        }
        for ((scope, _), group) in groups.into_iter().filter(|(_, rows)| rows.len() > 1) {
            let keep = str_of(&group[0], "_id");
            match table {
                Table::GithubRepos => {
                    reconcile_installation(w, workspace, &group, verified)?;
                    merge_repo_feeds(w, workspace, &scope, &group)?;
                }
                Table::GithubInstallations
                    if group.iter().any(|row| row.get("suspended") == Some(&Value::Bool(true))) =>
                {
                    w.patch(table, keep, fields(json!({"suspended": true})))?;
                }
                Table::GithubStrays if group.iter().any(|row| row.get("dismissed") == Some(&Value::Bool(true))) => {
                    w.patch(table, keep, fields(json!({"dismissed": true})))?;
                }
                _ => (),
            }
            for duplicate in &group[1..] {
                w.delete(table, str_of(duplicate, "_id"))?;
            }
        }
    }
    Ok(())
}

fn reconcile_installation(w: &Write, workspace: &str, group: &[Doc], verified: &[VerifiedRepository]) -> AppResult<()> {
    let oldest = &group[0];
    if group.iter().all(|row| row.get("installationId") == oldest.get("installationId")) {
        return Ok(());
    }
    let mut live = verified.iter().filter(|proof| {
        oldest.get("repoId").and_then(Value::as_f64) == Some(proof.repo)
            && group.iter().any(|row| row.get("installationId").and_then(Value::as_f64) == Some(proof.installation))
    });
    let proof = live.next().filter(|_| live.next().is_none()).ok_or_else(|| {
        AppError::app("unavailable", "Verify the current GitHub installation before enabling GitHub sync")
    })?;
    let Some(inst) = workspace_installation(w, workspace, proof.installation)? else {
        return Err(AppError::app(
            "unavailable",
            "The verified GitHub installation is not connected to this workspace",
        ));
    };
    // A successful authenticated listing supersedes an old suspension flag for this installation.
    if inst.get("suspended") == Some(&Value::Bool(true)) {
        w.patch(Table::GithubInstallations, str_of(&inst, "_id"), fields(json!({"suspended": false})))?;
    }
    w.patch(
        Table::GithubRepos,
        str_of(oldest, "_id"),
        fields(json!({
            "installationId": js_number(proof.installation),
            "fullName": proof.full_name,
            "defaultBranch": proof.default_branch,
            "private": proof.private,
        })),
    )?;
    Ok(())
}

fn merge_repo_feeds(w: &Write, workspace: &str, project: &str, group: &[Doc]) -> AppResult<()> {
    let repo = str_of(&group[0], "_id");
    let at = range(Table::ReleaseFeeds, "by_githubRepoId_and_productId")?;
    let mut products = BTreeMap::<String, Vec<Doc>>::new();
    for row in group {
        for feed in take(w, &at.eq("githubRepoId", str_of(row, "_id")), Order::Asc, usize::MAX)? {
            if str_of(&feed, "workspaceId") != workspace || str_of(&feed, "projectId") != project {
                return Err(AppError::app(
                    "conflict",
                    "Resolve inconsistent release feeds before enabling GitHub sync",
                ));
            }
            products.entry(str_of(&feed, "productId").to_owned()).or_default().push(feed);
        }
    }
    for feeds in products.values() {
        let keep = str_of(&feeds[0], "_id");
        let last = feeds.iter().filter_map(|feed| feed.get("last")).max_by(|a, b| {
            let at = |value: &Value| value.get("at").and_then(Value::as_f64).unwrap_or_default();
            at(a).total_cmp(&at(b))
        });
        let mut update = fields(json!({"githubRepoId": repo}));
        if let Some(last) = last {
            update.insert("last".into(), last.clone());
        }
        w.patch(Table::ReleaseFeeds, keep, update)?;
        if feeds.len() == 1 {
            continue;
        }
        let hold = sending(w, project)?;
        let queues = range(Table::ReleaseFeedQueue, "by_feedId_and_state")?;
        // The scheduled jobs and late answers still use the same queue and send IDs.
        for feed in feeds {
            let rows = take(w, &queues.eq("feedId", str_of(feed, "_id")), Order::Asc, usize::MAX)?;
            for row in rows {
                if str_of(&row, "workspaceId") != workspace || str_of(&row, "projectId") != project {
                    return Err(AppError::app(
                        "conflict",
                        "Resolve inconsistent release queue rows before enabling GitHub sync",
                    ));
                }
                let mut update = fields(json!({"feedId": keep}));
                let due = row.get("due").and_then(Value::as_f64).unwrap_or_default();
                let existing_hold = row.get("mergeHoldUntil").and_then(Value::as_f64).unwrap_or_default();
                // Before sends had their own rows, a waiting row's due time was the only lease.
                let unrecorded =
                    if row.get("sendId").is_none() && str_of(&row, "state") == "waiting" { due } else { 0.0 };
                let until = hold.unwrap_or_default().max(existing_hold).max(unrecorded);
                if until > now_ms() {
                    update.insert("mergeHoldUntil".into(), js_number(until));
                    if str_of(&row, "state") == "waiting" {
                        update.insert("due".into(), js_number(due.max(until)));
                    }
                }
                w.patch(Table::ReleaseFeedQueue, str_of(&row, "_id"), update)?;
            }
        }
        for duplicate in &feeds[1..] {
            w.delete(Table::ReleaseFeeds, str_of(duplicate, "_id"))?;
        }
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
