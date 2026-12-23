//! What a project has connected to GitHub and what connecting found, as the page and an agent read and decide them:
//! hub/convex/github.test.ts, agentBranchNames.test.ts, agentDecisions.test.ts. Where a test here needs a row GitHub's
//! webhook writes and is not about the webhook, the row is put in the store directly, with the fields of
//! hub/convex/schema.ts:849-990, as the TypeScript tests do with `t.run`; what linkRepo and importIssues save once GitHub
//! has answered is saved by calling the function that saves it. `G::send` posts a delivery through the webhook
//! (github_http.rs), as the TypeScript tests' `send` does.

use std::cell::Cell;

use krnl_core::{AppResult, Table};
use krnl_store::Write;
use serde_json::{json, Value};

use super::{import_batch, save_installation, save_proposals, save_repo, Imported, Installed, MergedPull, RepoToSave};
use crate::access::DECIDE_IN_A_RUN;
use crate::functions::agent_api::tests::{message, sha256, Studio, World};
use crate::functions::world::person;
use crate::functions::{fields, now_ms};
use crate::rpc::Ctx;
use crate::Identity;

pub(crate) const AS: &str = "codex@mac";
pub(crate) const INSTALLATION: i64 = 77;
pub(crate) const ENV: [(&str, &str); 6] = [
    ("GITHUB_APP_ID", "123"),
    ("GITHUB_APP_SLUG", "atlas-krnl"),
    ("GITHUB_APP_PRIVATE_KEY", "-----BEGIN PRIVATE KEY-----\\nkey\\n-----END PRIVATE KEY-----"),
    ("GITHUB_WEBHOOK_SECRET", "webhook-secret"),
    ("GITHUB_APP_CLIENT_ID", "client"),
    ("GITHUB_APP_CLIENT_SECRET", "client-secret"),
];

/// Rohan owns KRNL with the project Atlas (ATL) and two issues in it, and a MacBook key.
// TS: hub/convex/github.test.ts:47-98 (world)
pub(crate) struct G {
    pub(crate) w: World,
    pub(crate) s: Studio,
    pub(crate) project: String,
    pub(crate) one: String,
    pub(crate) two: String,
    pub(crate) hash: String,
    /// The deliveries sent so far, which name the next one. TS: github.test.ts:80 `n`
    sent: Cell<u32>,
}

impl G {
    pub(crate) fn new(name: &str) -> G {
        let w = World::new(name);
        // Nothing configured, as on a device (D1).
        w.app.outbound.set_env(&[]);
        let s = w.studio("KRNL");
        let project = w.project(&s, "Atlas");
        w.ui("projects:update", json!({ "projectId": project, "key": "ATL" }));
        let id = |v: Value| v["id"].as_str().unwrap().to_owned();
        let one = id(w.issue(&s, json!({ "projectId": project, "title": "Webhooks" })));
        let two = id(w.issue(&s, json!({ "projectId": project, "title": "Changelog" })));
        let (_, hash) = w.key(&s, "MacBook");
        G { w, s, project, one, two, hash, sent: Cell::new(0) }
    }

    /// The App installed on krnl, and krnl/atlas connected to `project`, as linking it does.
    // TS: hub/convex/github.test.ts:56-79 (connect)
    pub(crate) fn connect(&self, project: &str, automation: bool) -> String {
        self.w.put(
            Table::GithubInstallations,
            json!({ "workspaceId": self.s.ws, "installationId": INSTALLATION, "account": "krnl",
                    "accountType": "Organization", "addedBy": self.s.owner }),
        );
        self.w.put(
            Table::GithubRepos,
            json!({ "workspaceId": self.s.ws, "projectId": project, "installationId": INSTALLATION, "repoId": 501,
                    "fullName": "krnl/atlas", "defaultBranch": "main", "private": true, "automation": automation,
                    "addedBy": self.s.owner }),
        )
    }

    /// The link the webhook makes for pull request 9 opened on the branch atl-1-webhooks.
    fn link_pull(&self, issue: &str) -> String {
        self.w.put(
            Table::GithubLinks,
            json!({ "workspaceId": self.s.ws, "projectId": self.project, "issueId": issue, "repoId": 501,
                    "repo": "krnl/atlas", "kind": "pull", "number": 9, "title": "Add webhooks",
                    "url": "https://github.com/krnl/atlas/pull/9", "author": "priya", "state": "open",
                    "branch": "atl-1-webhooks", "headSha": "aaa", "closes": true, "at": now_ms() }),
        )
    }

    /// A delivery GitHub signs and posts: `payload` over the installation and krnl/atlas. Answers its status.
    // TS: hub/convex/github.test.ts:81-96 (send)
    pub(crate) fn send(&self, event: &str, payload: Value) -> u16 {
        self.send_as(event, payload, None, None)
    }

    pub(crate) fn send_as(&self, event: &str, payload: Value, delivery: Option<&str>, secret: Option<&str>) -> u16 {
        use crate::functions::github_http::tests::{delivery as body_of, webhook, SECRET};
        self.sent.set(self.sent.get() + 1);
        let delivery = delivery.map_or_else(|| format!("d-{}", self.sent.get()), str::to_owned);
        let body = body_of(INSTALLATION, &repo_sent(), &payload);
        webhook(&self.w.app, event, &delivery, secret.unwrap_or(SECRET), &body).status
    }

    pub(crate) fn links(&self, issue: &str) -> Vec<Value> {
        let links = self.w.ui("github:issueLinks", json!({ "issueId": issue }));
        links.as_array().unwrap().clone()
    }

    pub(crate) fn agent(&self, action: &str, args: Value) -> Value {
        self.w.ok(&self.hash, AS, action, args)
    }

    /// Priya, a member of KRNL who is not an admin.
    pub(crate) fn priya(&self) -> (Identity, String) {
        let code = self.w.ui("rooms:createCode", json!({ "workspaceId": self.s.ws }));
        let priya = person("priya");
        self.w.ui_as(&priya, "users:ensure", json!({})).unwrap();
        self.w.ui_as(&priya, "rooms:enter", json!({ "code": code["display"] })).unwrap();
        let id = self.w.member(&self.s, "Priya");
        (priya, id)
    }
}

/// krnl/atlas as GitHub names it in a delivery. TS: github.test.ts:12 REPO
pub(crate) fn repo_sent() -> Value {
    json!({ "id": 501, "full_name": "krnl/atlas", "default_branch": "main", "private": true })
}

/// What `pr` is given. TS: github.test.ts:100-111
#[derive(Clone, Copy)]
pub(crate) struct Pr<'a> {
    pub(crate) action: &'a str,
    pub(crate) number: i64,
    pub(crate) title: &'a str,
    pub(crate) branch: &'a str,
    pub(crate) body: &'a str,
    pub(crate) merged: bool,
    pub(crate) state: &'a str,
    pub(crate) draft: bool,
    pub(crate) sha: &'a str,
    pub(crate) merged_at: Option<&'a str>,
}

/// pull request 9, Add webhooks, opened on atl-1-webhooks by priya: `pr` with nothing given but `action: 'opened'`.
pub(crate) const PR: Pr = Pr {
    action: "opened",
    number: 9,
    title: "Add webhooks",
    branch: "atl-1-webhooks",
    body: "",
    merged: false,
    state: "open",
    draft: false,
    sha: "aaa",
    merged_at: None,
};

/// The same, merged: `pr({ action: 'closed', merged: true, state: 'closed' })`.
pub(crate) const MERGED: Pr = Pr { action: "closed", merged: true, state: "closed", ..PR };

