//! The GitHub functions that ask GitHub, against a route table that answers as GitHub does: hub/convex/github.test.ts
//! (fakeGitHub, :32-44) and agentDecisions.test.ts. A request the table does not name gets GitHub's 404, as there.

use std::sync::Arc;

use krnl_core::Table;
use serde_json::{json, Value};

use crate::access::DECIDE_IN_A_RUN;
use crate::functions::agent_api::shapes::iso;
use crate::functions::agent_api::tests::{message, sha256};
use crate::functions::agent_dispatch::tests::{agent_tool, AgentRoute};
use crate::functions::agent_dispatch::Reply;
use crate::functions::github::tests::{AS, G, INSTALLATION};
use crate::functions::now_ms;
use crate::outbound::{Response, Routes};

/// A 2048-bit RSA key made for github_lib's tests alone.
const KEY: &str = include_str!("../github_lib/test-app-pkcs8.pem");
const API: &str = "https://api.github.com";
const DAY: f64 = 86_400_000.0;
const NOT_SET_UP: &str = "GitHub is not set up here yet";

/// The App's six settings, its key kept on one line as Vercel keeps it. TS: github.test.ts:14-26
fn set_up(g: &G) {
    let key = KEY.trim_end().replace('\n', "\\n");
    g.w.app.outbound.set_env(&[
        ("GITHUB_APP_ID", "123"),
        ("GITHUB_APP_SLUG", "atlas-krnl"),
        ("GITHUB_APP_PRIVATE_KEY", &key),
        ("GITHUB_WEBHOOK_SECRET", "webhook-secret"),
        ("GITHUB_APP_CLIENT_ID", "client"),
        ("GITHUB_APP_CLIENT_SECRET", "client-secret"),
    ]);
}

/// TS: github.test.ts:12 REPO
fn repo() -> Value {
    json!({ "id": 501, "full_name": "krnl/atlas", "default_branch": "main", "private": true })
}

