//! hub/convex/releaseFeeds.test.ts. A change GitHub sends goes through the App's webhook (`Feeds::webhook`) as the
//! tests' `send` posts it, or, in the tests ported before the webhook was in the core, is the digest lib/github.ts makes
//! of the test's payload, handed to `forward_to_releases` as the webhook hands it, or a row put in the queue as the tests
//! put one. what changed? is a route table that answers as the tests' stubbed `fetch` does.

use std::cell::Cell;
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::Order;
use serde_json::{json, Value};

use super::{answered, begin, forward, forward_to_releases, sweep, Answer, Begun};
use crate::functions::github_http::tests::{delivery, webhook, SECRET};
use crate::functions::github_store::sending;
use crate::functions::js::{date_parse, js_len, js_number};
use crate::functions::keys::sha256;
use crate::functions::now_ms;
use crate::functions::what_changed::{links_of, release, save, seal, unseal, Save};
use crate::functions::world::{person, World};
use crate::outbound::{Failure, Request, Response, Routes};
use crate::rpc::ActionCtx;
use crate::Identity;

const ORIGIN: &str = "https://changes.example.com";
const OTHER: &str = "https://other.example.com";
const PRODUCT: &str = "tool-product";
const INSTALLATION: i64 = 77;
const REPO: i64 = 501;
const MANAGE: &str = "Only an owner or admin";

fn unreachable() -> Value {
    json!({ "ok": false, "error": { "code": "service_unreachable", "message": "what changed? could not be reached." } })
}

fn captured() -> Value {
    json!({ "ok": true, "data": { "captured": 1, "already": 0, "bots": 0, "skipped": 0 } })
}

fn refused(code: &str, message: &str) -> Value {
    json!({ "ok": false, "error": { "code": code, "message": message } })
}

/// what changed?: github.capture answers with `reply`, and anything else as a link does, with the product.
fn standin(reply: Arc<Mutex<Value>>) -> impl Fn(&Request) -> Result<Response, Failure> + Send + Sync + 'static {
    move |request: &Request| {
        let body: Value = serde_json::from_str(&request.text()).unwrap();
        if body["command"] != "github.capture" {
            return Ok(Response::of_json(200, &json!({ "ok": true, "data": { "products": [{ "id": PRODUCT }] } })));
        }
        // The product's token, or the one that replaces it when the product is enabled again.
        let token = request.header_value("authorization");
        assert!(matches!(token, Some("Bearer scoped-secret" | "Bearer rotated-secret")), "{token:?}");
        Ok(Response::of_json(200, &reply.lock().unwrap().clone()))
    }
}

/// releaseFeeds.test.ts:35-154 world: an owner's project linked to tool-product with the token scoped-secret, an
/// editor, an outsider, and the repository krnl/tool connected through installation 77.
struct Feeds {
    w: World,
    editor: Identity,
    outsider: Identity,
    project: String,
    repo: String,
    reply: Arc<Mutex<Value>>,
    routes: Arc<Routes>,
    /// The deliveries posted so far, which name the next one. TS: releaseFeeds.test.ts:112 `n`
    deliveries: Cell<u32>,
}

impl Feeds {
    fn new(name: &str) -> Feeds {
        let w = World::new(name);
        let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Tool" }));
        let project = project.as_str().unwrap().to_owned();
        let editor = person("editor");
        let user = w.ok(&editor, "users:ensure", json!({}));
        let member = w.put(
            Table::Members,
            json!({ "workspaceId": w.ws, "userId": user, "name": "Editor", "kind": "human", "role": "member" }),
        );
        w.put(
            Table::Grants,
            json!({ "workspaceId": w.ws, "memberId": member, "projectId": project,
                "perms": { "chat": "none", "issues": "edit", "docs": "edit", "boards": "none", "agents": "none" } }),
        );
        let outsider = person("outsider");
        w.ok(&outsider, "users:ensure", json!({}));
        let reply = Arc::new(Mutex::new(captured()));
        let routes = w.app.outbound.route(
            Routes::new()
                .on(&format!("POST {ORIGIN}/api/integration/krnl"), standin(reply.clone()))
                .on(&format!("POST {OTHER}/api/integration/krnl"), standin(reply.clone())),
        );
        let f = Feeds { w, editor, outsider, project, repo: String::new(), reply, routes, deliveries: Cell::new(0) };
        f.env(ORIGIN, true);
        f.w.ok(
            &f.w.owner,
            "whatChanged:link",
            json!({ "projectId": f.project, "origin": ORIGIN, "productId": PRODUCT, "token": "scoped-secret" }),
        );
        f.w.put(
            Table::GithubInstallations,
            json!({ "workspaceId": f.w.ws, "installationId": INSTALLATION, "account": "krnl",
                "accountType": "Organization", "addedBy": f.w.me }),
        );
        let repo = f.repo_row(&f.project, REPO);
        Feeds { repo, ..f }
    }

    /// WHAT_CHANGED_ORIGINS, and WHAT_CHANGED_ENCRYPTION_KEY unless `key` is false.
    fn env(&self, origins: &str, key: bool) {
        let sealing = STANDARD.encode([8u8; 32]);
        let mut vars = vec![("GITHUB_WEBHOOK_SECRET", SECRET), ("WHAT_CHANGED_ORIGINS", origins)];
        if key {
            vars.push(("WHAT_CHANGED_ENCRYPTION_KEY", sealing.as_str()));
        }
        self.w.app.outbound.set_env(&vars);
    }

    /// releaseFeeds.test.ts:161-174 repoRow
    fn repo_row(&self, project: &str, repo: i64) -> String {
        let name = if repo == REPO { "krnl/tool".to_owned() } else { format!("krnl/repo-{repo}") };
        self.w.put(
            Table::GithubRepos,
            json!({ "workspaceId": self.w.ws, "projectId": project, "installationId": INSTALLATION, "repoId": repo,
                "fullName": name, "defaultBranch": "main", "private": true, "automation": false, "addedBy": self.w.me }),
        )
    }

    fn reply(&self, reply: Value) {
        *self.reply.lock().unwrap() = reply;
    }

    /// A delivery GitHub signs and posts through the webhook, `payload` over the installation and krnl/tool, and every
    /// job it left due, run. TS: releaseFeeds.test.ts:113-126 (send)
    fn webhook(&self, event: &str, payload: Value) {
        self.deliveries.set(self.deliveries.get() + 1);
        let body = delivery(INSTALLATION, &repo_sent(), &payload);
        let delivery = format!("d-{}", self.deliveries.get());
        assert_eq!(webhook(&self.w.app, event, &delivery, SECRET, &body).status, 200);
        self.finish();
    }

    /// The change GitHub sent, handed on as the webhook hands it, and every job it left due, run.
    fn send(&self, digest: Value) {
        self.w.app.store.write(|w| forward_to_releases(w, &digest).map_err(anyhow::Error::from)).unwrap();
        self.finish();
    }

    fn choose(&self, mode: &str) -> AppResult<Value> {
        self.choose_for(mode, &self.repo)
    }

    fn choose_for(&self, mode: &str, repo: &str) -> AppResult<Value> {
        self.w.call(
            &self.w.owner,
            "releaseFeeds:set",
            json!({ "projectId": self.project, "productId": PRODUCT, "githubRepoId": repo, "mode": mode }),
        )
    }

    fn feeds(&self, who: &Identity, product: &str) -> Value {
        self.w.ok(who, "releaseFeeds:list", json!({ "projectId": self.project, "productId": product }))
    }

    fn repo0(&self) -> Value {
        self.feeds(&self.w.owner, PRODUCT)["repos"][0].clone()
    }

    fn rows(&self, table: Table) -> Vec<Value> {
        self.w
            .app
            .store
            .read(|r| Ok(crate::access::take(r.scan(table, &[], Order::Asc, None)?, 1000, |_| true)))
            .unwrap()
            .into_iter()
            .map(Value::Object)
            .collect()
    }

    fn queue(&self) -> Vec<Value> {
        self.rows(Table::ReleaseFeedQueue)
    }

    fn row(&self, queue_id: &str) -> Option<Value> {
        self.w.app.store.read(|r| r.get(Table::ReleaseFeedQueue, queue_id)).unwrap().map(Value::Object)
    }

    fn sends(&self) -> Vec<String> {
        self.rows(Table::ReleaseSends).iter().map(|s| s["_id"].as_str().unwrap().to_owned()).collect()
    }

    /// What github.capture was sent, as its JSON bodies, and where.
    fn sent(&self) -> Vec<Value> {
        self.captures().into_iter().map(|(_, body)| body).collect()
    }

    fn origins(&self) -> Vec<String> {
        self.captures().into_iter().map(|(origin, _)| origin).collect()
    }

    fn captures(&self) -> Vec<(String, Value)> {
        self.routes
            .seen()
            .iter()
            .map(|r| {
                (r.url.split("/api/").next().unwrap().to_owned(), serde_json::from_str::<Value>(&r.text()).unwrap())
            })
            .filter(|(_, body)| body["command"] == "github.capture")
            .collect()
    }

    /// The job a retry left for later, run now.
    fn try_again(&self, queue_id: &str) {
        forward(&ActionCtx::new(&self.w.app, None), json!({ "queueId": queue_id })).unwrap();
    }

    /// As `t.finishAllScheduledFunctions(() => {})` with real timers: every job due now runs, and the jobs they
    /// leave due, but not one set for later.
    fn finish(&self) {
        for _ in 0..100 {
            let pass = crate::scheduler::run_due(&self.w.app, now_ms()).unwrap();
            let started = !pass.actions.is_empty();
            for job in pass.actions {
                job.join().unwrap();
            }
            if !started && !self.due() {
                return;
            }
        }
        panic!("jobs kept coming");
    }

    fn due(&self) -> bool {
        let sql = "select count(*) from _scheduled_functions where doc ->> '$.state.kind' = 'pending'
            and doc ->> '$.scheduledTime' <= ?1";
        let n: i64 = self
            .w
            .app
            .store
            .read(|r| Ok(r.conn().query_row(sql, krnl_store::rusqlite::params![now_ms()], |r| r.get(0))?))
            .unwrap();
        n > 0
    }

