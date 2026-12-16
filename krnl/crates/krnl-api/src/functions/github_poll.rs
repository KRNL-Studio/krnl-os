//! Live GitHub activity on the desktop, without webhooks (docs/github.md, "Live updates on the desktop").
//!
//! A laptop has no public address, so GitHub cannot deliver webhooks to it, and the desktop refuses them
//! (github_http.rs). Instead this poller asks GitHub, as the person signed in on this device
//! (`Device::with_credential_unlocked`), what changed in each connected repository: pull requests, commits
//! on the default branch and on pull request branches, check status and releases. What it finds is written as the
//! webhook payload GitHub would have sent, cut down by the same `digest`, and handed to the same `ingest`
//! the webhook uses. So a poll and a webhook make the same rows, the same moves and the same changelog, and
//! the "moving issues" switch decides moves for both. Each poll has a delivery id built from what changed,
//! and `ingest` ignores one it has seen, so a poll repeated after a crash or a restart changes nothing.
//! It only runs on the desktop: a server with the App's settings gets the webhooks instead.
//!
//! It is polite: every list is asked for with the ETag GitHub last gave (a 304 costs no rate limit), a quiet
//! repository is asked less often, a rate limit or `Retry-After` pauses it, GitHub not answering backs it
//! off, and once no window has been in front for a while it slows to one check every half hour, never stopping,
//! and catches up at once when a window is back. Each check reads the repositories that have waited longest
//! first, so every one comes round however many there are. One check of a repository reads up to 150 pull
//! requests, 100 commits and 30 releases, so only a half hour busier than that loses its oldest changes.
//!
//! What it remembers between polls (ETags, the pull requests and releases it has seen, the default
//! branch's head) is kept per repository in the store's `meta` table, which never leaves this device.

use std::cell::Cell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};

use super::github_device::{Device, Kind};
use super::github_ingest::ingest;
use super::github_lib::digest;
use super::github_management::managed;
use super::github_store::{project_repos, take};
use super::js::{date_parse, js_number, truthy};
use super::{now_ms, str_of};
use crate::rpc::ActionCtx;
use crate::storage::encode_component;
use crate::App;

mod fetch;
use fetch::{Fetcher, Got, Limits};

#[cfg(test)]
mod tests;

const SECOND: f64 = 1000.0;
const MINUTE: f64 = 60.0 * SECOND;
/// How often a repository with something going on is asked.
const EVERY: f64 = 2.0 * MINUTE;
/// The longest a quiet repository waits.
const QUIET_MOST: f64 = 16.0 * MINUTE;
/// How long the window may be in the background before polling slows down until it is back.
const BACKGROUND_PAUSE: f64 = 10.0 * MINUTE;
/// In the background, the least time between two checks.
const BACKGROUND_EVERY: f64 = 30.0 * MINUTE;
/// After a refusal of the sign-in, or a repository GitHub will not show: how long until the next try.
const LATER: f64 = 15.0 * MINUTE;
/// The longest GitHub not answering backs off for.
const OFFLINE_MOST: f64 = 30.0 * MINUTE;
/// The furthest ahead a repository is ever set to be due (`record`). A time further ahead than this was noted
/// before the clock was put back, and is stale.
const LONGEST_WAIT: f64 = if QUIET_MOST > LATER { QUIET_MOST } else { LATER };
/// The furthest ahead a pause is taken as meant: GitHub's rate limit resets within the hour. A reset further
/// ahead than this (this clock is behind GitHub's) is cut to it.
const LONGEST_PAUSE: f64 = 60.0 * MINUTE;
/// A clock put back by less than this, as a time server corrects it, leaves what was set as it was.
const CLOCK_SLACK: f64 = 5.0 * MINUTE;
/// Below this many requests left, the poller leaves the rest of the hour to the person.
const LOW_REMAINING: u64 = 100;
/// A first poll reads what happened since the repository was connected, but no more than a day back.
const FIRST_LOOK: f64 = 24.0 * 60.0 * MINUTE;
/// The most repositories one sweep asks about; the rest wait for the next.
const PER_SWEEP: usize = 25;
const PULLS_PAGE: usize = 50;
const PULL_PAGES: usize = 3;
const RELEASES_PAGE: usize = 30;
/// Open pull requests whose checks are read in one poll of a repository.
const CHECKED_PULLS: usize = 10;
/// Pull request branches whose new commits are read in one poll of a repository.
const BRANCHES: usize = 5;
/// Pull requests remembered per repository.
const REMEMBERED_PULLS: usize = 500;
/// Repositories nobody connected, read for pull requests that name an issue (strays), per sweep.
const STRAYS: usize = 10;
/// How often the list of repositories a sign-in reaches is read again, for strays.
const STRAY_LIST_EVERY: f64 = 30.0 * MINUTE;
const META: &str = "github_poll_v1:";

/// Why the poller is not asking GitHub right now.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Pause {
    Background,
    RateLimited,
    Offline,
    SignedOut,
}

impl Pause {
    fn name(self) -> &'static str {
        match self {
            Self::Background => "background",
            Self::RateLimited => "rate_limited",
            Self::Offline => "offline",
            Self::SignedOut => "signed_out",
        }
    }
}

/// When a repository was last asked about, and what went wrong if it did.
#[derive(Clone, Default)]
struct Checked {
    at: Option<f64>,
    error: Option<String>,
}

#[derive(Default)]
struct Runtime {
    /// When the app last went to the background, while it is there.
    blurred_at: Option<f64>,
    /// The windows that say they have focus. Each says so for itself, in whatever order the system sends it.
    focused: HashSet<String>,
    paused: Option<(Pause, f64)>,
    /// When a sweep last went past its pauses to look at the repositories.
    swept_at: Option<f64>,
    offline_failures: u32,
    /// When each repository (`Target::key`) is next due.
    next: HashMap<String, f64>,
    /// How many polls in a row found nothing new, per repository.
    quiet: HashMap<String, u32>,
    checked: HashMap<String, Checked>,
    /// The repositories each installation or owner reaches, for strays, and when they were read.
    reaches: HashMap<i64, (f64, Vec<Reached>)>,
}

