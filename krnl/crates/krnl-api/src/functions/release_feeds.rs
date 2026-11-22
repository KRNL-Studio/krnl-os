//! What the KRNL OS GitHub App sends to a linked what changed? product (KOB-44), TS: hub/convex/releaseFeeds.ts.
//! Per repository, merged pull requests or pushes to its default branch. Each change waits in releaseFeedQueue
//! until what changed? answers. While it cannot be reached the change is tried again, five times over about ten
//! hours; then it stops, and an owner or admin can send it again. A try lost with the job that ran it is sent again
//! by the sweep (`releaseFeeds:sweep`, every five minutes).
//!
//! The App's webhook (github_ingest.rs) hands each pull request and push to `forward_to_releases`. The
//! changes and their tries are kept on the device that handled the delivery, while the feeds and the records of the
//! tries sync with the workspace (krnl/DECISIONS.md, the GitHub and release tables).
use std::cell::RefCell;
use std::collections::HashMap;

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::sync_authority_store::{Action, AuthorityPin, Fence, Phase};
use krnl_store::{Cursor, Doc, Index, IndexRange, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::args::{args, id_arg, no_args};
use super::database_relations::random_uuid;
use super::delete_forever::{release_authority, release_authority_step, release_project_idle, release_resource};
use super::github_ingest::stored;
use super::github_lib::split_prefix;
use super::github_store::{drop_feed, project_repos, queued, FEEDS_PER_REPO, QUEUE_MAX, SENDING_MS};
use super::js::{js_len, js_number, js_slice, truthy};
use super::keys::sha256;
use super::scan::take_visible;
use super::what_changed::{js_string, links_of, must_manage, remote, rights, unseal};
use super::{fields, now_ms, str_of, Functions, Job, Jobs, Run};
use crate::access::{live_project, unique};
use crate::rpc::{ActionCtx, Ctx, Reply};
use crate::App;

pub const FUNCTIONS: Functions = &[
    ("releaseFeeds:list", Run::Query(list)),
    ("releaseFeeds:set", Run::Mutation(set)),
    ("releaseFeeds:retry", Run::Mutation(retry)),
];

pub const JOBS: Jobs = &[("releaseFeeds:forward", Job::Action(forward)), ("releaseFeeds:sweep", Job::Mutation(sweep))];

/// How long one try may take before the sweep counts it lost: far beyond what changed?'s 25 seconds.
/// TS: releaseFeeds.ts:28
const LEASE: f64 = 15.0 * 60_000.0;
/// Lost tries the sweep sends again at a time. TS: releaseFeeds.ts:30
const SWEPT: usize = 50;
/// Finished tries the sweep forgets at a time. TS: releaseFeeds.ts:32
const SENDS_SWEPT: usize = 1000;
/// How many times one change goes again because its product's token was being replaced. TS: releaseFeeds.ts:34
const RELINKS: f64 = 3.0;
/// How long to wait before each try after the first, while what changed? cannot be reached. TS: releaseFeeds.ts:36-37
const RETRIES: [f64; 5] = [60_000.0, 5.0 * 60_000.0, 30.0 * 60_000.0, 2.0 * 60.0 * 60_000.0, 8.0 * 60.0 * 60_000.0];
const RETRY_WORDS: [&str; 5] = ["in a minute", "in 5 minutes", "in 30 minutes", "in 2 hours", "in 8 hours"];
/// What what changed? says when it may answer next time. Anything else it says is its answer. TS: releaseFeeds.ts:39
const AGAIN: [&str; 3] = ["service_unreachable", "internal", "rate_limited"];
const UNKNOWN_SEND: &str = "The send outcome is unknown. Reconcile it before retrying.";
/// what changed? reads at most 256 KB in one request. TS: releaseFeeds.ts:42
const BODY_MAX: usize = 200 * 1024;
/// Stopped changes the sweep looks at for a feed that is gone, at a time (not in TS: `forget_orphans`).
const STOPPED_SWEPT: usize = 1000;
const STOPPED_SWEEP_CURSOR: &str = "releaseFeeds:stoppedSweepCursor";

const LINK_CHANGING: &str = "Its link to what changed? was changing, so it goes again with the new one.";

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

/// What one repository sends to a product: nothing, merged pull requests, or pushes to its default branch.
/// TS: releaseFeeds.ts:25, :101
#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Mode {
    Off,
    Pulls,
    Pushes,
}

impl Mode {
    pub(crate) fn of(text: &str) -> Option<Mode> {
        match text {
            "off" => Some(Mode::Off),
            "pulls" => Some(Mode::Pulls),
            "pushes" => Some(Mode::Pushes),
            _ => None,
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Mode::Off => "off",
            Mode::Pulls => "pulls",
            Mode::Pushes => "pushes",
        }
    }
}

/// The first `n` rows of `range`. They are the functions' own bookkeeping, so no viewer's access applies.
fn first(r: &Read, range: &IndexRange, n: usize) -> AppResult<Vec<Doc>> {
    Ok(crate::access::take(r.walk(range, Order::Asc, None)?, n, |_| true))
}

/// lib/scan.ts takeVisible over `range` with a `keep` that reads the store: up to `limit` rows it keeps, and
/// whether more may follow.
pub(crate) fn take_kept(
    r: &Read,
    range: &IndexRange,
    limit: usize,
    keep: impl Fn(&Doc) -> AppResult<bool>,
) -> AppResult<(Vec<Doc>, bool)> {
    let failed: RefCell<Option<AppError>> = RefCell::new(None);
    let walk = r.walk(range, Order::Asc, None)?.take_while(|_| failed.borrow().is_none());
    let anyone = Viewer { user_id: String::new(), memberships: HashMap::new() };
    let policy = |_: &Viewer, d: &Doc| match keep(d) {
        Ok(kept) => kept,
        Err(e) => {
            *failed.borrow_mut() = Some(e);
            false
        }
    };
    let (rows, more) = take_visible(walk, &anyone, limit, &policy, None);
    if let Some(e) = failed.into_inner() {
        return Err(e);
    }
    Ok((rows.into_iter().map(Visible::into_inner).collect(), more))
}

/// `a === b` for the numbers and ids rows hold: a number is the same number however it was written.
fn same(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (Some(Value::Number(x)), Some(Value::Number(y))) => x.as_f64() == y.as_f64(),
        _ => a == b,
    }
}