    fn write<T>(&self, f: impl FnOnce(&krnl_store::Write) -> AppResult<T>) -> T {
        self.w.app.store.write(|w| f(w).map_err(anyhow::Error::from)).unwrap()
    }

    fn feed(&self) -> String {
        self.rows(Table::ReleaseFeeds)[0]["_id"].as_str().unwrap().to_owned()
    }

    /// releaseFeeds.test.ts:432-445 waiting: a change waiting for its try, as queueFeeds leaves it.
    fn waiting(&self) -> String {
        self.queued(&self.feed(), "waiting", now_ms())
    }

    fn queued(&self, feed: &str, state: &str, due: f64) -> String {
        self.w.put(
            Table::ReleaseFeedQueue,
            json!({ "workspaceId": self.w.ws, "projectId": self.project, "feedId": feed, "capture": { "event": "pull" },
                "state": state, "tries": 0, "due": js_number(due) }),
        )
    }

    /// releaseFeeds.test.ts:447-449 begun: its try, begun as the forward job begins it.
    fn begun(&self, queue_id: &str) -> String {
        match self.write(|w| begin(w, queue_id)) {
            Begun::Go { send_id, .. } => send_id,
            _ => panic!("no try began"),
        }
    }

    fn legacy_overlap(&self, queue_id: &str) -> String {
        assert!(matches!(self.write(|w| begin(w, queue_id)), Begun::Nothing));
        self.w.patch(Table::ReleaseFeedQueue, queue_id, json!({"sendId":null}));
        self.begun(queue_id)
    }

    /// releaseFeeds.test.ts:450-463 answer
    fn answer(&self, queue_id: &str, send_id: &str, ok: bool, again: bool) {
        self.answered(queue_id, send_id, "", ok, again, "Said.");
    }

    fn answered(&self, queue_id: &str, send_id: &str, used: &str, ok: bool, again: bool, message: &str) {
        let a = Answer { queue_id, send_id, used, at: now_ms(), ok, message, again };
        self.write(|w| answered(&self.w.app, w, &a));
    }

    /// releaseFeeds.test.ts:725-739 refusedWith: a try that went with `token` refused, as a revoked token is.
    fn refused_with(&self, queue_id: &str, send_id: &str, token: &str) {
        let used = sha256(&format!("{ORIGIN}\n{token}"));
        self.answered(queue_id, send_id, &used, false, false, "That token was revoked.");
    }

    /// releaseFeeds.test.ts:464-465 going
    fn going(&self) -> bool {
        self.w.app.store.read(|r| Ok(sending(r, &self.project)?)).unwrap().is_some()
    }

    /// releaseFeeds.test.ts:467-472 expire: every try, and every hold, as if what changed? could no longer be
    /// reached by any of them.
    fn expire(&self) {
        for send in self.sends() {
            self.w.patch(Table::ReleaseSends, &send, json!({ "until": js_number(now_ms() - 1.0) }));
        }
    }

    fn sweep(&self) -> Value {
        self.write(|w| sweep(&self.w.app, w, json!({})))
    }

    fn project_row(&self) -> Value {
        Value::Object(self.w.app.store.read(|r| r.get(Table::Projects, &self.project)).unwrap().unwrap())
    }

    fn link(&self) -> Value {
        let project = self.project_row();
        links_of(project.as_object().unwrap())[0].clone()
    }

    /// The project's one link with `credential` in place of its own.
    fn relink(&self, credential: &str) {
        let mut link = self.link();
        link["credential"] = json!(credential);
        self.w.patch(Table::Projects, &self.project, json!({ "whatChanged": [link] }));
    }

    fn seal(&self, token: &str, project: &str) -> String {
        seal(&self.w.app, &self.w.ws, token, project).unwrap()
    }

    /// releaseFeeds.test.ts:740-743 holding
    fn holding(&self, id: &str, product: Option<&str>) {
        let mut lease = json!({ "id": id, "until": js_number(now_ms() + 60_000.0) });
        if let Some(p) = product {
            lease["productId"] = json!(p);
        }
        self.w.patch(Table::Projects, &self.project, json!({ "whatChangedLease": lease }));
    }

    /// releaseFeeds.test.ts:714-723 relinked: the product's link saved with `token` by the change holding `lease`,
    /// which then ends, as enabling it again does.
    fn relinked(&self, lease: &str, token: &str) {
        let put = json!({ "origin": ORIGIN, "productId": PRODUCT, "credential": self.seal(token, &self.project) });
        let s =
            Save { project_id: &self.project, lease, changed_there: true, put: Some(put), drop: None, settles: None };
        save(&ActionCtx::new(&self.w.app, Some(&self.w.owner)), s, None).unwrap();
        self.write(|w| release(w, &self.project, lease));
    }

    fn remove(&self) -> AppResult<Value> {
        self.w.call(
            &self.w.owner,
            "deleteForever:remove",
            json!({ "target": { "kind": "project", "id": self.project }, "confirm": "Tool" }),
        )
    }
}

/// releaseFeeds.test.ts:15 REPO, as GitHub names it in a delivery.
fn repo_sent() -> Value {
    json!({ "id": REPO, "full_name": "krnl/tool", "default_branch": "main", "private": true })
}

/// `payload` with `repository` in place of REPO: `{ ...payload, repository }`.
fn from(mut payload: Value, repository: Value) -> Value {
    payload["repository"] = repository;
    payload
}

/// releaseFeeds.test.ts:176-192 `merged({ number })`, as GitHub sends it.
fn merged_payload(number: i64) -> Value {
    json!({
        "action": "closed",
        "pull_request": {
            "number": number, "title": "Faster search", "body": "Search answers in under a second.",
            "html_url": format!("https://github.com/krnl/tool/pull/{number}"), "user": { "login": "priya" },
            "head": { "ref": "tool-1-search", "sha": "aaa" }, "draft": false, "merged": true,
            "merged_at": "2026-10-10T10:00:00Z", "merge_commit_sha": format!("squash{number}"), "state": "closed",
            "updated_at": "2026-10-10T10:00:00Z",
        },
    })
}

/// releaseFeeds.test.ts:193-202 `push(ref, count)`, as GitHub sends it, with each commit's message `message(i)`.
fn push_payload(to: &str, count: usize, message: impl Fn(usize) -> String) -> Value {
    let commits: Vec<Value> = (0..count)
        .map(|i| {
            json!({ "id": format!("sha{i}"), "message": message(i),
                "url": format!("https://github.com/krnl/tool/commit/sha{i}"), "timestamp": "2026-10-10T10:00:00Z",
                "author": { "username": "priya" } })
        })
        .collect();
    json!({ "ref": to, "commits": commits })
}

fn pushed(to: &str, count: usize) -> Value {
    push_payload(to, count, |i| format!("Change {i}"))
}

fn said(result: AppResult<Value>) -> String {
    match result {
        Err(AppError::App { message, .. }) => message,
        other => panic!("not a refusal: {other:?}"),
    }
}

/// The repository as lib/github.ts repoOf gives it from releaseFeeds.test.ts:15 REPO.
fn repository(default_branch: Option<&str>) -> Value {
    let mut repo = json!({ "id": REPO, "fullName": "krnl/tool", "private": true });
    if let Some(b) = default_branch {
        repo["defaultBranch"] = json!(b);
    }
    repo
}

/// The digest lib/github.ts makes of releaseFeeds.test.ts:176-192 `merged(o)` sent as a pull_request.
fn merged_from(installation: i64, action: &str, merged: bool, number: i64) -> Value {
    let at = js_number(date_parse("2026-10-10T10:00:00Z"));
    let mut d = json!({ "kind": "pull", "installationId": installation, "repo": repository(Some("main")),
        "action": action, "number": number, "title": "Faster search", "body": "Search answers in under a second.",
        "url": format!("https://github.com/krnl/tool/pull/{number}"), "author": "priya", "branch": "tool-1-search",
        "headSha": "aaa", "state": if merged { "merged" } else { "closed" }, "at": at });
    if merged {
        d["mergedAt"] = at;
        d["mergeSha"] = json!(format!("squash{number}"));
    }
    d
}

fn merged() -> Value {
    merged_from(INSTALLATION, "closed", true, 9)
}

/// The digest lib/github.ts makes of releaseFeeds.test.ts:193-202 `push(ref, count)` sent as a push: 100 commits
/// kept, the rest counted, and `capped` at GitHub's 2048.
fn push_to(default_branch: Option<&str>, branch: &str, count: usize, message: impl Fn(usize) -> String) -> Value {
    let at = js_number(date_parse("2026-10-10T10:00:00Z"));
    let commits: Vec<Value> = (0..count.min(100))
        .map(|i| {
            json!({ "sha": format!("sha{i}"), "message": message(i),
                "url": format!("https://github.com/krnl/tool/commit/sha{i}"), "author": "priya", "at": at })
        })
        .collect();
    let mut d = json!({ "kind": "push", "installationId": INSTALLATION, "repo": repository(default_branch),
        "branch": branch, "commits": commits });
    if count > 100 {
        d["dropped"] = json!(count - 100);
    }
    if count >= 2048 {
        d["capped"] = json!(true);
    }
    d
}

fn push(branch: &str, count: usize) -> Value {
    push_to(Some("main"), branch, count, |i| format!("Change {i}"))
}

