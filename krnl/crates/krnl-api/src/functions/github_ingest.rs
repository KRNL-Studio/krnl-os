//! What GitHub's webhook deliveries do, once checked against the webhook secret and cut down by `digest`
//! (github_lib.rs): pull requests and commits that name issues link them and move them along, a release becomes a
//! changelog entry, check suites report on pull requests, and uninstalling the App or taking a repository away from
//! it disconnects what it reached (docs/github.md). A delivery seen before does nothing; each is remembered for a
//! week. Merged pull requests and pushes also go on to the what changed? products that asked for them
//! (release_feeds.rs). TS: hub/convex/github.ts:886-1306

use std::collections::HashSet;

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Write};
use serde_json::{json, Map, Value};

use super::agent_api::names::issue_at;
use super::agent_api::shapes::template;
use super::github::{key_parts, merged_from_github};
use super::github_lib::{
    issue_keys, pull_keys, split_prefix, CheckSuite, Commit, Digest, Pull, PullKeys, Push, Release, RepoRef,
    WebhookText,
};
use super::github_store::{drop_repo, standalone_write, take, workspace_installation};
use super::issues::{add_activity_by, move_from_github, By, GitHubCause};
use super::js::{js_number, js_number_text, truthy};
use super::project_keys::{had_key, projects_with_key, workspace_projects};
use super::release_feeds::{forward_to_releases, take_kept};
use super::{fields, now_ms, str_of};
use crate::access::{live_project, unique};

#[cfg(test)]
mod tests;

/// How long a delivery is remembered. TS: github.ts:35 WEEK
const WEEK: f64 = 7.0 * 24.0 * 60.0 * 60_000.0;
/// How many deliveries past that week one delivery forgets. TS: github.ts:1294 `.take(20)`
const FORGOTTEN: usize = 20;
/// TS: github.ts:930-931
const OPENED: [&str; 3] = ["opened", "reopened", "ready_for_review"];
const EARLY: [&str; 3] = ["triage", "backlog", "todo"];
/// TS: github.ts:1110
const COMMITS_PER_PUSH: usize = 100;
/// TS: github.ts:1147
const ISSUES_PER_RELEASE: usize = 200;

/// A number field of a row (`r.installationId`), compared as JavaScript's `===` compares numbers.
fn number(d: &Doc, key: &str) -> Option<f64> {
    d.get(key).and_then(Value::as_f64)
}

/// The fields of `m` that are set: Convex leaves an undefined one out of a new row.
fn defined(m: &Map<String, Value>) -> Map<String, Value> {
    m.iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.clone(), v.clone())).collect()
}

// TS: hub/server/engine/runtime.ts:97-106 (storedJson). Strip NULs from all string values as they are written.
pub(super) fn stored(mut row: Doc) -> AppResult<Doc> {
    // TS: hub/server/engine/runtime.ts:1471,1494. A split surrogate fails the jsonb write.
    fn clean(value: &mut Value) -> AppResult<()> {
        if split_prefix(value).is_some() {
            return Err(anyhow::anyhow!("GitHub field ends in an unpaired UTF-16 surrogate").into());
        }
        match value {
            Value::Object(fields) => fields.values_mut().try_for_each(clean)?,
            Value::Array(values) => values.iter_mut().try_for_each(clean)?,
            Value::String(s) => s.retain(|c| c != '\0'),
            _ => {}
        }
        Ok(())
    }
    row.values_mut().try_for_each(clean)?;
    Ok(row)
}

/// A repository as the digest names it, as `ctx.runMutation` hands it on: what it left undefined is left out.
fn repo_sent(r: &RepoRef) -> Value {
    let mut out = json!({ "id": js_number(r.id), "fullName": r.full_name });
    if let Some(branch) = &r.default_branch {
        out["defaultBranch"] = json!(branch);
    }
    if let Some(private) = r.private {
        out["private"] = json!(private);
    }
    out
}

/// A pull request's digest as `forwardToReleases` reads it (lib/github.ts:205-223).
fn pull_sent(d: &Pull) -> Value {
    let mut out = json!({
        "kind": "pull", "installationId": js_number(d.installation_id), "repo": repo_sent(&d.repo), "action": d.action,
        "number": js_number(d.number), "title": d.title, "body": d.body, "url": d.url, "branch": d.branch,
        "headSha": d.head_sha, "state": d.state, "at": js_number(d.at),
    });
    if let Some(author) = &d.author {
        out["author"] = json!(author);
    }
    if let Some(at) = d.merged_at {
        out["mergedAt"] = js_number(at);
    }
    if let Some(sha) = &d.merge_sha {
        out["mergeSha"] = json!(sha);
    }
    out
}