impl Runtime {
    /// With no window in front for `BACKGROUND_PAUSE`. A window that went to the background further ahead than
    /// `CLOCK_SLACK` went before the clock was put back, so it has been in the background a while already.
    fn background(&self, now: f64) -> bool {
        self.blurred_at.is_some_and(|at| at > now + CLOCK_SLACK || now - at >= BACKGROUND_PAUSE)
    }

    /// When the repository `key` is next due, if a poll set it. A time further ahead than any wait `record` sets
    /// is from before the clock was put back: it counts as never set, so the repository is due now rather than
    /// when the clock catches up.
    fn due_at(&self, key: &str, now: f64) -> Option<f64> {
        self.next.get(key).copied().filter(|&at| at <= now + LONGEST_WAIT + CLOCK_SLACK)
    }
}

/// The desktop's GitHub poller. It lives with the device's GitHub sign-in.
#[derive(Default)]
pub(crate) struct Poller {
    runtime: Mutex<Runtime>,
    wake: tokio::sync::Notify,
    started: AtomicBool,
}

impl Poller {
    fn runtime(&self) -> std::sync::MutexGuard<'_, Runtime> {
        self.runtime.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A window (`label`) gained or lost focus, or closed. The app is in the background only when no window has
    /// focus, so "B focused" arriving before "A blurred" does not count as one. Back from a long absence, every
    /// repository is due at once.
    ///
    /// The desktop shell says so for each of its windows (krnl-desktop src/focus.rs). With no window in front
    /// for `BACKGROUND_PAUSE`, a sweep runs at most every `BACKGROUND_EVERY` instead of stopping.
    pub(crate) fn focus(&self, label: &str, focused: bool, now: f64) {
        let mut rt = self.runtime();
        if focused {
            rt.focused.insert(label.to_owned());
            if rt.background(now) {
                rt.next.clear();
            }
            rt.blurred_at = None;
            drop(rt);
            self.wake.notify_one();
        } else {
            rt.focused.remove(label);
            if rt.focused.is_empty() {
                rt.blurred_at.get_or_insert(now);
            }
        }
    }

    /// Something changed that the poller should see now: a sign-in, a repository connected, or a person
    /// asking. A pause for the rate limit stays: GitHub asked for it.
    pub(crate) fn kick(&self) {
        let mut rt = self.runtime();
        rt.next.clear();
        if rt.paused.is_some_and(|(why, _)| why != Pause::RateLimited) {
            rt.paused = None;
            rt.offline_failures = 0;
        }
        drop(rt);
        self.wake.notify_one();
    }

    /// What the GitHub settings show for a project: when each of its repositories was last checked, what went
    /// wrong, and why polling is paused, if it is.
    pub(crate) fn status(&self, ctx: &ActionCtx, project: &str, now: f64) -> AppResult<Value> {
        let rows = ctx.query(|ctx, r| {
            managed(ctx, r, project, None)?;
            project_repos(r, project)
        })?;
        let rt = self.runtime();
        let pause = if rt.background(now) {
            json!({ "reason": Pause::Background.name() })
        } else {
            match rt.paused {
                Some((why, until)) if until > now => json!({ "reason": why.name(), "until": until }),
                _ => Value::Null,
            }
        };
        let repos: Vec<Value> = rows
            .iter()
            .map(|row| {
                let checked = key_of(row).and_then(|k| rt.checked.get(&k).cloned()).unwrap_or_default();
                json!({ "id": str_of(row, "_id"), "checkedAt": checked.at, "error": checked.error })
            })
            .collect();
        Ok(json!({ "pause": pause, "repos": repos }))
    }
}

/// Starts the poller on a desktop core. It runs until the core shuts down.
pub(crate) fn start(app: &Arc<App>) {
    let Some(device) = app.github_device.as_ref() else { return };
    if device.poll.started.swap(true, Ordering::SeqCst) {
        return;
    }
    let shutdown = &app.shutdown;
    let app = app.clone();
    let task = tokio::spawn(async move {
        // The desktop smoke test (krnl/tools/smoke.mjs) waits for this line: nothing else shows the poller is on.
        #[cfg(feature = "smoke")]
        tracing::info!("[github] the poller started");
        loop {
            if app.shutdown.is_set() {
                break;
            }
            let worker = app.clone();
            let next = tokio::task::spawn_blocking(move || {
                let _work = worker.shutdown.blocking_work();
                sweep(&worker, now_ms())
            })
            .await
            .unwrap_or_else(|e| {
                tracing::error!("[github] the poller stopped a sweep: {e}");
                now_ms() + EVERY
            });
            let wait = (next - now_ms()).clamp(5.0 * SECOND, 60.0 * MINUTE);
            let poll = &app.github_device.as_ref().expect("a desktop core keeps its GitHub").poll;
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(wait as u64)) => {}
                _ = poll.wake.notified() => {}
                _ = app.shutdown.signaled() => break,
            }
        }
        tracing::info!("[github] the poller stopped");
    });
    shutdown.track(task);
}

/// A repository to ask about: one GitHub repository reached through one installation (or, for a personal
/// access token, one owner), whichever projects it is connected to. `ingest` reaches every one of them.
#[derive(Clone, Debug)]
struct Target {
    key: String,
    installation: f64,
    repo_id: f64,
    full_name: String,
    default_branch: String,
    private: Option<bool>,
    /// Projects it is connected to that this person manages: the sign-in is used for one of them.
    projects: Vec<String>,
    /// When it was first connected.
    connected_at: f64,
    /// Not connected to any project: only its pull requests are read, for strays.
    stray: bool,
}

/// A repository a sign-in reaches, as GitHub listed it.
#[derive(Clone, Debug)]
struct Reached {
    id: f64,
    full_name: String,
    default_branch: String,
    private: Option<bool>,
}