// TS: hub/convex/releaseFeeds.test.ts:204-259
#[test]
fn a_repository_sends_merged_pull_requests_to_the_product_as_github_and_nothing_else() {
    let f = Feeds::new("feeds-pulls");
    let list = f.feeds(&f.w.owner, PRODUCT);
    assert_eq!(list["canManage"], true);
    let repos = list["repos"].as_array().unwrap();
    assert_eq!(repos.len(), 1);
    assert_eq!(
        (&repos[0]["fullName"], &repos[0]["defaultBranch"], &repos[0]["mode"]),
        (&json!("krnl/tool"), &json!("main"), &json!("off"))
    );

    f.send(merged());
    assert!(f.sent().is_empty()); // nothing chosen yet

    f.choose("pulls").unwrap();
    f.send(merged_from(INSTALLATION, "opened", false, 9));
    f.send(merged_from(INSTALLATION, "closed", false, 9));
    f.send(push("main", 2));
    assert!(f.sent().is_empty()); // opened, closed unmerged, and a push in pulls mode

    f.send(merged());
    let at = js_number(date_parse("2026-10-10T10:00:00Z"));
    assert_eq!(
        f.sent(),
        vec![json!({
            "command": "github.capture",
            "productId": PRODUCT,
            "maxRole": "editor",
            "actor": { "id": "github", "name": "GitHub" },
            "args": {
                "productId": PRODUCT,
                "capture": {
                    "repository": "krnl/tool",
                    "event": "pull",
                    "pull": {
                        "number": 9,
                        "title": "Faster search",
                        "body": "Search answers in under a second.",
                        "url": "https://github.com/krnl/tool/pull/9",
                        "mergedAt": at,
                        "author": "priya",
                        "mergeSha": "squash9",
                    },
                },
            },
        })]
    );
    let repo = f.repo0();
    assert_eq!(
        (&repo["mode"], &repo["last"]["ok"], &repo["last"]["message"]),
        (&json!("pulls"), &json!(true), &json!("1 captured."))
    );

    // what changed? refusing is said where the choice is made.
    f.reply(refused("forbidden", "krnl/tool is not one of this product\u{2019}s repositories."));
    f.send(merged_from(INSTALLATION, "closed", true, 10));
    let repo = f.repo0();
    assert_eq!((&repo["waiting"], &repo["stopped"]), (&json!(0), &json!(1)));
    assert_eq!(
        (&repo["last"]["ok"], &repo["last"]["message"]),
        (&json!(false), &json!("krnl/tool is not one of this product\u{2019}s repositories."))
    );
    let queue = f.queue();
    assert_eq!(queue.len(), 1);
    assert_eq!((&queue[0]["state"], &queue[0]["tries"]), (&json!("stopped"), &json!(0)));
}

// TS: hub/server/engine/runtime.ts:96-105 and hub/convex/releaseFeeds.ts:275-284,379.
#[test]
fn queued_captures_strip_nuls_from_nested_strings_before_forwarding() {
    let f = Feeds::new("feeds-capture-nuls");
    f.choose("pulls").unwrap();
    let mut payload = merged_payload(12);
    payload["pull_request"]["title"] = json!("Faster\0 search");
    payload["pull_request"]["body"] = json!("Search\0 answers");
    payload["pull_request"]["html_url"] = json!("https://github.com/krnl/to\0ol/pull/12");
    f.webhook("pull_request", payload);
    let sent = f.sent();
    let pull = &sent[0]["args"]["capture"]["pull"];
    assert_eq!(pull["title"], "Faster search");
    assert_eq!(pull["body"], "Search answers");
    assert_eq!(pull["url"], "https://github.com/krnl/tool/pull/12");

    f.choose("pushes").unwrap();
    f.webhook("push", push_payload("refs/heads/main", 1, |_| "A new\0 change".into()));
    assert_eq!(f.sent()[1]["args"]["capture"]["commits"][0]["message"], "A new change");
}

// TS: hub/convex/releaseFeeds.test.ts:261-279
#[test]
fn pushes_go_only_from_the_default_branch_with_how_many_commits_github_left_out() {
    let f = Feeds::new("feeds-pushes");
    f.choose("pushes").unwrap();
    f.send(push("tool-2-work", 3));
    f.send(merged());
    assert!(f.sent().is_empty());

    f.send(push("main", 101));
    let sent = f.sent();
    assert_eq!(sent.len(), 1);
    let capture = &sent[0]["args"]["capture"];
    assert_eq!(capture["event"], "push");
    assert_eq!(capture["commits"].as_array().unwrap().len(), 100);
    assert_eq!((&capture["commits"][0]["sha"], &capture["commits"][0]["author"]), (&json!("sha0"), &json!("priya")));
    assert_eq!(capture["dropped"], 1);
}

// TS: hub/convex/releaseFeeds.test.ts:281-315
#[test]
fn only_owners_and_admins_choose_members_see_outsiders_and_other_products_get_nothing() {
    let f = Feeds::new("feeds-rights");
    let set = json!({ "projectId": f.project, "productId": PRODUCT, "githubRepoId": f.repo, "mode": "pulls" });
    assert!(f.w.refused(&f.editor, "releaseFeeds:set", set).contains(MANAGE));
    f.choose("pulls").unwrap();
    let seen = f.feeds(&f.editor, PRODUCT);
    assert_eq!((&seen["canManage"], &seen["repos"][0]["mode"]), (&json!(false), &json!("pulls")));
    assert_eq!(f.feeds(&f.outsider, PRODUCT), Value::Null);
    assert_eq!(f.feeds(&f.w.owner, "other-product"), Value::Null);
    let other =
        json!({ "projectId": f.project, "productId": "other-product", "githubRepoId": f.repo, "mode": "pulls" });
    assert!(f.w.refused(&f.w.owner, "releaseFeeds:set", other).contains("not linked"));

    // A repository of another project cannot be pointed at this product.
    let other = f.w.ok(&f.w.owner, "projects:create", json!({ "workspaceId": f.w.ws, "name": "Other" }));
    let elsewhere = f.repo_row(other.as_str().unwrap(), 502);
    assert!(said(f.choose_for("pulls", &elsewhere)).contains("not connected to this project"));
}

// TS: hub/convex/releaseFeeds.test.ts:317-322
#[test]
fn the_same_repository_installed_for_another_account_sends_nothing_here() {
    let f = Feeds::new("feeds-installation");
    f.choose("pulls").unwrap();
    f.send(merged_from(999, "closed", true, 9));
    assert!(f.sent().is_empty());
}

// TS: hub/convex/releaseFeeds.test.ts:359-407
#[test]
fn a_change_what_changed_cannot_take_yet_waits_is_tried_five_more_times_then_waits_for_send_again() {
    let f = Feeds::new("feeds-retries");
    f.choose("pulls").unwrap();
    f.reply(unreachable());
    f.send(merged());
    let queue = f.queue();
    assert_eq!(queue.len(), 1);
    let row = queue[0]["_id"].as_str().unwrap().to_owned();
    assert_eq!((&queue[0]["state"], &queue[0]["tries"]), (&json!("waiting"), &json!(1)));
    let repo = f.repo0();
    assert_eq!((&repo["waiting"], &repo["stopped"]), (&json!(1), &json!(0)));
    assert_eq!(
        (&repo["last"]["ok"], &repo["last"]["message"]),
        (&json!(false), &json!("what changed? could not be reached. Trying again in a minute."))
    );

    // The next try gets through.
    f.reply(captured());
    f.try_again(&row);
    assert!(f.queue().is_empty());
    assert_eq!(f.sent().len(), 2);
    let repo = f.repo0();
    assert_eq!((&repo["waiting"], &repo["stopped"]), (&json!(0), &json!(0)));
    assert_eq!((&repo["last"]["ok"], &repo["last"]["message"]), (&json!(true), &json!("1 captured.")));

    // One that never gets through stops after the first try and five more.
    f.reply(unreachable());
    f.send(merged_from(INSTALLATION, "closed", true, 10));
    let next = f.queue()[0]["_id"].as_str().unwrap().to_owned();
    for _ in 0..5 {
        f.try_again(&next);
    }
    let queue = f.queue();
    assert_eq!((queue.len(), &queue[0]["state"], &queue[0]["tries"]), (1, &json!("stopped"), &json!(5)));
    assert_eq!(f.sent().len(), 8);
    f.try_again(&next); // a job left over from before it stopped sends nothing
    assert_eq!(f.sent().len(), 8);
    let repo = f.repo0();
    assert_eq!((&repo["waiting"], &repo["stopped"]), (&json!(0), &json!(1)));
    assert_eq!(
        (&repo["last"]["ok"], &repo["last"]["message"]),
        (&json!(false), &json!("what changed? could not be reached."))
    );

    let again = json!({ "projectId": f.project, "productId": PRODUCT, "githubRepoId": f.repo });
    assert!(f.w.refused(&f.editor, "releaseFeeds:retry", again.clone()).contains(MANAGE));
    f.reply(captured());
    assert_eq!(f.w.ok(&f.w.owner, "releaseFeeds:retry", again), json!(1));
    f.finish();
    let sent = f.sent();
    assert_eq!(sent.len(), 9);
    assert_eq!(
        (&sent[8]["args"]["capture"]["event"], &sent[8]["args"]["capture"]["pull"]["number"]),
        (&json!("pull"), &json!(10))
    );
    assert!(f.queue().is_empty());
    let repo = f.repo0();
    assert_eq!((&repo["waiting"], &repo["stopped"]), (&json!(0), &json!(0)));
}

// TS: hub/convex/releaseFeeds.test.ts:409-430
#[test]
fn a_project_being_deleted_for_good_queues_and_sends_nothing_more() {
    let f = Feeds::new("feeds-deleting");
    f.choose("pulls").unwrap();
    // A change queued before the deletion began, still waiting for its try.
    let queue_id = f.w.put(
        Table::ReleaseFeedQueue,
        json!({ "workspaceId": f.w.ws, "projectId": f.project, "feedId": f.feed(), "capture": {}, "state": "waiting",
            "tries": 0, "due": js_number(now_ms()) }),
    );
    f.w.patch(Table::Projects, &f.project, json!({ "status": "archived", "deletingAt": js_number(now_ms()) }));
    f.send(merged());
    f.try_again(&queue_id);
    assert!(f.sent().is_empty());
    assert!(f.queue().is_empty());
}