fn commit_sent(c: &Commit) -> Value {
    let mut out = json!({ "sha": c.sha, "message": c.message, "url": c.url, "at": js_number(c.at) });
    if let Some(author) = &c.author {
        out["author"] = json!(author);
    }
    out
}

/// A push's digest as `forwardToReleases` reads it (lib/github.ts:224-234).
fn push_sent(d: &Push) -> Value {
    let commits: Vec<Value> = d.commits.iter().map(commit_sent).collect();
    let mut out = json!({ "kind": "push", "installationId": js_number(d.installation_id), "repo": repo_sent(&d.repo),
                          "commits": commits });
    if let Some(branch) = &d.branch {
        out["branch"] = json!(branch);
    }
    if let Some(after) = &d.after {
        out["after"] = json!(after);
    }
    if let Some(dropped) = d.dropped {
        out["dropped"] = json!(dropped);
    }
    if d.capped {
        out["capped"] = json!(true);
    }
    out
}

/// A project a repository is connected to through the installation that sent the delivery, and the row that
/// connects them, as it was before the delivery kept its names current. TS: github.ts:888 Connected
struct Connected {
    row: Doc,
    project: Doc,
}

impl Connected {
    fn project_id(&self) -> &str {
        str_of(&self.project, "_id")
    }
}

/// The projects a repository is connected to, through this installation. Keeps their names current.
// TS: github.ts:890-913 (connected)
fn connected(w: &Write, workspace: Option<&str>, installation_id: f64, repo: &RepoRef) -> AppResult<Vec<Connected>> {
    // A project being deleted is passed over while walking, so it never takes the place of one still here (KOB-35).
    let range = Index::get(Table::GithubRepos, "by_repoId")?.eq("repoId", js_number(repo.id));
    let (rows, _) = take_kept(w, &range, 50, |r| {
        Ok(in_workspace(r, workspace)
            && number(r, "installationId") == Some(installation_id)
            && live_project(w, str_of(r, "projectId"))?.is_some_and(|p| in_workspace(&p, workspace)))
    })?;
    let mut out = Vec::new();
    for row in rows {
        // The walk kept it for its project, in this same write.
        let Some(project) = live_project(w, str_of(&row, "projectId"))? else { continue };
        let mut patch = Map::new();
        if row.get("fullName") != Some(&json!(repo.full_name)) {
            patch.insert("fullName".into(), json!(repo.full_name));
        }
        if let Some(branch) = repo.default_branch.as_ref().filter(|b| !b.is_empty()) {
            if row.get("defaultBranch") != Some(&json!(branch)) {
                patch.insert("defaultBranch".into(), json!(branch));
            }
        }
        if let Some(private) = repo.private {
            if row.get("private") != Some(&json!(private)) {
                patch.insert("private".into(), json!(private));
            }
        }
        if !patch.is_empty() {
            w.patch(Table::GithubRepos, str_of(&row, "_id"), stored(patch)?)?;
        }
        out.push(Connected { row, project });
    }
    Ok(out)
}

/// The issues named by keys, in the projects connected to the repository, each with the connection of the project
/// it is in now. A key elsewhere links nothing. An old key of an issue that moved to another project links it only
/// if that project is connected too.
// TS: github.ts:915-928 (named)
fn named<'p>(w: &Write, places: &'p [Connected], texts: &[Option<&str>]) -> AppResult<Vec<(Doc, &'p Connected)>> {
    let mut out: Vec<(Doc, &Connected)> = Vec::new();
    for k in issue_keys(texts) {
        for place in places {
            if !had_key(w, &place.project, &k.key)? {
                continue;
            }
            let Some(issue) = issue_at(w, place.project_id(), k.number)? else { continue };
            let now = places.iter().find(|p| p.project_id() == str_of(&issue, "projectId"));
            let Some(now) = now else { continue };
            if !out.iter().any(|(o, _)| str_of(o, "_id") == str_of(&issue, "_id")) {
                out.push((issue, now));
            }
        }
    }
    Ok(out)
}