fn key_for(installation: f64, repo: f64) -> String {
    format!("{}:{}", installation as i64, repo as i64)
}

fn key_of(row: &Doc) -> Option<String> {
    Some(key_for(row.get("installationId")?.as_f64()?, row.get("repoId")?.as_f64()?))
}

/// `owner/name`, as GitHub spells a repository, and nothing that could leave the path.
fn safe_name(full_name: &str) -> bool {
    let valid = |part: &str| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && part.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    full_name.split_once('/').is_some_and(|(owner, repo)| valid(owner) && valid(repo))
}

fn sha_like(s: &str) -> bool {
    (7..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Every connected repository on this device, with the projects of it this person manages.
fn targets(ctx: &ActionCtx) -> AppResult<Vec<Target>> {
    ctx.query(|ctx, r| {
        let rows = crate::access::take(r.scan(Table::GithubRepos, &[], Order::Asc, None)?, 2000, |_| true);
        let mut out: Vec<Target> = Vec::new();
        for row in rows {
            let Some(key) = key_of(&row) else { continue };
            let project = str_of(&row, "projectId");
            if managed(ctx, r, project, None).is_err() {
                continue;
            }
            let at = row.get("_creationTime").and_then(Value::as_f64).unwrap_or(0.0);
            if let Some(t) = out.iter_mut().find(|t| t.key == key) {
                t.projects.push(project.to_owned());
                t.connected_at = t.connected_at.min(at);
                continue;
            }
            out.push(Target {
                key,
                installation: row["installationId"].as_f64().unwrap_or_default(),
                repo_id: row["repoId"].as_f64().unwrap_or_default(),
                full_name: str_of(&row, "fullName").to_owned(),
                default_branch: str_of(&row, "defaultBranch").to_owned(),
                private: row.get("private").and_then(Value::as_bool),
                projects: vec![project.to_owned()],
                connected_at: at,
                stray: false,
            });
        }
        Ok(out)
    })
}

/// At most `most` of `due`, those that have waited longest first: one never read before any other, then the
/// earliest due, and the list's own order between equals. A sweep that took them in list order would read the
/// same first ones each time while in the background, where every one is due at each sweep, and never the rest.
fn longest_waiting<T>(due: impl Iterator<Item = (Option<f64>, T)>, most: usize) -> Vec<T> {
    let mut due: Vec<(Option<f64>, T)> = due.collect();
    // A stable sort: equals keep the list's order.
    due.sort_by(|(a, _), (b, _)| a.unwrap_or(f64::NEG_INFINITY).total_cmp(&b.unwrap_or(f64::NEG_INFINITY)));
    due.into_iter().take(most).map(|(_, t)| t).collect()
}

/// One pass over the repositories that are due. Answers when the next pass is due.
pub(crate) fn sweep(app: &App, now: f64) -> f64 {
    let Some(device) = app.github_device.as_ref() else { return now + 60.0 * MINUTE };
    let poll = &device.poll;
    {
        let mut rt = poll.runtime();
        // A pause further ahead than any pause is meant to last is from before the clock was put back.
        match rt.paused {
            Some((_, until)) if until > now && until <= now + LONGEST_PAUSE + CLOCK_SLACK => return until,
            Some(_) => rt.paused = None,
            None => {}
        }
        // Nobody is looking: a check every half hour, so what GitHub has never piles up for long. A last check
        // in the future is from before the clock was put back, and does not hold this one off.
        let recent = |at: f64| at <= now && now - at < BACKGROUND_EVERY;
        if let Some(at) = rt.swept_at.filter(|&at| rt.background(now) && recent(at)) {
            return at + BACKGROUND_EVERY;
        }
        rt.swept_at = Some(now);
    }
    let ctx = ActionCtx::new(app, Some(&app.identity));
    let connected = match targets(&ctx) {
        Ok(t) => t,
        Err(e) => {
            tracing::warn!("[github] the poller could not list the connected repositories: {e}");
            return now + EVERY;
        }
    };
    {
        let mut rt = poll.runtime();
        let keys: HashSet<&str> = connected.iter().map(|t| t.key.as_str()).collect();
        rt.next.retain(|k, _| keys.contains(k.as_str()) || k.starts_with("stray:"));
    }
    let due: Vec<&Target> = {
        let rt = poll.runtime();
        let due = connected.iter().map(|t| (rt.due_at(&t.key, now), t));
        longest_waiting(due.filter(|(at, _)| at.is_none_or(|at| at <= now)), PER_SWEEP)
    };
    let mut stopped = false;
    for t in due {
        let (result, limits) = poll_repo(&ctx, device, t, now);
        if !record(poll, &t.key, &t.key, result, limits, now) {
            stopped = true;
            break;
        }
    }
    if !stopped {
        strays(&ctx, device, &connected, now);
    }
    let rt = poll.runtime();
    if let Some((_, until)) = rt.paused {
        return until;
    }
    // The first repository due, connected or read for strays. With none, look again for new connections.
    let due = connected.iter().map(|t| rt.due_at(&t.key, now).unwrap_or(now));
    let strays = rt.next.keys().filter(|k| k.starts_with("stray:")).map(|k| rt.due_at(k, now).unwrap_or(now));
    let next = due.chain(strays).reduce(f64::min).unwrap_or(now + EVERY);
    if rt.background(now) {
        next.max(now + BACKGROUND_EVERY)
    } else {
        next
    }
}

/// Notes how a poll went. Answers whether the sweep goes on to the next repository.
fn record(poll: &Poller, key: &str, due_key: &str, result: AppResult<bool>, limits: Limits, now: f64) -> bool {
    let mut rt = poll.runtime();
    let (go, error) = match result {
        Ok(changed) => {
            let quiet = rt.quiet.entry(key.to_owned()).or_default();
            *quiet = if changed { 0 } else { quiet.saturating_add(1) };
            let wait = (EVERY * 2f64.powi((*quiet / 3).min(4) as i32)).min(QUIET_MOST);
            rt.next.insert(due_key.to_owned(), now + wait);
            rt.offline_failures = 0;
            (true, None)
        }
        Err(e) => {
            let code = match &e {
                AppError::App { code, .. } => *code,
                _ => "",
            };
            let message = match &e {
                AppError::App { message, .. } => message.clone(),
                other => {
                    tracing::error!("[github] polling a repository failed: {other}");
                    "Something went wrong while reading GitHub. KRNL OS tries again later.".to_owned()
                }
            };
            match code {
                "github_rate_limited" => {
                    let until = limits
                        .retry_after
                        .map(|s| now + s.max(1.0) * SECOND)
                        .or(limits.reset_at.filter(|&at| at > now))
                        .unwrap_or(now + MINUTE)
                        .min(now + LONGEST_PAUSE);
                    rt.paused = Some((Pause::RateLimited, until));
                    (false, Some(message))
                }
                "github_unavailable" => {
                    rt.offline_failures = rt.offline_failures.saturating_add(1);
                    let wait = (MINUTE * 2f64.powi(rt.offline_failures.min(10) as i32 - 1)).min(OFFLINE_MOST);
                    rt.paused = Some((Pause::Offline, now + wait));
                    (false, Some(message))
                }
                "github_reconnect" | "github_keychain_unavailable" | "github_keychain_locked" => {
                    rt.paused = Some((Pause::SignedOut, now + LATER));
                    let message = if code == "github_reconnect" {
                        "Sign in to GitHub again on this device to keep this repository up to date.".to_owned()
                    } else {
                        message
                    };
                    (false, Some(message))
                }
                _ => {
                    rt.next.insert(due_key.to_owned(), now + LATER);
                    (true, Some(message))
                }
            }
        }
    };
    rt.checked.insert(key.to_owned(), Checked { at: Some(now), error });
    // A quiet hour still leaves GitHub's limit for the person: below the floor, wait for the window to reset.
    if go && limits.remaining.is_some_and(|left| left < LOW_REMAINING) {
        let until = limits.reset_at.filter(|&at| at > now).unwrap_or(now + 15.0 * MINUTE).min(now + LONGEST_PAUSE);
        rt.paused = Some((Pause::RateLimited, until));
        return false;
    }
    go
}

/// The kind of sign-in a repository was connected with: an installation (positive id) is reached with the
/// App's user token, an owner (negative id) with a personal access token.
fn kind_of(installation: f64) -> Kind {
    if installation < 0.0 {
        Kind::Token
    } else {
        Kind::App
    }
}

fn other_credential() -> AppError {
    AppError::app(
        "github_other_credential",
        "This repository was connected with the other kind of GitHub sign-in. Disconnect it and connect it again to keep it up to date.",
    )
}

/// Asks GitHub about one repository and writes what changed. Answers whether anything did.
fn poll_repo(ctx: &ActionCtx, device: &Device, t: &Target, now: f64) -> (AppResult<bool>, Limits) {
    let limits = Cell::new(Limits::default());
    let Some(project) = t.projects.first() else { return (Ok(false), limits.get()) };
    if !safe_name(&t.full_name) {
        return (Err(fetch::access()), limits.get());
    }
    let result = device.with_credential_unlocked(ctx, project, |credential, _| {
        if credential.kind != kind_of(t.installation) {
            return Err(other_credential());
        }
        let fetcher = Fetcher { out: &ctx.app.outbound, token: credential.token, limits: &limits };
        let mut repo = Repo::open(ctx, &fetcher, t, now)?;
        repo.run()?;
        repo.finish()
    });
    (result, limits.get())
}

/// Pull requests in repositories this sign-in reaches that no project is connected to, for strays
/// (docs/github.md, KOB-128). Only through installations or owners already connected in a workspace here.
fn strays(ctx: &ActionCtx, device: &Device, connected: &[Target], now: f64) {
    let poll = &device.poll;
    let connected_keys: HashSet<&str> = connected.iter().map(|t| t.key.as_str()).collect();
    let mut sources: Vec<&Target> = Vec::new();
    for t in connected {
        if !sources.iter().any(|s| s.installation == t.installation) {
            sources.push(t);
        }
    }
    let mut due: Vec<(Option<f64>, Target)> = Vec::new();
    for source in sources {
        let id = source.installation as i64;
        // A list read "in the future" is from before the clock was put back: read it again.
        let fresh = |at: f64| at <= now && now - at < STRAY_LIST_EVERY;
        let listed = poll.runtime().reaches.get(&id).filter(|(at, _)| fresh(*at)).cloned();
        let reached = match listed {
            Some((_, reached)) => reached,
            None => {
                let limits = Cell::new(Limits::default());
                let result = device.with_credential_unlocked(ctx, &source.projects[0], |credential, _| {
                    if credential.kind != kind_of(source.installation) {
                        return Err(other_credential());
                    }
                    let fetcher = Fetcher { out: &ctx.app.outbound, token: credential.token, limits: &limits };
                    reach(&fetcher, source.installation)
                });
                match result {
                    Ok(reached) => {
                        poll.runtime().reaches.insert(id, (now, reached.clone()));
                        reached
                    }
                    Err(e) => {
                        // Read again at the next list time; the connected repositories already say what is wrong.
                        tracing::debug!("[github] could not list repositories for strays: {e}");
                        poll.runtime().reaches.insert(id, (now, Vec::new()));
                        if !record_quietly(poll, e, limits.get(), now) {
                            return;
                        }
                        continue;
                    }
                }
            }
        };
        for r in reached {
            let key = key_for(source.installation, r.id);
            if connected_keys.contains(key.as_str()) || !safe_name(&r.full_name) {
                continue;
            }
            let at = poll.runtime().due_at(&format!("stray:{key}"), now);
            if at.is_some_and(|at| at > now) {
                continue;
            }
            due.push((
                at,
                Target {
                    key,
                    installation: source.installation,
                    repo_id: r.id,
                    full_name: r.full_name.clone(),
                    default_branch: r.default_branch.clone(),
                    private: r.private,
                    projects: source.projects.clone(),
                    connected_at: now,
                    stray: true,
                },
            ));
        }
    }
    for t in longest_waiting(due.into_iter(), STRAYS) {
        let due_key = format!("stray:{}", t.key);
        let (result, limits) = poll_repo(ctx, device, &t, now);
        if !record(poll, &due_key, &due_key, result, limits, now) {
            return;
        }
    }
}

/// A failure while listing for strays pauses the poller as a repository's would, and is shown nowhere.
fn record_quietly(poll: &Poller, e: AppError, limits: Limits, now: f64) -> bool {
    match &e {
        AppError::App { code: "github_access" | "github_not_accessible" | "github_other_credential", .. } => true,
        _ => record(poll, "stray:list", "stray:list", Err(e), limits, now),
    }
}

/// The first page of repositories an installation (App sign-in) or an owner (token) reaches.
fn reach(f: &Fetcher, installation: f64) -> AppResult<Vec<Reached>> {
    let read = |v: &Value| {
        Some(Reached {
            id: v.get("id")?.as_f64()?,
            full_name: v.get("full_name")?.as_str()?.to_owned(),
            default_branch: v.get("default_branch").and_then(Value::as_str).unwrap_or_default().to_owned(),
            private: v.get("private").and_then(Value::as_bool),
        })
    };
    if installation > 0.0 {
        let body = f.fresh(&format!("/user/installations/{}/repositories?per_page=100", installation as i64))?;
        Ok(body["repositories"].as_array().map(|l| l.iter().filter_map(read).collect()).unwrap_or_default())
    } else {
        let owner = -installation;
        let body = f.fresh("/user/repos?per_page=100&sort=pushed")?;
        Ok(body
            .as_array()
            .map(|l| l.iter().filter(|r| r["owner"]["id"].as_f64() == Some(owner)).filter_map(read).collect())
            .unwrap_or_default())
    }
}

/* ------------------------------------------------------------------ one repository */

/// A pull request as the poller last saw it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct PullSeen {
    /// "open", "draft", "closed" or "merged".
    s: String,
    /// Its head commit.
    h: String,
    /// When GitHub last updated it.
    u: f64,
    /// Its branch, when the branch is in this repository (not a fork): its commits are read as a push.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    r: Option<String>,
    /// The head whose branch commits were last handed to ingest. While it differs from `h`, the branch is read
    /// again, so commits a failed read missed are not lost.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    b: Option<String>,
}

/// What the poller remembers about one repository between polls.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct RepoState {
    /// Activity before this is not GitHub telling KRNL OS something new: it was there when the poller started.
    baseline: f64,
    #[serde(default)]
    etags: BTreeMap<String, String>,
    /// Pull requests updated after this have not been read yet.
    #[serde(default)]
    pulls_since: f64,
    #[serde(default)]
    pulls: BTreeMap<u64, PullSeen>,
    /// Release id to a digest of what it says, for telling an edit.
    #[serde(default)]
    releases: BTreeMap<u64, String>,
    #[serde(default)]
    releases_seen: bool,
    /// The default branch's head, as last read.
    #[serde(default)]
    head: Option<String>,
    /// The Checks API refused this sign-in (a fine-grained token): read commit statuses instead.
    #[serde(default)]
    statuses_only: bool,
    /// Read for strays, before any project connected it.
    #[serde(default)]
    stray: bool,
}