/// A pull_request delivery's payload. TS: github.test.ts:100-127 (pr)
pub(crate) fn pr(o: Pr) -> Value {
    let merged_at = o.merged_at.or(o.merged.then_some("2026-10-10T10:00:00Z"));
    json!({
        "action": o.action,
        "pull_request": {
            "number": o.number, "title": o.title, "body": o.body,
            "html_url": format!("https://github.com/krnl/atlas/pull/{}", o.number), "user": { "login": "priya" },
            "head": { "ref": o.branch, "sha": o.sha }, "draft": o.draft, "merged": o.merged, "merged_at": merged_at,
            "state": o.state, "updated_at": "2026-10-10T10:00:00Z",
        },
    })
}

fn perms(issues: &str) -> Value {
    json!({ "chat": "edit", "issues": issues, "docs": "edit", "boards": "edit", "agents": "edit" })
}

#[test]
fn a_project_page_shows_what_it_has_connected_and_only_those_who_manage_it_see_accounts_and_strays() {
    let g = G::new("github-for-project");
    let for_project = |who: Option<&Identity>| {
        let a = json!({ "projectId": g.project });
        match who {
            Some(who) => g.w.ui_as(who, "github:forProject", a).unwrap(),
            None => g.w.ui("github:forProject", a),
        }
    };
    let empty = json!({ "configured": false, "canManage": true, "repos": [], "installations": [], "installed": false,
                        "noRepository": false, "strays": [] });
    assert_eq!(for_project(None), empty);
    // D1: configured only once every one of the App's six settings is there.
    g.w.app.outbound.set_env(&ENV[..5]);
    assert_eq!(for_project(None)["configured"], false);
    g.w.app.outbound.set_env(&ENV);
    assert_eq!(for_project(None)["configured"], true);
    g.w.app.outbound.set_env(&[]);

    let repo = g.connect(&g.project, true);
    g.w.put(
        Table::GithubInstallations,
        json!({ "workspaceId": g.s.ws, "installationId": 78, "account": "rohan-dev", "accountType": "User",
                "addedBy": g.s.owner, "suspended": true }),
    );
    let stray = |repo_id: i64, dismissed: Option<bool>| {
        let mut row = json!({ "workspaceId": g.s.ws, "projectId": g.project, "installationId": INSTALLATION,
                              "repoId": repo_id, "repo": format!("krnl/r{repo_id}"), "number": 4,
                              "url": format!("https://github.com/krnl/r{repo_id}/pull/4"), "key": "ATL-1", "at": now_ms() });
        if let Some(d) = dismissed {
            row["dismissed"] = json!(d);
        }
        g.w.put(Table::GithubStrays, row)
    };
    let shown = stray(700, None);
    stray(600, Some(true));
    let kept = stray(650, Some(false));
    let seen = for_project(None);
    assert_eq!(
        seen["repos"],
        json!([{ "_id": repo, "fullName": "krnl/atlas", "defaultBranch": "main", "private": true, "automation": true }])
    );
    assert_eq!(
        seen["installations"],
        json!([
            { "installationId": 77, "account": "krnl", "accountType": "Organization", "suspended": false },
            { "installationId": 78, "account": "rohan-dev", "accountType": "User", "suspended": true },
        ])
    );
    assert_eq!(seen["installed"], true);
    // Dismissed ones are hidden, by repository id.
    let strays: Vec<&Value> = seen["strays"].as_array().unwrap().iter().map(|x| &x["_id"]).collect();
    assert_eq!(strays, [&json!(kept), &json!(shown)]);
    assert_eq!(
        seen["strays"][1],
        json!({ "_id": shown, "installationId": 77, "repoId": 700, "repo": "krnl/r700", "number": 4,
                "url": "https://github.com/krnl/r700/pull/4", "key": "ATL-1" })
    );

    // A member who is not an admin sees the repositories and whether the App is installed, not the accounts.
    let (priya, priya_id) = g.priya();
    let theirs = for_project(Some(&priya));
    assert_eq!((&theirs["canManage"], &theirs["installed"]), (&json!(false), &json!(true)));
    assert_eq!((&theirs["installations"], &theirs["strays"]), (&json!([]), &json!([])));
    assert_eq!(theirs["repos"], seen["repos"]);
    // Suspended everywhere is not installed.
    let live = g.w.id_of(Table::GithubInstallations, &[("installationId", json!(INSTALLATION))]);
    g.w.patch(Table::GithubInstallations, &live, json!({ "suspended": true }));
    assert_eq!(for_project(None)["installed"], false);
    g.w.patch(Table::Projects, &g.project, json!({ "noRepository": true }));
    assert_eq!(for_project(None)["noRepository"], true);
    // Who cannot see the project's issues gets nothing, and neither does a stranger.
    g.w.set_access(&priya_id, None, perms("none"));
    assert_eq!(for_project(Some(&priya)), Value::Null);
    let stranger = person("stranger");
    g.w.ui_as(&stranger, "users:ensure", json!({})).unwrap();
    assert_eq!(for_project(Some(&stranger)), Value::Null);
}

#[test]
fn proposals_are_newest_first_and_pass_over_issues_finished_moved_or_gone() {
    let g = G::new("github-proposals");
    g.connect(&g.project, true);
    let other = g.w.project(&g.s, "Vale");
    let issue = |title: &str, extra: Value| {
        let mut a = json!({ "projectId": g.project, "title": title });
        a.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        g.w.issue(&g.s, a)["id"].as_str().unwrap().to_owned()
    };
    let listed = issue("Listed", json!({ "description": "Done when:\n- [ ] it works" }));
    let done = issue("Done", json!({ "status": "done" }));
    let canceled = issue("Canceled", json!({ "status": "canceled" }));
    let moved = issue("Moved", json!({}));
    g.w.ui("issueBulk:move", json!({ "issueIds": [moved], "projectId": other }));
    let proposal = |issue: &str, number: i64, merged_at: i64, author: Option<&str>| {
        let mut row = json!({ "workspaceId": g.s.ws, "projectId": g.project, "issueId": issue, "repoId": 501,
                              "repo": "krnl/atlas", "number": number,
                              "url": format!("https://github.com/krnl/atlas/pull/{number}"),
                              "title": format!("Pull {number}"), "mergedAt": merged_at });
        if let Some(a) = author {
            row["author"] = json!(a);
        }
        g.w.put(Table::GithubProposals, row)
    };
    let older = proposal(&g.one, 1, 1_000, Some("priya"));
    let newer = proposal(&listed, 2, 3_000, None);
    for (i, gone) in [&done, &canceled, &moved].into_iter().enumerate() {
        proposal(gone, 10 + i as i64, 2_000, None);
    }
    // An issue deleted since: its proposal has no issue to finish.
    proposal(&krnl_core::new_id(Table::Issues), 20, 4_000, None);
    let listed_key = g.w.ui("issues:get", json!({ "issueId": listed }))["key"].as_str().unwrap().to_owned();
    let seen = g.w.ui("github:proposals", json!({ "projectId": g.project }));
    assert_eq!(
        seen,
        json!({ "canAccept": true, "rows": [
            { "_id": newer, "repo": "krnl/atlas", "number": 2, "url": "https://github.com/krnl/atlas/pull/2",
              "title": "Pull 2", "mergedAt": 3000, "issueId": listed, "key": listed_key, "issueTitle": "Listed",
              "status": "todo", "to": "in_review" },
            { "_id": older, "repo": "krnl/atlas", "number": 1, "url": "https://github.com/krnl/atlas/pull/1",
              "title": "Pull 1", "author": "priya", "mergedAt": 1000, "issueId": g.one, "key": "ATL-1",
              "issueTitle": "Webhooks", "status": "todo", "to": "done" },
        ] })
    );
    // Who may only view the issues sees them, and may not accept them.
    let (priya, priya_id) = g.priya();
    g.w.set_access(&priya_id, None, perms("view"));
    let theirs = g.w.ui_as(&priya, "github:proposals", json!({ "projectId": g.project })).unwrap();
    assert_eq!((&theirs["canAccept"], theirs["rows"].as_array().unwrap().len()), (&json!(false), 2));
    g.w.set_access(&priya_id, None, perms("none"));
    assert_eq!(g.w.ui_as(&priya, "github:proposals", json!({ "projectId": g.project })).unwrap(), Value::Null);
}