/// A pull request in a repository the App can see but no project is connected to (KOB-128). Merging it moves nothing,
/// so each project with an issue it names says so, with Connect. One row per project and repository: the latest one.
// TS: github.ts:944-984 (strayPull)
fn stray_pull(w: &Write, workspace: Option<&str>, d: &Pull) -> AppResult<()> {
    let keys = issue_keys(&[Some(d.branch.as_str()), Some(d.title.as_str()), Some(d.body.as_str())]);
    if keys.is_empty() {
        return Ok(());
    }
    let inst = installation(w, workspace, d.installation_id)?;
    let Some(inst) = inst.filter(|i| !truthy(i.get("suspended"))) else { return Ok(()) };
    let projects = workspace_projects(w, str_of(&inst, "workspaceId"))?;
    let mut seen: HashSet<String> = HashSet::new();
    for k in &keys {
        for named in projects_with_key(w, &projects, &k.key)? {
            let Some(issue) = issue_at(w, str_of(named, "_id"), k.number)? else { continue };
            // An issue that has moved (KOB-52) is in the project it is in now.
            let Some(project) = live_project(w, str_of(&issue, "projectId"))?.filter(|p| in_workspace(p, workspace))
            else {
                continue;
            };
            let project_id = str_of(&project, "_id");
            if !seen.insert(project_id.to_owned()) {
                continue;
            }
            let row = stored(fields(json!({
                "workspaceId": project.get("workspaceId"),
                "projectId": project_id,
                "installationId": js_number(d.installation_id),
                "repoId": js_number(d.repo.id),
                "repo": d.repo.full_name,
                "number": js_number(d.number),
                "url": d.url,
                "key": format!("{}-{}", template(project.get("key")), template(issue.get("number"))),
                "at": js_number(d.at),
            })))?;
            let at = [("projectId", json!(project_id)), ("repoId", js_number(d.repo.id))];
            match unique(w, Table::GithubStrays, &at)? {
                Some(had) => {
                    w.patch(Table::GithubStrays, str_of(&had, "_id"), row)?;
                }
                None => {
                    w.insert(Table::GithubStrays, row)?;
                }
            }
        }
    }
    Ok(())
}

/// An issue a pull request is linked to, for moving it along once every link is written. TS: github.ts:1052
struct Target<'p> {
    issue_id: String,
    place: &'p Connected,
    fresh: bool,
    closes: bool,
}