fn load_state(r: &Read, key: &str) -> AppResult<Option<RepoState>> {
    let text: Option<String> = r
        .conn()
        .query_row("select value from meta where key = ?1", [format!("{META}{key}")], |row| row.get(0))
        .optional()
        .map_err(anyhow::Error::from)?;
    // A state this version cannot read starts again, as a first poll does.
    Ok(text.and_then(|t| serde_json::from_str(&t).ok()))
}

fn save_state(w: &Write, key: &str, state: &str) -> AppResult<()> {
    w.conn()
        .execute("insert or replace into meta (key, value) values (?1, ?2)", [format!("{META}{key}"), state.to_owned()])
        .map_err(anyhow::Error::from)?;
    Ok(())
}

/// A pull request branch whose new commits are read next.
struct Branch {
    number: u64,
    branch: String,
    /// The head its commits were last delivered up to.
    from: Option<String>,
    /// Its head as the pull request was last read.
    head: String,
}

struct Repo<'a> {
    ctx: &'a ActionCtx<'a>,
    f: &'a Fetcher<'a>,
    t: &'a Target,
    now: f64,
    st: RepoState,
    /// The state as last saved.
    saved: String,
    changed: bool,
}

/// The time GitHub wrote, or NaN.
fn time(v: &Value) -> f64 {
    v.as_str().map_or(f64::NAN, date_parse)
}