// TS: hub/convex/github.test.ts:596-603. The webhook's link is put in the store.
#[test]
fn linked_work_is_shown_only_to_those_who_can_see_the_issue() {
    let g = G::new("github-links-hidden");
    g.connect(&g.project, true);
    g.link_pull(&g.one);
    let stranger = person("stranger");
    g.w.ui_as(&stranger, "users:ensure", json!({})).unwrap();
    assert_eq!(g.w.ui_as(&stranger, "github:issueLinks", json!({ "issueId": g.one })).unwrap(), json!([]));
    assert_eq!(g.w.app.store.read(|r| r.count(Table::GithubLinks, &[])).unwrap(), 1);
}

// TS: hub/convex/github.test.ts:605-637
#[test]
fn agents_see_where_a_projects_code_is_and_what_is_linked_to_an_issue() {
    let g = G::new("github-agent-reads");
    g.w.app.outbound.set_env(&ENV);
    g.connect(&g.project, true);
    assert_eq!(g.send("pull_request", pr(PR)), 200);
    let projects = g.agent("projects", json!({}));
    let atl = projects.as_array().unwrap().iter().find(|p| p["key"] == "ATL").unwrap();
    assert_eq!(
        atl["repos"],
        json!([{ "repo": "krnl/atlas", "url": "https://github.com/krnl/atlas", "default_branch": "main" }])
    );
    let issue = g.agent("issue", json!({ "id": "ATL-1" }));
    assert_eq!(
        issue["github"],
        json!([{ "kind": "pull_request", "ref": "krnl/atlas#9", "title": "Add webhooks",
                 "url": "https://github.com/krnl/atlas/pull/9", "state": "open", "branch": "atl-1-webhooks",
                 "author": "priya" }])
    );
    let by: Vec<&Value> = issue["activity"].as_array().unwrap().iter().map(|a| &a["by"]).collect();
    assert_eq!(by, [&json!("priya on GitHub"), &json!("priya on GitHub")]);
    // An issue with nothing linked yet still says where its project's code is.
    let two = g.agent("issue", json!({ "id": "ATL-2" }));
    assert_eq!((&two["repos"][0]["repo"], &two["github"]), (&json!("krnl/atlas"), &json!([])));
    // A project with nothing connected says nothing about GitHub.
    let vale = g.w.project(&g.s, "Vale");
    g.w.issue(&g.s, json!({ "projectId": vale, "title": "Quiet" }));
    let quiet = g.agent("issue", json!({ "id": "VAL-1" }));
    assert!(quiet.get("github").is_none() && quiet.get("repos").is_none(), "{quiet}");
    let projects = g.agent("projects", json!({}));
    assert!(projects.as_array().unwrap().iter().find(|p| p["key"] == "VAL").unwrap().get("repos").is_none());
    // A commit is named by its repository and short sha.
    g.w.put(
        Table::GithubLinks,
        json!({ "workspaceId": g.s.ws, "projectId": g.project, "issueId": g.two, "repoId": 501, "repo": "krnl/atlas",
                "kind": "commit", "sha": "0123456789abcdef", "title": "Fix it", "url": "https://github.com/krnl/atlas/commit/0123456",
                "author": "", "at": now_ms() }),
    );
    let two = g.agent("issue", json!({ "id": "ATL-2" }));
    assert_eq!(
        two["github"],
        json!([{ "kind": "commit", "ref": "krnl/atlas@0123456", "title": "Fix it",
                 "url": "https://github.com/krnl/atlas/commit/0123456" }])
    );
}

/// The project KRNL OS (KOB), as agentBranchNames.test.ts's world makes it, with the agent checked in.
// TS: hub/convex/agentBranchNames.test.ts:10-26 (world)
fn krnl_os(name: &str) -> (G, String) {
    let g = G::new(name);
    let kob = g.w.project(&g.s, "KRNL OS");
    g.w.ui("projects:update", json!({ "projectId": kob, "key": "KOB" }));
    g.agent("checkin", json!({}));
    (g, kob)
}

// TS: hub/convex/agentBranchNames.test.ts:45-61
#[test]
fn claiming_an_issue_returns_a_branch_name_that_carries_its_key_and_says_where_else_to_put_it() {
    let (g, kob) = krnl_os("github-claim-moves");
    g.w.issue(&g.s, json!({ "projectId": kob, "title": "One" }));
    let made = g.w.issue(&g.s, json!({ "projectId": kob, "title": "Agents name the issue key in branches and PRs" }));
    assert_eq!(made["key"], "KOB-2");
    g.connect(&kob, true);
    let claimed = g.agent("issue_update", json!({ "id": made["key"], "claim": true }));
    assert_eq!((&claimed["key"], &claimed["status"]), (&json!("KOB-2"), &json!("in_progress")));
    assert_eq!(claimed["suggested_branch"], "kob-2-agents-name-issue-key");
    assert_eq!(
        claimed["reminder"],
        "Put KOB-2 at the start of the PR title, so merging it closes the issue. If the PR is only part of it, write \"Part of KOB-2\" in the title instead."
    );
}

// TS: hub/convex/agentBranchNames.test.ts:63-90
#[test]
fn in_a_project_with_no_repository_connected_claiming_and_checking_in_say_a_merge_moves_nothing() {
    let (g, kob) = krnl_os("github-claim-unmoved");
    let made = g.w.issue(&g.s, json!({ "projectId": kob, "title": "Warn about unconnected repositories" }));
    let claimed = g.agent("issue_update", json!({ "id": made["key"], "claim": true }));
    assert_eq!(
        claimed["reminder"],
        "Put KOB-1 at the start of the PR title, so the PR links to the issue. No GitHub repository is connected to KRNL OS, so merging a PR won't move its issues. Once the PR merges, set the status yourself: In review if the issue's description has a Done when list, otherwise Done. If the PR is only part of it, write \"Part of KOB-1\" in the title and leave the status."
    );
    // Check-in says the same for the projects of the issues it holds.
    let other = g.w.project(&g.s, "WhatChanged");
    g.w.ui("projects:update", json!({ "projectId": other, "key": "WC" }));
    let there = g.w.issue(&g.s, json!({ "projectId": other, "title": "Elsewhere" }));
    g.agent("issue_update", json!({ "id": there["key"], "claim": true }));
    let after_merge = || g.agent("checkin", json!({}))["afterMerge"].clone();
    assert_eq!(
        after_merge(),
        "No GitHub repository is connected to KRNL OS (KOB) and WhatChanged (WC), so merging a PR won't move their issues. Once the PR merges, set the status yourself: In review if the issue's description has a Done when list, otherwise Done."
    );
    // A repository whose merges move nothing (automation off) counts as none.
    let off = g.connect(&kob, false);
    assert!(after_merge()
        .as_str()
        .unwrap()
        .starts_with("No GitHub repository is connected to KRNL OS (KOB) and WhatChanged"));
    g.connect(&other, true);
    assert!(after_merge().as_str().unwrap().starts_with("No GitHub repository is connected to KRNL OS (KOB), so"));
    g.w.patch(Table::GithubRepos, &off, json!({ "automation": true }));
    assert_eq!(after_merge(), Value::Null);
}