// TS: github.ts:986-1108 (onPull)
fn on_pull(w: &Write, workspace: Option<&str>, d: &Pull) -> AppResult<()> {
    let places = connected(w, workspace, d.installation_id, &d.repo)?;
    if places.is_empty() {
        return stray_pull(w, workspace, d);
    }
    // `new Map(places.map(...))`: of two connections of one project, the later one.
    let by_project = |project_id: &str| places.iter().rev().find(|p| p.project_id() == project_id);
    // What the pull request says now. An undefined one is left out of a new link, and taken off one kept up.
    let mut now = fields(json!({
        "repo": d.repo.full_name, "title": d.title, "url": d.url, "author": d.author, "state": d.state,
        "branch": d.branch, "headSha": d.head_sha, "at": js_number(d.at),
    }));
    now.insert("mergedAt".into(), d.merged_at.map_or(Value::Null, js_number));
    // Links made earlier stay linked and keep up, even if the key has left the title since.
    let range = Index::get(Table::GithubLinks, "by_repoId_and_kind_and_number")?
        .eq("repoId", js_number(d.repo.id))
        .eq("kind", "pull")
        .eq("number", js_number(d.number));
    let (had, _) = take_kept(w, &range, 100, |l| Ok(by_project(str_of(l, "projectId")).is_some()))?;
    let reference = format!("{}#{}", d.repo.full_name.as_str(), js_number_text(d.number)).replace('\0', "");
    // What the pull request says now decides whether it finishes an issue, for links made earlier too. A key names the
    // issue it was given to, so an issue that has moved (KOB-52) is found by its old key and its new one alike, and
    // "Refs" by either rules out "Fixes" by the other.
    let issues_of = |keys: &[String], projects: &[&Doc]| -> AppResult<HashSet<String>> {
        let mut out = HashSet::new();
        for k in keys {
            // pullKeys gives only `KEY-N`, which /^(.+)-(\d+)$/ always reads.
            let Some((key, number)) = key_parts(k) else { continue };
            let number: f64 = number.parse().unwrap_or(f64::INFINITY);
            for project in projects {
                if !had_key(w, project, key)? {
                    continue;
                }
                if let Some(issue) = issue_at(w, str_of(project, "_id"), number)? {
                    out.insert(str_of(&issue, "_id").to_owned());
                }
            }
        }
        Ok(out)
    };
    let PullKeys { finishes, part_of } =
        pull_keys(Some(d.branch.as_str()), Some(d.title.as_str()), Some(d.body.as_str()));
    // "Refs" by any key an issue has had holds it back, even one from a project no longer connected here: it can only
    // ever stop an issue finishing. Finishing needs a connected project. A key an issue had before it moved is found as
    // it was then, whatever its old project is called now.
    let mut workspaces: Vec<&str> = Vec::new();
    for p in &places {
        let ws = str_of(&p.project, "workspaceId");
        if !workspaces.contains(&ws) {
            workspaces.push(ws);
        }
    }
    // The connected projects too: a workspace's list stops at 500 projects. A Map by id: each in the place it first
    // had, as it was read last.
    let mut known: Vec<Doc> = Vec::new();
    let mut everywhere = Vec::new();
    for ws in &workspaces {
        everywhere.extend(workspace_projects(w, ws)?);
    }
    for p in everywhere.into_iter().chain(places.iter().map(|p| p.project.clone())) {
        match known.iter_mut().find(|k| str_of(k, "_id") == str_of(&p, "_id")) {
            Some(had) => *had = p,
            None => known.push(p),
        }
    }
    let only = issues_of(&part_of, &known.iter().collect::<Vec<_>>())?;
    // A key a project in the issue's workspace has now names its issue there, as it does everywhere else. Only one no
    // project there has now is read as an old key, and only of an issue that had it. Past the 500-project list, an old
    // key may hold back an issue too, which can only keep it open.
    let current = |ws: &str, key: &str| {
        known.iter().any(|p| str_of(p, "workspaceId") == ws && str_of(p, "key").to_uppercase() == key)
    };
    let held_by_old_key = |issue_id: &str| -> AppResult<bool> {
        let range = Index::get(Table::IssueMoves, "by_issueId")?.eq("issueId", issue_id);
        for moved in take(w, &range, Order::Asc, usize::MAX)? {
            let Some(key) = moved.get("key").and_then(Value::as_str).map(str::to_uppercase) else { continue };
            // `key.replace(/-\d+$/, '')`: the project's key.
            let project_key = match key.rsplit_once('-') {
                Some((project, n)) if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) => project,
                _ => key.as_str(),
            };
            if !key.is_empty() && part_of.contains(&key) && !current(str_of(&moved, "workspaceId"), project_key) {
                return Ok(true);
            }
        }
        Ok(false)
    };
    let mut finishing: HashSet<String> = HashSet::new();
    let connected_projects: Vec<&Doc> = places.iter().map(|p| &p.project).collect();
    for id in issues_of(&finishes, &connected_projects)? {
        if !only.contains(&id) && !held_by_old_key(&id)? {
            finishing.insert(id);
        }
    }
    let login = d.author.as_ref().map(|s| s.as_str().replace('\0', ""));
    let login = login.as_deref();
    let url = d.url.as_str().replace('\0', "");
    let mut linked: HashSet<String> = HashSet::new();
    let mut targets: Vec<Target> = Vec::new();
    for l in &had {
        let Some(issue) = w.get(Table::Issues, str_of(l, "issueId"))? else { continue };
        let closes = finishing.contains(str_of(&issue, "_id"));
        // A link keeps the project whose connection made it, so it keeps up after its issue moves elsewhere. Only the
        // project the issue is in now moves the issue, by its own rules, and only if it is connected here too.
        let mut patch = now.clone();
        patch.insert("closes".into(), json!(closes));
        let same_head = l.get("headSha") == Some(&json!(d.head_sha));
        let checks = l.get("checks").filter(|_| same_head).cloned().unwrap_or(Value::Null);
        patch.insert("checks".into(), checks);
        w.patch(Table::GithubLinks, str_of(l, "_id"), stored(patch)?)?;
        linked.insert(str_of(l, "issueId").to_owned());
        if let Some(place) = by_project(str_of(&issue, "projectId")) {
            targets.push(Target { issue_id: str_of(l, "issueId").to_owned(), place, fresh: false, closes });
        }
    }
    for (issue, place) in named(w, &places, &[Some(d.branch.as_str()), Some(d.title.as_str()), Some(d.body.as_str())])?
    {
        let issue_id = str_of(&issue, "_id");
        if !linked.insert(issue_id.to_owned()) {
            continue;
        }
        let closes = finishing.contains(issue_id);
        let mut link = fields(json!({
            "workspaceId": issue.get("workspaceId"), "projectId": issue.get("projectId"), "issueId": issue_id,
            "repoId": js_number(d.repo.id), "kind": "pull", "number": js_number(d.number),
        }));
        link.extend(defined(&now));
        link.insert("closes".into(), json!(closes));
        w.insert(Table::GithubLinks, stored(link)?)?;
        let body = if closes {
            format!("linked pull request {reference}: {}", d.title.as_str())
        } else {
            format!("linked pull request {reference} (merging it will not close this issue): {}", d.title.as_str())
        };
        add_activity_by(w, issue_id, By::GitHub { login, url: &url }, "change", &body.replace('\0', ""))?;
        targets.push(Target { issue_id: issue_id.to_owned(), place, fresh: true, closes });
    }

    // Forward only: an issue a person has moved on, or back, is left where they put it. Only a pull request that
    // says it finishes an issue moves it.
    for t in &targets {
        if !truthy(t.place.row.get("automation")) || !t.closes {
            continue;
        }
        let Some(issue) = w.get(Table::Issues, &t.issue_id)? else { continue };
        let status = str_of(&issue, "status");
        if d.state == "merged" && (d.action == "closed" || t.fresh) && status != "done" && status != "canceled" {
            let what = format!("pull request {reference} was merged");
            merged_from_github(w, &issue, &GitHubCause { login, url: &url, what: &what })?;
        } else if d.state == "open" && (OPENED.contains(&d.action.as_str()) || t.fresh) && EARLY.contains(&status) {
            let what = format!("pull request {reference} was opened");
            let cause = GitHubCause { login, url: &url, what: &what };
            move_from_github(w, &issue, "in_progress", &cause)?;
        }
    }
    Ok(())
}