// TS: hub/convex/releaseFeeds.test.ts:474-498. Deleting a project for good is refused while a try of one of its
// changes may still reach what changed? (delete_forever.rs, deleteForever.ts:377).
#[test]
fn a_project_is_not_deleted_while_a_change_may_still_be_on_its_way_to_what_changed() {
    let f = Feeds::new("feeds-on-its-way");
    f.choose("pulls").unwrap();

    // Its try has begun. Unlinking does not stop it, and its queue row goes with the feed.
    let queue_id = f.waiting();
    let send_id = f.begun(&queue_id);
    f.w.ok(&f.w.owner, "whatChanged:unlink", json!({ "projectId": f.project, "productId": PRODUCT }));
    assert!(f.queue().is_empty());
    f.w.patch(Table::Projects, &f.project, json!({ "status": "archived" }));
    assert!(said(f.remove()).contains("may still be on its way to what changed?"));

    // A try that timed out may still be going there, so it holds until it could no longer arrive.
    f.answer(&queue_id, &send_id, false, true);
    assert!(f.sends().contains(&send_id));
    assert!(said(f.remove()).contains("may still be on its way"));
    f.expire();
    assert!(!f.going());
    f.sweep();
    assert!(f.sends().is_empty());
    f.remove().unwrap();
    assert!(f.w.app.store.read(|r| r.get(Table::Projects, &f.project)).unwrap().is_none());
}

// TS: hub/convex/releaseFeeds.test.ts:500-530
#[test]
fn each_try_of_a_change_holds_until_what_changed_answers_that_one_whatever_removes_its_feed() {
    for removal in ["off", "repository", "webhook"] {
        let f = Feeds::new(&format!("feeds-holds-{removal}"));
        f.choose("pulls").unwrap();
        let queue_id = f.waiting();
        // The first job, late, and the sweep's try in its place are both on their way.
        let first = f.begun(&queue_id);
        let second = f.legacy_overlap(&queue_id);
        if removal == "off" {
            f.choose("off").unwrap();
        }
        if removal == "repository" {
            f.write(|w| crate::functions::github_store::drop_repo(w, &f.repo));
        }
        if removal == "webhook" {
            f.webhook(
                "installation_repositories",
                json!({ "action": "removed", "repositories_removed": [{ "id": REPO, "full_name": "krnl/tool" }] }),
            );
        }
        assert!(f.rows(Table::ReleaseFeeds).is_empty(), "{removal}");
        // Each try, and a hold for the waiting change that went with its feed.
        assert_eq!(f.sends().len(), 3, "{removal}");
        f.answer(&queue_id, &first, true, false);
        assert!(!f.sends().contains(&first));
        assert!(f.sends().contains(&second));
        f.answer(&queue_id, &second, false, false);
        let holds = f.rows(Table::ReleaseSends);
        assert_eq!(holds.len(), 1, "{removal}");
        // As long as what changed?'s server may go on with a try: Vercel lets it run 800 seconds at most.
        assert!(holds[0]["until"].as_f64().unwrap() > now_ms() + 840_000.0);
        f.expire();
        assert!(!f.going());
    }
}

// TS: hub/convex/releaseFeeds.test.ts:532-546
#[test]
fn a_change_still_waiting_when_its_feed_goes_holds_the_deletion_though_no_try_of_it_was_recorded() {
    // Its try began before tries were recorded: the version this one replaces sent it.
    let f = Feeds::new("feeds-unrecorded");
    f.choose("pulls").unwrap();
    f.waiting();
    f.w.ok(&f.w.owner, "whatChanged:unlink", json!({ "projectId": f.project, "productId": PRODUCT }));
    assert!(f.going());
    f.expire();
    assert!(!f.going());
    // With nothing waiting, a feed goes without a hold.
    let v = Feeds::new("feeds-unrecorded-none");
    v.choose("pulls").unwrap();
    v.choose("off").unwrap();
    assert!(!v.going());
}

// TS: hub/convex/releaseFeeds.test.ts:548-599
#[test]
fn a_change_refused_while_its_product_is_re_enabled_goes_again_with_the_new_token_as_no_try() {
    let f = Feeds::new("feeds-reenabled");
    f.choose("pulls").unwrap();
    // Re-enabling revokes the old token before the new one is saved.
    let until = now_ms() + 60_000.0;
    f.w.patch(
        Table::Projects,
        &f.project,
        json!({ "whatChangedLease": { "id": "enabling", "until": js_number(until), "productId": PRODUCT } }),
    );
    f.reply(refused("unauthorized", "That token was revoked."));
    f.send(merged());
    let queue = f.queue();
    assert_eq!(queue.len(), 1);
    let row = &queue[0];
    assert_eq!((&row["state"], &row["tries"], &row["relinks"]), (&json!("waiting"), &json!(0), &json!(1)));
    assert!(row["due"].as_f64().unwrap() >= until);
    // The new token is saved, and the change goes with it.
    let mut saved = f.link();
    saved["credential"] = json!(f.seal("rotated-secret", &f.project));
    f.w.patch(Table::Projects, &f.project, json!({ "whatChangedLease": null, "whatChanged": [saved] }));
    f.reply(captured());
    f.try_again(row["_id"].as_str().unwrap());
    assert!(f.queue().is_empty());
    assert_eq!(f.sent().len(), 2);

    // Refused with a token replaced since the try began, it goes again at once.
    f.reply(refused("unauthorized", "That token was revoked."));
    let queue_id = f.waiting();
    let send_id = f.begun(&queue_id);
    let old = f.link();
    f.relink(&f.seal("scoped-secret", &f.project));
    let token = unseal(&f.w.app, &f.w.ws, old["credential"].as_str().unwrap(), &f.project).unwrap();
    let used = sha256(&format!("{}\n{token}", old["origin"].as_str().unwrap()));
    f.answered(&queue_id, &send_id, &used, false, false, "That token was revoked.");
    f.finish();
    // Its next try was refused with the token it holds now, so it stops as any refusal does.
    let row = f.row(&queue_id).unwrap();
    assert_eq!((&row["state"], &row["tries"]), (&json!("stopped"), &json!(0)));
    assert_eq!(f.sent().len(), 3);
}

// TS: hub/convex/releaseFeeds.test.ts:601-655
#[test]
fn a_refusal_goes_again_only_for_its_own_products_new_token_and_only_three_times() {
    let f = Feeds::new("feeds-relinks");
    f.choose("pulls").unwrap();
    f.reply(refused("unauthorized", "That token was revoked."));
    let leases = std::cell::Cell::new(0);
    let lease = |product: Option<&str>| {
        leases.set(leases.get() + 1);
        f.holding(&format!("change-{}", leases.get()), product);
    };
    let once = || {
        let queue_id = f.waiting();
        f.try_again(&queue_id);
        f.row(&queue_id).unwrap()
    };
    // Enabling another product leaves this one's token alone.
    lease(Some("another-product"));
    assert_eq!(once()["state"], "stopped");
    // An enable that names no product may find this one by its address and replace its token, so it waits for that.
    lease(None);
    let row = once();
    assert_eq!((&row["state"], &row["tries"], &row["relinks"]), (&json!("waiting"), &json!(0), &json!(1)));
    // The same token sealed again is not a new one.
    let mut link = f.link();
    link["credential"] = json!(f.seal("scoped-secret", &f.project));
    f.w.patch(Table::Projects, &f.project, json!({ "whatChangedLease": null, "whatChanged": [link] }));
    assert_eq!(once()["state"], "stopped");
    // Its own product's token being replaced, again and again, sends it again three times at most.
    let queue_id = f.waiting();
    for _ in 0..4 {
        lease(Some(PRODUCT));
        f.try_again(&queue_id);
    }
    let row = f.row(&queue_id).unwrap();
    assert_eq!((&row["state"], &row["tries"], &row["relinks"]), (&json!("stopped"), &json!(0), &json!(3)));
    // Send again starts it afresh, and the token being replaced again sends it again.
    f.w.ok(
        &f.w.owner,
        "releaseFeeds:retry",
        json!({ "projectId": f.project, "productId": PRODUCT, "githubRepoId": f.repo }),
    );
    f.finish();
    let row = f.row(&queue_id).unwrap();
    assert_eq!((&row["state"], &row["tries"], &row["relinks"]), (&json!("waiting"), &json!(0), &json!(1)));
}

// TS: hub/convex/releaseFeeds.test.ts:657-685
#[test]
fn tries_that_overlap_answer_once_between_them_and_one_that_got_the_change_there_settles_it() {
    let f = Feeds::new("feeds-overlap");
    f.choose("pulls").unwrap();
    // A late job and the sweep's try in its place are both refused while the product's token is replaced.
    f.holding("enabling", Some(PRODUCT));
    let queue_id = f.waiting();
    let late = f.begun(&queue_id);
    let latest = f.legacy_overlap(&queue_id);
    let state = || {
        let row = f.row(&queue_id).unwrap();
        (row["state"].clone(), row["relinks"].clone())
    };
    f.answer(&queue_id, &latest, false, false);
    assert_eq!(state(), (json!("waiting"), json!(1)));
    f.answer(&queue_id, &late, false, false);
    assert_eq!(state(), (json!("waiting"), json!(1)));
    // A refusal that comes once the change to the link is over does not stop a try begun after it.
    f.w.patch(Table::Projects, &f.project, json!({ "whatChangedLease": null }));
    let next = f.begun(&queue_id);
    f.answer(&queue_id, &late, false, false);
    f.answer(&queue_id, &latest, false, true);
    let row = f.row(&queue_id).unwrap();
    assert_eq!(
        (&row["state"], &row["tries"], &row["relinks"], &row["sendId"]),
        (&json!("waiting"), &json!(0), &json!(1), &json!(next))
    );
    assert_eq!(f.sends().len(), 1);
    // Whichever try got it there, the change is sent.
    f.legacy_overlap(&queue_id);
    f.answer(&queue_id, &next, true, false);
    assert!(f.row(&queue_id).is_none());
}