#[test]
fn an_agent_reads_a_projects_github_connection_and_proposals_as_their_pages_do() {
    let g = G::new("github-agent-status");
    let status = g.agent("github_status", json!({ "project": "ATL" }));
    assert_eq!(
        status,
        json!({ "configured": false, "installed": false, "canManage": true, "noRepository": false, "repos": [],
                "accounts": [], "strays": [] })
    );
    assert_eq!(
        g.agent("github_proposals", json!({ "project": "Atlas" })),
        json!({ "canAccept": true, "proposals": [] })
    );

    g.connect(&g.project, false);
    let stray = g.w.put(
        Table::GithubStrays,
        json!({ "workspaceId": g.s.ws, "projectId": g.project, "installationId": INSTALLATION, "repoId": 900,
                "repo": "krnl/site", "number": 3, "url": "https://github.com/krnl/site/pull/3", "key": "ATL-2", "at": now_ms() }),
    );
    let proposal = |number: i64, merged_at: f64, author: Option<&str>| {
        let mut row = json!({ "workspaceId": g.s.ws, "projectId": g.project, "issueId": g.one, "repoId": 501,
                              "repo": "krnl/atlas", "number": number,
                              "url": format!("https://github.com/krnl/atlas/pull/{number}"),
                              "title": "Add webhooks", "mergedAt": merged_at });
        if let Some(a) = author {
            row["author"] = json!(a);
        }
        g.w.put(Table::GithubProposals, row)
    };
    let with_author = proposal(9, 1_791_626_400_000.0, Some("priya"));
    let without = proposal(8, 1_791_626_300_000.0, Some(""));
    assert_eq!(
        g.agent("github_status", json!({ "project": "ATL" })),
        json!({ "configured": false, "installed": true, "canManage": true, "noRepository": false,
                "repos": [{ "repo": "krnl/atlas", "defaultBranch": "main", "private": true, "automation": false }],
                "accounts": [{ "account": "krnl", "type": "Organization", "suspended": false }],
                "strays": [{ "id": stray, "repo": "krnl/site", "number": 3, "url": "https://github.com/krnl/site/pull/3", "issue": "ATL-2" }] })
    );
    assert_eq!(
        g.agent("github_proposals", json!({ "project": "ATL" })),
        json!({ "canAccept": true, "proposals": [
            { "id": with_author, "pull": "krnl/atlas#9", "url": "https://github.com/krnl/atlas/pull/9", "title": "Add webhooks",
              "author": "priya", "merged": "2026-10-10T10:00:00.000Z", "issue": "ATL-1", "issueTitle": "Webhooks",
              "status": "todo", "accepting": "done" },
            { "id": without, "pull": "krnl/atlas#8", "url": "https://github.com/krnl/atlas/pull/8", "title": "Add webhooks",
              "merged": "2026-10-10T09:58:20.000Z", "issue": "ATL-1", "issueTitle": "Webhooks", "status": "todo",
              "accepting": "done" },
        ] })
    );

    // An agent that cannot see the project's issues is told so.
    let agent = g.w.member(&g.s, AS);
    g.w.set_access(&agent, None, perms("none"));
    for action in ["github_status", "github_proposals"] {
        let refused = g.w.call(&g.hash, AS, action, json!({ "project": "ATL" })).unwrap_err();
        assert_eq!(message(refused), "This agent cannot see issues in this project");
    }
}

/* ------------------------------------------------------------------ connecting and deciding (G3) */

const DAY: f64 = 86_400_000.0;

impl G {
    /// The App installed on krnl, with no repository connected.
    pub(crate) fn installed(&self) {
        self.w.put(
            Table::GithubInstallations,
            json!({ "workspaceId": self.s.ws, "installationId": INSTALLATION, "account": "krnl",
                    "accountType": "Organization", "addedBy": self.s.owner }),
        );
    }

    /// A pull request in krnl/atlas, which no project is connected to, naming `key`, as the webhook keeps it.
    pub(crate) fn stray(&self, number: i64, key: &str) -> String {
        self.w.put(
            Table::GithubStrays,
            json!({ "workspaceId": self.s.ws, "projectId": self.project, "installationId": INSTALLATION, "repoId": 501,
                    "repo": "krnl/atlas", "number": number, "url": format!("https://github.com/krnl/atlas/pull/{number}"),
                    "key": key, "at": now_ms() }),
        )
    }

    /// What connecting found: pull request `number`, merged `ago` milliseconds back, saying it finishes `issue`.
    fn proposal(&self, issue: &str, number: i64, ago: f64) -> String {
        self.w.put(
            Table::GithubProposals,
            json!({ "workspaceId": self.s.ws, "projectId": self.project, "issueId": issue, "repoId": 501,
                    "repo": "krnl/atlas", "number": number, "url": format!("https://github.com/krnl/atlas/pull/{number}"),
                    "title": format!("Pull {number}"), "author": "priya", "mergedAt": now_ms() - ago }),
        )
    }

    pub(crate) fn file(&self, title: &str, extra: Value) -> String {
        let mut a = json!({ "projectId": self.project, "title": title });
        a.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        self.w.issue(&self.s, a)["id"].as_str().unwrap().to_owned()
    }

    pub(crate) fn status(&self, issue: &str) -> Value {
        self.w.ui("issues:get", json!({ "issueId": issue }))["issue"]["status"].clone()
    }

    pub(crate) fn lines(&self, issue: &str) -> Vec<String> {
        let a = json!({ "issueId": issue, "paginationOpts": { "numItems": 50, "cursor": null } });
        let page = self.w.ui("issues:activity", a);
        page["page"].as_array().unwrap().iter().map(|x| x["entry"]["body"].as_str().unwrap().to_owned()).collect()
    }

    pub(crate) fn strays(&self) -> Value {
        self.w.ui("github:forProject", json!({ "projectId": self.project }))["strays"].clone()
    }

    /// A write as `who`, through the function itself, as `/api/github/setup`, linkRepo and importIssues reach it.
    fn write<T>(&self, who: &Identity, f: impl FnOnce(&Ctx, &Write) -> AppResult<T>) -> AppResult<T> {
        let ctx = Ctx::new(&self.w.app, who);
        self.w.app.store.write(|w| f(&ctx, w).map_err(anyhow::Error::from)).map_err(crate::rpc::app_error)
    }
}