/// A text field of a link or lease, "" when it is not text.
fn text<'v>(v: &'v Value, k: &str) -> &'v str {
    v.get(k).and_then(Value::as_str).unwrap_or_default()
}

/// `linksOf(project).some((l) => l.productId === productId)`
fn linked(project: &Doc, product_id: &str) -> bool {
    links_of(project).iter().any(|l| l.get("productId").and_then(Value::as_str) == Some(product_id))
}

/// The feed from one repository to one product (`.unique()` on by_githubRepoId_and_productId).
fn feed_of(r: &Read, github_repo_id: &str, product_id: &str) -> AppResult<Option<Doc>> {
    unique(r, Table::ReleaseFeeds, &[("githubRepoId", json!(github_repo_id)), ("productId", json!(product_id))])
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    project_id: String,
    product_id: String,
}

// TS: releaseFeeds.ts:44-66 list: each repository of the project, and what it sends to this product. Null for
// someone who cannot reach the link.
fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: ListArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    Ok(feeds_for(ctx, r, &a.project_id, &a.product_id, None)?.unwrap_or_else(Visible::empty))
}

// TS: releaseFeeds.ts:68-93 feedsFor. The browser's calls and the agent API's share it; `as_member` is an agent.
pub(crate) fn feeds_for(
    ctx: &Ctx,
    r: &Read,
    project_id: &str,
    product_id: &str,
    as_member: Option<&Doc>,
) -> AppResult<Option<Visible<Value>>> {
    // `rights(...).catch(() => null)`: any refusal or failure reads as no access.
    let Ok(rights) = rights(ctx, r, project_id, as_member) else { return Ok(None) };
    if !linked(&rights.project, product_id) {
        return Ok(None);
    }
    let mut out = Vec::new();
    for repo in project_repos(r, project_id)? {
        let feed = feed_of(r, str_of(&repo, "_id"), product_id)?;
        let mode = feed.as_ref().and_then(|f| f.get("mode")).filter(|m| !m.is_null()).cloned();
        let mut row = json!({ "githubRepoId": repo.get("_id"), "fullName": repo.get("fullName"),
            "defaultBranch": repo.get("defaultBranch"), "mode": mode.unwrap_or_else(|| json!("off")) });
        let active = feed.as_ref().filter(|feed| !paused_feed(feed));
        if let Some(last) = active.and_then(|f| f.get("last")).filter(|l| truthy(Some(l))) {
            row["last"] = last.clone();
        }
        let count = |state: &str| -> AppResult<usize> {
            Ok(match active {
                Some(f) => queued(r, str_of(f, "_id"), state)?.len(),
                None => 0,
            })
        };
        row["waiting"] = json!(count("waiting")?);
        row["stopped"] = json!(count("stopped")?);
        out.push(row);
    }
    let mut reply = json!({ "canManage": rights.can_manage, "repos": out });
    let workspace = str_of(&rights.project, "workspaceId");
    if r.sync_capture_device_v2()?.is_some() {
        let local = release_authority(r, workspace).is_ok();
        reply["authorityDevice"] = json!(authority_label(r, workspace)?);
        reply["canRetryHere"] = json!(local);
    }
    Ok(Some(rights.member.map(|_| reply)))
}

fn authority_label(r: &Read, workspace: &str) -> AppResult<String> {
    let key = format!("releaseFeeds:authority:{workspace}");
    let label = r
        .conn()
        .query_row("select value from meta where key = ?1", [key], |row| row.get::<_, String>(0))
        .optional()
        .map_err(anyhow::Error::from)?;
    Ok(label.filter(|label| !label.is_empty()).unwrap_or_else(|| "the workspace authority device".to_owned()))
}

/// H2 calls this after accepting the currently signed pin and device label.
#[allow(dead_code, reason = "used by the H2 signed-policy host")]
pub(crate) fn remember_release_authority_label(w: &Write, workspace: &str, label: &str) -> AppResult<()> {
    w.conn()
        .execute(
            "insert into meta (key,value) values (?1,?2) on conflict(key) do update set value = excluded.value",
            (format!("releaseFeeds:authority:{workspace}"), label),
        )
        .map_err(anyhow::Error::from)?;
    Ok(())
}

/// The feed a call names: a project, one of its products and one of its repositories. TS: releaseFeeds.ts:110
pub(crate) struct FeedArgs<'a> {
    pub project_id: &'a str,
    pub product_id: &'a str,
    pub github_repo_id: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetArgs {
    project_id: String,
    product_id: String,
    github_repo_id: String,
    mode: Mode,
}

// TS: releaseFeeds.ts:95-108 set: chooses what one repository sends to a linked product. Owners and admins only,
// like connecting the repository.
fn set(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    set_from_member(ctx, w, a, None)
}

pub(crate) fn set_from_member(ctx: &Ctx, w: &Write, a: Value, member: Option<&Doc>) -> AppResult<Value> {
    let a: SetArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    id_arg(&a.github_repo_id, Table::GithubRepos, "githubRepoId")?;
    let feed = FeedArgs { project_id: &a.project_id, product_id: &a.product_id, github_repo_id: &a.github_repo_id };
    set_feed_for(ctx, w, &feed, a.mode, member)?;
    Ok(Value::Null)
}

// TS: releaseFeeds.ts:112-146 setFeedFor
pub(crate) fn set_feed_for(ctx: &Ctx, w: &Write, a: &FeedArgs, mode: Mode, as_member: Option<&Doc>) -> AppResult<()> {
    let r = rights(ctx, w, a.project_id, as_member)?;
    must_manage(ctx, w, &r, "Only an owner or admin can choose what GitHub sends")?;
    if !linked(&r.project, a.product_id) {
        return Err(fail("not_found", "This project is not linked to that product"));
    }
    let repo = match w.get(Table::GithubRepos, a.github_repo_id)? {
        Some(repo) if str_of(&repo, "projectId") == a.project_id => repo,
        _ => return Err(fail("not_found", "That repository is not connected to this project")),
    };
    let workspace = str_of(&r.project, "workspaceId");
    if let Some(pin) = release_authority(w, workspace)? {
        release_project_idle(w, pin, a.project_id)?;
        release_authority_step(w, pin, &release_resource(a.project_id), &random_uuid(), Action::Control, |w, _| {
            write_feed(w, &r, a, mode, &repo, true)?;
            Ok(Value::Null)
        })?;
        return Ok(());
    }
    write_feed(w, &r, a, mode, &repo, false)
}