// TS: hub/convex/releaseFeeds.test.ts:687-712
#[test]
fn one_change_to_the_link_counts_once_however_many_tries_it_refuses_even_at_the_cap() {
    let f = Feeds::new("feeds-counts-once");
    f.choose("pulls").unwrap();
    for lease in ["named", "unnamed"] {
        f.holding(lease, if lease == "unnamed" { None } else { Some(PRODUCT) });
        let queue_id = f.waiting();
        // Two earlier changes have used two of its three.
        f.w.patch(Table::ReleaseFeedQueue, &queue_id, json!({ "relinks": 2 }));
        // The sweep's try is refused, then a late job begins after it and is refused during the same change.
        f.answer(&queue_id, &f.begun(&queue_id), false, false);
        let row = f.row(&queue_id).unwrap();
        assert_eq!((&row["state"], &row["relinks"]), (&json!("waiting"), &json!(3)), "{lease}");
        f.answer(&queue_id, &f.begun(&queue_id), false, false);
        let row = f.row(&queue_id).unwrap();
        assert_eq!((&row["state"], &row["relinks"]), (&json!("waiting"), &json!(3)), "{lease}");
        // The change is done, and the try it was waiting for goes with the new token.
        f.w.patch(Table::Projects, &f.project, json!({ "whatChangedLease": null }));
        f.try_again(&queue_id);
        assert!(f.row(&queue_id).is_none(), "{lease}");
    }
}

// TS: hub/convex/releaseFeeds.test.ts:745-770
#[test]
fn a_change_to_the_link_is_the_same_change_once_it_is_saved_so_tries_refused_either_side_count_once() {
    let f = Feeds::new("feeds-same-change");
    f.choose("pulls").unwrap();
    let mut token = "scoped-secret";
    for product in [Some(PRODUCT), None] {
        let lease = if product.is_some() { "named" } else { "unnamed" };
        f.holding(lease, product);
        let queue_id = f.waiting();
        // Two earlier changes have used two of its three.
        f.w.patch(Table::ReleaseFeedQueue, &queue_id, json!({ "relinks": 2 }));
        // The sweep's try is refused while the token is being replaced.
        f.refused_with(&queue_id, &f.begun(&queue_id), token);
        let row = f.row(&queue_id).unwrap();
        assert_eq!((&row["state"], &row["relinks"]), (&json!("waiting"), &json!(3)), "{lease}");
        // A late job begins with the old token, and is refused once the new one is saved and the change is over.
        let late = f.begun(&queue_id);
        let old = token;
        token = if token == "scoped-secret" { "rotated-secret" } else { "scoped-secret" };
        f.relinked(lease, token);
        f.refused_with(&queue_id, &late, old);
        let row = f.row(&queue_id).unwrap();
        assert_eq!((&row["state"], &row["relinks"]), (&json!("waiting"), &json!(3)), "{lease}");
        // The resend the change scheduled, for when it ended, goes with the new token.
        f.try_again(&queue_id);
        assert!(f.row(&queue_id).is_none(), "{lease}");
    }
}

// TS: hub/convex/releaseFeeds.test.ts:772-797
#[test]
fn each_change_to_the_link_counts_even_one_back_to_a_token_it_had_before() {
    let f = Feeds::new("feeds-each-change");
    f.choose("pulls").unwrap();
    let queue_id = f.waiting();
    // A try is refused because the token was replaced after it began. Its resend cannot reach what changed?, so it
    // waits a minute.
    f.reply(unreachable());
    let first = f.begun(&queue_id);
    f.holding("first", Some(PRODUCT));
    f.relinked("first", "rotated-secret");
    f.refused_with(&queue_id, &first, "scoped-secret");
    f.finish();
    let row = f.row(&queue_id).unwrap();
    assert_eq!((&row["state"], &row["tries"], &row["relinks"]), (&json!("waiting"), &json!(1), &json!(1)));
    // The token goes back, a try begins with it, and the token is replaced with the first new one again.
    f.holding("second", Some(PRODUCT));
    f.relinked("second", "scoped-secret");
    let next = f.begun(&queue_id);
    f.holding("third", Some(PRODUCT));
    f.relinked("third", "rotated-secret");
    // That is a new change, so it goes again at once rather than waiting for the minute or the sweep.
    f.reply(captured());
    f.refused_with(&queue_id, &next, "scoped-secret");
    f.finish();
    assert!(f.row(&queue_id).is_none());
}

// TS: hub/convex/releaseFeeds.test.ts:799-819
#[test]
fn a_change_that_got_there_is_settled_even_after_a_newer_try_stopped_it() {
    let f = Feeds::new("feeds-settled");
    f.choose("pulls").unwrap();
    let queue_id = f.waiting();
    let late = f.begun(&queue_id);
    let latest = f.legacy_overlap(&queue_id);
    // Refused with the link as it is, so it stops.
    let used = sha256(&format!("{ORIGIN}\nscoped-secret"));
    f.answered(&queue_id, &latest, &used, false, false, "krnl/tool is not one of this product\u{2019}s repositories.");
    assert_eq!(f.row(&queue_id).unwrap()["state"], "stopped");
    f.answer(&queue_id, &late, true, false);
    assert!(f.row(&queue_id).is_none());
    assert_eq!(f.repo0()["last"]["ok"], true);
}

// TS: hub/convex/releaseFeeds.test.ts:821-857
#[test]
fn a_change_whose_link_cannot_be_read_stops_and_says_why_and_is_not_left_for_the_sweep() {
    let f = Feeds::new("feeds-unreadable");
    f.choose("pulls").unwrap();
    let last = || f.repo0()["last"].clone();

    // Sealed for another project, its token is never read, so nothing is sent.
    f.relink(&f.seal("scoped-secret", "another-project"));
    let queue_id = f.waiting();
    f.try_again(&queue_id);
    let row = f.row(&queue_id).unwrap();
    assert_eq!((&row["state"], &row["tries"]), (&json!("stopped"), &json!(0)));
    assert_eq!(last()["ok"], false);
    assert!(last()["message"].as_str().unwrap().contains("could not read its link"));
    assert!(f.sends().is_empty());

    // With no encryption key, it says that.
    f.relink(&f.seal("scoped-secret", &f.project));
    f.env(ORIGIN, false);
    let next = f.waiting();
    f.try_again(&next);
    assert_eq!(f.row(&next).unwrap()["state"], "stopped");
    assert!(last()["message"].as_str().unwrap().contains("encryption is not configured"));
    assert!(f.sent().is_empty());

    // A refusal answered once the link can no longer be read is settled all the same.
    f.env(ORIGIN, true);
    let third = f.waiting();
    let send_id = f.begun(&third);
    f.relink(&f.seal("scoped-secret", "another-project"));
    f.answer(&third, &send_id, false, false);
    assert_eq!(f.row(&third).unwrap()["state"], "stopped");
    assert!(f.sends().is_empty());
}

// TS: hub/convex/releaseFeeds.test.ts:859-884
#[test]
fn a_refusal_from_the_address_a_product_was_moved_away_from_goes_again_to_its_new_one() {
    let f = Feeds::new("feeds-moved");
    f.choose("pulls").unwrap();
    f.env(&format!("{ORIGIN},{OTHER}"), true);
    f.reply(refused("unauthorized", "That token was revoked."));
    let queue_id = f.waiting();
    let send_id = f.begun(&queue_id);
    // The product is linked again at another address that takes the same token.
    let mut link = f.link();
    link["origin"] = json!(OTHER);
    f.w.patch(Table::Projects, &f.project, json!({ "whatChanged": [link] }));
    let used = sha256(&format!("{ORIGIN}\nscoped-secret"));
    f.answered(&queue_id, &send_id, &used, false, false, "That token was revoked.");
    f.reply(captured());
    f.finish();
    assert!(f.row(&queue_id).is_none());
    assert_eq!(f.origins(), vec![OTHER.to_owned()]);
}

// TS: hub/convex/releaseFeeds.test.ts:886-895
#[test]
fn a_change_to_the_projects_products_holds_nothing_up_on_its_way_to_what_changed() {
    let f = Feeds::new("feeds-linking");
    f.choose("pulls").unwrap();
    f.w.patch(
        Table::Projects,
        &f.project,
        json!({ "whatChangedLease": { "id": "linking", "until": js_number(now_ms() + 60_000.0) } }),
    );
    f.send(merged());
    assert_eq!(f.sent().len(), 1);
    assert!(!f.going());
}

// TS: hub/convex/releaseFeeds.test.ts:897-923
#[test]
fn a_link_saved_after_its_lease_ran_out_or_into_a_project_being_deleted_is_refused() {
    let f = Feeds::new("feeds-late-save");
    let save_late = || {
        let put = json!({ "origin": ORIGIN, "productId": "late-product", "credential": f.seal("wc_late", &f.project) });
        let s = Save {
            project_id: &f.project,
            lease: "late",
            changed_there: true,
            put: Some(put),
            drop: None,
            settles: None,
        };
        save(&ActionCtx::new(&f.w.app, Some(&f.w.owner)), s, None).map(|_| Value::Null)
    };
    f.w.patch(
        Table::Projects,
        &f.project,
        json!({ "whatChangedLease": { "id": "late", "until": js_number(now_ms() - 1.0) } }),
    );
    assert!(said(save_late()).contains("still going"));
    f.w.patch(
        Table::Projects,
        &f.project,
        json!({ "whatChangedLease": { "id": "late", "until": js_number(now_ms() + 60_000.0) },
            "deletingAt": js_number(now_ms()) }),
    );
    assert!(said(save_late()).contains("No such project"));
    let project = f.project_row();
    let products: Vec<&Value> = links_of(project.as_object().unwrap()).iter().map(|l| &l["productId"]).collect();
    assert_eq!(products, vec![&json!(PRODUCT)]);
}