// TS: hub/convex/github.test.ts:639-682. The rows the webhook keeps for a repository no project is connected to are
// put in the store; the deliveries that make them are in github_ingest/tests.rs.
#[test]
fn a_pull_request_in_an_installed_repository_no_project_is_connected_to_shows_on_the_project_it_names() {
    let g = G::new("github-strays");
    g.installed();
    let before = g.w.ui("github:forProject", json!({ "projectId": g.project }));
    assert_eq!(
        (&before["repos"], &before["installed"], &before["noRepository"], &before["strays"]),
        (&json!([]), &json!(true), &json!(false), &json!([]))
    );
    let stray = g.stray(187, "ATL-1");
    assert_eq!(
        g.strays(),
        json!([{ "_id": stray, "installationId": 77, "repoId": 501, "repo": "krnl/atlas", "number": 187,
                 "url": "https://github.com/krnl/atlas/pull/187", "key": "ATL-1" }])
    );
    // Nothing moved or linked: the repository is not connected.
    assert_eq!(g.status(&g.one), "todo");
    assert_eq!(g.w.ui("github:issueLinks", json!({ "issueId": g.one })), json!([]));

    // Only those who can connect a repository see them.
    let (priya, _) = g.priya();
    let theirs = g.w.ui_as(&priya, "github:forProject", json!({ "projectId": g.project })).unwrap();
    assert_eq!((&theirs["installed"], &theirs["strays"]), (&json!(true), &json!([])));
    let refused = g.w.ui_as(&priya, "github:dismissStray", json!({ "id": stray })).unwrap_err();
    assert_eq!(message(refused), "Only an owner or admin can connect GitHub");

    // Dismissed, it stays hidden.
    assert_eq!(g.w.ui("github:dismissStray", json!({ "id": stray })), Value::Null);
    assert_eq!(g.strays(), json!([]));
    assert_eq!(g.w.first(Table::GithubStrays, &[("number", json!(187))]).unwrap().get("dismissed"), Some(&json!(true)));
    // One that is gone is nothing to dismiss, and an id of another table is no stray.
    assert_eq!(g.w.ui("github:dismissStray", json!({ "id": krnl_core::new_id(Table::GithubStrays) })), Value::Null);
    let wrong = g.w.ui_as(&g.w.app.identity, "github:dismissStray", json!({ "id": g.one })).unwrap_err();
    assert!(wrong.to_string().contains("ArgumentValidationError"), "{wrong}");
}

// TS: hub/convex/github.test.ts:684-779, from what connecting found on. The proposals are put in the store, and
// connecting again calls saveProposals itself: linkRepo, which asks GitHub, is github_actions' (G4).
#[test]
fn what_merged_before_waits_for_a_person_who_may_accept_or_dismiss_it() {
    let g = G::new("github-proposals-decide");
    let repo = g.connect(&g.project, true);
    let three = g.file("Releases", json!({ "description": "Done when:\n- a release lists its issues" }));
    let first = g.proposal(&g.one, 187, DAY);
    let second = g.proposal(&three, 189, 2.0 * DAY);
    let found = g.w.ui("github:proposals", json!({ "projectId": g.project }));
    assert_eq!(found["canAccept"], true);
    let rows: Vec<Value> = found["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| json!([r["key"], r["number"], r["status"], r["to"]]))
        .collect();
    assert_eq!(rows, [json!(["ATL-1", 187, "todo", "done"]), json!(["ATL-3", 189, "todo", "in_review"])]);
    // Proposals never move anything by themselves.
    assert_eq!((g.status(&g.one), g.status(&three)), (json!("todo"), json!("todo")));
    assert_eq!(g.w.ui("github:issueLinks", json!({ "issueId": g.one })), json!([]));

    // Someone who can only view issues sees them, but cannot accept them.
    let (priya, priya_id) = g.priya();
    g.w.set_access(
        &priya_id,
        None,
        json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "none" }),
    );
    let seen = g.w.ui_as(&priya, "github:proposals", json!({ "projectId": g.project })).unwrap();
    let keys: Vec<&Value> = seen["rows"].as_array().unwrap().iter().map(|r| &r["key"]).collect();
    assert_eq!((&seen["canAccept"], keys), (&json!(false), vec![&json!("ATL-1"), &json!("ATL-3")]));
    for path in ["github:acceptProposals", "github:dismissProposals"] {
        let refused = g.w.ui_as(&priya, path, json!({ "ids": [first] })).unwrap_err();
        assert!(message(refused).contains("edit access"), "{path}");
    }

    // Accepting links the pull request and moves the issue as the merge would have.
    assert_eq!(g.w.ui("github:acceptProposals", json!({ "ids": [first] })), json!(1));
    assert_eq!(g.status(&g.one), "done");
    let links = g.w.ui("github:issueLinks", json!({ "issueId": g.one }));
    assert_eq!(links.as_array().unwrap().len(), 1);
    assert_eq!(
        (&links[0]["kind"], &links[0]["number"], &links[0]["state"]),
        (&json!("pull"), &json!(187), &json!("merged"))
    );
    let lines = g.lines(&g.one);
    assert!(lines.contains(&"linked pull request krnl/atlas#187: Pull 187".to_owned()), "{lines:?}");
    let moved = "moved it from Todo to Done: pull request krnl/atlas#187 was merged before the repository was connected; Rohan accepted it";
    assert!(lines.iter().any(|l| l.starts_with(moved)), "{lines:?}");
    // Dismissing drops it and moves nothing.
    assert_eq!(g.w.ui("github:dismissProposals", json!({ "ids": [second] })), json!(1));
    assert_eq!(g.status(&three), "todo");
    assert_eq!(g.w.ui("github:proposals", json!({ "projectId": g.project }))["rows"], json!([]));
    // Decided already: nothing to decide.
    assert_eq!(g.w.ui("github:acceptProposals", json!({ "ids": [first, second] })), json!(0));
    assert_eq!(g.w.ui("github:dismissProposals", json!({ "ids": [] })), json!(0));

    // Connected again later: the accepted one is linked now, so only the dismissed one comes back.
    let pull = |number: f64, key: &str| MergedPull {
        number,
        url: format!("https://github.com/krnl/atlas/pull/{number}"),
        title: format!("Pull {number}"),
        author: Some("priya".into()),
        merged_at: now_ms() - DAY,
        keys: vec![key.into()],
    };
    let again = [pull(187.0, "ATL-1"), pull(189.0, "ATL-3")];
    assert_eq!(g.write(&g.w.app.identity, |_, w| save_proposals(w, &repo, &again)).unwrap(), 1);
    let keys = g.w.ui("github:proposals", json!({ "projectId": g.project }))["rows"].clone();
    assert_eq!(keys.as_array().unwrap().iter().map(|r| &r["key"]).collect::<Vec<_>>(), [&json!("ATL-3")]);

    // A proposal whose issue is gone is dropped when it comes to be decided.
    let gone = g.proposal(&krnl_core::new_id(Table::Issues), 200, DAY);
    assert_eq!(g.w.ui("github:acceptProposals", json!({ "ids": [gone] })), json!(0));
    assert!(g.w.app.store.read(|r| r.get(Table::GithubProposals, &gone)).unwrap().is_none());
    // At most 50 at once.
    let many: Vec<String> = (0..51).map(|_| krnl_core::new_id(Table::GithubProposals)).collect();
    let me = &g.w.app.identity;
    let too_many = |path: &str| message(g.w.ui_as(me, path, json!({ "ids": many })).unwrap_err());
    assert_eq!(too_many("github:acceptProposals"), "Accept at most 50 at once");
    assert_eq!(too_many("github:dismissProposals"), "Dismiss at most 50 at once");
}