fn write_feed(
    w: &Write,
    r: &super::what_changed::Rights,
    a: &FeedArgs,
    mode: Mode,
    repo: &Doc,
    shared: bool,
) -> AppResult<()> {
    let had = feed_of(w, str_of(repo, "_id"), a.product_id)?;
    if mode == Mode::Off {
        if let Some(feed) = had {
            if !shared {
                drop_feed(w, &feed)?;
            } else if !paused_feed(&feed) {
                // Retain the identity that the authority-local delivery rows refer to.
                w.patch(Table::ReleaseFeeds, str_of(&feed, "_id"), fields(json!({"mode": mode.name()})))?;
            }
        }
        return Ok(());
    }

    let workspace = r.project.get("workspaceId");
    if had.as_ref().is_none_or(paused_feed) {
        // Every change is queued for all of a repository's active products at once.
        let feeds = Index::get(Table::ReleaseFeeds, "by_repoId")?
            .eq("repoId", repo.get("repoId").cloned().unwrap_or(Value::Null));
        let (rows, _) =
            take_kept(w, &feeds, FEEDS_PER_REPO, |f| Ok(f.get("workspaceId") == workspace && !paused_feed(f)))?;
        if rows.len() >= FEEDS_PER_REPO {
            return Err(fail(
                "bad_request",
                format!("{} already sends to {FEEDS_PER_REPO} products. Turn one off first.", str_of(repo, "fullName")),
            ));
        }
    }
    if let Some(feed) = had {
        let id = str_of(&feed, "_id");
        if paused_feed(&feed) {
            w.patch(Table::ReleaseFeeds, id, fields(json!({"mode":mode.name()})))?;
            for row in queued(w, id, "waiting")? {
                if row.get("sendId").and_then(Value::as_str).is_none() {
                    let delay =
                        row.get("due").and_then(Value::as_f64).map_or(0.0, |due| (due - now_ms() - LEASE).max(0.0));
                    crate::scheduler::run_after(w, delay, "releaseFeeds:forward", json!({"queueId":row["_id"]}))?;
                }
            }
        } else if str_of(&feed, "mode") != mode.name() {
            w.patch(Table::ReleaseFeeds, id, fields(json!({"mode":mode.name(), "last":null})))?;
        }
    } else {
        w.insert(
            Table::ReleaseFeeds,
            fields(json!({
                "workspaceId": workspace,
                "projectId": a.project_id,
                "productId": a.product_id,
                "githubRepoId": repo.get("_id"),
                "repoId": repo.get("repoId"),
                "mode": mode.name(),
                "addedBy": r.member.get().get("_id"),
            })),
        )?;
    }
    Ok(())
}

fn paused_feed(feed: &Doc) -> bool {
    str_of(feed, "mode") == Mode::Off.name()
}

/// A key of the digest, or of one of its objects, when it is there.
fn put(to: &mut Map<String, Value>, key: &str, value: Option<&Value>) {
    if let Some(v) = value {
        to.insert(key.into(), v.clone());
    }
}

/// `x ?? y`: `x` unless it is null or not there.
fn given(x: Option<&Value>) -> Option<&Value> {
    x.filter(|v| !v.is_null())
}

// TS: releaseFeeds.ts:170-199 captureOf: what a pull request's or push's digest (lib/github.ts `Digest`) gives a
// product, in what changed?'s capture shape, or None when it gives nothing.
fn capture_of(d: &Value, default_branch: Option<&Value>) -> Option<Value> {
    let repository = d.get("repo").and_then(|r| r.get("fullName"));
    let mut capture = Map::new();
    put(&mut capture, "repository", repository);
    if d.get("kind").and_then(Value::as_str) == Some("pull") {
        if d.get("action").and_then(Value::as_str) != Some("closed")
            || d.get("state").and_then(Value::as_str) != Some("merged")
        {
            return None;
        }
        let mut pull = Map::new();
        for key in ["number", "title", "body", "url"] {
            put(&mut pull, key, d.get(key));
        }
        put(&mut pull, "mergedAt", given(d.get("mergedAt")).or(d.get("at")));
        for key in ["author", "mergeSha"] {
            if truthy(d.get(key)) {
                put(&mut pull, key, d.get(key));
            }
        }
        capture.insert("event".into(), json!("pull"));
        capture.insert("pull".into(), Value::Object(pull));
        return Some(Value::Object(capture));
    }
    // A work branch is not a change yet: its commits arrive again when it is merged.
    let branch = d.get("branch");
    let commits = d.get("commits").and_then(Value::as_array);
    if !truthy(branch) || branch != default_branch || commits.is_none_or(Vec::is_empty) {
        return None;
    }
    // The digest keeps 100 commits and counts the rest, so what changed? can say some were left out, and that GitHub
    // may have left out more.
    capture.insert("event".into(), json!("push"));
    put(&mut capture, "commits", d.get("commits"));
    capture.insert("dropped".into(), given(d.get("dropped")).cloned().unwrap_or_else(|| json!(0)));
    if truthy(d.get("capped")) {
        capture.insert("capped".into(), json!(true));
    }
    Some(fit(Value::Object(capture)))
}

/// How many bytes `x` takes as JSON. TS: releaseFeeds.ts:201-202
fn size(x: &Value) -> usize {
    fn surrogate_overhead(value: &Value) -> usize {
        if let Some(prefix) = split_prefix(value) {
            // JSON.stringify writes the high surrogate as a six-byte \uXXXX escape.
            return krnl_mcp::js_text(value).len() - krnl_mcp::js_text(&json!(prefix)).len() - 6;
        }
        match value {
            Value::Object(fields) => fields.values().map(surrogate_overhead).sum(),
            Value::Array(values) => values.iter().map(surrogate_overhead).sum(),
            _ => 0,
        }
    }
    krnl_mcp::js_text(x).len() - surrogate_overhead(x)
}

/// The push with each commit's message replaced by `message` of it (`{ ...c, message }`).
fn messages(capture: &Value, message: impl Fn(&Value) -> Value) -> Value {
    let mut out = capture.clone();
    if let Some(commits) = capture.get("commits").and_then(Value::as_array) {
        let commits: Vec<Value> = commits
            .iter()
            .map(|c| match c {
                Value::Object(fields) => {
                    let mut c = fields.clone();
                    c.insert("message".into(), message(c.get("message").unwrap_or(&Value::Null)));
                    Value::Object(c)
                }
                other => other.clone(),
            })
            .collect();
        out["commits"] = json!(commits);
    }
    out
}

