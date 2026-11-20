//! The shared GitHub and releases helpers over rows put in place. Today's tests reach them through the webhook,
//! the release feeds and the agent tools (releaseFeeds.test.ts, github.test.ts), which come with their own ports.

use krnl_core::{AppError, Table};
use serde_json::{json, Value};

use super::super::world::World;
use super::super::{now_ms, str_of};
use super::*;

struct Shop {
    w: World,
    project: String,
    repo: String,
}

fn shop(name: &str) -> Shop {
    let w = World::new(name);
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Atlas" }));
    let project = project.as_str().unwrap().to_owned();
    let repo = w.put(Table::GithubRepos, repo_row(&w, &project, "krnl/atlas", 1));
    Shop { w, project, repo }
}

fn repo_row(w: &World, project: &str, name: &str, repo_id: u64) -> Value {
    json!({
        "workspaceId": w.ws, "projectId": project, "installationId": 7, "repoId": repo_id, "fullName": name,
        "defaultBranch": "main", "addedBy": w.me, "automation": true, "private": false,
    })
}

impl Shop {
    fn feed(&self, repo: &str, product: &str) -> String {
        self.w.put(
            Table::ReleaseFeeds,
            json!({
                "workspaceId": self.w.ws, "projectId": self.project, "githubRepoId": repo, "repoId": 1,
                "productId": product, "mode": "pulls", "addedBy": self.w.me,
            }),
        )
    }

    fn queue(&self, feed: &str, state: &str) -> String {
        self.w.put(
            Table::ReleaseFeedQueue,
            json!({
                "workspaceId": self.w.ws, "projectId": self.project, "feedId": feed,
                "state": state, "due": 1, "tries": 0, "capture": {},
            }),
        )
    }

    fn ids(&self, table: Table) -> Vec<String> {
        self.w
            .app
            .store
            .read(|r| Ok(r.scan(table, &[], Order::Asc, None)?.visible_take(&anyone(), &all, usize::MAX)))
            .unwrap()
            .into_iter()
            .map(|d| str_of(d.get(), "_id").to_owned())
            .collect()
    }

    fn write<T>(&self, f: impl FnOnce(&Write) -> AppResult<T>) -> AppResult<T> {
        self.w.app.store.write(|w| Ok(f(w))).unwrap()
    }

    fn read<T>(&self, f: impl FnOnce(&Read) -> AppResult<T>) -> AppResult<T> {
        self.w.app.store.read(|r| Ok(f(r))).unwrap()
    }
}

fn anyone() -> Viewer {
    Viewer { user_id: String::new(), memberships: HashMap::new() }
}

fn all(_: &Viewer, _: &Doc) -> bool {
    true
}

// TS: lib/releaseFeeds.ts:34-47; releaseFeeds.test.ts:532-546. A feed goes with the changes it held, waiting and
// stopped; a change that was waiting may be on its way, so it holds the project for as long as a try would. With
// nothing waiting, a feed goes without a hold.
#[test]
fn a_feed_goes_with_its_changes_and_one_waiting_holds_the_project() {
    let x = shop("store-drop-feed");
    let feed = x.feed(&x.repo, "tool-product");
    let other = x.feed(&x.repo, "site-product");
    x.queue(&feed, "waiting");
    x.queue(&feed, "stopped");
    let kept = x.queue(&other, "waiting");
    assert_eq!(x.read(|r| sending(r, &x.project)).unwrap(), None);
    let before = now_ms();
    x.write(|w| {
        let row = w.get(Table::ReleaseFeeds, &feed)?.unwrap();
        drop_feed(w, &row)
    })
    .unwrap();
    assert_eq!(x.ids(Table::ReleaseFeeds), vec![other.clone()]);
    assert_eq!(x.ids(Table::ReleaseFeedQueue), vec![kept]);
    let until = x.read(|r| sending(r, &x.project)).unwrap().expect("a hold");
    assert!(until >= before + SENDING_MS && until <= now_ms() + SENDING_MS, "{until}");
    let holds = x.ids(Table::ReleaseSends);
    let hold = x.read(|r| Ok(r.get(Table::ReleaseSends, &holds[0])?.unwrap())).unwrap();
    assert_eq!((&hold["workspaceId"], &hold["projectId"]), (&json!(x.w.ws), &json!(x.project)));

    let stopped_only = x.feed(&x.repo, "docs-product");
    x.queue(&stopped_only, "stopped");
    x.write(|w| {
        let row = w.get(Table::ReleaseFeeds, &stopped_only)?.unwrap();
        drop_feed(w, &row)
    })
    .unwrap();
    assert_eq!(x.ids(Table::ReleaseSends).len(), 1);
}

// TS: lib/releaseFeeds.ts:50-66; releaseFeeds.test.ts:324-357. A product the project no longer links stops only its
// own feeds; a repository goes with every feed it sends.
#[test]
fn a_repository_goes_with_its_feeds_and_a_product_with_its_own() {
    let x = shop("store-drop-repo");
    let docs = x.w.put(Table::GithubRepos, repo_row(&x.w, &x.project, "krnl/docs", 2));
    let tool = x.feed(&x.repo, "tool-product");
    let site = x.feed(&x.repo, "site-product");
    let docs_tool = x.feed(&docs, "tool-product");
    x.write(|w| drop_product_feeds(w, &x.project, "site-product")).unwrap();
    assert_eq!(x.ids(Table::ReleaseFeeds), vec![tool.clone(), docs_tool.clone()]);
    assert!(!x.ids(Table::ReleaseFeeds).contains(&site));
    x.write(|w| drop_repo(w, &x.repo)).unwrap();
    assert_eq!(x.ids(Table::ReleaseFeeds), vec![docs_tool]);
    assert_eq!(x.ids(Table::GithubRepos), vec![docs]);
}