// TS: hub/convex/github.test.ts:781-818. The proposal is put in the store.
#[test]
fn accepting_a_pull_request_for_an_issue_with_a_done_when_list_sends_it_to_in_review() {
    let g = G::new("github-proposals-review");
    g.connect(&g.project, true);
    let three = g.file("Releases", json!({ "description": "Done when:\n- a release lists its issues" }));
    let row = g.proposal(&three, 189, 0.0);
    g.w.patch(Table::GithubProposals, &row, json!({ "author": null }));
    let found = g.w.ui("github:proposals", json!({ "projectId": g.project }));
    assert_eq!((&found["rows"][0]["key"], &found["rows"][0]["to"]), (&json!("ATL-3"), &json!("in_review")));
    g.w.ui("github:acceptProposals", json!({ "ids": [row] }));
    assert_eq!(g.status(&three), "in_review");
    let review = "Rohan accepted it; confirm its Done when list, then mark it Done";
    assert!(g.lines(&three).iter().any(|l| l.ends_with(review)), "{:?}", g.lines(&three));
    // An issue already In review is told again, and stays. TS: github.ts:940-941
    let again = g.proposal(&three, 190, 0.0);
    g.w.ui("github:acceptProposals", json!({ "ids": [again] }));
    assert_eq!(g.status(&three), "in_review");
    let lines = g.lines(&three);
    assert!(lines
        .contains(&format!("pull request krnl/atlas#190 was merged before the repository was connected; {review}")));
    assert_eq!(lines.iter().filter(|l| l.ends_with(review)).count(), 2, "{lines:?}");
}

// TS: hub/convex/github.ts:373-408. The page's own unlink and automation switch.
#[test]
fn an_owner_or_admin_disconnects_a_repository_and_says_whether_its_merges_move_issues() {
    let g = G::new("github-unlink");
    let repo = g.connect(&g.project, true);
    g.link_pull(&g.one);
    let (priya, _) = g.priya();
    for (path, a) in [
        ("github:setAutomation", json!({ "id": repo, "automation": false })),
        ("github:unlinkRepo", json!({ "id": repo })),
    ] {
        assert_eq!(message(g.w.ui_as(&priya, path, a).unwrap_err()), "Only an owner or admin can connect GitHub");
    }
    assert_eq!(g.w.ui("github:setAutomation", json!({ "id": repo, "automation": false })), Value::Null);
    assert_eq!(g.w.ui("github:forProject", json!({ "projectId": g.project }))["repos"][0]["automation"], false);
    assert_eq!(g.w.ui("github:unlinkRepo", json!({ "id": repo })), Value::Null);
    assert_eq!(g.w.ui("github:forProject", json!({ "projectId": g.project }))["repos"], json!([]));
    // What it linked stays, as a record of the work.
    assert_eq!(g.w.ui("github:issueLinks", json!({ "issueId": g.one })).as_array().unwrap().len(), 1);
    let me = &g.w.app.identity;
    for (path, a) in [
        ("github:setAutomation", json!({ "id": repo, "automation": true })),
        ("github:unlinkRepo", json!({ "id": repo })),
    ] {
        assert_eq!(message(g.w.ui_as(me, path, a).unwrap_err()), "That repository is not connected");
    }
}

// TS: hub/convex/agentDecisions.test.ts:312-339, but for github_link, which asks GitHub (G4).
#[test]
fn an_agent_manages_a_projects_github_connection_as_its_device_owner_never_in_a_run() {
    let g = G::new("github-agent-decisions");
    let vale = g.w.project(&g.s, "Vale");
    g.w.put(
        Table::GithubInstallations,
        json!({ "workspaceId": g.s.ws, "installationId": 7, "account": "krnl", "accountType": "Organization", "addedBy": g.s.owner }),
    );
    g.w.put(
        Table::GithubStrays,
        json!({ "workspaceId": g.s.ws, "projectId": vale, "installationId": 7, "repoId": 9, "repo": "krnl/site", "number": 4,
                "url": "https://github.com/krnl/site/pull/4", "key": "VAL-1", "at": 1 }),
    );
    let repo = g.w.put(
        Table::GithubRepos,
        json!({ "workspaceId": g.s.ws, "projectId": vale, "installationId": 7, "repoId": 8, "fullName": "krnl/vale",
                "defaultBranch": "main", "private": true, "automation": true, "addedBy": g.s.owner }),
    );
    // Priya is a member, whose device was set up while she was an admin.
    let (_, priya_id) = g.priya();
    let (pad, priyas) = g.w.key(&g.s, "ThinkPad");
    g.w.patch(Table::ApiKeys, &pad, json!({ "createdBy": priya_id }));
    g.agent("checkin", json!({}));
    g.w.ok(&priyas, "claude@pad", "checkin", json!({}));
    let priya_says = |action: &str, a: Value| message(g.w.call(&priyas, "claude@pad", action, a).unwrap_err());
    let refused = |action: &str, a: Value| message(g.w.call(&g.hash, AS, action, a).unwrap_err());

    let status = g.agent("github_status", json!({ "project": "Vale" }));
    assert_eq!((&status["canManage"], &status["installed"]), (&json!(true), &json!(true)));
    assert_eq!((&status["repos"][0]["repo"], &status["repos"][0]["automation"]), (&json!("krnl/vale"), &json!(true)));
    let stray = &status["strays"][0];
    assert_eq!((&stray["repo"], &stray["number"], &stray["issue"]), (&json!("krnl/site"), &json!(4), &json!("VAL-1")));
    let theirs = g.w.ok(&priyas, "claude@pad", "github_status", json!({ "project": "Vale" }));
    assert_eq!((&theirs["canManage"], &theirs["strays"]), (&json!(false), &json!([])));
    assert_eq!(
        priya_says("github_automation", json!({ "project": "Vale", "repo": "krnl/vale", "automation": false })),
        "Only an owner or admin can connect GitHub"
    );
    assert_eq!(
        refused("github_automation", json!({ "project": "Vale", "repo": "krnl/vale" })),
        "automation is required: true or false"
    );

    // A run on the device decides nothing.
    let run = sha256("github-agent-run");
    g.w.put(
        Table::Runs,
        json!({ "workspaceId": g.s.ws, "agentId": g.w.member(&g.s, AS), "deviceKeyId": g.w.id_of(Table::ApiKeys, &[("tokenHash", json!(g.hash))]),
                "requestedBy": g.s.owner, "starterId": g.s.owner, "tokenHash": run, "status": "running", "heartbeatAt": now_ms() }),
    );
    for (action, a) in [
        ("github_no_repository", json!({ "project": "Vale", "no_repository": true })),
        ("github_unlink", json!({ "project": "Vale", "repo": "krnl/vale" })),
        ("github_automation", json!({ "project": "Vale", "repo": "krnl/vale", "automation": false })),
        ("github_dismiss_stray", json!({ "project": "Vale", "stray": stray["id"] })),
    ] {
        assert_eq!(message(g.w.call(&run, AS, action, a).unwrap_err()), DECIDE_IN_A_RUN, "{action}");
    }
    let row = g.w.app.store.read(|r| r.get(Table::GithubRepos, &repo)).unwrap().unwrap();
    assert_eq!(row.get("automation"), Some(&json!(true)));

    assert_eq!(
        g.agent("github_dismiss_stray", json!({ "project": "Vale", "stray": stray["id"] })),
        json!({ "ok": true, "repo": "krnl/site" })
    );
    assert_eq!(g.w.ui("github:forProject", json!({ "projectId": vale }))["strays"], json!([]));
    assert_eq!(
        refused("github_dismiss_stray", json!({ "project": "Vale", "stray": stray["id"] })),
        "No such repository waiting here. github_status lists them as strays."
    );
    assert_eq!(
        g.agent("github_automation", json!({ "project": "Vale", "repo": "krnl/vale", "automation": false })),
        json!({ "repo": "krnl/vale", "automation": false })
    );
    // TS: github.test.ts:907-908
    assert_eq!(
        g.agent("github_unlink", json!({ "project": "Vale", "repo": "KRNL/Vale" })),
        json!({ "ok": true, "repo": "krnl/vale", "connected": false })
    );
    assert_eq!(g.w.ui("github:forProject", json!({ "projectId": vale }))["repos"], json!([]));
    assert_eq!(
        refused("github_unlink", json!({ "project": "Vale", "repo": "krnl/vale" })),
        "krnl/vale is not connected to this project. None is."
    );
}