// TS: github.ts:1112-1145 (onPush)
fn on_push(w: &Write, workspace: Option<&str>, d: &Push) -> AppResult<()> {
    let places = connected(w, workspace, d.installation_id, &d.repo)?;
    if places.is_empty() {
        return Ok(());
    }
    for c in d.commits.iter().take(COMMITS_PER_PUSH) {
        let found = named(w, &places, &[d.branch.as_ref().map(WebhookText::as_str), Some(c.message.as_str())])?;
        if found.is_empty() {
            continue;
        }
        let range = Index::get(Table::GithubLinks, "by_repoId_and_sha")?
            .eq("repoId", js_number(d.repo.id))
            .eq("sha", json!(c.sha));
        let links = if workspace.is_some() {
            take_kept(w, &range, 100, |row| Ok(in_workspace(row, workspace)))?.0
        } else {
            take(w, &range, Order::Asc, 100)?
        };
        let mut had: HashSet<String> = links.iter().map(|l| str_of(l, "issueId").to_owned()).collect();
        for (issue, _) in &found {
            let issue_id = str_of(issue, "_id");
            if !had.insert(issue_id.to_owned()) {
                continue;
            }
            // TS: hub/convex/github.ts:1137, hub/server/engine/runtime.ts:1471. A split surrogate fails the jsonb insert.
            let first_line = c.message.as_str().split('\n').next().unwrap_or_default();
            let title = WebhookText::slice(first_line, 300);
            let mut link = fields(json!({
                "workspaceId": issue.get("workspaceId"), "projectId": issue.get("projectId"), "issueId": issue_id,
                "repoId": js_number(d.repo.id), "repo": d.repo.full_name, "kind": "commit", "sha": c.sha,
                "title": title, "url": c.url,
                "at": js_number(c.at),
            }));
            if let Some(author) = &c.author {
                link.insert("author".into(), json!(author));
            }
            if let Some(branch) = &d.branch {
                link.insert("branch".into(), json!(branch));
            }
            w.insert(Table::GithubLinks, stored(link)?)?;
        }
    }
    Ok(())
}