// TS: hub/convex/releaseFeeds.test.ts:1003-1026
#[test]
fn a_feed_holds_at_most_100_changes_for_what_changed_and_says_so_when_it_leaves_one_out() {
    let f = Feeds::new("feeds-full");
    f.choose("pulls").unwrap();
    let feed = f.feed();
    for i in 0..100 {
        f.queued(&feed, if i % 2 == 1 { "waiting" } else { "stopped" }, now_ms() + 60.0 * 60_000.0);
    }
    f.send(merged());
    assert!(f.sent().is_empty());
    let repo = f.repo0();
    assert_eq!((&repo["waiting"], &repo["stopped"], &repo["last"]["ok"]), (&json!(50), &json!(50), &json!(false)));
    assert!(repo["last"]["message"].as_str().unwrap().contains("100 changes are already waiting for what changed?"));
}

// TS: hub/convex/releaseFeeds.test.ts:1028-1057
#[test]
fn a_repository_sends_to_at_most_fifty_products_and_each_of_them_gets_every_change() {
    let f = Feeds::new("feeds-fifty");
    let products: Vec<String> = (0..50).map(|i| format!("product-{i}")).collect();
    let link = f.link();
    let links: Vec<Value> = products
        .iter()
        .map(String::as_str)
        .chain(["one-more"])
        .map(|p| {
            let mut l = link.clone();
            l["productId"] = json!(p);
            l
        })
        .collect();
    f.w.patch(Table::Projects, &f.project, json!({ "whatChanged": links }));
    for product in &products {
        f.w.put(
            Table::ReleaseFeeds,
            json!({ "workspaceId": f.w.ws, "projectId": f.project, "productId": product, "githubRepoId": f.repo,
                "repoId": REPO, "mode": "pulls", "addedBy": f.w.me }),
        );
    }
    let one_more = json!({ "projectId": f.project, "productId": "one-more", "githubRepoId": f.repo, "mode": "pulls" });
    assert!(f.w.refused(&f.w.owner, "releaseFeeds:set", one_more).contains("already sends to 50 products"));
    f.send(merged());
    let mut sent: Vec<String> = f.sent().iter().map(|s| s["productId"].as_str().unwrap().to_owned()).collect();
    sent.sort();
    let mut want = products.clone();
    want.sort();
    assert_eq!(sent, want);
}

// TS: hub/convex/releaseFeeds.test.ts:1059-1082
#[test]
fn a_try_lost_with_the_server_that_ran_it_is_sent_again_by_the_sweep_and_one_still_running_is_left_alone() {
    let f = Feeds::new("feeds-sweep");
    f.choose("pulls").unwrap();
    f.reply(unreachable());
    f.send(merged());
    let row = f.queue()[0]["_id"].as_str().unwrap().to_owned();
    // The retry job died with its server: nothing is left to send the change but the sweep.
    f.reply(captured());
    assert_eq!(f.sweep(), json!(0)); // not due yet
    f.w.patch(Table::ReleaseFeedQueue, &row, json!({ "due": js_number(now_ms() - 1.0) }));
    assert_eq!(f.sweep(), json!(1));
    f.finish();
    assert_eq!(f.sent().len(), 2);
    assert!(f.queue().is_empty());

    // A try that has begun has its lease: the sweep leaves it until that runs out.
    f.reply(unreachable());
    f.send(merged_from(INSTALLATION, "closed", true, 10));
    let next = f.queue()[0]["_id"].as_str().unwrap().to_owned();
    f.w.patch(Table::ReleaseFeedQueue, &next, json!({ "due": js_number(now_ms() - 1.0) }));
    f.begun(&next);
    assert_eq!(f.sweep(), json!(0));
}

// TS: hub/convex/releaseFeeds.test.ts:925-936
#[test]
fn a_push_with_no_default_branch_reads_the_one_this_installation_saved_for_a_project_still_here() {
    let f = Feeds::new("feeds-saved-branch");
    // The first row for the repository is a project being deleted, whose branch is no longer kept current.
    let old = f.w.ok(&f.w.owner, "projects:create", json!({ "workspaceId": f.w.ws, "name": "Old" }));
    let old = old.as_str().unwrap();
    f.w.patch(Table::GithubRepos, &f.repo, json!({ "projectId": old, "defaultBranch": "master" }));
    f.w.patch(Table::Projects, old, json!({ "status": "archived", "deletingAt": js_number(now_ms()) }));
    f.choose_for("pushes", &f.repo_row(&f.project, REPO)).unwrap();
    let mut unnamed = repo_sent();
    unnamed.as_object_mut().unwrap().remove("default_branch");
    f.webhook("push", from(pushed("refs/heads/main", 1), unnamed));
    assert_eq!(f.sent().len(), 1);
}

// TS: hub/convex/releaseFeeds.test.ts:938-952
#[test]
fn a_rename_reaches_the_repository_row_of_a_project_still_here_past_fifty_being_deleted() {
    let f = Feeds::new("feeds-rename-past-fifty");
    let old = f.w.ok(&f.w.owner, "projects:create", json!({ "workspaceId": f.w.ws, "name": "Old" }));
    let old = old.as_str().unwrap();
    f.w.patch(Table::GithubRepos, &f.repo, json!({ "projectId": old }));
    f.w.patch(Table::Projects, old, json!({ "status": "archived", "deletingAt": js_number(now_ms()) }));
    for _ in 0..49 {
        f.repo_row(old, REPO);
    }
    f.choose_for("pushes", &f.repo_row(&f.project, REPO)).unwrap();
    let mut trunk = repo_sent();
    trunk["default_branch"] = json!("trunk");
    f.webhook("push", from(pushed("refs/heads/trunk", 1), trunk.clone()));
    trunk.as_object_mut().unwrap().remove("default_branch");
    f.webhook("push", from(pushed("refs/heads/trunk", 2), trunk));
    assert_eq!(f.sent().len(), 2);
}

// TS: hub/convex/releaseFeeds.test.ts:954-1001
#[test]
fn an_edited_or_deleted_release_leaves_a_project_being_deleted_alone() {
    let f = Feeds::new("feeds-release-deleting");
    let old = f.w.ok(&f.w.owner, "projects:create", json!({ "workspaceId": f.w.ws, "name": "Old" }));
    let old = old.as_str().unwrap();
    let entry = |project: &str| {
        f.w.put(
            Table::ChangelogEntries,
            json!({ "workspaceId": f.w.ws, "projectId": project, "repoId": REPO, "repo": "krnl/tool", "releaseId": 42,
                "tag": "v1.0", "name": "First", "notes": "", "url": "https://github.com/krnl/tool/releases/v1.0",
                "prerelease": false, "publishedAt": 1, "issueIds": [] }),
        )
    };
    let live = entry(&f.project);
    let going = entry(old);
    f.w.patch(Table::Projects, old, json!({ "status": "archived", "deletingAt": js_number(now_ms()) }));
    let release = |action: &str| {
        json!({ "action": action, "release": { "id": 42, "tag_name": "v1.0.1", "name": "Renamed", "body": "New notes",
            "html_url": "https://github.com/krnl/tool/releases/v1.0.1", "author": { "login": "priya" },
            "prerelease": false, "draft": false, "published_at": "2026-10-02T00:00:00Z" } })
    };
    f.webhook("release", release("edited"));
    let tags = || {
        [&live, &going].map(|id| {
            let entry = f.w.app.store.read(|r| r.get(Table::ChangelogEntries, id)).unwrap();
            entry.map_or(Value::Null, |e| e["tag"].clone())
        })
    };
    assert_eq!(tags(), [json!("v1.0.1"), json!("v1.0")]);
    f.webhook("release", release("deleted"));
    assert_eq!(tags(), [Value::Null, json!("v1.0")]);
}

// TS: hub/convex/lib/github.ts:304 and hub/convex/releaseFeeds.ts:175-185,265-284.
#[test]
fn a_split_pull_body_fails_only_when_a_feed_queues_it() {
    let f = Feeds::new("feeds-split-pull-body");
    let mut payload = merged_payload(12);
    payload["pull_request"]["body"] = json!(format!("{}🙂", "a".repeat(19_999)));
    f.webhook("pull_request", payload.clone());
    assert_eq!(f.rows(Table::GithubDeliveries).len(), 1);
    assert!(f.sent().is_empty());

    f.choose("pulls").unwrap();
    let body = delivery(INSTALLATION, &repo_sent(), &payload);
    assert_eq!(webhook(&f.w.app, "pull_request", "retry", SECRET, &body).status, 500);
    assert_eq!(f.rows(Table::GithubDeliveries).len(), 1);
    assert!(f.rows(Table::ReleaseFeedQueue).is_empty());
    assert!(!f.due());

    let text = format!("{}🙂", "a".repeat(19_998));
    payload["pull_request"]["body"] = json!(text);
    let body = delivery(INSTALLATION, &repo_sent(), &payload);
    assert_eq!(webhook(&f.w.app, "pull_request", "retry", SECRET, &body).status, 200);
    f.finish();
    assert_eq!(f.sent()[0]["args"]["capture"]["pull"]["body"], text);
}

// TS: hub/convex/lib/github.ts:320 and hub/convex/releaseFeeds.ts:205-219,275-283.
#[test]
fn a_push_message_split_in_the_digest_can_be_shortened_again_before_storage() {
    let f = Feeds::new("feeds-split-push-message");
    f.choose("pushes").unwrap();
    let message = |i| if i == 0 { format!("{}🙂", "a".repeat(4_999)) } else { "a".repeat(5_000) };
    let payload = push_payload("refs/heads/main", 1, message);
    let body = delivery(INSTALLATION, &repo_sent(), &payload);
    assert_eq!(webhook(&f.w.app, "push", "retry", SECRET, &body).status, 500);
    assert!(f.rows(Table::GithubDeliveries).is_empty());

    f.webhook("push", push_payload("refs/heads/main", 100, message));
    let sent = f.sent();
    let capture = &sent[0]["args"]["capture"];
    let first = capture["commits"][0]["message"].as_str().unwrap();
    assert!(first.len() < 4_999 && !first.is_empty());
    assert_eq!(first, "a".repeat(first.len()));
}