fn list(v: Value) -> AppResult<Vec<Value>> {
    match v {
        Value::Array(rows) => Ok(rows),
        _ => Err(fetch::unexpected()),
    }
}

/// What a pull request is now, as `digest` reads it.
fn pull_state(pr: &Value) -> &'static str {
    if truthy(pr.get("merged_at")) {
        "merged"
    } else if pr["state"] == "closed" {
        "closed"
    } else if truthy(pr.get("draft")) {
        "draft"
    } else {
        "open"
    }
}

/// The `action` GitHub would have sent for the change from what the poller saw last to what it sees now.
/// None: nothing to tell, because it happened before the poller was watching (what merged before a
/// repository was connected becomes a suggestion, not a move).
fn action_for(
    prev: Option<&PullSeen>,
    state: &str,
    head: &str,
    created: f64,
    merged: f64,
    baseline: f64,
) -> Option<&'static str> {
    Some(match (prev.map(|p| p.s.as_str()), state) {
        (None, "merged") if merged < baseline => return None,
        (None, "merged" | "closed") => "closed",
        (None, _) if created >= baseline => "opened",
        (None, _) => "edited",
        (Some(p), s) if p == s => {
            if prev.is_some_and(|p| p.h != head) {
                "synchronize"
            } else {
                "edited"
            }
        }
        (Some(_), "merged" | "closed") => "closed",
        (Some("closed" | "merged"), _) => "reopened",
        (Some("draft"), "open") => "ready_for_review",
        (Some(_), "draft") => "converted_to_draft",
        _ => "edited",
    })
}

