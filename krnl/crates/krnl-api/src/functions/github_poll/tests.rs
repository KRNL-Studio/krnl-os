//! The poller against a local stand-in for GitHub's REST API: a route table that keeps repositories, answers
//! 304 to a request that names the current ETag, and can refuse for the rate limit or not answer at all. No
//! real GitHub account is used. The same work sent through the webhook on a hosted core must leave the same
//! rows behind.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use krnl_core::Table;
use krnl_keys::GitHubKeychainError;
use krnl_store::test_support::{test_dir, TempDir};
use krnl_store::Store;
use serde_json::{json, Value};

use super::*;
use crate::functions::github_device::Keychain;
use crate::functions::js::to_iso_string;
use crate::functions::{fields, find, Run};
use crate::outbound::{Failure, Request, Response, Routes};
use crate::Identity;

const PAT: &str = "github_pat_11AAAAAAA0secretTokenValue_0123456789abcdefghij";
const OWNER: i64 = 47;
const REPO: i64 = 601;
const MINUTES: f64 = MINUTE;

#[derive(Default)]
struct Memory(Mutex<Option<String>>);

impl Keychain for Arc<Memory> {
    fn load(&self) -> Result<Option<String>, GitHubKeychainError> {
        Ok(self.0.lock().unwrap().clone())
    }

    fn save(&self, record: &str) -> Result<(), GitHubKeychainError> {
        *self.0.lock().unwrap() = Some(record.into());
        Ok(())
    }

    fn remove(&self) -> Result<(), GitHubKeychainError> {
        *self.0.lock().unwrap() = None;
        Ok(())
    }
}

fn iso(ms: f64) -> String {
    to_iso_string(ms).unwrap()
}

/* ------------------------------------------------------------------ the stand-in for GitHub */

/// What the stand-in serves for solo/notes, and what it was asked.
#[derive(Default)]
struct Hub {
    pulls: Vec<Value>,
    /// The default branch, newest first.
    commits: Vec<Value>,
    pr_commits: HashMap<u64, Vec<Value>>,
    releases: Vec<Value>,
    statuses: HashMap<String, Value>,
    /// Repositories `/user/repos` lists besides solo/notes.
    others: Vec<Value>,
    other_pulls: HashMap<String, Vec<Value>>,
    /// Answers given before anything else, in turn.
    queued: Vec<Result<Response, Failure>>,
    /// Answers given once, to the first request for that route (the path without its query).
    once: Vec<(String, Result<Response, Failure>)>,
    remaining: u64,
    asked: Vec<(String, Option<String>)>,
    /// The desktop, to see whether its GitHub lock is held while GitHub is asked; and what was seen.
    probe: Option<std::sync::Weak<App>>,
    locked: Vec<bool>,
}