// TS: hub/convex/releaseFeeds.test.ts:1084-1094
#[test]
fn a_merged_pull_request_carries_the_commit_it_left_on_the_default_branch_and_nothing_else_goes_to_what_changed() {
    let f = Feeds::new("feeds-merge-sha");
    f.choose("pulls").unwrap();
    f.choose("pushes").unwrap();
    f.choose("pulls").unwrap();
    f.webhook("pull_request", merged_payload(12));
    let capture = &f.sent()[0]["args"]["capture"];
    assert_eq!(
        (&capture["event"], &capture["pull"]["number"], &capture["pull"]["mergeSha"]),
        (&json!("pull"), &json!(12), &json!("squash12"))
    );
    f.choose("off").unwrap();
    f.w.ok(&f.w.owner, "github:unlinkRepo", json!({ "id": f.repo }));
    f.finish();
    let commands: Vec<Value> = f
        .routes
        .seen()
        .iter()
        .map(|r| serde_json::from_str::<Value>(&r.text()).unwrap()["command"].clone())
        .filter(|c| c != "products.list" && c != "workspace.get")
        .collect();
    assert_eq!(commands, [json!("github.capture")]);
}

// TS: hub/convex/releaseFeeds.test.ts:1096-1106
#[test]
fn pushes_follow_the_default_branch_github_names_in_the_delivery_so_a_rename_is_followed_at_once() {
    let f = Feeds::new("feeds-follow-rename");
    f.choose("pushes").unwrap();
    let mut renamed = repo_sent();
    renamed["default_branch"] = json!("trunk");
    f.webhook("push", from(pushed("refs/heads/main", 1), renamed.clone()));
    assert!(f.sent().is_empty());
    f.webhook("push", from(pushed("refs/heads/trunk", 1), renamed));
    assert_eq!(f.sent().len(), 1);
    assert_eq!(f.repo0()["defaultBranch"], "trunk");
}

// TS: hub/convex/releaseFeeds.test.ts:1108-1127
// TS: hub/server/handler.ts:422-426 waits for the due forwards before sweeping their queue rows.
#[test]
fn the_startup_tick_finishes_an_overdue_forward_before_the_sweep() {
    let f = Feeds::new("feeds-startup-sweep");
    f.choose("pulls").unwrap();
    let past = now_ms() - 1_000.0;
    let queue_id = f.queued(&f.feed(), "waiting", past);
    f.write(|w| crate::scheduler::run_at(w, past, "releaseFeeds:forward", json!({ "queueId": queue_id })));

    crate::scheduler::run_periodic(&f.w.app);

    assert_eq!(f.sent().len(), 1);
    assert!(f.row(&queue_id).is_none());
    assert!(!f.due(), "the sweep must not leave a second forward job behind");
}

// TS: hub/convex/releaseFeeds.test.ts:1108-1127, through the producer the App's webhook calls (`forward_to_releases`):
// the webhook itself is G5's.
#[test]
fn a_push_too_big_for_what_changed_has_its_messages_shortened_and_one_as_big_as_github_sends_says_so() {
    let f = Feeds::new("feeds-big-push");
    f.choose("pushes").unwrap();
    f.webhook("push", push_payload("refs/heads/main", 100, |_| "\u{1F600}".repeat(2500)));
    let capture = f.sent()[0]["args"]["capture"].clone();
    assert!(krnl_mcp::js_text(&capture).len() <= 200 * 1024);
    let commits = capture["commits"].as_array().unwrap();
    assert_eq!(commits.len(), 100);
    for c in commits {
        // A Rust string holds no half character, so none can have been left.
        assert!(js_len(c["message"].as_str().unwrap()) > 100);
    }

    f.webhook("push", pushed("refs/heads/main", 2048));
    let sent = f.sent();
    assert_eq!(
        (&sent[1]["args"]["capture"]["dropped"], &sent[1]["args"]["capture"]["capped"]),
        (&json!(1948), &json!(true))
    );
    assert_eq!(sent[1]["args"]["capture"]["commits"].as_array().unwrap().len(), 100);
    f.webhook("push", pushed("refs/heads/main", 2047));
    assert!(f.sent()[2]["args"]["capture"].get("capped").is_none());
}

// TS: hub/convex/deleteForever.test.ts:642, the line of :628-649 that delete_forever/tests.rs
// `a_project_being_deleted_is_closed` leaves out: what changed?'s status reads a project being deleted as gone.
#[test]
fn a_project_being_deleted_has_no_releases_status() {
    let f = Feeds::new("feeds-closed");
    f.w.patch(Table::Projects, &f.project, json!({ "status": "archived", "deletingAt": js_number(now_ms()) }));
    let status = f.w.call(&f.w.owner, "whatChanged:status", json!({ "projectId": f.project }));
    assert_eq!(said(status), "No such project");
}

// Not in TS: krnl/DECISIONS.md (the GitHub and release tables). A feed another device turned off reaches this one by
// sync without the changes this device holds for it. One still waiting is forgotten when its try begins, as TS
// forgets a change whose feed went first (releaseFeeds.ts:305 and :371-373): nothing is sent and no try is recorded.
#[test]
fn a_waiting_change_whose_feed_another_device_turned_off_is_forgotten_when_its_try_begins() {
    let f = Feeds::new("feeds-orphan-waiting");
    f.choose("pulls").unwrap();
    let queue_id = f.waiting();
    let feed = f.feed();
    f.write(|w| Ok(w.delete(Table::ReleaseFeeds, &feed)?));
    f.try_again(&queue_id);
    assert!(f.row(&queue_id).is_none());
    assert!(f.sent().is_empty());
    assert!(f.sends().is_empty());
}

// Not in TS: krnl/DECISIONS.md (the GitHub and release tables). A stopped change whose feed another device turned off
// would never be sent or shown again, so the sweep forgets it; one whose feed is still here waits for Send again.
#[test]
fn the_sweep_forgets_a_stopped_change_whose_feed_another_device_turned_off() {
    let f = Feeds::new("feeds-orphan-stopped");
    f.choose("pulls").unwrap();
    let gone = f.feed();
    let other = f.repo_row(&f.project, 502);
    f.choose_for("pulls", &other).unwrap();
    let kept = f.rows(Table::ReleaseFeeds).iter().map(|r| r["_id"].as_str().unwrap().to_owned()).find(|id| *id != gone);
    let kept = kept.unwrap();
    let orphan = f.queued(&gone, "stopped", now_ms());
    let stays = f.queued(&kept, "stopped", now_ms());
    f.write(|w| Ok(w.delete(Table::ReleaseFeeds, &gone)?));
    assert_eq!(f.sweep(), json!(0));
    assert!(f.row(&orphan).is_none());
    assert_eq!(f.row(&stays).unwrap()["state"], "stopped");
    let repos = f.feeds(&f.w.owner, PRODUCT)["repos"].clone();
    let stopped: Vec<&Value> = repos.as_array().unwrap().iter().map(|r| &r["stopped"]).collect();
    assert_eq!(stopped, vec![&json!(0), &json!(1)]);
}

// TS: hub/convex/lib/releaseFeeds.ts:34-46 deletes stopped changes with their feed. A sync deletion
// can leave stopped rows on this device, even after the first bounded page of the native sweep.
#[test]
fn the_stopped_orphan_sweep_advances_past_a_full_page_and_wraps() {
    let f = Feeds::new("feeds-orphan-stopped-pages");
    let live_feeds = super::STOPPED_SWEPT.div_ceil(super::QUEUE_MAX);
    for i in 0..=live_feeds {
        let repo = f.repo_row(&f.project, REPO + 1 + i as i64);
        f.choose_for("pulls", &repo).unwrap();
    }
    let feeds: Vec<_> =
        f.rows(Table::ReleaseFeeds).into_iter().map(|row| row["_id"].as_str().unwrap().to_owned()).collect();
    let due = now_ms();
    let kept: Vec<_> =
        (0..super::STOPPED_SWEPT).map(|i| f.queued(&feeds[i / super::QUEUE_MAX], "stopped", due)).collect();
    let tail_feed = &feeds[live_feeds];
    let orphan = f.queued(tail_feed, "stopped", due + 1.0);
    f.write(|w| Ok(w.delete(Table::ReleaseFeeds, tail_feed)?));

    assert_eq!(f.sweep(), json!(0));
    assert!(f.row(&orphan).is_some(), "the first sweep only examines 1,000 stopped rows");
    f.write(|w| Ok(w.delete(Table::ReleaseFeeds, &feeds[0])?));
    assert_eq!(f.sweep(), json!(0));
    assert!(f.row(&orphan).is_none(), "the second sweep resumes after the first page");
    assert!(f.row(&kept[0]).is_some(), "the second sweep does not wrap before reaching the end");
    assert_eq!(f.sweep(), json!(0));
    assert!(f.row(&kept[0]).is_none(), "the sweep revisits the first page after reaching the end");
    assert!(f.row(&kept[super::QUEUE_MAX]).is_some());
}

#[test]
fn a_merged_queue_does_not_start_another_try_during_its_send_hold() {
    let f = Feeds::new("feed-merge-send-hold");
    f.choose("pulls").unwrap();
    let queue = f.waiting();
    let send = f.begun(&queue);
    f.w.patch(Table::ReleaseFeedQueue, &queue, json!({"mergeHoldUntil": now_ms() + 60_000.0}));
    assert!(matches!(f.write(|w| begin(w, &queue)), Begun::Nothing));
    assert_eq!(f.sends().as_slice(), std::slice::from_ref(&send));
    f.answer(&queue, &send, true, false);
    assert!(f.rows(Table::ReleaseFeedQueue).is_empty());
    assert!(f.sends().is_empty());
}

