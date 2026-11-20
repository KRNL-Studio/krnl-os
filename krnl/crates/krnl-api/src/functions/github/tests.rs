//! What a project has connected to GitHub and what connecting found, as the page and an agent read them:
//! hub/convex/github.test.ts, agentBranchNames.test.ts. Rows GitHub's webhook writes today are put in the store
//! directly, with the fields of hub/convex/schema.ts:849-990, as the TypeScript tests do with `t.run`.

use krnl_core::Table;
use serde_json::{json, Value};

use crate::functions::agent_api::tests::{message, Studio, World};
use crate::functions::now_ms;
use crate::functions::world::person;
use crate::Identity;

const AS: &str = "codex@mac";
const INSTALLATION: i64 = 77;
const ENV: [(&str, &str); 6] = [
    ("GITHUB_APP_ID", "123"),
    ("GITHUB_APP_SLUG", "atlas-krnl"),
    ("GITHUB_APP_PRIVATE_KEY", "-----BEGIN PRIVATE KEY-----\\nkey\\n-----END PRIVATE KEY-----"),
    ("GITHUB_WEBHOOK_SECRET", "webhook-secret"),
    ("GITHUB_APP_CLIENT_ID", "client"),
    ("GITHUB_APP_CLIENT_SECRET", "client-secret"),
];

/// Rohit owns KRNL with the project Atlas (ATL) and two issues in it, and a MacBook key.
// TS: hub/convex/github.test.ts:47-98 (world)
struct G {
    w: World,
    s: Studio,
    project: String,
    one: String,
    two: String,
    hash: String,
}

impl G {
    fn new(name: &str) -> G {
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
        G { w, s, project, one, two, hash }
    }

    /// The App installed on krnl, and krnl/atlas connected to `project`, as linking it does.
    // TS: hub/convex/github.test.ts:56-79 (connect)
    fn connect(&self, project: &str, automation: bool) -> String {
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

    fn agent(&self, action: &str, args: Value) -> Value {
        self.w.ok(&self.hash, AS, action, args)
    }

    /// Priya, a member of KRNL who is not an admin.
    fn priya(&self) -> (Identity, String) {
        let code = self.w.ui("rooms:createCode", json!({ "workspaceId": self.s.ws }));
        let priya = person("priya");
        self.w.ui_as(&priya, "users:ensure", json!({})).unwrap();
        self.w.ui_as(&priya, "rooms:enter", json!({ "code": code["display"] })).unwrap();
        let id = self.w.member(&self.s, "Priya");
        (priya, id)
    }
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
        json!({ "workspaceId": g.s.ws, "installationId": 78, "account": "rohit3a", "accountType": "User",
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
            { "installationId": 78, "account": "rohit3a", "accountType": "User", "suspended": true },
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

// TS: hub/convex/github.test.ts:605-637. The webhook's link is put in the store; the activity lines it writes are the
// webhook's (G5), so they are left out here.
#[test]
fn agents_see_where_a_projects_code_is_and_what_is_linked_to_an_issue() {
    let g = G::new("github-agent-reads");
    g.connect(&g.project, true);
    g.link_pull(&g.one);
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