/// A commit as a push delivery lists it, from a commit as the REST API lists it.
fn push_commit(c: &Value) -> Value {
    let commit = &c["commit"];
    let mut author = json!({ "name": commit["author"]["name"] });
    if let Some(login) = c["author"]["login"].as_str() {
        author["username"] = json!(login);
    }
    json!({
        "id": c["sha"], "message": commit["message"], "url": c["html_url"], "author": author,
        "timestamp": commit["author"]["date"],
    })
}

fn signature(r: &Value) -> String {
    let said = json!([r["tag_name"], r["name"], r["body"], r["prerelease"]]).to_string();
    hex::encode(&Sha256::digest(said.as_bytes())[..8])
}

impl<'a> Repo<'a> {
    fn open(ctx: &'a ActionCtx<'a>, f: &'a Fetcher<'a>, t: &'a Target, now: f64) -> AppResult<Self> {
        let st = ctx.query(|_, r| load_state(r, &t.key))?;
        // A repository read for strays and since connected starts again, from when it was connected.
        let st = st.filter(|st| t.stray || !st.stray);
        let (st, saved) = match st {
            Some(st) => {
                let saved = serde_json::to_string(&st).map_err(anyhow::Error::from)?;
                (st, saved)
            }
            None => {
                let baseline = if t.stray { now } else { t.connected_at.max(now - FIRST_LOOK) };
                let st = RepoState { baseline, pulls_since: baseline, stray: t.stray, ..RepoState::default() };
                (st, String::new())
            }
        };
        Ok(Self { ctx, f, t, now, st, saved, changed: false })
    }

    fn run(&mut self) -> AppResult<()> {
        self.pulls()?;
        if self.t.stray {
            return Ok(());
        }
        for b in self.branches() {
            self.branch(b)?;
        }
        self.commits()?;
        self.releases()?;
        self.checks()
    }

    /// Saves what is left to save. Answers whether anything changed in KRNL OS.
    fn finish(mut self) -> AppResult<bool> {
        let text = serde_json::to_string(&self.st).map_err(anyhow::Error::from)?;
        if text != self.saved {
            self.ctx.write(|w| save_state(w, &self.t.key, &text))?;
            self.saved = text;
        }
        Ok(self.changed)
    }

    fn path(&self, rest: &str) -> String {
        format!("/repos/{}{rest}", self.t.full_name)
    }

    /// The repository as a delivery names it: as GitHub just described it, or as it was connected.
    fn repository(&self, given: Option<&Value>) -> Value {
        if let Some(r) = given.filter(|r| r["id"].as_f64() == Some(self.t.repo_id) && r["full_name"].is_string()) {
            return r.clone();
        }
        let mut r = json!({ "id": self.t.repo_id, "full_name": self.t.full_name });
        if !self.t.default_branch.is_empty() {
            r["default_branch"] = json!(self.t.default_branch);
        }
        if let Some(private) = self.t.private {
            r["private"] = json!(private);
        }
        r
    }

    /// Hands one change to the webhook's ingest, as a delivery GitHub would have sent, with what the poller now
    /// remembers in the same write: a crash leaves both or neither.
    fn deliver(&mut self, event: &str, mut payload: Value, delivery: String) -> AppResult<()> {
        payload["installation"] = json!({ "id": self.t.installation });
        let digest = digest(event, &payload, self.now);
        let text = serde_json::to_string(&self.st).map_err(anyhow::Error::from)?;
        self.ctx.write(|w| {
            if let Some(d) = &digest {
                ingest(w, &delivery, d)?;
            }
            save_state(w, &self.t.key, &text)
        })?;
        self.saved = text;
        self.changed |= digest.is_some();
        Ok(())
    }

    /// The open pull requests whose branch has commits not yet delivered, the most recently updated first.
    fn branches(&self) -> Vec<Branch> {
        let mut out: Vec<(f64, Branch)> = self
            .st
            .pulls
            .iter()
            .filter(|(_, p)| matches!(p.s.as_str(), "open" | "draft") && p.b.as_deref() != Some(p.h.as_str()))
            .filter_map(|(n, p)| {
                let branch = p.r.clone()?;
                Some((p.u, Branch { number: *n, branch, from: p.b.clone(), head: p.h.clone() }))
            })
            .collect();
        out.sort_by(|a, b| b.0.total_cmp(&a.0));
        out.into_iter().take(BRANCHES).map(|(_, b)| b).collect()
    }

    /// Reads the pull requests updated since the last poll, oldest first, and delivers each change.
    fn pulls(&mut self) -> AppResult<()> {
        let path = self.path(&format!("/pulls?state=all&sort=updated&direction=desc&per_page={PULLS_PAGE}"));
        let (first, etag) = match self.f.get(&path, self.st.etags.get("pulls").map(String::as_str))? {
            Got::Same => return Ok(()),
            Got::Fresh { body, etag } => (body, etag),
        };
        let since = self.st.pulls_since.max(self.st.baseline);
        let mut fresh = Vec::new();
        let mut rows = list(first)?;
        for page in 1..=PULL_PAGES {
            let n = rows.len();
            let mut older = false;
            for pr in rows {
                // Not strictly after: two pull requests can be updated in the same second. One already handled
                // is dropped by `pull`.
                if time(&pr["updated_at"]) >= since {
                    fresh.push(pr);
                } else {
                    older = true;
                }
            }
            if older || n < PULLS_PAGE || page == PULL_PAGES {
                break;
            }
            rows = list(self.f.fresh(&format!("{path}&page={}", page + 1))?)?;
        }
        fresh.sort_by(|a, b| time(&a["updated_at"]).total_cmp(&time(&b["updated_at"])));
        for pr in fresh {
            self.pull(pr)?;
        }
        match etag {
            Some(etag) => self.st.etags.insert("pulls".into(), etag),
            None => self.st.etags.remove("pulls"),
        };
        Ok(())
    }