// TS: lib/releaseFeeds.ts:23-31. Only a hold still running counts, and the latest of them.
#[test]
fn sending_reads_the_latest_hold_still_running() {
    let x = shop("store-sending");
    let hold = |project: &str, until: f64| {
        x.w.put(Table::ReleaseSends, json!({ "workspaceId": x.w.ws, "projectId": project, "until": until }))
    };
    let now = now_ms();
    hold(&x.project, now - 1.0);
    assert_eq!(x.read(|r| sending(r, &x.project)).unwrap(), None);
    hold(&x.project, now + 120_000.0);
    hold(&x.project, now + 60_000.0);
    let elsewhere = x.w.ok(&x.w.owner, "projects:create", json!({ "workspaceId": x.w.ws, "name": "Site" }));
    hold(elsewhere.as_str().unwrap(), now + 600_000.0);
    assert_eq!(x.read(|r| sending(r, &x.project)).unwrap(), Some(now + 120_000.0));
}

// TS: github.ts:64-74. A workspace's installations, and a project's repositories, at most twenty of each, in the
// order they came.
#[test]
fn installations_and_repositories_are_read_twenty_at_most() {
    let x = shop("store-lists");
    let mut repos = vec![x.repo.clone()];
    for n in 2..=21 {
        repos.push(x.w.put(Table::GithubRepos, repo_row(&x.w, &x.project, &format!("krnl/r{n}"), n)));
    }
    let read = x.read(|r| project_repos(r, &x.project)).unwrap();
    assert_eq!(read.iter().map(|d| str_of(d, "_id").to_owned()).collect::<Vec<_>>(), repos[..20]);
    let other = x.w.ok(&x.w.owner, "workspaces:create", json!({ "name": "Else" }));
    let mut mine = Vec::new();
    for n in 0..21 {
        let row = json!({ "workspaceId": x.w.ws, "installationId": n, "account": "krnl", "addedBy": "someone", "addedAt": 1 });
        mine.push(x.w.put(Table::GithubInstallations, row));
    }
    x.w.put(
        Table::GithubInstallations,
        json!({ "workspaceId": other, "installationId": 99, "account": "else", "addedBy": "someone", "addedAt": 1 }),
    );
    let read = x.read(|r| installations(r, &x.w.ws)).unwrap();
    assert_eq!(read.iter().map(|d| str_of(d, "_id").to_owned()).collect::<Vec<_>>(), mine[..20]);
}

// TS: github.ts:843-851; github.test.ts:902. Any case and spaces around the name still find it; a name that is not
// connected lists those that are.
#[test]
fn a_repository_is_found_by_its_name_in_any_case() {
    let x = shop("store-connected");
    let found = x.read(|r| connected_repo(r, &x.project, " KRNL/Atlas ")).unwrap();
    assert_eq!(str_of(&found, "_id"), x.repo);
    x.w.put(Table::GithubRepos, repo_row(&x.w, &x.project, "krnl/docs", 2));
    let missing = x.read(|r| connected_repo(r, &x.project, "krnl/site")).unwrap_err();
    assert!(matches!(&missing, AppError::App { code: "not_found", .. }), "{missing:?}");
    assert_eq!(missing.to_string(), "krnl/site is not connected to this project. Connected: krnl/atlas, krnl/docs.");
    let empty = x.w.ok(&x.w.owner, "projects:create", json!({ "workspaceId": x.w.ws, "name": "Site" }));
    let none = x.read(|r| connected_repo(r, empty.as_str().unwrap(), " krnl/site")).unwrap_err();
    assert_eq!(none.to_string(), " krnl/site is not connected to this project. None is.");
}

// TS: github.ts:853-856. `\w` is ASCII: letters, digits and _.
#[test]
fn a_repository_name_is_owner_slash_name() {
    for (repo, name) in [(" rohit3a/krnl-os ", "rohit3a/krnl-os"), ("a_b.c/d-e.f", "a_b.c/d-e.f")] {
        assert_eq!(repo_name(&json!({ "repo": repo })).unwrap(), name);
    }
    for a in [
        json!({}),
        json!({ "repo": 7 }),
        json!({ "repo": "krnl" }),
        json!({ "repo": "krnl/atlas/x" }),
        json!({ "repo": "/atlas" }),
        json!({ "repo": "krnl/" }),
        json!({ "repo": "krnl /atlas" }),
        json!({ "repo": "kr\u{e9}nl/atlas" }),
    ] {
        let e = repo_name(&a).unwrap_err();
        assert!(matches!(&e, AppError::App { code: "bad_request", .. }), "{a}");
        assert_eq!(e.to_string(), "repo is a repository's full name, like rohit3a/krnl-os");
    }
}