// TS: hub/convex/agentApi.ts:2598-2621, and github.test.ts:895-899 with the proposal put in the store.
#[test]
fn an_agent_accepts_and_dismisses_proposals_by_the_ids_github_proposals_gives() {
    let g = G::new("github-agent-proposals");
    g.connect(&g.project, true);
    let first = g.proposal(&g.one, 187, DAY);
    let second = g.proposal(&g.two, 188, 2.0 * DAY);
    let vale = g.w.project(&g.s, "Vale");
    let elsewhere =
        g.w.issue(&g.s, json!({ "projectId": vale, "title": "Elsewhere" }))["id"].as_str().unwrap().to_owned();
    let theirs = g.proposal(&elsewhere, 189, DAY);
    g.w.patch(Table::GithubProposals, &theirs, json!({ "projectId": vale }));
    let listed = g.agent("github_proposals", json!({ "project": "Atlas" }));
    let pulls: Vec<&Value> = listed["proposals"].as_array().unwrap().iter().map(|p| &p["pull"]).collect();
    assert_eq!(pulls, [&json!("krnl/atlas#187"), &json!("krnl/atlas#188")]);
    let refused = |a: Value| message(g.w.call(&g.hash, AS, "github_proposals_decide", a).unwrap_err());
    let missing = krnl_core::new_id(Table::GithubProposals);
    let many: Vec<String> = (0..51).map(|_| missing.clone()).collect();
    for (a, said) in [
        (json!({ "project": "Atlas" }), "Pass accept, dismiss or both: lists of ids from github_proposals".to_owned()),
        (
            json!({ "project": "Atlas", "accept": [] }),
            "Pass accept, dismiss or both: lists of ids from github_proposals".to_owned(),
        ),
        (
            json!({ "project": "Atlas", "accept": first }),
            "accept must be a list of proposal ids from github_proposals".to_owned(),
        ),
        (
            json!({ "project": "Atlas", "accept": [""] }),
            "accept must be a list of proposal ids from github_proposals".to_owned(),
        ),
        (
            json!({ "project": "Atlas", "accept": null }),
            "accept must be a list of proposal ids from github_proposals".to_owned(),
        ),
        (
            json!({ "project": "Atlas", "dismiss": [1] }),
            "dismiss must be a list of proposal ids from github_proposals".to_owned(),
        ),
        (json!({ "project": "Atlas", "accept": many }), "accept has 51 items; the limit is 50".to_owned()),
        (
            json!({ "project": "Atlas", "accept": ["nope"], "dismiss": 3 }),
            "No proposal nope. github_proposals lists them.".to_owned(),
        ),
        (
            json!({ "project": "Atlas", "accept": [first], "dismiss": [first] }),
            "A proposal cannot be accepted and dismissed at once".to_owned(),
        ),
        (
            json!({ "project": "Atlas", "accept": [missing] }),
            format!("No proposal {missing} in Atlas. github_proposals lists them."),
        ),
        (
            json!({ "project": "Atlas", "dismiss": [first, theirs] }),
            format!("No proposal {theirs} in Atlas. github_proposals lists them."),
        ),
    ] {
        assert_eq!(refused(a.clone()), said, "{a}");
    }
    // Nothing was decided by a refused call.
    assert_eq!(g.agent("github_proposals", json!({ "project": "Atlas" }))["proposals"].as_array().unwrap().len(), 2);
    assert_eq!(
        g.agent("github_proposals_decide", json!({ "project": "Atlas", "accept": [first], "dismiss": [second] })),
        json!({ "accepted": 1, "dismissed": 1 })
    );
    assert_eq!((g.status(&g.one), g.status(&g.two)), (json!("done"), json!("todo")));
    assert_eq!(g.agent("github_proposals", json!({ "project": "Atlas" }))["proposals"], json!([]));
}

// TS: hub/convex/github.ts:185-218 (saveInstallation) and :328-371 (saveRepo), which /api/github/setup and
// linkRepo call once GitHub has answered.
#[test]
fn connecting_saves_an_installation_for_one_workspace_and_a_repository_once() {
    let g = G::new("github-save");
    let me = g.w.app.identity.clone();
    let (priya, priya_id) = g.priya();
    let install = |workspace_id: &str, member_id: &str, account: &str| {
        let a = Installed { workspace_id, member_id, installation_id: 77.0, account, account_type: "Organization" };
        g.write(&me, |_, w| save_installation(w, &a))
    };
    for (ws, member) in [("nope", g.s.owner.as_str()), (g.s.ws.as_str(), "nope"), (g.s.ws.as_str(), priya_id.as_str())]
    {
        assert_eq!(message(install(ws, member, "krnl").unwrap_err()), "Only an owner or admin can connect GitHub");
    }
    install(&g.s.ws, &g.s.owner, "krnl").unwrap();
    install(&g.s.ws, &g.s.owner, "krnl-studio").unwrap();
    let rows = g.w.app.store.read(|r| r.count(Table::GithubInstallations, &[])).unwrap();
    let row = g.w.first(Table::GithubInstallations, &[("installationId", json!(77))]).unwrap();
    assert_eq!((rows, &row["account"], &row["addedBy"]), (1, &json!("krnl-studio"), &json!(g.s.owner)));
    let other = g.w.studio("Elsewhere");
    let taken = install(&other.ws, &other.owner, "krnl").unwrap_err();
    assert_eq!(message(taken), "KRNL OS on krnl is already connected to another workspace");
    g.w.patch(Table::Members, &g.s.owner, json!({ "removed": true }));
    assert_eq!(message(install(&g.s.ws, &g.s.owner, "krnl").unwrap_err()), "Only an owner or admin can connect GitHub");
    g.w.patch(Table::Members, &g.s.owner, json!({ "removed": null }));

    let atlas = |repo_id: f64, installation_id: f64| RepoToSave {
        project_id: &g.project,
        installation_id,
        repo_id,
        full_name: "krnl/atlas",
        default_branch: "main",
        private: true,
    };
    let save = |who: &Identity, a: &RepoToSave| g.write(who, |ctx, w| save_repo(ctx, w, a, None));
    assert_eq!(
        message(save(&me, &atlas(501.0, 78.0)).unwrap_err()),
        "That GitHub account is not connected to this workspace"
    );
    assert_eq!(message(save(&priya, &atlas(501.0, 77.0)).unwrap_err()), "Only an owner or admin can connect GitHub");
    // What it said while it was not connected is answered now.
    g.stray(187, "ATL-1");
    let (id, fresh) = save(&me, &atlas(501.0, 77.0)).unwrap();
    assert!(fresh);
    assert_eq!(g.strays(), json!([]));
    let row = g.w.app.store.read(|r| r.get(Table::GithubRepos, &id)).unwrap().unwrap();
    let saved: Vec<&Value> =
        ["projectId", "installationId", "repoId", "fullName", "defaultBranch", "private", "automation", "addedBy"]
            .iter()
            .map(|k| &row[*k])
            .collect();
    assert_eq!(
        saved,
        [
            &json!(g.project),
            &json!(77),
            &json!(501),
            &json!("krnl/atlas"),
            &json!("main"),
            &json!(true),
            &json!(true),
            &json!(g.s.owner)
        ]
    );
    assert_eq!(save(&me, &atlas(501.0, 77.0)).unwrap(), (id, false));
    // At most 20 a project.
    for repo_id in 1..20 {
        g.w.put(
            Table::GithubRepos,
            json!({ "workspaceId": g.s.ws, "projectId": g.project, "installationId": 77, "repoId": repo_id,
                    "fullName": format!("krnl/r{repo_id}"), "defaultBranch": "main", "private": true, "automation": true,
                    "addedBy": g.s.owner }),
        );
    }
    assert_eq!(message(save(&me, &atlas(999.0, 77.0)).unwrap_err()), "A project can have at most 20 repositories");
}