    fn pull(&mut self, pr: Value) -> AppResult<()> {
        let Some(number) = pr["number"].as_u64().filter(|&n| n > 0) else { return Ok(()) };
        let updated = time(&pr["updated_at"]);
        let state = pull_state(&pr);
        let head = pr["head"]["sha"].as_str().unwrap_or_default().to_owned();
        let prev = self.st.pulls.get(&number).cloned();
        if prev.as_ref().is_some_and(|p| p.u == updated && p.s == state && p.h == head) {
            // Read again because it was updated in the same second as the last one read: nothing new.
            return Ok(());
        }
        let action =
            action_for(prev.as_ref(), state, &head, time(&pr["created_at"]), time(&pr["merged_at"]), self.st.baseline);
        let same_repo = pr["head"]["repo"]["id"].as_f64() == Some(self.t.repo_id);
        let branch = same_repo.then(|| pr["head"]["ref"].as_str().map(str::to_owned)).flatten();
        // What was delivered of its branch stays as it was until `branch` reads the new commits.
        let delivered = prev.and_then(|p| p.b);
        self.st.pulls.insert(number, PullSeen { s: state.to_owned(), h: head, u: updated, r: branch, b: delivered });
        if self.st.pulls.len() > REMEMBERED_PULLS {
            let oldest = self.st.pulls.iter().min_by(|a, b| a.1.u.total_cmp(&b.1.u)).map(|(n, _)| *n);
            if let Some(n) = oldest {
                self.st.pulls.remove(&n);
            }
        }
        if updated.is_finite() {
            self.st.pulls_since = self.st.pulls_since.max(updated);
        }
        let Some(action) = action else { return Ok(()) };
        let repository = self.repository(pr.get("base").and_then(|b| b.get("repo")));
        let mut pull = pr;
        pull["merged"] = json!(state == "merged");
        let payload = json!({ "action": action, "repository": repository, "pull_request": pull });
        let delivery = format!("poll:{}:pull:{number}:{}:{state}", self.t.key, updated as i64);
        self.deliver("pull_request", payload, delivery)
    }

    /// New commits on a pull request's branch, as a push to that branch would list them. What was delivered
    /// moves on in the same write as the push, so a read that fails is read again at the next poll.
    fn branch(&mut self, b: Branch) -> AppResult<()> {
        let commits = list(self.f.fresh(&self.path(&format!("/pulls/{}/commits?per_page=100", b.number)))?)?;
        let start = b.from.as_deref().and_then(|h| commits.iter().position(|c| c["sha"] == h)).map_or(0, |i| i + 1);
        let new: Vec<Value> = commits[start.min(commits.len())..].iter().map(push_commit).collect();
        if let Some(seen) = self.st.pulls.get_mut(&b.number) {
            seen.b = Some(b.head);
        }
        let Some(head) = new.last().and_then(|c| c["id"].as_str()).map(str::to_owned) else { return Ok(()) };
        let payload = json!({ "ref": format!("refs/heads/{}", b.branch), "repository": self.repository(None),
                              "commits": new });
        self.deliver("push", payload, format!("poll:{}:branch:{}:{head}", self.t.key, b.number))
    }

    /// New commits on the default branch, as a push to it would list them.
    fn commits(&mut self) -> AppResult<()> {
        if self.t.default_branch.is_empty() {
            return Ok(());
        }
        let path = self.path(&format!("/commits?sha={}&per_page=100", encode_component(&self.t.default_branch, false)));
        let (body, etag) = match self.f.get(&path, self.st.etags.get("commits").map(String::as_str)) {
            Ok(Got::Same) => return Ok(()),
            Ok(Got::Fresh { body, etag }) => (body, etag),
            // A repository made a moment ago has no commits, and GitHub answers 409. Nothing to read yet.
            Err(AppError::App { code: "github_empty", .. }) => return Ok(()),
            Err(e) => return Err(e),
        };
        let listed = list(body)?;
        if let Some(top) = listed.first().and_then(|c| c["sha"].as_str()).map(str::to_owned) {
            let new: Vec<&Value> = match &self.st.head {
                Some(head) => listed.iter().take_while(|c| c["sha"] != head.as_str()).collect(),
                None => {
                    listed.iter().take_while(|c| time(&c["commit"]["committer"]["date"]) > self.st.baseline).collect()
                }
            };
            self.st.head = Some(top.clone());
            if !new.is_empty() {
                let commits: Vec<Value> = new.iter().rev().map(|c| push_commit(c)).collect();
                let payload = json!({ "ref": format!("refs/heads/{}", self.t.default_branch),
                                      "repository": self.repository(None), "commits": commits });
                self.deliver("push", payload, format!("poll:{}:push:{top}", self.t.key))?;
            }
        }
        match etag {
            Some(etag) => self.st.etags.insert("commits".into(), etag),
            None => self.st.etags.remove("commits"),
        };
        Ok(())
    }