/// A semantic receipt commits with its changelog write or queue insertion.
pub(super) fn remember_release(w: &Write, shared: bool, workspace: &str, identity: &Value) -> AppResult<bool> {
    use super::agents::{authority_digest, authority_id};
    use super::delete_forever::release_authority;
    use krnl_store::sync_authority_store::{Action, Command};

    let digest = authority_digest(("github-release/1", workspace, identity))?;
    let key = format!("github-release/1:{}", hex::encode(digest));
    if shared {
        let pin = release_authority(w, workspace)?
            .ok_or_else(|| AppError::app("unavailable", "Release capture needs the workspace authority"))?;
        let command = Command {
            request: authority_id(key.as_bytes())?,
            claimant: authority_digest("github-release/1")?,
            intent: digest,
            resource: key.as_bytes(),
            action: Action::Control,
        };
        return Ok(!w.execute_authority(pin, &command, |_, _| Ok(Value::Null))?.replayed);
    }
    let inserted = w
        .conn()
        .execute("insert or ignore into meta (key,value) values (?1,'seen')", [&key])
        .map_err(anyhow::Error::from)?;
    Ok(inserted == 1)
}

// TS: github.ts:1149-1215 (onRelease)
fn on_release(w: &Write, workspace: Option<&str>, d: &Release) -> AppResult<()> {
    let places = connected(w, workspace, d.installation_id, &d.repo)?;
    // A project being deleted takes nothing more (KOB-35): its entries go with it.
    let range = Index::get(Table::ChangelogEntries, "by_releaseId")?.eq("releaseId", js_number(d.id));
    let (entries, _) = take_kept(w, &range, 50, |e| {
        Ok(in_workspace(e, workspace)
            && e.get("repoId") == Some(&js_number(d.repo.id))
            && live_project(w, str_of(e, "projectId"))?.is_some_and(|p| in_workspace(&p, workspace)))
    })?;
    let revision = if d.action == "edited" {
        json!([d.tag, d.name, d.notes, d.url, d.prerelease, d.previous])
    } else {
        Value::Null
    };
    let identity = json!(["release", js_number(d.repo.id), js_number(d.id), d.action, revision]);
    let workspaces: HashSet<&str> = places
        .iter()
        .map(|place| str_of(&place.project, "workspaceId"))
        .chain(entries.iter().map(|e| str_of(e, "workspaceId")))
        .collect();
    let mut fresh = HashSet::new();
    for ws in workspaces {
        if remember_release(w, workspace.is_some(), ws, &identity)? {
            fresh.insert(ws);
        }
    }
    let entries = entries.iter().filter(|e| fresh.contains(str_of(e, "workspaceId")));
    if d.action == "deleted" {
        for e in entries {
            w.delete(Table::ChangelogEntries, str_of(e, "_id"))?;
        }
        return Ok(());
    }
    if d.action == "edited" {
        for e in entries {
            let edited = fields(json!({ "tag": d.tag, "name": d.name, "notes": d.notes, "url": d.url,
                                        "prerelease": d.prerelease }));
            w.patch(Table::ChangelogEntries, str_of(e, "_id"), stored(edited)?)?;
        }
        return Ok(());
    }
    let already: HashSet<&str> = entries.map(|e| str_of(e, "projectId")).collect();
    for Connected { project, .. } in &places {
        let project_id = str_of(project, "_id");
        if !fresh.contains(str_of(project, "workspaceId")) || already.contains(project_id) {
            continue;
        }
        let range = Index::get(Table::ChangelogEntries, "by_projectId_and_repoId_and_publishedAt")?
            .eq("projectId", project_id)
            .eq("repoId", js_number(d.repo.id))
            .lt("publishedAt", js_number(d.published_at));
        let previous = take(w, &range, Order::Desc, 1)?;
        let since = previous.first().and_then(|p| p.get("publishedAt")).filter(|v| !v.is_null()).cloned();
        // Pull requests merged since the release before this one: what this release shipped. Only issues a pull
        // request finished: one that was part of an issue leaves it unfinished (KOB-70). Links from before that have
        // no `closes` and finished their issue.
        let range = Index::get(Table::GithubLinks, "by_projectId_and_repoId_and_mergedAt")?
            .eq("projectId", project_id)
            .eq("repoId", js_number(d.repo.id))
            .gt("mergedAt", since.unwrap_or(json!(0)))
            .lte("mergedAt", js_number(d.published_at));
        let (merged, _) =
            take_kept(w, &range, ISSUES_PER_RELEASE * 2, |l| Ok(l.get("closes") != Some(&Value::Bool(false))))?;
        let mut issue_ids: Vec<&str> = Vec::new();
        for l in &merged {
            let id = str_of(l, "issueId");
            if !issue_ids.contains(&id) {
                issue_ids.push(id);
            }
        }
        issue_ids.truncate(ISSUES_PER_RELEASE);
        let mut entry = fields(json!({
            "workspaceId": project.get("workspaceId"), "projectId": project_id, "repoId": js_number(d.repo.id),
            "repo": d.repo.full_name, "releaseId": js_number(d.id), "tag": d.tag, "name": d.name, "notes": d.notes,
            "url": d.url, "prerelease": d.prerelease, "publishedAt": js_number(d.published_at), "issueIds": issue_ids,
        }));
        if let Some(author) = &d.author {
            entry.insert("author".into(), json!(author));
        }
        w.insert(Table::ChangelogEntries, stored(entry)?)?;
    }
    Ok(())
}