// TS: releaseFeeds.ts:204-210 fit: a push that would take what changed? past BODY_MAX has each commit message cut
// to an even share of the room.
fn fit(capture: Value) -> Value {
    if size(&capture) <= BODY_MAX {
        return capture;
    }
    let rest = size(&messages(&capture, |_| json!("")));
    let count = capture.get("commits").and_then(Value::as_array).map_or(0, Vec::len);
    let share = ((BODY_MAX as f64 - rest as f64) / count as f64).floor().max(200.0) as usize;
    messages(&capture, |m| cut(m, share))
}

// TS: releaseFeeds.ts:212-220 cut: `text`, shortened until it takes at most `max` bytes in JSON. Never splits a
// character in two: drop a lone high surrogate after each slice, including one already in the digest.
fn cut(message: &Value, max: usize) -> Value {
    let bytes = size(message);
    if bytes <= max {
        return message.clone();
    }
    let text = if let Some(prefix) = split_prefix(message) {
        let n = ((js_len(prefix) + 1) * max) / bytes;
        js_slice(prefix, n)
    } else if let Some(text) = message.as_str() {
        text
    } else {
        return message.clone();
    };
    let mut t = text.to_owned();
    while !t.is_empty() && size(&json!(t)) > max {
        let n = ((js_len(&t) * max) as f64 / size(&json!(t)) as f64).floor() as usize;
        t = js_slice(&t, n).to_owned();
    }
    json!(t)
}

// TS: releaseFeeds.ts:222-245 forwardToReleases: called from the App's webhook for every pull request and push (the
// digest, lib/github.ts `Digest`): queues the change for each product that asked for this kind of change from this
// repository.
pub(crate) fn forward_to_releases(w: &Write, d: &Value) -> AppResult<()> {
    if w.sync_capture_device_v2()?.is_some() {
        return Err(fail("unavailable", "Release capture needs the workspace authority"));
    }
    forward_in(w, None, d)
}

/// Called by the signed workspace authority in the delivery receipt transaction.
#[allow(dead_code, reason = "used by the H2 signed delivery adapter")]
pub(crate) fn forward_authoritative(w: &Write, workspace: &str, d: &Value) -> AppResult<()> {
    release_authority(w, workspace)?
        .ok_or_else(|| fail("unavailable", "Release capture needs the workspace authority"))?;
    forward_in(w, Some(workspace), d)
}

fn forward_in(w: &Write, workspace: Option<&str>, d: &Value) -> AppResult<()> {
    let repo = d.get("repo");
    let repo_id = repo.and_then(|r| r.get("id")).cloned().unwrap_or(Value::Null);
    let installation = d.get("installationId");
    let push = d.get("kind").and_then(Value::as_str) == Some("push");
    // The default branch GitHub signed into this delivery, which already follows a rename. The one saved here is
    // updated only after this delivery (github.onPush), so it is the fallback.
    let mut branch = repo.and_then(|r| r.get("defaultBranch")).cloned();
    if !truthy(branch.as_ref()) && push {
        // Saved by the installation that sent it, for a project still here: one being deleted is no longer kept
        // current.
        let saved = Index::get(Table::GithubRepos, "by_repoId")?.eq("repoId", repo_id.clone());
        let (rows, _) = take_kept(w, &saved, 1, |r| {
            Ok(workspace.is_none_or(|ws| str_of(r, "workspaceId") == ws)
                && same(r.get("installationId"), installation)
                && live_project(w, str_of(r, "projectId"))?.is_some())
        })?;
        branch = rows.first().and_then(|r| r.get("defaultBranch")).cloned();
    }
    if let Some(capture) = capture_of(d, branch.as_ref()) {
        let source = if push {
            let head = d.get("after").cloned().unwrap_or_else(|| {
                let commits: Vec<&Value> = d
                    .get("commits")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|c| c.get("sha"))
                    .collect();
                json!([
                    commits,
                    d.get("dropped").and_then(Value::as_u64).unwrap_or_default(),
                    d.get("capped").and_then(Value::as_bool).unwrap_or_default()
                ])
            });
            json!(["push", d.get("branch"), head])
        } else {
            json!(["pull", d.get("number")])
        };
        queue_feeds(w, workspace, installation, &repo_id, if push { "pushes" } else { "pulls" }, &source, capture)?;
    }
    Ok(())
}

// TS: releaseFeeds.ts:249-286 queueFeeds: queues `capture` for each feed of the repository that wants it, at most
// FEEDS_PER_REPO, which `set` keeps to.
fn queue_feeds(
    w: &Write,
    workspace: Option<&str>,
    installation: Option<&Value>,
    repo_id: &Value,
    want: &str,
    source: &Value,
    capture: Value,
) -> AppResult<()> {
    let feeds = Index::get(Table::ReleaseFeeds, "by_repoId")?.eq("repoId", repo_id.clone());
    let (rows, truncated) = take_kept(w, &feeds, FEEDS_PER_REPO, |feed| {
        if workspace.is_some_and(|ws| str_of(feed, "workspaceId") != ws)
            || feed.get("mode").and_then(Value::as_str) != Some(want)
        {
            return Ok(false);
        }
        // A project being deleted for good takes nothing more (KOB-35).
        if live_project(w, str_of(feed, "projectId"))?.is_none() {
            return Ok(false);
        }
        // The same repository can be installed for two workspaces: only the installation that sent it counts.
        let repo = w.get(Table::GithubRepos, str_of(feed, "githubRepoId"))?;
        Ok(repo.is_some_and(|r| same(r.get("installationId"), installation) && same(r.get("repoId"), Some(repo_id))))
    })?;
    if truncated {
        tracing::error!(
            "[releaseFeeds] repository {} sends to more than {FEEDS_PER_REPO} products",
            js_string(repo_id)
        );
    }
    let now = now_ms();
    for feed in rows {
        let feed_id = str_of(&feed, "_id");
        let held = queued(w, feed_id, "waiting")?.len() + queued(w, feed_id, "stopped")?.len();
        if held >= QUEUE_MAX {
            let message = format!(
                "{QUEUE_MAX} changes are already waiting for what changed?, so this one was not sent. Import it from GitHub in what changed?."
            );
            note(w, feed_id, now, false, &message)?;
            continue;
        }
        let product = str_of(&feed, "productId");
        let project = w.get(Table::Projects, str_of(&feed, "projectId"))?;
        let link = project
            .as_ref()
            .and_then(|p| links_of(p).iter().find(|l| l.get("productId").and_then(Value::as_str) == Some(product)));
        let identity = json!(["capture", repo_id, link.and_then(|l| l.get("origin")), product, source]);
        if !super::github_ingest::remember_release(w, workspace.is_some(), str_of(&feed, "workspaceId"), &identity)? {
            continue;
        }
        let data = stored(fields(json!({
            "workspaceId": feed.get("workspaceId"),
            "projectId": feed.get("projectId"),
            "feedId": feed_id,
            "capture": capture,
            "state": "waiting",
            "tries": 0,
            "due": js_number(now + LEASE),
        })))?;
        let queue_id = if workspace.is_some() {
            w.project_locally(|w| w.insert(Table::ReleaseFeedQueue, data))?
        } else {
            w.insert(Table::ReleaseFeedQueue, data)?
        };
        crate::scheduler::run_after(w, 0.0, "releaseFeeds:forward", json!({ "queueId": queue_id }))?;
    }
    Ok(())
}