    /// Releases published, edited or deleted since the last poll.
    fn releases(&mut self) -> AppResult<()> {
        let path = self.path(&format!("/releases?per_page={RELEASES_PAGE}"));
        let (body, etag) = match self.f.get(&path, self.st.etags.get("releases").map(String::as_str))? {
            Got::Same => return Ok(()),
            Got::Fresh { body, etag } => (body, etag),
        };
        let rows = list(body)?;
        let first = !self.st.releases_seen;
        let mut listed = HashSet::new();
        let mut events: Vec<(f64, &'static str, u64, Option<String>, Value)> = Vec::new();
        for r in &rows {
            let Some(id) = r["id"].as_u64() else { continue };
            if truthy(r.get("draft")) {
                continue;
            }
            listed.insert(id);
            let sig = signature(r);
            let published = time(&r["published_at"]);
            match self.st.releases.get(&id) {
                None if first && (published.is_nan() || published < self.st.baseline) => {
                    self.st.releases.insert(id, sig);
                }
                None => events.push((published, "published", id, Some(sig), r.clone())),
                Some(had) if *had != sig => events.push((published, "edited", id, Some(sig), r.clone())),
                Some(_) => {}
            }
        }
        if rows.len() < RELEASES_PAGE {
            for id in self.st.releases.keys().filter(|id| !listed.contains(id)) {
                events.push((f64::INFINITY, "deleted", *id, None, json!({ "id": id })));
            }
        }
        // In the order they were published: a release lists what merged since the one before it.
        events.sort_by(|a, b| a.0.total_cmp(&b.0));
        for (_, action, id, sig, release) in events {
            let delivery = format!("poll:{}:release:{id}:{action}:{}", self.t.key, sig.as_deref().unwrap_or("-"));
            match sig {
                Some(sig) => self.st.releases.insert(id, sig),
                None => self.st.releases.remove(&id),
            };
            let payload = json!({ "action": action, "repository": self.repository(None), "release": release });
            self.deliver("release", payload, delivery)?;
        }
        self.st.releases_seen = true;
        match etag {
            Some(etag) => self.st.etags.insert("releases".into(), etag),
            None => self.st.etags.remove("releases"),
        };
        Ok(())
    }

    /// Whether any issue links this pull request: checks are only kept on links.
    fn linked(&self, number: u64) -> AppResult<bool> {
        self.ctx.query(|_, r| {
            let range = Index::get(Table::GithubLinks, "by_repoId_and_kind_and_number")?
                .eq("repoId", js_number(self.t.repo_id))
                .eq("kind", "pull")
                .eq("number", js_number(number as f64));
            Ok(!take(r, &range, Order::Asc, 1)?.is_empty())
        })
    }

    /// Check status of the open pull requests issues link to.
    fn checks(&mut self) -> AppResult<()> {
        let mut open: Vec<(u64, PullSeen)> = self
            .st
            .pulls
            .iter()
            .filter(|(_, p)| matches!(p.s.as_str(), "open" | "draft") && sha_like(&p.h))
            .map(|(n, p)| (*n, p.clone()))
            .collect();
        open.sort_by(|a, b| b.1.u.total_cmp(&a.1.u));
        open.truncate(CHECKED_PULLS);
        let keep: HashSet<String> =
            open.iter().flat_map(|(n, _)| [format!("checks:{n}"), format!("status:{n}")]).collect();
        self.st.etags.retain(|k, _| !(k.starts_with("checks:") || k.starts_with("status:")) || keep.contains(k));
        for (number, pull) in open {
            if !self.linked(number)? {
                continue;
            }
            if !self.st.statuses_only {
                match self.suites(number, &pull.h) {
                    // Only GitHub saying this sign-in may not read checks switches, for good. A 404, a 410 or a
                    // limit is about this moment, and is tried again at the next poll.
                    Err(AppError::App { code: "github_not_accessible", .. }) => self.st.statuses_only = true,
                    done => {
                        done?;
                        continue;
                    }
                }
            }
            self.status(number, &pull.h)?;
        }
        Ok(())
    }

    fn check_suite(
        &mut self,
        number: u64,
        head: &str,
        status: &Value,
        conclusion: &Value,
        id: String,
    ) -> AppResult<()> {
        let suite = json!({ "head_sha": head, "status": status, "conclusion": conclusion,
                            "pull_requests": [{ "number": number }] });
        let payload = json!({ "action": "completed", "repository": self.repository(None), "check_suite": suite });
        let delivery = format!(
            "poll:{}:checks:{number}:{id}:{}:{}",
            self.t.key,
            status.as_str().unwrap_or("-"),
            conclusion.as_str().unwrap_or("-")
        );
        self.deliver("check_suite", payload, delivery)
    }

    /// Check suites, as an App's sign-in reads them.
    fn suites(&mut self, number: u64, head: &str) -> AppResult<()> {
        let key = format!("checks:{number}");
        let path = self.path(&format!("/commits/{head}/check-suites?per_page=50"));
        let (body, etag) = match self.f.get(&path, self.st.etags.get(&key).map(String::as_str))? {
            Got::Same => return Ok(()),
            Got::Fresh { body, etag } => (body, etag),
        };
        for s in body["check_suites"].as_array().cloned().unwrap_or_default() {
            let id = s["id"].as_u64().map_or_else(|| "-".to_owned(), |id| id.to_string());
            self.check_suite(number, head, &s["status"], &s["conclusion"], format!("{head}:{id}"))?;
        }
        match etag {
            Some(etag) => self.st.etags.insert(key, etag),
            None => self.st.etags.remove(&key),
        };
        Ok(())
    }

    /// The combined commit status, for a sign-in the Checks API refuses (a fine-grained token).
    fn status(&mut self, number: u64, head: &str) -> AppResult<()> {
        let key = format!("status:{number}");
        let path = self.path(&format!("/commits/{head}/status"));
        let (body, etag) = match self.f.get(&path, self.st.etags.get(&key).map(String::as_str))? {
            Got::Same => return Ok(()),
            Got::Fresh { body, etag } => (body, etag),
        };
        let state = body["state"].as_str().unwrap_or_default();
        if body["total_count"].as_u64().unwrap_or(0) > 0 {
            let (status, conclusion) = match state {
                "success" => (json!("completed"), json!("success")),
                "failure" | "error" => (json!("completed"), json!("failure")),
                _ => (json!("in_progress"), Value::Null),
            };
            self.check_suite(number, head, &status, &conclusion, format!("{head}:status"))?;
        }
        match etag {
            Some(etag) => self.st.etags.insert(key, etag),
            None => self.st.etags.remove(&key),
        };
        Ok(())
    }
}