// TS: github.ts:1217-1243 (onChecks)
fn on_checks(w: &Write, workspace: Option<&str>, d: &CheckSuite) -> AppResult<()> {
    let places = connected(w, workspace, d.installation_id, &d.repo)?;
    if places.is_empty() {
        return Ok(());
    }
    let projects: HashSet<&str> = places.iter().map(Connected::project_id).collect();
    for &number in &d.pulls {
        let range = Index::get(Table::GithubLinks, "by_repoId_and_kind_and_number")?
            .eq("repoId", js_number(d.repo.id))
            .eq("kind", "pull")
            .eq("number", js_number(number));
        let (rows, _) = take_kept(w, &range, 100, |l| {
            let head = l.get("headSha");
            Ok(projects.contains(str_of(l, "projectId")) && (!truthy(head) || head == Some(&json!(d.head_sha))))
        })?;
        for l in rows {
            // Several check suites report on one commit. One failing is enough to fail it; pending never hides a
            // result already in.
            let had = l.get("checks");
            let checks = if had == Some(&json!("failure")) || d.checks == "failure" {
                json!("failure")
            } else if d.checks == "pending" && truthy(had) {
                had.cloned().unwrap_or_default()
            } else {
                json!(d.checks)
            };
            if had != Some(&checks) {
                w.patch(Table::GithubLinks, str_of(&l, "_id"), fields(json!({ "checks": checks })))?;
            }
        }
    }
    Ok(())
}

// TS: github.ts:1245-1261 (onInstallation)
fn on_installation(w: &Write, workspace: Option<&str>, installation_id: f64, action: &str) -> AppResult<()> {
    let inst = installation(w, workspace, installation_id)?;
    let Some(inst) = inst else { return Ok(()) };
    if action != "deleted" {
        let suspended = fields(json!({ "suspended": action == "suspend" }));
        w.patch(Table::GithubInstallations, str_of(&inst, "_id"), suspended)?;
        return Ok(());
    }
    let range = Index::get(Table::GithubRepos, "by_installationId")?.eq("installationId", js_number(installation_id));
    let repos = if workspace.is_some() {
        take_kept(w, &range, usize::MAX, |r| Ok(in_workspace(r, workspace)))?.0
    } else {
        take(w, &range, Order::Asc, 500)?
    };
    for r in repos {
        drop_repo(w, str_of(&r, "_id"))?;
    }
    w.delete(Table::GithubInstallations, str_of(&inst, "_id"))?;
    Ok(())
}

// TS: github.ts:1263-1272 (onReposRemoved)
fn on_repos_removed(w: &Write, workspace: Option<&str>, installation_id: f64, removed: &[f64]) -> AppResult<()> {
    for &repo_id in removed {
        let range = Index::get(Table::GithubRepos, "by_repoId")?.eq("repoId", js_number(repo_id));
        let limit = if workspace.is_some() { usize::MAX } else { 100 };
        let (rows, _) = take_kept(w, &range, limit, |r| {
            Ok(in_workspace(r, workspace) && number(r, "installationId") == Some(installation_id))
        })?;
        for r in rows {
            drop_repo(w, str_of(&r, "_id"))?;
        }
    }
    Ok(())
}