// TS: hub/convex/github.ts:506-547 (saveProposals), which linkRepo (G4) calls with what GitHub says merged.
#[test]
fn what_merged_before_is_proposed_once_for_each_open_issue_its_keys_name() {
    let g = G::new("github-save-proposals");
    let repo = g.connect(&g.project, true);
    g.file("Releases", json!({}));
    g.file("Finished", json!({ "status": "done" }));
    g.w.put(Table::RetiredKeys, json!({ "workspaceId": g.s.ws, "projectId": g.project, "key": "OLD" }));
    let pull = |number: f64, keys: &[&str]| MergedPull {
        number,
        url: format!("https://github.com/krnl/atlas/pull/{number}"),
        title: format!("Pull {number}"),
        author: (number != 194.0).then(|| "priya".to_owned()),
        merged_at: 1_791_626_400_000.0 + number,
        keys: keys.iter().map(|k| (*k).to_owned()).collect(),
    };
    let pulls = [
        pull(187.0, &["ATL-1", "atl-3"]),
        pull(192.0, &["ATL-4"]),
        pull(193.0, &["XYZ-1", "ATL-99", "ATL-", "ATL-1x", "ATL\n-1"]),
        pull(194.0, &["OLD-1"]),
    ];
    let save = |pulls: &[MergedPull]| g.write(&g.w.app.identity, |_, w| save_proposals(w, &repo, pulls)).unwrap();
    assert_eq!(save(&pulls), 3);
    let rows = g.w.ui("github:proposals", json!({ "projectId": g.project }))["rows"].clone();
    let made: Vec<Value> = rows.as_array().unwrap().iter().map(|r| json!([r["key"], r["number"]])).collect();
    assert_eq!(made, [json!(["ATL-1", 194]), json!(["ATL-3", 187]), json!(["ATL-1", 187])]);
    let row = g.w.first(Table::GithubProposals, &[("number", json!(194))]).unwrap();
    assert_eq!(
        (row.get("author"), &row["repo"], &row["mergedAt"]),
        (None, &json!("krnl/atlas"), &json!(1_791_626_400_194_i64))
    );
    // Once each, and never for a pull request already linked to the issue.
    assert_eq!(save(&pulls), 0);
    g.link_pull(&g.two);
    assert_eq!(save(&[pull(9.0, &["ATL-2"])]), 0);
    // A repository gone, or a project being deleted, proposes nothing.
    assert_eq!(
        g.write(&g.w.app.identity, |_, w| save_proposals(w, &krnl_core::new_id(Table::GithubRepos), &pulls)).unwrap(),
        0
    );
    // At most 200 from one connection.
    let numbers = 1001..=1201;
    g.w.app
        .store
        .write(|w| {
            for n in numbers.clone() {
                w.insert(
                    Table::Issues,
                    fields(json!({ "workspaceId": g.s.ws, "projectId": g.project, "number": n, "title": format!("Issue {n}"),
                                   "status": "todo", "priority": 0, "labels": [], "createdBy": g.s.owner })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let keys: Vec<String> = numbers.map(|n| format!("ATL-{n}")).collect();
    let wide = MergedPull { keys, ..pull(300.0, &[]) };
    assert_eq!(save(std::slice::from_ref(&wide)), 200);
    g.w.patch(Table::Projects, &g.project, json!({ "deletingAt": now_ms() }));
    assert_eq!(save(&[pull(301.0, &["ATL-1"])]), 0);
}

// TS: hub/convex/github.ts:775-825 (importBatch), which importIssues (G4) calls with a page of GitHub's issues.
#[test]
fn importing_copies_each_github_issue_into_the_project_once() {
    let g = G::new("github-import");
    let repo = g.connect(&g.project, true);
    let created_at = 1_791_626_400_000.0;
    let issues = [
        Imported {
            number: 3.0,
            title: "Crash on start".into(),
            body: String::new(),
            url: "https://github.com/krnl/atlas/issues/3".into(),
            author: Some("priya".into()),
            labels: vec![" Bug ".into(), "bug".into(), "UI".into(), "  ".into()],
            created_at,
        },
        Imported {
            number: 4.0,
            title: String::new(),
            body: "Steps to see it".into(),
            url: "https://github.com/krnl/atlas/issues/4".into(),
            author: None,
            labels: Vec::new(),
            created_at: created_at + 1.0,
        },
    ];
    let me = g.w.app.identity.clone();
    let import = |who: &Identity, id: &str| g.write(who, |ctx, w| import_batch(ctx, w, id, &issues, None));
    assert_eq!(import(&me, &repo).unwrap(), (2, 0));
    let made = |number: i64| {
        let link = g.w.first(Table::GithubLinks, &[("kind", json!("issue")), ("number", json!(number))]).unwrap();
        let issue = g.w.ui("issues:get", json!({ "issueId": link["issueId"] }))["issue"].clone();
        (link, issue)
    };
    let (link, issue) = made(3);
    assert_eq!(
        (&issue["title"], &issue["description"], &issue["labels"], &issue["createdAt"]),
        (
            &json!("Crash on start"),
            &json!("Imported from [krnl/atlas#3](https://github.com/krnl/atlas/issues/3) (opened by priya)."),
            &json!(["bug", "ui"]),
            &json!(1_791_626_400_000_i64)
        )
    );
    let kept: Vec<Option<&Value>> =
        ["repo", "repoId", "title", "url", "author", "state", "at"].iter().map(|k| link.get(*k)).collect();
    assert_eq!(
        kept,
        [
            Some(&json!("krnl/atlas")),
            Some(&json!(501)),
            Some(&json!("Crash on start")),
            Some(&json!("https://github.com/krnl/atlas/issues/3")),
            Some(&json!("priya")),
            Some(&json!("open")),
            Some(&json!(1_791_626_400_000_i64))
        ]
    );
    let (link, issue) = made(4);
    assert_eq!(
        (&issue["title"], &issue["description"]),
        (
            &json!("krnl/atlas#4"),
            &json!("Steps to see it\n\n---\nImported from [krnl/atlas#4](https://github.com/krnl/atlas/issues/4).")
        )
    );
    assert_eq!((link.get("author"), &link["title"]), (None, &json!("")));
    // Each once.
    assert_eq!(import(&me, &repo).unwrap(), (0, 2));
    let (priya, _) = g.priya();
    assert_eq!(message(import(&priya, &repo).unwrap_err()), "Only an owner or admin can connect GitHub");
    let gone = krnl_core::new_id(Table::GithubRepos);
    assert_eq!(message(import(&me, &gone).unwrap_err()), "That repository is not connected");
}