#[test]
fn authority_delivery_queues_only_feeds_in_its_pinned_workspace() {
    use crate::functions::delete_forever::test_activate_release_authority;

    let f = Feeds::new("authority-feed-delivery-scope");
    let workspace = f.w.put(Table::Workspaces, json!({"name":"Other workspace"}));
    let project = f.w.put(
        Table::Projects,
        json!({"workspaceId":workspace,"name":"Other","key":"OTHER","status":"active","order":0}),
    );
    let repo = f.w.put(
        Table::GithubRepos,
        json!({"workspaceId":workspace,"projectId":project,"installationId":INSTALLATION,"repoId":REPO}),
    );
    f.w.put(
        Table::ReleaseFeeds,
        json!({"workspaceId":workspace,"projectId":project,"githubRepoId":repo,
            "repoId":REPO,"productId":PRODUCT,"mode":"pulls"}),
    );
    f.write(|w| Ok(test_activate_release_authority(w, &f.w.ws, true)?));
    f.choose("pulls").unwrap();

    let delivery = merged();
    f.write(|w| {
        let error = super::forward_authoritative(w, &workspace, &delivery).unwrap_err();
        assert_eq!(error.to_result()["errorData"]["code"], "unavailable");
        super::forward_authoritative(w, &f.w.ws, &delivery)?;
        Ok(())
    });
    f.write(|w| super::forward_authoritative(w, &f.w.ws, &delivery));
    let queue = f.queue();
    assert_eq!(queue.len(), 1);
    assert_eq!(queue[0]["workspaceId"], f.w.ws);
    assert_eq!(queue[0]["projectId"], f.project);
    f.w.app
        .store
        .read(|r| {
            let writes = r.sync_outbox_v2(0, 10)?;
            assert!(writes
                .iter()
                .flat_map(|(_, writes)| writes)
                .all(|write| { write.mutation.row.table() != Table::ReleaseFeedQueue }));
            Ok(())
        })
        .unwrap();
}

#[test]
fn synced_duplicate_feed_creation_returns_one_semantic_row() {
    use crate::functions::delete_forever::test_activate_release_authority;
    let f = Feeds::new("authority-feed-singleton");
    f.w.app.store.write(|w| test_activate_release_authority(w, &f.w.ws, true)).unwrap();
    // Two independent attempts use the same authority and semantic key.
    f.choose("pulls").unwrap();
    let opened = f.rows(Table::ReleaseFeeds);
    f.choose("pulls").unwrap();
    assert_eq!(f.rows(Table::ReleaseFeeds), opened);
    assert_eq!(opened.len(), 1);
    let row = f.w.put(
        Table::ReleaseFeedQueue,
        json!({
            "workspaceId":f.w.ws,"projectId":f.project,"feedId":opened[0]["_id"],
            "state":"stopped","due":1,"tries":3,
        }),
    );
    let args = json!({"projectId":f.project,"productId":PRODUCT,"githubRepoId":f.repo});
    assert_eq!(f.w.ok(&f.w.owner, "releaseFeeds:retry", args.clone()), json!(1));
    assert_eq!(f.w.ok(&f.w.owner, "releaseFeeds:retry", args), json!(0));
    assert_eq!(f.row(&row).unwrap()["state"], "waiting");
}

#[test]
fn timed_out_authority_send_survives_restart_without_retry() {
    use crate::functions::delete_forever::test_activate_release_authority;
    use crate::functions::fields;
    use krnl_store::Store;

    let f = Feeds::new("authority-send-timeout");
    f.w.app.store.write(|w| test_activate_release_authority(w, &f.w.ws, true)).unwrap();
    f.choose("pulls").unwrap();
    let feed = f.rows(Table::ReleaseFeeds)[0]["_id"].clone();
    let queue = f.w.put(
        Table::ReleaseFeedQueue,
        json!({
            "workspaceId":f.w.ws,"projectId":f.project,"feedId":feed,"state":"waiting",
            "capture":{"repo":"krnl/tool"},"due":1,"tries":0
        }),
    );
    let routes = f.w.app.outbound.route(Routes::new().on(&format!("POST {ORIGIN}"), |_| Err(Failure::Timeout)));
    let send = |app: &crate::App| forward(&ActionCtx::new(app, None), json!({"queueId":queue}));
    send(&f.w.app).unwrap();
    assert_eq!(f.row(&queue).unwrap()["state"], "stopped");
    assert_eq!(routes.seen().len(), 1);
    let path = f.w.app.store.path().to_owned();
    let identity = f.w.owner.clone();
    let workspace = f.w.ws.clone();
    let project = f.project.clone();
    drop(f);

    let restarted = crate::App::new(Store::open(&path, &[6; 32]).unwrap(), identity, None);
    let sealing = STANDARD.encode([8u8; 32]);
    restarted.outbound.set_env(&[("WHAT_CHANGED_ORIGINS", ORIGIN), ("WHAT_CHANGED_ENCRYPTION_KEY", &sealing)]);
    let restarted_routes =
        restarted.outbound.route(Routes::new().on(&format!("POST {ORIGIN}"), |_| Err(Failure::Timeout)));
    send(&restarted).unwrap();
    assert!(restarted_routes.seen().is_empty());
    restarted
        .store
        .write(|w| {
            let pin = super::release_authority(w, &workspace)?.unwrap();
            assert!(super::release_project_idle(w, pin, &project).is_err());
            assert_eq!(sweep(&restarted, w, json!({}))?, json!(0));
            let row = w.get(Table::ReleaseFeedQueue, &queue)?.unwrap();
            assert!(row["sendId"].is_string());
            assert_eq!(row["state"], "stopped");
            // A stale deadline cannot clear the project's hold.
            w.project_locally(|w| {
                w.patch(Table::ReleaseSends, row["sendId"].as_str().unwrap(), fields(json!({"until":1})))
            })?;
            assert!(super::release_project_idle(w, pin, &project).is_err());
            Ok(())
        })
        .unwrap();
}

#[test]
fn remote_retry_names_its_authority_without_touching_the_local_queue() {
    use crate::functions::delete_forever::test_activate_release_authority;
    let f = Feeds::new("authority-remote-retry");
    f.choose("pulls").unwrap();
    let feed = f.rows(Table::ReleaseFeeds)[0]["_id"].clone();
    f.w.put(
        Table::ReleaseFeedQueue,
        json!({
            "workspaceId":f.w.ws,"projectId":f.project,"feedId":feed,"state":"stopped",
            "capture":{"repo":"krnl/tool"},"due":1,"tries":3
        }),
    );
    f.w.app
        .store
        .write(|w| {
            test_activate_release_authority(w, &f.w.ws, false)?;
            super::remember_release_authority_label(w, &f.w.ws, "Studio Mac")?;
            Ok(())
        })
        .unwrap();
    let before = f.queue();
    let reply = f.feeds(&f.w.owner, PRODUCT);
    assert_eq!(reply["authorityDevice"], "Studio Mac");
    assert_eq!(reply["canRetryHere"], false);
    let error =
        f.w.call(
            &f.w.owner,
            "releaseFeeds:retry",
            json!({
                "projectId":f.project,"productId":PRODUCT,"githubRepoId":f.repo
            }),
        )
        .unwrap_err();
    assert_eq!(error.to_result()["errorData"]["code"], "retry_on_device");
    assert_eq!(error.to_string(), "Retry on Studio Mac");
    assert_eq!(f.queue(), before);
}

#[test]
fn an_accepted_release_with_a_lost_provider_reply_is_not_sent_again() {
    let f = Feeds::new("standalone-release-lost-reply");
    f.choose("pulls").unwrap();
    let queue = f.waiting();
    let routes =
        f.w.app.outbound.route(Routes::new().on(&format!("POST {ORIGIN}"), |_| {
            Err(Failure::Network("fixture accepted and closed the connection".into()))
        }));
    f.try_again(&queue);
    let row = f.row(&queue).unwrap();
    assert_eq!((&row["state"], &row["tries"]), (&json!("stopped"), &json!(0)));
    assert!(row["sendId"].is_string());
    assert!(f.feeds(&f.w.owner, PRODUCT)["repos"][0]["last"]["message"].as_str().unwrap().contains("unknown"));
    let args = json!({"projectId":f.project,"productId":PRODUCT,"githubRepoId":f.repo});
    assert_eq!(f.w.ok(&f.w.owner, "releaseFeeds:retry", args), json!(0));
    f.try_again(&queue);
    assert_eq!(f.row(&queue).unwrap(), row);
    assert_eq!(routes.seen().len(), 1);
}

#[test]
fn a_standalone_release_send_recorded_before_restart_is_never_scheduled_again() {
    use krnl_store::Store;

    let f = Feeds::new("standalone-release-restart");
    f.choose("pulls").unwrap();
    let queue = f.waiting();
    let send_id = f.begun(&queue);
    f.w.patch(Table::ReleaseFeedQueue, &queue, json!({"due":1}));
    let path = f.w.app.store.path().to_owned();
    let identity = f.w.owner.clone();
    drop(f);

    let restarted = crate::App::new(Store::open(&path, &[6; 32]).unwrap(), identity, None);
    let routes = restarted.outbound.route(Routes::new().on(&format!("POST {ORIGIN}"), |_| Err(Failure::Timeout)));
    restarted
        .store
        .write(|w| {
            assert_eq!(sweep(&restarted, w, json!({}))?, json!(0));
            let row = w.get(Table::ReleaseFeedQueue, &queue)?.unwrap();
            assert_eq!((&row["state"], &row["sendId"]), (&json!("stopped"), &json!(send_id)));
            Ok(())
        })
        .unwrap();
    forward(&ActionCtx::new(&restarted, None), json!({"queueId":queue})).unwrap();
    assert!(routes.seen().is_empty());
}

#[test]
fn a_merged_change_reaches_the_provider_once_across_deliveries() {
    let f = Feeds::new("release-semantic-receipts");
    f.choose("pulls").unwrap();
    f.webhook("pull_request", merged_payload(9));
    assert_eq!(f.sent().len(), 1);
    f.webhook("pull_request", merged_payload(9));
    for row in f.rows(Table::GithubDeliveries) {
        f.w.patch(Table::GithubDeliveries, row["_id"].as_str().unwrap(), json!({"at": 1}));
    }
    f.webhook("pull_request", merged_payload(10));
    let body = delivery(INSTALLATION, &repo_sent(), &merged_payload(9));
    assert_eq!(webhook(&f.w.app, "pull_request", "d-1", SECRET, &body).status, 200);
    f.finish();
    assert_eq!(f.sent().len(), 2);
}