/// Where one queued change goes (TS begin's `Link`), with the workspace whose key opens its token (D5).
struct Link {
    workspace_id: String,
    project_id: String,
    product_id: String,
    origin: String,
    credential: String,
}

/// What `begin` found.
enum Begun {
    /// It is sent or stopped.
    Nothing,
    /// Its feed or link went first.
    Gone,
    Go {
        link: Link,
        capture: Value,
        send_id: String,
        shared: Option<Box<(AuthorityPin, Fence)>>,
    },
}

// TS: releaseFeeds.ts begin: record the send before calling the provider. An unresolved send cannot begin again.
fn begin(w: &Write, queue_id: &str) -> AppResult<Begun> {
    let Some(row) = w.get(Table::ReleaseFeedQueue, queue_id)? else { return Ok(Begun::Nothing) };
    if row.get("state").and_then(Value::as_str) != Some("waiting") || row.get("sendId").is_some_and(Value::is_string) {
        return Ok(Begun::Nothing);
    }
    if row.get("mergeHoldUntil").and_then(Value::as_f64).is_some_and(|until| until > now_ms()) {
        return Ok(Begun::Nothing);
    }
    let feed = w.get(Table::ReleaseFeeds, str_of(&row, "feedId"))?;
    if feed.as_ref().is_some_and(paused_feed) {
        return Ok(Begun::Nothing);
    }
    // A project being deleted sends nothing more: its changes are forgotten with it (KOB-35).
    let project = match &feed {
        Some(f) => live_project(w, str_of(f, "projectId"))?,
        None => None,
    };
    let link = match (&feed, &project) {
        (Some(f), Some(p)) => links_of(p).iter().find(|l| l.get("productId") == f.get("productId")).cloned(),
        _ => None,
    };
    let (Some(feed), Some(project), Some(link)) = (feed, project, link) else { return Ok(Begun::Gone) };
    let workspace = str_of(&project, "workspaceId");
    let project_id = str_of(&feed, "projectId");
    let pin = release_authority(w, workspace)?;
    let mut credential = text(&link, "credential").to_owned();
    let (send_id, shared) = if let Some(pin) = pin {
        if w.get(Table::Workspaces, workspace)?.is_none_or(|ws| truthy(ws.get("deletion"))) {
            return Ok(Begun::Nothing);
        }
        let resource = release_resource(project_id);
        if w.authority_reservation(pin.workspace, &resource)?.is_some_and(|r| r.phase != Phase::Finished) {
            return Ok(Begun::Nothing);
        }
        if credential.is_empty() {
            credential = local_feed_credential(w, project_id, &link)?.unwrap_or_default();
        }
        let generation = w.authority_reservation(pin.workspace, &resource)?.map_or(0, |r| r.fence.generation);
        let nonce = format!("{queue_id}:{}", generation + 1);
        let reserve = release_authority_step(
            w,
            pin,
            &resource,
            &nonce,
            Action::Reserve { expected_generation: generation },
            |_, _| Ok(Value::Null),
        )?;
        let fence = reserve.reply.reservation.expect("release send reservation").fence;
        let started = release_authority_step(w, pin, &resource, &nonce, Action::Start(fence), |w, _| {
            Ok(json!(mark_sending(w, &row, project_id, Some(fence))?))
        })?;
        if started.replayed {
            return Ok(Begun::Nothing);
        }
        let id = started.reply.result.as_str().expect("release send ID").to_owned();
        (id, Some(Box::new((pin, fence))))
    } else {
        (mark_sending(w, &row, project_id, None)?, None)
    };
    let link = Link {
        workspace_id: workspace.to_owned(),
        project_id: project_id.to_owned(),
        product_id: str_of(&feed, "productId").to_owned(),
        origin: text(&link, "origin").to_owned(),
        credential,
    };
    Ok(Begun::Go { link, capture: row.get("capture").cloned().unwrap_or(Value::Null), send_id, shared })
}

fn local_feed_credential(r: &Read, project: &str, link: &Value) -> AppResult<Option<String>> {
    Ok(r.conn()
        .query_row(
            "select credential from productCredentials where integration = 'releases'
         and ownerId = ?1 and productId = ?2 and origin = ?3",
            (project, text(link, "productId"), text(link, "origin")),
            |row| row.get(0),
        )
        .optional()
        .map_err(anyhow::Error::from)?)
}

fn mark_sending(w: &Write, row: &Doc, project_id: &str, fence: Option<Fence>) -> AppResult<String> {
    let now = now_ms();
    let mut send = json!({
        "workspaceId": row.get("workspaceId"),
        "projectId": project_id,
        "until": js_number(now + SENDING_MS),
    });
    if let Some(fence) = fence {
        send["authorityEpoch"] = json!(fence.epoch);
    }
    let send_id = w.insert(Table::ReleaseSends, fields(send))?;
    update_queue(
        w,
        str_of(row, "_id"),
        fields(json!({
            "due": js_number(now + LEASE), "sendId": send_id,
        })),
    )?;
    Ok(send_id)
}

/// What what changed? said (TS `Said`).
enum Said {
    Ok(Option<Value>),
    No { again: bool, message: String },
    Unknown,
}

// TS: releaseFeeds.ts:325-334 opened: the product's token, or why it cannot be read: the encryption key is missing
// or was changed, or the credential is sealed for another project.
fn opened(app: &App, workspace_id: &str, credential: &str, project_id: &str) -> Result<String, String> {
    match unseal(app, workspace_id, credential, project_id) {
        Ok(token) => Ok(token),
        Err(AppError::App { message, .. } | AppError::AppWithData { message, .. }) => Err(message),
        Err(_) => Err("KRNL OS could not read its link to what changed?. Link the product again.".into()),
    }
}