/// Answers GitHub's paths from `routes` ("GET /path" and the start of its query, as fakeGitHub's keys are), with the
/// installation's token, and a 404 for any other. TS: github.test.ts:33-44 (fakeGitHub)
fn github(g: &G, routes: Vec<(&str, Value)>) -> Arc<Routes> {
    let token = format!("POST {API}/app/installations/{INSTALLATION}/access_tokens");
    let mut table = Routes::new().json(&token, json!({ "token": "inst-token" }));
    for (key, body) in routes {
        let (method, path) = key.split_once(' ').unwrap();
        table = table.json(&format!("{method} {API}{path}"), body);
    }
    g.w.app.outbound.route(table.on("", |_| Ok(Response::new(404, r#"{"message":"Not Found"}"#))))
}

/// The GitHub paths asked, without the token requests.
fn asked(routes: &Routes) -> Vec<String> {
    routes.keys().into_iter().filter(|k| !k.ends_with("/access_tokens")).collect()
}

/// A closed pull request as GitHub lists it. TS: github.test.ts:705-714 (closed)
fn closed(number: i64, title: &str, body: Option<&str>, merged: Option<f64>) -> Value {
    let merged_at = merged.map(|at| iso(at).unwrap());
    let updated = iso(merged.unwrap_or(now_ms() - DAY)).unwrap();
    json!({ "number": number, "title": title, "body": body, "html_url": format!("https://github.com/krnl/atlas/pull/{number}"),
            "user": { "login": "priya" }, "head": { "ref": "main-work" }, "merged_at": merged_at, "updated_at": updated })
}

impl G {
    fn link(&self, installation_id: i64, repo_id: i64) -> Result<Value, String> {
        let a = json!({ "projectId": self.project, "installationId": installation_id, "repoId": repo_id });
        self.w.ui_as(&self.w.app.identity, "github:linkRepo", a).map_err(|e| e.to_string())
    }

    fn rows(&self) -> Vec<Value> {
        let rows = self.w.ui("github:proposals", json!({ "projectId": self.project }))["rows"].clone();
        rows.as_array().unwrap().iter().map(|r| json!([r["key"], r["number"], r["status"], r["to"]])).collect()
    }

    /// An agent's call through the dispatcher, as /api/agent makes it: its answer, or what refused it.
    fn tool(&self, token_hash: &str, action: &str, args: Value) -> Result<Value, String> {
        match self.w.dispatch(token_hash, AS, action, args) {
            Reply::Result(v) => Ok(v),
            Reply::Refused { message, .. } => Err(message),
            other => panic!("{action}: {other:?}"),
        }
    }
}

// TS: hub/convex/github.test.ts:530-594
#[test]
fn picking_repositories_and_importing_their_open_issues() {
    let g = G::new("github-pick");
    g.installed();
    set_up(&g);
    github(
        &g,
        vec![
            (
                "GET /installation/repositories",
                json!({ "repositories": [repo(), { "id": 502, "full_name": "krnl/site", "default_branch": "main", "private": true }] }),
            ),
            ("GET /repositories/501", repo()),
            (
                "GET /repos/krnl/atlas/issues?state=open&sort=created&direction=asc&per_page=100&page=1",
                json!([
                    { "number": 3, "title": "Crash on start", "body": "Steps…", "html_url": "https://github.com/krnl/atlas/issues/3",
                      "user": { "login": "priya" }, "labels": [{ "name": "Bug" }, "p1"], "created_at": "2026-01-01T00:00:00Z" },
                    { "number": 4, "title": "A pull request", "html_url": "x", "labels": [], "created_at": "2026-01-02T00:00:00Z",
                      "pull_request": {} },
                ]),
            ),
        ],
    );
    let repos = g.w.ui("github:availableRepos", json!({ "projectId": g.project }));
    let picked: Vec<Value> = repos.as_array().unwrap().iter().map(|r| json!([r["fullName"], r["linked"]])).collect();
    assert_eq!(picked, [json!(["krnl/atlas", false]), json!(["krnl/site", false])]);
    assert_eq!(
        repos[0],
        json!({ "installationId": 77, "account": "krnl", "repoId": 501, "fullName": "krnl/atlas", "private": true, "linked": false })
    );
    let id = g.link(INSTALLATION, 501).unwrap();
    assert_eq!(g.link(INSTALLATION, 501).unwrap(), id);
    assert_eq!(g.w.ui("github:availableRepos", json!({ "projectId": g.project }))[0]["linked"], true);
    assert_eq!(g.link(5, 501).unwrap_err(), "That GitHub account is not connected to this workspace");
    // A repository the installation cannot see: GitHub says 404.
    let unseen = g.link(INSTALLATION, 999).unwrap_err();
    assert!(unseen.contains("404"), "{unseen}");

    let import = || g.w.ui("github:importIssues", json!({ "id": id }));
    assert_eq!(import(), json!({ "created": 1, "skipped": 0, "more": false }));
    assert_eq!(import(), json!({ "created": 0, "skipped": 1, "more": false }));
    let link = g.w.first(Table::GithubLinks, &[("kind", json!("issue")), ("number", json!(3))]).unwrap();
    let imported = g.w.ui("issues:get", json!({ "issueId": link["issueId"] }))["issue"].clone();
    assert_eq!((&imported["title"], &imported["labels"]), (&json!("Crash on start"), &json!(["bug", "p1"])));
    let description = imported["description"].as_str().unwrap();
    assert!(
        description.contains("Imported from [krnl/atlas#3](https://github.com/krnl/atlas/issues/3) (opened by priya).")
    );
    assert_eq!(imported["createdAt"], json!(1_767_225_600_000_i64));
    let links = g.w.ui("github:issueLinks", json!({ "issueId": link["issueId"] }));
    assert_eq!(
        (&links[0]["kind"], &links[0]["number"], links.as_array().unwrap().len()),
        (&json!("issue"), &json!(3), 1)
    );
}

/// A desktop that connected with a personal access token stores the repository's owner as a negated id. A workspace
/// exported from it and served here keeps listing its App installations, and never asks GitHub for an installation
/// token for that row.
#[test]
fn a_repository_a_desktop_connected_with_a_token_does_not_break_the_hosted_list() {
    let g = G::new("github-token-row");
    g.installed();
    set_up(&g);
    g.w.put(
        Table::GithubInstallations,
        json!({ "workspaceId": g.s.ws, "installationId": -47, "account": "solo", "accountType": "User",
                "addedBy": g.s.owner }),
    );
    let token_repo = g.w.put(
        Table::GithubRepos,
        json!({ "workspaceId": g.s.ws, "projectId": g.project, "installationId": -47, "repoId": 601,
                "fullName": "solo/notes", "defaultBranch": "main", "private": true, "automation": false,
                "addedBy": g.s.owner }),
    );
    let routes = github(&g, vec![("GET /installation/repositories", json!({ "repositories": [repo()] }))]);
    let repos = g.w.ui("github:availableRepos", json!({ "projectId": g.project }));
    assert_eq!(repos.as_array().unwrap().len(), 1);
    assert_eq!(repos[0]["installationId"], 77);
    assert_eq!(g.link(-47, 601).unwrap_err(), "That GitHub account is not connected to this workspace");
    let err = g.w.ui_as(&g.w.app.identity, "github:importIssues", json!({ "id": token_repo })).unwrap_err();
    assert!(err.to_string().contains("other kind of GitHub sign-in"), "{err}");
    assert!(routes.keys().iter().all(|k| !k.contains("/app/installations/-")), "{:?}", routes.keys());
}

// TS: hub/convex/github.ts:764-768, :803 and hub/server/engine/runtime.ts:1471.
#[test]
fn an_issue_body_cut_through_an_emoji_rolls_back_only_its_import_page() {
    let g = G::new("github-split-import");
    let id = g.connect(&g.project, true);
    set_up(&g);
    let issue = |number, title, body| {
        json!({
            "number": number, "title": title, "body": body, "labels": [],
            "html_url": format!("https://github.com/krnl/atlas/issues/{number}"),
            "created_at": "2026-01-01T00:00:00Z",
        })
    };
    let fits = "a".repeat(47_998) + "😀";
    let split = "a".repeat(47_999) + "😀";
    let mut first_page = vec![issue(3, "Emoji fits", fits.clone())];
    first_page.resize(100, json!({ "pull_request": {} }));
    github(
        &g,
        vec![
            (
                "GET /repos/krnl/atlas/issues?state=open&sort=created&direction=asc&per_page=100&page=1",
                json!(first_page),
            ),
            (
                "GET /repos/krnl/atlas/issues?state=open&sort=created&direction=asc&per_page=100&page=2",
                json!([issue(4, "Same page", String::new()), issue(5, "Emoji splits", split)]),
            ),
        ],
    );

    let err = g.w.ui_as(&g.w.app.identity, "github:importIssues", json!({ "id": id })).unwrap_err();
    assert_eq!(err.to_result(), json!({ "status": "error", "errorMessage": "Server Error" }));
    let link = |number| g.w.first(Table::GithubLinks, &[("kind", json!("issue")), ("number", json!(number))]);
    let kept = g.w.ui("issues:get", json!({ "issueId": link(3).unwrap()["issueId"] }));
    assert!(kept["issue"]["description"].as_str().unwrap().starts_with(&(fits + "\n\n---\n")));
    assert!(link(4).is_none() && link(5).is_none());
    for title in ["Same page", "Emoji splits"] {
        assert!(g.w.first(Table::Issues, &[("projectId", json!(g.project)), ("title", json!(title))]).is_none());
    }
}

// TS: hub/convex/github.ts:797-805 and hub/server/engine/runtime.ts:1471.
#[test]
fn an_issue_label_cut_through_an_emoji_rolls_back_only_its_import_page() {
    let g = G::new("github-split-import-label");
    let id = g.connect(&g.project, true);
    set_up(&g);
    let issue = |number, title, labels: Vec<String>| {
        json!({
            "number": number, "title": title, "labels": labels,
            "html_url": format!("https://github.com/krnl/atlas/issues/{number}"),
            "created_at": "2026-01-01T00:00:00Z",
        })
    };
    let fits = "a".repeat(28) + "😀";
    let prefix = "b".repeat(29);
    let split = format!("{prefix}😀");
    let kept_labels: Vec<_> = std::iter::once(fits.clone()).chain((1..10).map(|n| format!("label{n}"))).collect();
    let mut extra_labels = kept_labels.clone();
    extra_labels.push(split.clone());
    let mut first_page = vec![issue(3, "Emoji fits", extra_labels)];
    first_page.resize(100, json!({ "pull_request": {} }));
    github(
        &g,
        vec![
            (
                "GET /repos/krnl/atlas/issues?state=open&sort=created&direction=asc&per_page=100&page=1",
                json!(first_page),
            ),
            (
                "GET /repos/krnl/atlas/issues?state=open&sort=created&direction=asc&per_page=100&page=2",
                json!([issue(4, "Same page", vec![]), issue(5, "Emoji splits", vec![prefix, split])]),
            ),
        ],
    );

    let err = g.w.ui_as(&g.w.app.identity, "github:importIssues", json!({ "id": id })).unwrap_err();
    assert_eq!(err.to_result(), json!({ "status": "error", "errorMessage": "Server Error" }));
    let link = |number| g.w.first(Table::GithubLinks, &[("kind", json!("issue")), ("number", json!(number))]);
    let kept = g.w.ui("issues:get", json!({ "issueId": link(3).unwrap()["issueId"] }));
    assert_eq!(kept["issue"]["labels"], json!(kept_labels));
    assert!(link(4).is_none() && link(5).is_none());
    for title in ["Same page", "Emoji splits"] {
        assert!(g.w.first(Table::Issues, &[("projectId", json!(g.project)), ("title", json!(title))]).is_none());
    }
}

// TS: hub/convex/github.test.ts:684-743 and :774-777, the part that asks GitHub. Deciding what it found is in
// github/tests.rs. The stray is put in the store, as the webhook keeps it.
#[test]
fn connecting_the_repository_clears_the_line_and_asks_github_once_for_what_merged_before() {
    let g = G::new("github-backfill");
    g.installed();
    set_up(&g);
    g.stray(187, "ATL-1");
    let three = g.file("Releases", json!({ "description": "Done when:\n- a release lists its issues" }));
    g.file("Already finished", json!({ "status": "done" }));
    let now = now_ms();
    let routes = github(
        &g,
        vec![
            ("GET /repositories/501", repo()),
            (
                "GET /repos/krnl/atlas/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1",
                json!([
                    closed(187, "ATL-1: Webhooks", None, Some(now - DAY)),
                    // Only part of it: no proposal.
                    closed(188, "Part of ATL-2", None, Some(now - DAY)),
                    closed(189, "Tidy", Some("Fixes ATL-3"), Some(now - 2.0 * DAY)),
                    closed(192, "ATL-4: finished already", None, Some(now - DAY)),
                    closed(193, "ATL-2: closed without merging", None, None),
                    closed(150, "ATL-2: long ago", None, Some(now - 40.0 * DAY)),
                ]),
            ),
        ],
    );
    let pulls = || asked(&routes).iter().filter(|k| k.contains("/pulls")).count();
    let id = g.link(INSTALLATION, 501).unwrap();
    assert_eq!(pulls(), 1);
    // Connecting clears the line, and asks GitHub only once.
    assert_eq!(g.strays(), json!([]));
    g.link(INSTALLATION, 501).unwrap();
    assert_eq!(pulls(), 1);
    assert_eq!(g.rows(), [json!(["ATL-1", 187, "todo", "done"]), json!(["ATL-3", 189, "todo", "in_review"])]);
    // Proposals never move anything by themselves.
    assert_eq!((g.status(&g.one), g.status(&three)), (json!("todo"), json!("todo")));
    assert_eq!(g.w.ui("github:issueLinks", json!({ "issueId": g.one })), json!([]));

    // Connected again later: the accepted one is linked now, so only the dismissed one comes back.
    let found = g.w.ui("github:proposals", json!({ "projectId": g.project }))["rows"].clone();
    g.w.ui("github:acceptProposals", json!({ "ids": [found[0]["_id"]] }));
    g.w.ui("github:dismissProposals", json!({ "ids": [found[1]["_id"]] }));
    g.w.ui("github:unlinkRepo", json!({ "id": id }));
    g.link(INSTALLATION, 501).unwrap();
    assert_eq!(pulls(), 2);
    assert_eq!(g.rows(), [json!(["ATL-3", 189, "todo", "in_review"])]);
}

// TS: hub/convex/github.test.ts:820-840
#[test]
fn github_failing_while_reading_what_merged_still_connects_the_repository() {
    let g = G::new("github-backfill-fails");
    g.installed();
    set_up(&g);
    github(&g, vec![("GET /repositories/501", repo())]);
    g.link(INSTALLATION, 501).unwrap();
    assert_eq!(g.w.ui("github:forProject", json!({ "projectId": g.project }))["repos"].as_array().unwrap().len(), 1);
    assert_eq!(g.rows(), Vec::<Value>::new());
}

// TS: hub/convex/github.ts:254-326 and :728-773: with the App not set up here (D1), each says so before anything
// else, and asks GitHub nothing.
#[tokio::test]
async fn with_the_app_not_set_up_here_each_says_so_and_asks_github_nothing() {
    let g = G::new("github-not-set-up");
    let connected = g.connect(&g.project, true);
    let routes = github(&g, vec![("GET /installation/repositories", json!({ "repositories": [repo()] }))]);
    let (priya, _) = g.priya();
    for who in [&g.w.app.identity, &priya] {
        for (path, a) in [
            ("github:availableRepos", json!({ "projectId": g.project })),
            ("github:linkRepo", json!({ "projectId": g.project, "installationId": INSTALLATION, "repoId": 501 })),
            ("github:importIssues", json!({ "id": connected })),
        ] {
            assert_eq!(message(g.w.ui_as(who, path, a).unwrap_err()), NOT_SET_UP, "{path}");
        }
    }
    g.agent("checkin", json!({}));
    for (action, a) in [
        ("github_repos", json!({ "project": "Atlas" })),
        ("github_link", json!({ "project": "Atlas", "repo": "krnl/site" })),
        ("github_import_issues", json!({ "project": "Atlas", "repo": "krnl/atlas" })),
    ] {
        let key = g.w.raw_key("MacBook");
        let (status, reply) = agent_tool(&g.w.app, &key, AS, action, a.clone()).await;
        assert_eq!(
            (status, reply["error"].clone()),
            (400, json!({ "code": "bad_request", "message": NOT_SET_UP })),
            "{action}"
        );
        assert_eq!(AgentRoute::Mcp.call(&g.w.app, &key, AS, action, a).await.unwrap_err(), NOT_SET_UP, "{action}");
    }
    assert_eq!(routes.keys(), Vec::<String>::new());
}

// TS: hub/convex/github.test.ts:854-909
#[tokio::test]
async fn an_agent_connects_a_repository_by_its_name_imports_its_issues_and_settles_what_merged_before() {
    for route in [AgentRoute::Http, AgentRoute::Mcp] {
        github_agent_connects_and_imports(route).await;
    }
}

async fn github_agent_connects_and_imports(route: AgentRoute) {
    let g = G::new("github-agent-connects");
    g.installed();
    set_up(&g);
    let merged = iso(now_ms() - DAY).unwrap();
    github(
        &g,
        vec![
            (
                "GET /installation/repositories",
                json!({ "repositories": [repo(), { "id": 502, "full_name": "krnl/site", "default_branch": "main", "private": false }] }),
            ),
            ("GET /repositories/501", repo()),
            (
                "GET /repos/krnl/atlas/pulls?state=closed",
                json!([{ "number": 187, "title": "ATL-1: Webhooks", "body": null, "html_url": "https://github.com/krnl/atlas/pull/187",
                         "user": { "login": "priya" }, "head": { "ref": "work" }, "merged_at": merged, "updated_at": merged }]),
            ),
            (
                "GET /repos/krnl/atlas/issues?state=open",
                json!([{ "number": 3, "title": "Crash on start", "body": "", "html_url": "https://github.com/krnl/atlas/issues/3",
                         "user": { "login": "priya" }, "labels": [], "created_at": merged }]),
            ),
        ],
    );
    let key = g.w.raw_key("MacBook");
    let id = g.w.first(Table::ApiKeys, &[("label", json!("MacBook"))]).unwrap()["_id"].clone();
    g.w.patch(Table::ApiKeys, id.as_str().unwrap(), json!({ "permissions": { "delete": "allow" } }));
    route.call(&g.w.app, &key, AS, "checkin", json!({})).await.unwrap();
    let call = |action: &'static str, args| route.call(&g.w.app, &key, AS, action, args);

    assert_eq!(
        call("github_repos", json!({ "project": "Atlas" })).await.unwrap(),
        json!([
            { "repo": "krnl/atlas", "account": "krnl", "private": true, "connected": false },
            { "repo": "krnl/site", "account": "krnl", "private": false, "connected": false },
        ])
    );
    let nowhere = call("github_link", json!({ "project": "Atlas", "repo": "krnl/nowhere" })).await.unwrap_err();
    assert!(nowhere.contains("cannot reach krnl/nowhere"), "{nowhere}");
    assert_eq!(
        call("github_link", json!({ "project": "Atlas", "repo": "KRNL/Atlas" })).await.unwrap(),
        json!({ "repo": "krnl/atlas", "connected": true })
    );
    let status = call("github_status", json!({ "project": "ATL" })).await.unwrap();
    assert_eq!(
        (&status["canManage"], &status["repos"][0]["repo"], &status["repos"][0]["automation"]),
        (&json!(true), &json!("krnl/atlas"), &json!(true))
    );
    assert_eq!(status["accounts"], json!([{ "account": "krnl", "type": "Organization", "suspended": false }]));

    // What merged before connecting comes back as a proposal, and accepting it moves the issue as the merge would have.
    let proposals = call("github_proposals", json!({ "project": "Atlas" })).await.unwrap()["proposals"].clone();
    let first = &proposals[0];
    assert_eq!(
        (&first["pull"], &first["issue"], &first["accepting"]),
        (&json!("krnl/atlas#187"), &json!("ATL-1"), &json!("done"))
    );
    let both = call(
        "github_proposals_decide",
        json!({ "project": "Atlas", "accept": [first["id"]], "dismiss": [first["id"]] }),
    )
    .await;
    assert!(both.unwrap_err().contains("accepted and dismissed at once"));
    assert_eq!(
        call("github_proposals_decide", json!({ "project": "Atlas", "accept": [first["id"]] })).await.unwrap(),
        json!({ "accepted": 1, "dismissed": 0 })
    );
    assert_eq!(g.status(&g.one), "done");

    assert_eq!(
        call("github_import_issues", json!({ "project": "Atlas", "repo": "krnl/atlas" })).await.unwrap(),
        json!({ "created": 1, "skipped": 0, "more": false })
    );
    let site = call("github_import_issues", json!({ "project": "Atlas", "repo": "krnl/site" })).await.unwrap_err();
    assert!(site.contains("krnl/site is not connected to this project. Connected: krnl/atlas"), "{site}");

    assert_eq!(
        call("github_automation", json!({ "project": "Atlas", "repo": "krnl/atlas", "automation": false }))
            .await
            .unwrap(),
        json!({ "repo": "krnl/atlas", "automation": false })
    );
    assert_eq!(
        call("github_no_repository", json!({ "project": "Atlas", "no_repository": true })).await.unwrap(),
        json!({ "project": "Atlas", "noRepository": true })
    );
    let page = g.w.ui("github:forProject", json!({ "projectId": g.project }));
    assert_eq!(
        (&page["noRepository"], &page["repos"][0]["fullName"], &page["repos"][0]["automation"]),
        (&json!(true), &json!("krnl/atlas"), &json!(false))
    );
    assert_eq!(
        call("github_unlink", json!({ "project": "Atlas", "repo": "krnl/atlas" })).await.unwrap(),
        json!({ "ok": true, "repo": "krnl/atlas", "connected": false })
    );
    assert_eq!(g.w.ui("github:forProject", json!({ "projectId": g.project }))["repos"], json!([]));
}

// TS: hub/convex/github.ts:858-884 (agentCall), and agentDecisions.test.ts:328-330: the tools that ask GitHub refuse
// what they cannot do before they ask it.
#[test]
fn the_tools_that_ask_github_refuse_before_they_ask_it() {
    let g = G::new("github-agent-refusals");
    g.connect(&g.project, true);
    set_up(&g);
    let routes = github(&g, vec![]);
    g.agent("checkin", json!({}));
    let refused = |action: &str, a: Value| g.tool(&g.hash, action, a).unwrap_err();
    for action in ["github_repos", "github_link", "github_import_issues"] {
        for a in [json!({}), json!({ "project": "  " }), json!({ "project": 3 })] {
            assert_eq!(refused(action, a), "Name the project: its name, key or id", "{action}");
        }
    }
    for action in ["github_link", "github_import_issues"] {
        for a in [
            json!({ "project": "Atlas" }),
            json!({ "project": "Atlas", "repo": "krnl" }),
            json!({ "project": "Atlas", "repo": "krnl/at las" }),
        ] {
            assert_eq!(refused(action, a), "repo is a repository's full name, like acme/website", "{action}");
        }
    }
    assert!(refused("github_repos", json!({ "project": "Absent" })).starts_with("No project \"Absent\""));
    // A member's agent decides as its device's owner, who cannot connect GitHub.
    let (_, priya_id) = g.priya();
    let (pad, priyas) = g.w.key(&g.s, "ThinkPad");
    g.w.patch(Table::ApiKeys, &pad, json!({ "createdBy": priya_id }));
    let theirs = |action: &str, a: Value| match g.w.dispatch(&priyas, "claude@pad", action, a) {
        Reply::Refused { message, .. } => message,
        other => panic!("{action}: {other:?}"),
    };
    g.w.ok(&priyas, "claude@pad", "checkin", json!({}));
    assert_eq!(theirs("github_repos", json!({ "project": "Atlas" })), "Only an owner or admin can connect GitHub");
    // A run on the device decides nothing.
    let run = sha256("github-agent-run");
    g.w.put(
        Table::Runs,
        json!({ "workspaceId": g.s.ws, "agentId": g.w.member(&g.s, AS), "deviceKeyId": g.w.id_of(Table::ApiKeys, &[("tokenHash", json!(g.hash))]),
                "requestedBy": g.s.owner, "starterId": g.s.owner, "tokenHash": run, "status": "running", "heartbeatAt": now_ms() }),
    );
    for (action, a) in [
        ("github_link", json!({ "project": "Atlas", "repo": "krnl/other" })),
        ("github_import_issues", json!({ "project": "Atlas", "repo": "krnl/atlas" })),
    ] {
        assert_eq!(g.tool(&run, action, a).unwrap_err(), DECIDE_IN_A_RUN, "{action}");
    }
    let unknown =
        g.tool(&g.hash, "github_import_issues", json!({ "project": "Atlas", "repo": "krnl/site" })).unwrap_err();
    assert_eq!(unknown, "krnl/site is not connected to this project. Connected: krnl/atlas.");
    assert_eq!(routes.keys(), Vec::<String>::new());
}