impl Hub {
    fn answer(&mut self, request: &Request) -> Result<Response, Failure> {
        let path = request.url.strip_prefix("https://api.github.com").unwrap_or(&request.url).to_owned();
        self.asked.push((path.clone(), request.header_value("if-none-match").map(str::to_owned)));
        assert_eq!(request.header_value("authorization"), Some(format!("Bearer {PAT}").as_str()));
        if let Some(app) = self.probe.as_ref().and_then(std::sync::Weak::upgrade) {
            self.locked.push(app.github_device.as_ref().unwrap().busy());
        }
        if !self.queued.is_empty() {
            return self.queued.remove(0);
        }
        let route = path.split('?').next().unwrap();
        if let Some(i) = self.once.iter().position(|(r, _)| r == route) {
            return self.once.remove(i).1;
        }
        let body = if route == "/repos/solo/empty/commits" {
            // What GitHub answers for a repository with no commits yet.
            return Ok(Response::new(409, r#"{"message":"Git Repository is empty."}"#));
        } else if route == "/repos/solo/empty/releases" {
            json!([])
        } else if route == "/user/repos" {
            let mut all = vec![repo_json()];
            all.extend(self.others.clone());
            json!(all)
        } else if route == "/repos/solo/notes/pulls" {
            if path.contains("&page=") {
                json!([])
            } else {
                json!(self.pulls)
            }
        } else if let Some(n) = route.strip_prefix("/repos/solo/notes/pulls/").and_then(|r| r.strip_suffix("/commits"))
        {
            json!(self.pr_commits.get(&n.parse::<u64>().unwrap()).cloned().unwrap_or_default())
        } else if route == "/repos/solo/notes/commits" {
            assert!(path.contains("sha=main"), "{path}");
            json!(self.commits)
        } else if route == "/repos/solo/notes/releases" {
            json!(self.releases)
        } else if route.ends_with("/check-suites") {
            // A fine-grained token cannot read the Checks API.
            return Ok(Response::new(403, r#"{"message":"Resource not accessible by personal access token"}"#)
                .with_header("x-ratelimit-remaining", &self.remaining.to_string()));
        } else if let Some(sha) =
            route.strip_prefix("/repos/solo/notes/commits/").and_then(|r| r.strip_suffix("/status"))
        {
            self.statuses.get(sha).cloned().unwrap_or_else(|| json!({ "state": "pending", "total_count": 0 }))
        } else if let Some(name) = route.strip_prefix("/repos/").and_then(|r| r.strip_suffix("/pulls")) {
            json!(self.other_pulls.get(name).cloned().unwrap_or_default())
        } else {
            return Ok(Response::new(404, r#"{"message":"Not Found"}"#));
        };
        let text = body.to_string();
        let etag = format!("\"{}\"", hex::encode(&Sha256::digest(text.as_bytes())[..8]));
        self.remaining = self.remaining.saturating_sub(1);
        let limits = |r: Response| {
            r.with_header("x-ratelimit-remaining", &self.remaining.to_string())
                .with_header("x-ratelimit-reset", "4102444800")
        };
        if request.header_value("if-none-match") == Some(etag.as_str()) {
            return Ok(limits(Response::new(304, "")));
        }
        Ok(limits(Response::new(200, text).with_header("ETag", &etag)))
    }
}

fn repo_json() -> Value {
    json!({ "id": REPO, "full_name": "solo/notes", "default_branch": "main", "private": true,
            "owner": { "id": OWNER, "login": "solo", "type": "User" } })
}

/// A pull request as `GET /repos/{repo}/pulls` lists it.
#[derive(Clone, Copy)]
struct Pr<'a> {
    number: u64,
    title: &'a str,
    branch: &'a str,
    head: &'a str,
    created: f64,
    updated: f64,
    merged: Option<f64>,
}

fn pull(p: Pr) -> Value {
    json!({
        "number": p.number, "title": p.title, "body": "", "state": if p.merged.is_some() { "closed" } else { "open" },
        "draft": false, "html_url": format!("https://github.com/solo/notes/pull/{}", p.number),
        "user": { "login": "priya" }, "created_at": iso(p.created), "updated_at": iso(p.updated),
        "merged_at": p.merged.map(iso), "merge_commit_sha": p.merged.map(|_| "m1m1m1m1"),
        "head": { "ref": p.branch, "sha": p.head, "repo": { "id": REPO } },
        "base": { "ref": "main", "repo": { "id": REPO, "full_name": "solo/notes", "default_branch": "main",
                                           "private": true } },
    })
}

/// A commit as the REST API lists it.
fn commit(sha: &str, message: &str, at: f64) -> Value {
    json!({
        "sha": sha, "html_url": format!("https://github.com/solo/notes/commit/{sha}"), "author": { "login": "priya" },
        "commit": { "message": message, "author": { "name": "Priya", "date": iso(at) },
                    "committer": { "name": "GitHub", "date": iso(at) } },
    })
}

fn release(id: u64, tag: &str, at: f64) -> Value {
    json!({
        "id": id, "tag_name": tag, "name": tag, "body": format!("Notes for {tag}"), "draft": false,
        "prerelease": false, "html_url": format!("https://github.com/solo/notes/releases/{tag}"),
        "author": { "login": "rohit" }, "published_at": iso(at),
    })
}

/* ------------------------------------------------------------------ a desktop, or a hosted core */

struct Fixture {
    app: Arc<App>,
    _dir: TempDir,
    workspace: String,
    project: String,
    one: String,
    two: String,
    hub: Arc<Mutex<Hub>>,
    keychain: Arc<Memory>,
}

impl Fixture {
    /// A desktop signed in to GitHub with a personal access token, with solo/notes connected to Atlas (ATL),
    /// which has two issues.
    fn desktop(name: &str) -> Self {
        let f = Self::new(name, true);
        let user = f.ctx().query(|ctx, r| Ok(str_of(&ctx.user(r)?.unwrap(), "_id").to_owned())).unwrap();
        let record = json!({
            "owner": { "device": f.app.store.device(), "user": user },
            "account": { "id": OWNER, "login": "solo" }, "kind": "token", "token": PAT,
        });
        f.keychain.save(&record.to_string()).unwrap();
        f
    }

    /// A core with the App's settings, which takes GitHub's webhooks, with the same project and connection.
    fn hosted(name: &str) -> Self {
        let f = Self::new(name, false);
        f.app.outbound.set_env(&crate::functions::github::tests::ENV);
        f
    }

    fn new(name: &str, desktop: bool) -> Self {
        let dir = test_dir(&format!("krnl-github-poll-{name}-"));
        let store = Store::open_for_test(&dir.path().join("krnl.db"), &[41; 32]).unwrap();
        let identity = Identity {
            token_identifier: format!("local|{}", store.device()),
            name: "Rohit".into(),
            email: String::new(),
        };
        let mut app = App::new(store, identity, None);
        app.outbound.set_env(&[]);
        let keychain = Arc::new(Memory::default());
        if desktop {
            app.github_desktop = true;
            app.github_device = Some(Device::new(None, None, keychain.clone(), |_| false));
        }
        let hub = Arc::new(Mutex::new(Hub { remaining: 5000, ..Hub::default() }));
        let served = hub.clone();
        app.outbound.route(Routes::new().on("GET https://api.github.com/", move |r| served.lock().unwrap().answer(r)));
        let mut f = Self {
            app: Arc::new(app),
            _dir: dir,
            workspace: String::new(),
            project: String::new(),
            one: String::new(),
            two: String::new(),
            hub,
            keychain,
        };
        f.call("users:ensure", json!({}));
        f.workspace = f.call("workspaces:create", json!({ "name": "KRNL" })).as_str().unwrap().into();
        f.project =
            f.call("projects:create", json!({ "workspaceId": f.workspace, "name": "Atlas" })).as_str().unwrap().into();
        f.call("projects:update", json!({ "projectId": f.project, "key": "ATL" }));
        f.call("issues:create", json!({ "projectId": f.project, "title": "Login" }));
        f.call("issues:create", json!({ "projectId": f.project, "title": "Groundwork" }));
        f.one = f.issue(1);
        f.two = f.issue(2);
        let me = f.ctx().query(|ctx, r| Ok(str_of(&ctx.user(r)?.unwrap(), "_id").to_owned())).unwrap();
        let member = f
            .app
            .store
            .read(|r| r.first(Table::Members, &[("workspaceId", json!(f.workspace)), ("userId", json!(me))]))
            .unwrap()
            .unwrap();
        let added_by = str_of(&member, "_id").to_owned();
        f.put(
            Table::GithubInstallations,
            json!({ "workspaceId": f.workspace, "installationId": -OWNER, "account": "solo", "accountType": "User",
                    "addedBy": added_by }),
        );
        f.put(
            Table::GithubRepos,
            json!({ "workspaceId": f.workspace, "projectId": f.project, "installationId": -OWNER, "repoId": REPO,
                    "fullName": "solo/notes", "defaultBranch": "main", "private": true, "automation": true,
                    "addedBy": added_by }),
        );
        f
    }

    fn device(&self) -> &Device {
        self.app.github_device.as_ref().unwrap()
    }

    fn ctx(&self) -> ActionCtx<'_> {
        ActionCtx::new(&self.app, Some(&self.app.identity))
    }

    fn call(&self, path: &str, args: Value) -> Value {
        let ctx = self.ctx();
        if let Some(Run::Mutation(call)) = find(path, "mutation") {
            return ctx.mutation(|ctx, w| call(ctx, w, args)).unwrap();
        }
        let Some(Run::Query(call)) = find(path, "query") else { panic!("missing {path}") };
        ctx.query(|ctx, r| call(ctx, r, args).map(krnl_core::Visible::into_inner)).unwrap()
    }

    fn put(&self, table: Table, v: Value) -> String {
        self.app.store.write(|w| w.insert(table, fields(v))).unwrap()
    }

    fn issue(&self, number: u32) -> String {
        let row = self
            .app
            .store
            .read(|r| r.first(Table::Issues, &[("projectId", json!(self.project)), ("number", json!(number))]))
            .unwrap()
            .unwrap();
        str_of(&row, "_id").to_owned()
    }

    fn status(&self, issue: &str) -> String {
        let row = self.app.store.read(|r| r.get(Table::Issues, issue)).unwrap().unwrap();
        str_of(&row, "status").to_owned()
    }

    fn lines(&self, issue: &str) -> Vec<String> {
        let a = json!({ "issueId": issue, "paginationOpts": { "numItems": 50, "cursor": null } });
        let page = self.call("issues:activity", a);
        page["page"].as_array().unwrap().iter().map(|x| x["entry"]["body"].as_str().unwrap().to_owned()).collect()
    }

    fn sweep(&self, now: f64) -> f64 {
        sweep(&self.app, now)
    }

    fn hub(&self) -> std::sync::MutexGuard<'_, Hub> {
        self.hub.lock().unwrap()
    }

    /// What was asked since the last look, as paths.
    fn asked(&self) -> Vec<(String, Option<String>)> {
        std::mem::take(&mut self.hub().asked)
    }

    fn rows(&self, table: Table) -> Vec<Doc> {
        self.app.store.read(|r| Ok(crate::access::take(r.scan(table, &[], Order::Asc, None)?, 500, |_| true))).unwrap()
    }

    /// A webhook delivery for solo/notes, signed as GitHub signs one (hosted only).
    fn send(&self, event: &str, id: &str, payload: Value) {
        use crate::functions::github_http::tests::{delivery, webhook, SECRET};
        let repository = json!({ "id": REPO, "full_name": "solo/notes", "default_branch": "main", "private": true });
        let body = delivery(-OWNER, &repository, &payload);
        assert_eq!(webhook(&self.app, event, id, SECRET, &body).status, 200, "{event} {id}");
    }

    fn status_of_poll(&self) -> Value {
        self.device().poll.status(&self.ctx(), &self.project, now_ms()).unwrap()
    }

    /// Everything GitHub wrote, with this core's own ids and times taken out: what a person sees.
    fn written(&self) -> Value {
        let number = |issue: &str| {
            if issue == self.one {
                1
            } else if issue == self.two {
                2
            } else {
                0
            }
        };
        let mut links: Vec<String> = self
            .rows(Table::GithubLinks)
            .into_iter()
            .map(|mut l| {
                let n = number(str_of(&l, "issueId"));
                for k in ["_id", "_creationTime", "workspaceId", "projectId", "issueId"] {
                    l.remove(k);
                }
                l.insert("issue".into(), json!(n));
                Value::Object(l).to_string()
            })
            .collect();
        links.sort();
        let changelog: Vec<Value> = self
            .rows(Table::ChangelogEntries)
            .into_iter()
            .map(|e| {
                let issues: Vec<i32> =
                    e["issueIds"].as_array().unwrap().iter().map(|i| number(i.as_str().unwrap())).collect();
                json!({ "tag": e["tag"], "name": e["name"], "notes": e["notes"], "publishedAt": e["publishedAt"],
                        "issues": issues })
            })
            .collect();
        json!({
            "status": [self.status(&self.one), self.status(&self.two)],
            "activity": [self.lines(&self.one), self.lines(&self.two)],
            "links": links,
            "changelog": changelog,
            "strays": self.rows(Table::GithubStrays).len(),
        })
    }
}

/* ------------------------------------------------------------------ tests */

#[test]
fn the_action_a_webhook_would_have_sent_follows_from_what_was_seen_before() {
    let seen = |s: &str, h: &str| PullSeen { s: s.into(), h: h.into(), ..PullSeen::default() };
    let base = 1000.0;
    // Before the poller was watching: a merge then is a suggestion, not a move.
    assert_eq!(action_for(None, "merged", "a", 10.0, 999.0, base), None);
    assert_eq!(action_for(None, "merged", "a", 10.0, 1001.0, base), Some("closed"));
    assert_eq!(action_for(None, "open", "a", 1001.0, f64::NAN, base), Some("opened"));
    assert_eq!(action_for(None, "open", "a", 10.0, f64::NAN, base), Some("edited"));
    assert_eq!(action_for(Some(&seen("open", "a")), "open", "a", 0.0, f64::NAN, base), Some("edited"));
    assert_eq!(action_for(Some(&seen("open", "a")), "open", "b", 0.0, f64::NAN, base), Some("synchronize"));
    assert_eq!(action_for(Some(&seen("open", "a")), "merged", "a", 0.0, 2000.0, base), Some("closed"));
    // Seen merged again (a branch deleted after the merge): not a second merge.
    assert_eq!(action_for(Some(&seen("merged", "a")), "merged", "a", 0.0, 2000.0, base), Some("edited"));
    assert_eq!(action_for(Some(&seen("closed", "a")), "open", "a", 0.0, f64::NAN, base), Some("reopened"));
    assert_eq!(action_for(Some(&seen("draft", "a")), "open", "a", 0.0, f64::NAN, base), Some("ready_for_review"));
    assert_eq!(action_for(Some(&seen("open", "a")), "draft", "a", 0.0, f64::NAN, base), Some("converted_to_draft"));
}

#[test]
fn a_merge_moves_its_issue_once_and_a_replay_changes_nothing() {
    let f = Fixture::desktop("merge");
    let t0 = now_ms();
    let pr = Pr {
        number: 5,
        title: "ATL-1: login",
        branch: "atl-1-login",
        head: "aaaaaaa1",
        created: t0 + 1000.0,
        updated: t0 + 1000.0,
        merged: None,
    };
    f.hub().pulls = vec![pull(pr)];
    f.sweep(t0 + 2.0 * MINUTES);
    assert_eq!(f.status(&f.one), "in_progress");
    assert_eq!(
        f.lines(&f.one),
        [
            "moved it from Todo to In progress: pull request solo/notes#5 was opened",
            "linked pull request solo/notes#5: ATL-1: login"
        ]
    );
    let polled = f.status_of_poll();
    assert_eq!(polled["pause"], Value::Null);
    assert_eq!(polled["repos"][0]["checkedAt"], json!(t0 + 2.0 * MINUTES));
    assert_eq!(polled["repos"][0]["error"], Value::Null);

    // Nothing new: every list is asked with its ETag and GitHub answers 304.
    f.asked();
    f.sweep(t0 + 10.0 * MINUTES);
    let asked = f.asked();
    assert!(!asked.is_empty());
    assert!(asked.iter().all(|(_, etag)| etag.is_some()), "{asked:?}");

    // The merge moves it to Done, once.
    f.hub().pulls = vec![pull(Pr { updated: t0 + 11.0 * MINUTES, merged: Some(t0 + 11.0 * MINUTES), ..pr })];
    f.sweep(t0 + 20.0 * MINUTES);
    assert_eq!(f.status(&f.one), "done");
    let after_merge = f.lines(&f.one);
    assert_eq!(after_merge[0], "moved it from In progress to Done: pull request solo/notes#5 was merged");
    let written = f.written();

    // A person's later change wins: seen merged again (its branch deleted), it is not merged a second time.
    f.call("issues:update", json!({ "issueId": f.one, "status": "in_review" }));
    f.hub().pulls = vec![pull(Pr { updated: t0 + 21.0 * MINUTES, merged: Some(t0 + 11.0 * MINUTES), ..pr })];
    f.sweep(t0 + 40.0 * MINUTES);
    assert_eq!(f.status(&f.one), "in_review");

    // Replay: the poller forgets everything it remembered and reads it all again. The deliveries were seen.
    f.call("issues:update", json!({ "issueId": f.one, "status": "done" }));
    let before = f.written();
    f.app.store.write(|w| Ok(w.conn().execute("delete from meta where key like 'github_poll_v1:%'", [])?)).unwrap();
    f.device().poll.kick();
    f.sweep(t0 + 41.0 * MINUTES);
    assert_eq!(f.written(), before);
    assert_eq!(written["status"], before["status"]);
}

#[test]
fn polling_and_webhooks_leave_the_same_rows() {
    let desktop = Fixture::desktop("same-desktop");
    let hosted = Fixture::hosted("same-hosted");
    let t0 = now_ms();
    let pr = Pr {
        number: 5,
        title: "ATL-1: login",
        branch: "atl-1-login",
        head: "aaaaaaa1",
        created: t0 + 1000.0,
        updated: t0 + 2000.0,
        merged: None,
    };
    let groundwork = commit("aaaaaaa1", "ATL-2 groundwork", t0 + 1500.0);
    let old = commit("0000000f", "Start", t0 - 60.0 * MINUTES);
    {
        let mut hub = desktop.hub();
        hub.pulls = vec![pull(pr)];
        hub.pr_commits.insert(5, vec![groundwork.clone()]);
        hub.commits = vec![old.clone()];
        hub.statuses.insert("aaaaaaa1".into(), json!({ "state": "failure", "total_count": 1 }));
    }
    desktop.sweep(t0 + 2.0 * MINUTES);
    // What GitHub's webhooks say about the same: opened, a push to its branch, checks failed.
    let mut opened = pull(pr);
    opened["merged"] = json!(false);
    hosted.send("pull_request", "1", json!({ "action": "opened", "pull_request": opened }));
    hosted.send("push", "2", json!({ "ref": "refs/heads/atl-1-login", "commits": [super::push_commit(&groundwork)] }));
    hosted.send(
        "check_suite",
        "3",
        json!({ "action": "completed", "check_suite": { "head_sha": "aaaaaaa1", "status": "completed",
                "conclusion": "failure", "pull_requests": [{ "number": 5 }] } }),
    );
    assert_eq!(desktop.written(), hosted.written());
    assert_eq!(
        desktop.rows(Table::GithubLinks).iter().filter(|l| l.get("checks") == Some(&json!("failure"))).count(),
        1
    );

    // Merged, with its commit on main, then a release.
    let merged_at = t0 + 11.0 * MINUTES;
    let merged = Pr { updated: merged_at, merged: Some(merged_at), ..pr };
    let landed = commit("bbbbbbb2", "ATL-1: login (#5)", merged_at);
    {
        let mut hub = desktop.hub();
        hub.pulls = vec![pull(merged)];
        hub.commits = vec![landed.clone(), old];
    }
    desktop.sweep(t0 + 20.0 * MINUTES);
    let mut closed = pull(merged);
    closed["merged"] = json!(true);
    hosted.send("pull_request", "4", json!({ "action": "closed", "pull_request": closed }));
    hosted.send("push", "5", json!({ "ref": "refs/heads/main", "commits": [super::push_commit(&landed)] }));
    assert_eq!(desktop.status(&desktop.one), "done");
    assert_eq!(desktop.written(), hosted.written());

    let v1 = release(9, "v1", t0 + 25.0 * MINUTES);
    desktop.hub().releases = vec![v1.clone()];
    desktop.sweep(t0 + 30.0 * MINUTES);
    hosted.send("release", "6", json!({ "action": "published", "release": v1 }));
    let written = desktop.written();
    assert_eq!(written, hosted.written());
    assert_eq!(written["changelog"][0]["issues"], json!([1]));

    // An edit and a deletion reach the changelog too.
    let mut edited = release(9, "v1", t0 + 25.0 * MINUTES);
    edited["body"] = json!("Better notes");
    desktop.hub().releases = vec![edited.clone()];
    desktop.sweep(t0 + 50.0 * MINUTES);
    hosted.send("release", "7", json!({ "action": "edited", "release": edited }));
    assert_eq!(desktop.written(), hosted.written());
    desktop.hub().releases = vec![];
    desktop.sweep(t0 + 70.0 * MINUTES);
    hosted.send("release", "8", json!({ "action": "deleted", "release": { "id": 9 } }));
    assert_eq!(desktop.written(), hosted.written());
    assert_eq!(desktop.written()["changelog"], json!([]));
}

#[test]
fn moving_issues_off_links_without_moving() {
    let f = Fixture::desktop("automation-off");
    let repo = str_of(&f.rows(Table::GithubRepos)[0], "_id").to_owned();
    f.call("github:setAutomation", json!({ "id": repo, "automation": false }));
    let t0 = now_ms();
    let pr = Pr {
        number: 6,
        title: "Fixes ATL-1",
        branch: "tidy",
        head: "ccccccc3",
        created: t0 + 1000.0,
        updated: t0 + 1000.0,
        merged: Some(t0 + 1000.0),
    };
    f.hub().pulls = vec![pull(pr)];
    f.sweep(t0 + 2.0 * MINUTES);
    assert_eq!(f.status(&f.one), "todo");
    assert_eq!(f.lines(&f.one), ["linked pull request solo/notes#6: Fixes ATL-1"]);
}

#[test]
fn a_rate_limit_or_retry_after_pauses_until_github_says() {
    let f = Fixture::desktop("rate");
    let t0 = now_ms();
    let reset = t0 + 30.0 * MINUTES;
    f.hub().queued.push(Ok(Response::new(403, r#"{"message":"API rate limit exceeded"}"#)
        .with_header("x-ratelimit-remaining", "0")
        .with_header("x-ratelimit-reset", &((reset / 1000.0).floor()).to_string())));
    let next = f.sweep(t0);
    let until = (reset / 1000.0).floor() * 1000.0;
    assert_eq!(next, until);
    let status = f.status_of_poll();
    assert_eq!(status["pause"]["reason"], "rate_limited");
    assert!(status["repos"][0]["error"].as_str().unwrap().contains("limiting"));
    f.asked();
    // Until then, nothing is asked.
    assert_eq!(f.sweep(t0 + 10.0 * MINUTES), until);
    assert!(f.asked().is_empty());
    // A person asking to check now does not override GitHub.
    f.device().poll.kick();
    f.sweep(t0 + 11.0 * MINUTES);
    assert!(f.asked().is_empty());
    f.sweep(until + 1.0);
    assert!(!f.asked().is_empty());

    // Retry-After, on a secondary limit.
    let t1 = until + 20.0 * MINUTES;
    f.hub().queued.push(Ok(Response::new(429, "").with_header("retry-after", "120")));
    assert_eq!(f.sweep(t1), t1 + 120.0 * SECOND);
    assert_eq!(f.sweep(t1 + 60.0 * SECOND), t1 + 120.0 * SECOND);

    // Below the floor, the rest of the hour is left to the person.
    f.hub().remaining = 50;
    f.device().poll.kick();
    let next = f.sweep(t1 + 3.0 * MINUTES);
    // GitHub's reset is in 2100 here: the pause is cut to the hour GitHub's limit lasts.
    assert_eq!(next, t1 + 63.0 * MINUTES);
    assert_eq!(f.status_of_poll()["pause"]["reason"], "rate_limited");
}

#[test]
fn no_answer_backs_off_and_the_background_pauses() {
    let f = Fixture::desktop("offline");
    let t0 = now_ms();
    f.hub().queued.push(Err(Failure::Network("offline".into())));
    assert_eq!(f.sweep(t0), t0 + MINUTES);
    assert_eq!(f.status_of_poll()["pause"]["reason"], "offline");
    f.hub().queued.push(Err(Failure::Network("offline".into())));
    assert_eq!(f.sweep(t0 + MINUTES), t0 + 3.0 * MINUTES);
    // Back online: it reads again, and quiet repositories are asked less and less often.
    let next = f.sweep(t0 + 3.0 * MINUTES);
    assert_eq!(next, t0 + 3.0 * MINUTES + EVERY);
    let mut at = next;
    let mut gaps = Vec::new();
    for _ in 0..4 {
        let then = f.sweep(at);
        gaps.push((then - at) / MINUTES);
        at = then;
    }
    assert_eq!(gaps, [2.0, 4.0, 4.0, 4.0], "a quiet repository is asked less often");

    // In the background for long, it waits half an hour from its last check; back in front, everything is due at once.
    let p = &f.device().poll;
    p.focus("main", false, at);
    f.asked();
    f.sweep(at + 11.0 * MINUTES);
    assert!(f.asked().is_empty());
    assert_eq!(p.status(&f.ctx(), &f.project, at + 11.0 * MINUTES).unwrap()["pause"]["reason"], "background");
    p.focus("main", true, at + 12.0 * MINUTES);
    f.sweep(at + 12.0 * MINUTES);
    assert!(!f.asked().is_empty());
}

#[test]
fn a_refused_token_stops_polling_until_a_new_sign_in() {
    let f = Fixture::desktop("refused");
    f.hub().queued.push(Ok(Response::new(401, r#"{"message":"Bad credentials"}"#)));
    let t0 = now_ms();
    assert_eq!(f.sweep(t0), t0 + LATER);
    let status = f.status_of_poll();
    assert_eq!(status["pause"]["reason"], "signed_out");
    assert!(status["repos"][0]["error"].as_str().unwrap().contains("Sign in to GitHub again"));
    // The token is forgotten, as for any refused call, and nothing is asked again until a sign-in.
    assert!(!f.keychain.load().unwrap().unwrap().contains(PAT));
    f.asked();
    f.sweep(t0 + LATER + 1.0);
    assert!(f.asked().is_empty());
}

#[test]
fn a_pull_request_in_an_unconnected_repository_that_names_an_issue_is_a_stray() {
    let f = Fixture::desktop("stray");
    let t0 = now_ms();
    {
        let mut hub = f.hub();
        hub.others = vec![json!({ "id": 700, "full_name": "solo/site", "default_branch": "main", "private": false,
                                  "owner": { "id": OWNER, "login": "solo", "type": "User" } })];
    }
    // First sight of it is its baseline: what came before is not news.
    f.sweep(t0);
    let mut stray = pull(Pr {
        number: 3,
        title: "Fixes ATL-2",
        branch: "x",
        head: "ddddddd4",
        created: t0 + 1000.0,
        updated: t0 + 1000.0,
        merged: None,
    });
    stray["base"]["repo"] = json!({ "id": 700, "full_name": "solo/site", "default_branch": "main", "private": false });
    f.hub().other_pulls.insert("solo/site".into(), vec![stray]);
    f.sweep(t0 + 20.0 * MINUTES);
    let strays = f.rows(Table::GithubStrays);
    assert_eq!(strays.len(), 1);
    assert_eq!((strays[0]["repo"].as_str(), strays[0]["key"].as_str()), (Some("solo/site"), Some("ATL-2")));
    assert_eq!(f.status(&f.two), "todo");
}

#[test]
fn a_repository_connected_the_other_way_says_so() {
    let f = Fixture::desktop("other-way");
    let row = f.rows(Table::GithubRepos)[0].clone();
    f.app
        .store
        .write(|w| w.patch(Table::GithubRepos, str_of(&row, "_id"), fields(json!({ "installationId": 77 }))))
        .unwrap();
    f.sweep(now_ms());
    let status = f.status_of_poll();
    assert!(status["repos"][0]["error"].as_str().unwrap().contains("other kind of GitHub sign-in"));
    assert!(f.asked().iter().all(|(p, _)| p.starts_with("/user/")));
}

impl Fixture {
    /// Connects a second repository, solo/empty, made a moment ago: it has no commits.
    fn connect_empty(&self) -> String {
        let first = self.rows(Table::GithubRepos)[0].clone();
        self.put(
            Table::GithubRepos,
            json!({ "workspaceId": self.workspace, "projectId": self.project, "installationId": -OWNER, "repoId": 602,
                    "fullName": "solo/empty", "defaultBranch": "main", "private": true, "automation": true,
                    "addedBy": first["addedBy"] }),
        )
    }

    fn polled(&self, repo: &str) -> Value {
        let status = self.status_of_poll();
        status["repos"].as_array().unwrap().iter().find(|r| r["id"] == repo).cloned().unwrap()
    }

    fn state(&self) -> RepoState {
        self.ctx().query(|_, r| load_state(r, &key_for(-OWNER as f64, REPO as f64))).unwrap().unwrap()
    }
}

fn login(t0: f64) -> Pr<'static> {
    Pr {
        number: 5,
        title: "ATL-1: login",
        branch: "atl-1-login",
        head: "aaaaaaa1",
        created: t0 + 1000.0,
        updated: t0 + 1000.0,
        merged: None,
    }
}

#[test]
fn an_empty_repository_or_a_refusal_stays_with_that_repository() {
    let f = Fixture::desktop("empty");
    let notes = str_of(&f.rows(Table::GithubRepos)[0], "_id").to_owned();
    let empty = f.connect_empty();
    let t0 = now_ms();
    f.hub().pulls = vec![pull(login(t0))];
    // GitHub answers 409 to the commits of a repository with none. That is no commits, not GitHub gone.
    f.sweep(t0 + 2.0 * MINUTES);
    assert_eq!(f.status_of_poll()["pause"], Value::Null);
    assert_eq!(f.polled(&empty)["error"], Value::Null);
    assert_eq!(f.polled(&notes)["error"], Value::Null);
    assert_eq!(f.status(&f.one), "in_progress", "the other repository is still read");

    // Any other answer the poller does not expect is an error on that repository alone, tried again later.
    f.device().poll.kick();
    f.hub().once.push(("/repos/solo/empty/releases".into(), Ok(Response::new(422, r#"{"message":"No"}"#))));
    f.sweep(t0 + 3.0 * MINUTES);
    assert_eq!(f.status_of_poll()["pause"], Value::Null);
    assert!(f.polled(&empty)["error"].as_str().unwrap().contains("HTTP 422"), "{}", f.polled(&empty));
    assert_eq!(f.polled(&notes)["error"], Value::Null);
    assert_eq!(f.polled(&notes)["checkedAt"], json!(t0 + 3.0 * MINUTES));
    f.asked();
    f.sweep(t0 + 6.0 * MINUTES);
    assert!(f.asked().iter().all(|(p, _)| !p.starts_with("/repos/solo/empty/")), "asked again before LATER");

    // GitHub itself failing still backs the whole poller off.
    f.device().poll.kick();
    f.hub().queued.push(Ok(Response::new(502, "Bad gateway")));
    f.sweep(t0 + 7.0 * MINUTES);
    assert_eq!(f.status_of_poll()["pause"]["reason"], "offline");
}

#[test]
fn commits_on_a_branch_a_failed_read_missed_are_read_at_the_next_poll() {
    let f = Fixture::desktop("branch-retry");
    let t0 = now_ms();
    {
        let mut hub = f.hub();
        hub.pulls = vec![pull(login(t0))];
        hub.pr_commits.insert(5, vec![commit("aaaaaaa1", "ATL-2 groundwork", t0 + 500.0)]);
        hub.once.push(("/repos/solo/notes/pulls/5/commits".into(), Err(Failure::Network("offline".into()))));
    }
    let commit_links = || {
        f.rows(Table::GithubLinks).iter().filter(|l| l["kind"] == "commit" && l["issueId"] == f.two.as_str()).count()
    };
    f.sweep(t0 + 2.0 * MINUTES);
    assert_eq!(f.status(&f.one), "in_progress", "the pull request was delivered");
    assert_eq!(f.status_of_poll()["pause"]["reason"], "offline");
    assert_eq!(commit_links(), 0, "its commits were not read");
    // GitHub is back. The pull request list has not changed, yet its branch is read again.
    f.sweep(t0 + 5.0 * MINUTES);
    assert_eq!(commit_links(), 1, "the commit naming ATL-2 was lost");
    assert_eq!(f.state().pulls[&5].b.as_deref(), Some("aaaaaaa1"));
    // And only once.
    f.asked();
    f.device().poll.kick();
    f.sweep(t0 + 8.0 * MINUTES);
    assert!(f.asked().iter().all(|(p, _)| !p.contains("/pulls/5/commits")));
}

#[test]
fn only_github_saying_checks_are_not_accessible_switches_to_commit_statuses() {
    let f = Fixture::desktop("checks-switch");
    let t0 = now_ms();
    let suites = "/repos/solo/notes/commits/aaaaaaa1/check-suites";
    {
        let mut hub = f.hub();
        hub.pulls = vec![pull(login(t0))];
        hub.once.push((suites.into(), Ok(Response::new(404, r#"{"message":"Not Found"}"#))));
    }
    f.sweep(t0 + 2.0 * MINUTES);
    assert!(!f.state().statuses_only, "a 404 is not a missing permission");
    // A secondary limit sent as a bare 403 is a rate limit, not a missing permission either.
    f.device().poll.kick();
    f.hub().once.push((
        suites.into(),
        Ok(Response::new(403, r#"{"message":"You have exceeded a secondary rate limit."}"#)
            .with_header("x-ratelimit-remaining", "4000")
            .with_header("x-ratelimit-reset", &((t0 + 25.0 * MINUTES) / 1000.0).floor().to_string())),
    ));
    f.sweep(t0 + 20.0 * MINUTES);
    assert!(!f.state().statuses_only);
    assert_eq!(f.status_of_poll()["pause"]["reason"], "rate_limited");
    // The stand-in's own answer: "Resource not accessible by personal access token".
    f.sweep(t0 + 40.0 * MINUTES);
    assert!(f.state().statuses_only);
}

#[test]
fn the_poller_asks_github_without_holding_the_sign_in() {
    let f = Fixture::desktop("unlocked");
    f.hub().probe = Some(Arc::downgrade(&f.app));
    let t0 = now_ms();
    f.hub().pulls = vec![pull(login(t0))];
    f.sweep(t0 + 2.0 * MINUTES);
    let locked = std::mem::take(&mut f.hub().locked);
    assert!(locked.len() > 3, "{locked:?}");
    assert!(locked.iter().all(|held| !held), "the GitHub settings would wait on every request: {locked:?}");
}

#[test]
fn a_refused_token_is_kept_when_a_new_one_was_saved_meanwhile() {
    let f = Fixture::desktop("refused-replaced");
    let ctx = f.ctx();
    let newer = "github_pat_22BBBBBBB0anotherTokenValue_0123456789abcdefghij";
    let result: AppResult<()> = f.device().with_credential_unlocked(&ctx, &f.project, |_, _| {
        // A new token is saved while GitHub is asked with the old one, which it then refuses.
        let record = f.keychain.load().unwrap().unwrap().replace(PAT, newer);
        f.keychain.save(&record).unwrap();
        Err(crate::functions::github_device::reconnect())
    });
    assert!(result.is_err());
    assert!(f.keychain.load().unwrap().unwrap().contains(newer));
}

#[test]
fn the_app_is_in_the_background_only_when_no_window_has_focus() {
    let f = Fixture::desktop("windows");
    let p = &f.device().poll;
    let t0 = now_ms();
    p.focus("main", true, t0);
    // Another window takes focus, and the system says so before the first one says it lost it.
    p.focus("settings", true, t0 + SECOND);
    p.focus("main", false, t0 + 2.0 * SECOND);
    f.asked();
    f.sweep(t0 + 20.0 * MINUTES);
    assert!(!f.asked().is_empty(), "polling stopped with a window in front");
    // The last window goes to the background: then it slows down, and checked a minute ago, it waits.
    p.focus("settings", false, t0 + 21.0 * MINUTES);
    f.sweep(t0 + 40.0 * MINUTES);
    assert!(f.asked().is_empty());
}

#[test]
fn in_the_background_it_checks_every_half_hour_and_catches_up_when_a_window_is_back() {
    let f = Fixture::desktop("background-slow");
    let p = &f.device().poll;
    let t0 = now_ms();
    p.focus("main-0", true, t0);
    f.sweep(t0);
    p.focus("main-0", false, t0 + MINUTES);
    f.asked();
    // Just gone to the background: the usual pace for a while.
    f.sweep(t0 + 5.0 * MINUTES);
    assert!(!f.asked().is_empty(), "it slowed down too soon");
    // No window in front for long: nothing until half an hour after the last check, whatever is due.
    assert_eq!(f.sweep(t0 + 12.0 * MINUTES), t0 + 35.0 * MINUTES);
    assert!(f.asked().is_empty());
    assert_eq!(f.sweep(t0 + 34.0 * MINUTES), t0 + 35.0 * MINUTES);
    assert!(f.asked().is_empty());
    // It never stops for good: every half hour it reads what GitHub has, and says when it looks next.
    let next = f.sweep(t0 + 35.0 * MINUTES);
    assert!(!f.asked().is_empty(), "the background check did not run");
    assert_eq!(next, t0 + 65.0 * MINUTES);
    f.sweep(t0 + 36.0 * MINUTES);
    assert!(f.asked().is_empty());
    assert_eq!(p.status(&f.ctx(), &f.project, t0 + 36.0 * MINUTES).unwrap()["pause"]["reason"], "background");
    // A window back in front: everything is due at once, even what was read a minute ago (it would not be due
    // for two more minutes), and the usual pace is back.
    p.focus("main-1", true, t0 + 36.5 * MINUTES);
    let next = f.sweep(t0 + 36.5 * MINUTES);
    assert!(!f.asked().is_empty(), "it did not catch up");
    assert!(next < t0 + 36.5 * MINUTES + BACKGROUND_EVERY, "{}", (next - t0) / MINUTES);
    assert!(p.status(&f.ctx(), &f.project, t0 + 36.5 * MINUTES).unwrap()["pause"].is_null());
}

#[test]
fn in_the_background_each_check_reads_those_waiting_longest_so_none_is_left_out() {
    let f = Fixture::desktop("background-fair");
    let p = &f.device().poll;
    let t0 = now_ms();
    // Two more unconnected repositories than one check reads for strays.
    f.hub().others = (0..STRAYS + 2)
        .map(|n| {
            json!({ "id": 700 + n, "full_name": format!("solo/s{n}"), "default_branch": "main", "private": false,
                    "owner": { "id": OWNER, "login": "solo", "type": "User" } })
        })
        .collect();
    p.focus("main-0", false, t0 - 20.0 * MINUTES);
    let read = |f: &Fixture| -> HashSet<String> {
        f.asked()
            .into_iter()
            .filter_map(|(path, _)| {
                path.strip_prefix("/repos/solo/s").map(|rest| rest.split('/').next().unwrap().into())
            })
            .collect()
    };
    f.sweep(t0);
    assert_eq!(read(&f).len(), STRAYS);
    // Half an hour on, every one is due again. The two not read yet come first, whatever the list's order.
    f.sweep(t0 + BACKGROUND_EVERY);
    let second = read(&f);
    assert_eq!(second.len(), STRAYS);
    assert!(second.contains(&STRAYS.to_string()) && second.contains(&(STRAYS + 1).to_string()), "{second:?}");
}

#[test]
fn a_clock_put_back_never_holds_the_checks_off_until_it_catches_up() {
    let f = Fixture::desktop("clock-back");
    let p = &f.device().poll;
    let t0 = now_ms();
    let ahead = t0 + 3.0 * 24.0 * 60.0 * MINUTES;
    // A check three days ahead, then the clock is put back to now.
    p.focus("main-0", true, ahead - MINUTES);
    f.sweep(ahead);
    f.asked();
    // In front: each repository was due two minutes after that check, days from now. It is due now instead.
    let next = f.sweep(t0);
    assert!(!f.asked().is_empty(), "a repository due in the future held the check off");
    assert_eq!(next, t0 + EVERY, "the next check is from now, not from three days ahead");
    // In the background: the last check, days ahead, does not hold the half-hourly one off either.
    p.focus("main-0", false, t0 - 20.0 * MINUTES);
    f.sweep(ahead);
    f.asked();
    f.sweep(t0);
    assert!(!f.asked().is_empty(), "a background check in the future held this one off");
    assert_eq!(f.sweep(t0 + MINUTES), t0 + BACKGROUND_EVERY, "and the half hour counts from now");
    assert!(f.asked().is_empty());
    // A pause set three days ahead (offline, backing off) is stale too.
    f.hub().queued.push(Err(Failure::Network("offline".into())));
    p.focus("main-0", true, ahead);
    assert_eq!(f.sweep(ahead), ahead + MINUTES);
    f.asked();
    f.sweep(t0 + 2.0 * MINUTES);
    assert!(!f.asked().is_empty(), "a pause from three days ahead held the check off");
}

#[test]
fn a_clock_behind_githubs_or_corrected_by_a_minute_keeps_what_was_set() {
    let f = Fixture::desktop("clock-small");
    let t0 = now_ms();
    // This clock is ten minutes behind GitHub's: its reset reads seventy minutes away. The pause holds, for an hour.
    let reset = ((t0 + 70.0 * MINUTES) / 1000.0).floor() * 1000.0;
    f.hub().queued.push(Ok(Response::new(403, r#"{"message":"API rate limit exceeded"}"#)
        .with_header("x-ratelimit-remaining", "0")
        .with_header("x-ratelimit-reset", &(reset / 1000.0).to_string())));
    assert_eq!(f.sweep(t0), t0 + 60.0 * MINUTES);
    f.asked();
    f.device().poll.kick();
    assert_eq!(f.sweep(t0 + MINUTES), t0 + 60.0 * MINUTES);
    assert!(f.asked().is_empty(), "the pause was dropped and GitHub asked while it still refuses");
    // A time server puts the clock back two minutes: the longest wait set stays.
    let mut rt = Runtime::default();
    rt.next.insert("solo/notes".into(), t0 + QUIET_MOST);
    assert_eq!(rt.due_at("solo/notes", t0 - 2.0 * MINUTES), Some(t0 + QUIET_MOST));
    assert_eq!(rt.due_at("solo/notes", t0 - 60.0 * MINUTES), None, "put back an hour, it is stale");
    // A window that went to the background before the clock was put back a day is still in the background.
    rt.blurred_at = Some(t0 + 24.0 * 60.0 * MINUTES);
    assert!(rt.background(t0));
    // Just gone, by a reading a moment apart, it is not yet.
    rt.blurred_at = Some(t0 + SECOND);
    assert!(!rt.background(t0));
}

#[test]
fn of_those_due_the_ones_waiting_longest_go_first() {
    let due = [(Some(5.0), "five"), (None, "new"), (Some(1.0), "one"), (Some(5.0), "five again"), (None, "new too")];
    assert_eq!(longest_waiting(due.into_iter(), 4), ["new", "new too", "one", "five"]);
    assert!(longest_waiting(std::iter::empty::<(Option<f64>, u8)>(), 3).is_empty());
}

#[test]
fn two_pull_requests_updated_in_the_same_second_are_both_read() {
    let f = Fixture::desktop("same-second");
    let t0 = (now_ms() / SECOND).floor() * SECOND;
    let one = login(t0);
    f.hub().pulls = vec![pull(one)];
    f.sweep(t0 + 2.0 * MINUTES);
    // GitHub lists the second only after the first poll, with the same updated_at.
    let two = Pr { number: 6, title: "ATL-2: groundwork", branch: "atl-2", head: "bbbbbbb2", ..one };
    f.hub().pulls = vec![pull(two), pull(one)];
    f.device().poll.kick();
    f.sweep(t0 + 3.0 * MINUTES);
    assert_eq!(f.status(&f.two), "in_progress");
    assert_eq!(f.lines(&f.one).len(), 2, "the first was not delivered twice");
}