/// Where a try went, as one hash of the product's address and token. TS: releaseFeeds.ts:336-337
fn destination(origin: &str, token: &str) -> String {
    sha256(&format!("{origin}\n{token}"))
}

// TS: releaseFeeds.ts:339-363 call: one command to the product's what changed?, as GitHub, and what it said.
fn call(app: &App, t: &Link, token: &str, command: &str, mut args: Map<String, Value>) -> AppResult<Said> {
    args.insert("productId".into(), json!(t.product_id));
    let body = json!({ "command": command, "args": args, "productId": t.product_id, "maxRole": "editor",
        "actor": { "id": "github", "name": "GitHub" } });
    match remote(app, &t.origin, token, &body) {
        Ok(result) => {
            if truthy(result.get("ok")) {
                return Ok(Said::Ok(result.get("data").cloned()));
            }
            let error = result.get("error");
            let again = error.and_then(|e| e.get("code")).and_then(Value::as_str).is_some_and(|c| AGAIN.contains(&c));
            let message = match error.and_then(|e| e.get("message")) {
                None | Some(Value::Null) => "what changed? refused it.".to_owned(),
                Some(Value::String(m)) => m.clone(),
                // `answered` takes `message: v.string()`, so the job fails there, as the TS does.
                Some(_) => {
                    return Err(AppError::Internal(anyhow::anyhow!(
                        "ArgumentValidationError: what changed? answered a message that is not text"
                    )))
                }
            };
            Ok(Said::No { again, message })
        }
        Err(_) => Ok(Said::Unknown),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QueueArgs {
    queue_id: String,
}

// TS: releaseFeeds.ts:365-393 forward
fn forward(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: QueueArgs = args(a)?;
    id_arg(&a.queue_id, Table::ReleaseFeedQueue, "queueId")?;
    let (link, capture, send_id, shared) = match ctx.write(|w| begin(w, &a.queue_id))? {
        Begun::Nothing => return Ok(Value::Null),
        Begun::Gone => {
            ctx.write(|w| forget(w, &a.queue_id))?;
            return Ok(Value::Null);
        }
        Begun::Go { link, capture, send_id, shared } => (link, capture, send_id, shared),
    };
    // A token that cannot be read is not sent, and nothing left waiting would read it any better.
    let open = opened(ctx.app, &link.workspace_id, &link.credential, &link.project_id);
    let said = match &open {
        Ok(token) => call(ctx.app, &link, token, "github.capture", Map::from_iter([("capture".to_owned(), capture)]))?,
        Err(message) => Said::No { again: false, message: message.clone() },
    };
    // Where it went, so a refusal from a link since replaced is sent again with the new one.
    let used = match &open {
        Ok(token) => destination(&link.origin, token),
        Err(_) => String::new(),
    };
    let (ok, message, again, uncertain) = match said {
        Said::Ok(data) => (true, delivered(data.as_ref()), false, false),
        Said::No { again, message } => (false, message, again, shared.is_some() && again),
        Said::Unknown => (false, UNKNOWN_SEND.to_owned(), false, true),
    };
    let answer =
        Answer { queue_id: &a.queue_id, send_id: &send_id, used: &used, at: now_ms(), ok, message: &message, again };
    ctx.write(|w| match shared {
        Some(fence) => settle_authoritative(ctx.app, w, &link.project_id, *fence, &answer, uncertain),
        None if uncertain => stop_unresolved_answer(w, &answer),
        None => answered(ctx.app, w, &answer),
    })?;
    Ok(Value::Null)
}

fn update_queue(w: &Write, id: &str, change: Doc) -> AppResult<()> {
    if w.sync_capture_device_v2()?.is_some() {
        w.project_locally(|w| w.patch(Table::ReleaseFeedQueue, id, change))?;
    } else {
        w.patch(Table::ReleaseFeedQueue, id, change)?;
    }
    Ok(())
}

fn delete_queue(w: &Write, id: &str) -> AppResult<()> {
    if w.sync_capture_device_v2()?.is_some() {
        w.project_locally(|w| w.delete(Table::ReleaseFeedQueue, id))?;
    } else {
        w.delete(Table::ReleaseFeedQueue, id)?;
    }
    Ok(())
}

// TS: releaseFeeds.ts:395-402 forget
fn forget(w: &Write, queue_id: &str) -> AppResult<()> {
    if w.get(Table::ReleaseFeedQueue, queue_id)?.is_some() {
        delete_queue(w, queue_id)?;
    }
    Ok(())
}

/// What a try of one change heard (TS answered's arguments).
struct Answer<'a> {
    queue_id: &'a str,
    send_id: &'a str,
    used: &'a str,
    at: f64,
    ok: bool,
    message: &'a str,
    again: bool,
}

fn settle_authoritative(
    app: &App,
    w: &Write,
    project: &str,
    (pin, fence): (AuthorityPin, Fence),
    answer: &Answer<'_>,
    uncertain: bool,
) -> AppResult<()> {
    let resource = release_resource(project);
    let action = if uncertain { Action::Report(fence) } else { Action::FinishConfirmed(fence) };
    release_authority_step(w, pin, &resource, answer.send_id, action, |w, _| {
        if uncertain {
            stop_unresolved_answer(w, answer)?;
        } else {
            answered(app, w, answer)?;
            if w.get(Table::ReleaseSends, answer.send_id)?.is_some() {
                w.delete(Table::ReleaseSends, answer.send_id)?;
            }
        }
        Ok(Value::Null)
    })?;
    Ok(())
}

fn stop_unresolved_answer(w: &Write, answer: &Answer<'_>) -> AppResult<()> {
    if let Some(row) = w.get(Table::ReleaseFeedQueue, answer.queue_id)?.filter(|row| {
        row.get("state").and_then(Value::as_str) == Some("waiting")
            && row.get("sendId").and_then(Value::as_str) == Some(answer.send_id)
    }) {
        stop_unresolved(w, &row, answer.at)?;
    }
    Ok(())
}

// TS: releaseFeeds.ts stopUncertain
fn stop_unresolved(w: &Write, row: &Doc, at: f64) -> AppResult<()> {
    update_queue(w, str_of(row, "_id"), fields(json!({"state":"stopped"})))?;
    note(w, str_of(row, "feedId"), at, false, UNKNOWN_SEND)
}

// TS: releaseFeeds.ts answered: a confirmed reply either settles the change or releases it for retry.
fn answered(app: &App, w: &Write, a: &Answer) -> AppResult<()> {
    // Keep legacy holds for retryable refusals until SENDING_MS has passed.
    if (a.ok || !a.again) && w.get(Table::ReleaseSends, a.send_id)?.is_some() {
        w.delete(Table::ReleaseSends, a.send_id)?;
    }
    let Some(row) = w.get(Table::ReleaseFeedQueue, a.queue_id)? else { return Ok(()) };
    let feed_id = str_of(&row, "feedId");
    // A change that got there is done with, whichever try took it, even after a newer try's refusal stopped it.
    if a.ok {
        delete_queue(w, a.queue_id)?;
        return note(w, feed_id, a.at, true, a.message);
    }
    if row.get("state").and_then(Value::as_str) != Some("waiting") {
        return Ok(());
    }
    // A legacy overlapping try can answer after a newer one. The newer try's answer decides.
    if truthy(row.get("sendId")) && row.get("sendId").and_then(Value::as_str) != Some(a.send_id) {
        return Ok(());
    }
    update_queue(w, a.queue_id, fields(json!({"sendId":null})))?;
    let mut message = a.message.to_owned();
    let relinks = given(row.get("relinks")).and_then(Value::as_f64).unwrap_or(0.0);
    let tries = row.get("tries").and_then(Value::as_f64).unwrap_or(0.0);
    let changing = if a.again { None } else { link_changing(app, w, feed_id, a.used)? };
    let relinked_for = row.get("relinkedFor").and_then(Value::as_str);
    let resend = |w: &Write, delay: f64| {
        crate::scheduler::run_after(w, delay, "releaseFeeds:forward", json!({ "queueId": a.queue_id })).map(|_| ())
    };
    match &changing {
        Some(c) if relinked_for == Some(c.change.as_str()) => {
            // Another try refused during a change to the link it already goes again for, such as a late job begun
            // after the sweep's: that change counts once, and it still goes again once the change is done.
            update_queue(w, a.queue_id, fields(json!({ "due": js_number(now_ms() + c.wait + LEASE) })))?;
            message = format!("{} {LINK_CHANGING}", a.message);
        }
        Some(c) if relinks < RELINKS => {
            // Refused while its product's token was being replaced, or with a token since replaced: re-enabling a
            // product revokes its old token before saving the new one. It goes again with the new one and counts as
            // no try.
            update_queue(
                w,
                a.queue_id,
                fields(json!({ "due": js_number(now_ms() + c.wait + LEASE), "relinks": js_number(relinks + 1.0),
                    "relinkedFor": c.change })),
            )?;
            resend(w, c.wait)?;
            message = format!("{} {LINK_CHANGING}", a.message);
        }
        _ if a.again && tries < RETRIES.len() as f64 => {
            let i = tries as usize;
            update_queue(
                w,
                a.queue_id,
                fields(json!({ "tries": js_number(tries + 1.0), "due": js_number(now_ms() + RETRIES[i] + LEASE) })),
            )?;
            resend(w, RETRIES[i])?;
            message = format!("{} Trying again {}.", a.message, RETRY_WORDS[i]);
        }
        _ => {
            update_queue(w, a.queue_id, fields(json!({ "state": "stopped" })))?;
        }
    }
    note(w, feed_id, a.at, false, &message)
}

/// How long until a change can go again with its product's link as it now is, and which change to the link that is.
struct Changing {
    wait: f64,
    change: String,
}

// TS: releaseFeeds.ts:463-487 linkChanging: when the product's link is being replaced or was replaced after the try
// began, until the change is done, or now. None when it is the same link, or one that cannot be read.
fn link_changing(app: &App, w: &Write, feed_id: &str, used: &str) -> AppResult<Option<Changing>> {
    let Some(feed) = w.get(Table::ReleaseFeeds, feed_id)? else { return Ok(None) };
    let Some(project) = live_project(w, str_of(&feed, "projectId"))? else { return Ok(None) };
    // A lease names the product whose link it changes. One that names none may still replace this one's: an enable
    // that finds the product by its address, or one an earlier version began.
    if let Some(held) = project.get("whatChangedLease").filter(|h| truthy(Some(h))) {
        let until = held.get("until").and_then(Value::as_f64);
        let product = held.get("productId");
        if let Some(until) = until.filter(|u| *u > now_ms()) {
            if !truthy(product) || product == feed.get("productId") {
                return Ok(Some(Changing { wait: until - now_ms(), change: text(held, "id").to_owned() }));
            }
        }
    }
    let Some(link) = links_of(&project).iter().find(|l| l.get("productId") == feed.get("productId")) else {
        return Ok(None);
    };
    let Ok(token) = opened(app, str_of(&project, "workspaceId"), text(link, "credential"), str_of(&project, "_id"))
    else {
        return Ok(None);
    };
    let now = destination(text(link, "origin"), &token);
    // A saved link is named by the change that saved it, as that change was named while it went on, so the two are
    // one change, and a link back to an earlier address is a new one. A link saved before changes were named goes by
    // where it goes.
    if now == used {
        return Ok(None);
    }
    let change = link.get("change").and_then(Value::as_str).map_or_else(|| format!("link {now}"), str::to_owned);
    Ok(Some(Changing { wait: 0.0, change }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RetryArgs {
    project_id: String,
    product_id: String,
    github_repo_id: String,
}

// TS: releaseFeeds.ts:489-494 retry: sends again every change a repository stopped trying to send to the product.
// Owners and admins only.
fn retry(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: RetryArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    id_arg(&a.github_repo_id, Table::GithubRepos, "githubRepoId")?;
    let feed = FeedArgs { project_id: &a.project_id, product_id: &a.product_id, github_repo_id: &a.github_repo_id };
    Ok(json!(retry_feed_for(ctx, w, &feed, None)?))
}

// TS: releaseFeeds.ts:496-518 retryFeedFor
pub(crate) fn retry_feed_for(ctx: &Ctx, w: &Write, a: &FeedArgs, as_member: Option<&Doc>) -> AppResult<usize> {
    let r = rights(ctx, w, a.project_id, as_member)?;
    must_manage(ctx, w, &r, "Only an owner or admin can send changes again")?;
    let workspace = str_of(&r.project, "workspaceId");
    let shared = w.sync_capture_device_v2()?.is_some();
    if shared && release_authority(w, workspace).is_err() {
        let device = authority_label(w, workspace)?;
        return Err(AppError::AppWithData {
            code: "retry_on_device",
            message: format!("Retry on {device}"),
            data: vec![("device", json!(device))],
        });
    }
    let feed = match feed_of(w, a.github_repo_id, a.product_id)? {
        Some(feed) if str_of(&feed, "projectId") == a.project_id && !paused_feed(&feed) => feed,
        _ => return Err(fail("not_found", "That repository sends nothing to this product")),
    };
    let rows = queued(w, str_of(&feed, "_id"), "stopped")?;
    let mut changed = 0;
    for row in &rows {
        if row.get("sendId").is_some_and(Value::is_string) {
            continue;
        }
        changed += 1;
        let id = str_of(row, "_id");
        update_queue(
            w,
            id,
            fields(json!({ "state": "waiting", "tries": 0, "relinks": 0, "relinkedFor": null,
                "due": js_number(now_ms() + LEASE) })),
        )?;
        crate::scheduler::run_after(w, 0.0, "releaseFeeds:forward", json!({ "queueId": id }))?;
    }
    Ok(changed)
}

// TS: releaseFeeds.ts sweep: reschedule abandoned jobs only if they had yet to record a send.
fn sweep(_: &App, w: &Write, a: Value) -> AppResult<Value> {
    no_args(a)?;
    let now = now_ms();
    let lost =
        Index::get(Table::ReleaseFeedQueue, "by_state_and_due")?.eq("state", "waiting").lt("due", js_number(now));
    let shared = w.sync_capture_device_v2()?.is_some();
    let lost = if shared {
        take_kept(w, &lost, SWEPT, |row| {
            Ok(release_authority(w, str_of(row, "workspaceId")).is_ok()
                && w.get(Table::ReleaseFeeds, str_of(row, "feedId"))?.as_ref().is_none_or(|f| !paused_feed(f)))
        })?
        .0
    } else {
        first(w, &lost, SWEPT)?
    };
    let mut scheduled = 0;
    for row in &lost {
        if row.get("sendId").is_some_and(Value::is_string) {
            stop_unresolved(w, row, now)?;
            continue;
        }
        scheduled += 1;
        let id = str_of(row, "_id");
        update_queue(w, id, fields(json!({ "due": js_number(now + LEASE) })))?;
        crate::scheduler::run_after(w, 0.0, "releaseFeeds:forward", json!({ "queueId": id }))?;
    }
    if !shared {
        let done = Index::get(Table::ReleaseSends, "by_until")?.all().lt("until", js_number(now));
        for send in first(w, &done, SENDS_SWEPT)? {
            w.delete(Table::ReleaseSends, str_of(&send, "_id"))?;
        }
        forget_orphans(w)?;
    }
    Ok(json!(scheduled))
}

/// Not in TS. There a feed takes its changes with it (lib/releaseFeeds.ts dropFeed), in the same write. Here the
/// changes stay on the device that handled the delivery while the feed syncs, so a feed another device turned off or
/// disconnected leaves this device's changes behind. A waiting one is forgotten when its try begins, as TS forgets a
/// change whose feed went first (`begin`'s `Gone`); a stopped one nothing would send or show again, so the sweep
/// forgets it (krnl/DECISIONS.md, the GitHub and release tables).
fn forget_orphans(w: &Write) -> anyhow::Result<()> {
    let stopped = Index::get(Table::ReleaseFeedQueue, "by_state_and_due")?.eq("state", "stopped");
    let previous: Option<String> =
        w.conn().query_row("select value from meta where key = ?1", [STOPPED_SWEEP_CURSOR], |r| r.get(0)).optional()?;
    let cursor = previous.as_deref().and_then(Cursor::decode);
    let rows = crate::access::take(w.walk(&stopped, Order::Asc, cursor.as_ref())?, STOPPED_SWEPT, |_| true);
    // Keep the cursor on this device, in the same transaction as the deletions. A short page
    // reaches the end of the index, so the next sweep starts over and checks for new orphans.
    if let Some(last) = rows.get(STOPPED_SWEPT - 1) {
        let next = stopped.index().cursor(last).encode();
        w.conn().execute(
            "insert into meta (key, value) values (?1, ?2) on conflict (key) do update set value = excluded.value",
            [STOPPED_SWEEP_CURSOR, &next],
        )?;
    } else if previous.is_some() {
        w.conn().execute("delete from meta where key = ?1", [STOPPED_SWEEP_CURSOR])?;
    }
    let mut gone: HashMap<String, bool> = HashMap::new();
    for row in rows {
        let feed_id = str_of(&row, "feedId");
        let feed_gone = match gone.get(feed_id) {
            Some(g) => *g,
            None => {
                let g = w.get(Table::ReleaseFeeds, feed_id)?.is_none();
                gone.insert(feed_id.to_owned(), g);
                g
            }
        };
        if feed_gone {
            delete_queue(w, str_of(&row, "_id"))?;
        }
    }
    Ok(())
}

// TS: releaseFeeds.ts:544-552 delivered: what what changed? did with a delivery, in a few words.
fn delivered(data: Option<&Value>) -> String {
    let field = |k: &str| data.and_then(|d| d.get(k));
    let mut parts = vec![format!("{} captured", js_string(given(field("captured")).unwrap_or(&json!(0))))];
    for (key, words) in [("already", "already in the log"), ("bots", "by a bot left out"), ("skipped", "skipped")] {
        if truthy(field(key)) {
            parts.push(format!("{} {words}", js_string(field(key).unwrap_or(&Value::Null))));
        }
    }
    format!("{}.", parts.join(", "))
}

// TS: releaseFeeds.ts:554-559 note: keeps the latest thing a feed's deliveries said.
fn note(w: &Write, feed_id: &str, at: f64, ok: bool, message: &str) -> AppResult<()> {
    let Some(feed) = w.get(Table::ReleaseFeeds, feed_id)? else { return Ok(()) };
    let last = feed.get("last");
    let later = last.and_then(|l| l.get("at")).and_then(Value::as_f64).is_some_and(|x| x <= at);
    if !truthy(last) || later {
        let last = json!({ "at": js_number(at), "ok": ok, "message": js_slice(message, 500) });
        w.patch(Table::ReleaseFeeds, feed_id, fields(json!({ "last": last })))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