/// One webhook delivery, already checked against the webhook secret and cut down by `digest` (github_lib.rs). A
/// delivery seen before does nothing.
// TS: github.ts:1274-1306 (ingest)
pub(crate) fn ingest(w: &Write, delivery: &str, d: &Digest) -> AppResult<()> {
    standalone_write(w)?;
    ingest_in(w, None, delivery, d)
}

fn in_workspace(row: &Doc, workspace: Option<&str>) -> bool {
    workspace.is_none_or(|workspace| str_of(row, "workspaceId") == workspace)
}

fn installation(w: &Write, workspace: Option<&str>, id: f64) -> AppResult<Option<Doc>> {
    match workspace {
        Some(ws) => workspace_installation(w, ws, id),
        None => unique(w, Table::GithubInstallations, &[("installationId", js_number(id))]),
    }
}

/// Host-only R1 Control effect. The host verifies the caller is the connecting person's
/// token holder under current policy, and binds the verified workspace and digest to the request.
/// Pull/push capture for release sending is handled by the workspace-scoped R6 producer.
#[allow(dead_code, reason = "registered by the H2 authority host")]
pub(crate) fn ingest_authoritative(w: &Write, workspace: &str, delivery: &str, digest: &Digest) -> AppResult<()> {
    let installation_id = match digest {
        Digest::Pull(p) => p.installation_id,
        Digest::Push(p) => p.installation_id,
        Digest::Release(r) => r.installation_id,
        Digest::Checks(c) => c.installation_id,
        Digest::Installation { installation_id, .. } | Digest::Repos { installation_id, .. } => *installation_id,
    };
    let Some(installation) = workspace_installation(w, workspace, installation_id)? else { return Ok(()) };
    if truthy(installation.get("suspended")) && !matches!(digest, Digest::Installation { .. }) {
        return Ok(());
    }
    ingest_in(w, Some(workspace), delivery, digest)
}

fn ingest_in(w: &Write, workspace: Option<&str>, delivery: &str, d: &Digest) -> AppResult<()> {
    let seen = match workspace {
        Some(ws) => Index::get(Table::GithubDeliveries, "by_workspaceId_and_deliveryId")?
            .eq("workspaceId", ws)
            .eq("deliveryId", delivery),
        None => Index::get(Table::GithubDeliveries, "by_deliveryId")?.eq("deliveryId", delivery),
    };
    if !take(w, &seen, Order::Asc, 1)?.is_empty() {
        return Ok(());
    }
    let now = now_ms();
    let mut receipt = fields(json!({ "deliveryId": delivery, "at": js_number(now) }));
    if let Some(ws) = workspace {
        receipt.insert("workspaceId".into(), json!(ws));
    }
    w.insert(Table::GithubDeliveries, stored(receipt)?)?;
    let old = Index::get(Table::GithubDeliveries, "by_at")?.all().lt("at", js_number(now - WEEK));
    let expired = if workspace.is_some() {
        take_kept(w, &old, FORGOTTEN, |row| Ok(in_workspace(row, workspace)))?.0
    } else {
        take(w, &old, Order::Asc, FORGOTTEN)?
    };
    for o in expired {
        w.delete(Table::GithubDeliveries, str_of(&o, "_id"))?;
    }

    match d {
        Digest::Pull(p) => {
            if let Some(workspace) = workspace {
                super::release_feeds::forward_authoritative(w, workspace, &pull_sent(p))?;
            } else {
                forward_to_releases(w, &pull_sent(p))?;
            }
            on_pull(w, workspace, p)
        }
        Digest::Push(p) => {
            if let Some(workspace) = workspace {
                super::release_feeds::forward_authoritative(w, workspace, &push_sent(p))?;
            } else {
                forward_to_releases(w, &push_sent(p))?;
            }
            on_push(w, workspace, p)
        }
        Digest::Release(r) => on_release(w, workspace, r),
        Digest::Checks(c) => on_checks(w, workspace, c),
        Digest::Installation { installation_id, action } => on_installation(w, workspace, *installation_id, action),
        Digest::Repos { installation_id, removed } => on_repos_removed(w, workspace, *installation_id, removed),
    }
}
