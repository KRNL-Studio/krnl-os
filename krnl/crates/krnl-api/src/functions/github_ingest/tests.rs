//! What a delivery does, sent through the webhook as the TypeScript tests send it: hub/convex/github.test.ts:178-269,
//! :288-483 and :639-682 (the webhook's part), and projectKeys.test.ts:137-180, which hands `ingest` a digest itself.

use krnl_core::Table;
use krnl_store::Order;
use serde_json::{json, Value};

use super::ingest;
use crate::functions::branch_name::branch_name;
use crate::functions::github::tests::{pr, Pr, ENV, G, INSTALLATION, MERGED, PR};
use crate::functions::github_lib::{Digest, Pull, RepoRef};
use crate::functions::now_ms;

/// github.test.ts's world, with the App's settings in place (its `beforeEach`).
fn world(name: &str) -> G {
    let g = G::new(name);
    g.w.app.outbound.set_env(&ENV);
    g
}

fn rows(g: &G, table: Table) -> Vec<Value> {
    g.w.app
        .store
        .read(|r| Ok(crate::access::take(r.scan(table, &[], Order::Asc, None)?, 200, |_| true)))
        .unwrap()
        .into_iter()
        .map(Value::Object)
        .collect()
}

fn changelog(g: &G) -> Vec<Value> {
    let a = json!({ "projectId": g.project, "paginationOpts": { "numItems": 10, "cursor": null } });
    g.w.ui("github:changelog", a)["page"].as_array().unwrap().clone()
}

/// The keys of the issues a changelog entry lists.
fn keys(entry: &Value) -> Vec<String> {
    entry["issues"].as_array().unwrap().iter().map(|i| i["key"].as_str().unwrap().to_owned()).collect()
}

/// A release delivery's payload. TS: github.test.ts:423-436 (release)
fn release(id: i64, tag: &str, at: &str, action: &str) -> Value {
    json!({
        "action": action,
        "release": {
            "id": id, "tag_name": tag, "name": "", "body": format!("Notes for {tag}"),
            "html_url": format!("https://github.com/krnl/atlas/releases/{tag}"), "author": { "login": "rohit" },
            "prerelease": false, "draft": false, "published_at": at,
        },
    })
}

// TS: hub/convex/github.test.ts:178-224
#[test]
fn a_merged_pull_request_finishes_only_the_issues_it_says_it_finishes_and_the_rest_stay_linked() {
    let g = world("ingest-finishes");
    g.connect(&g.project, true);
    let three = g.file("Exports", json!({}));
    let four = g.file("Imports", json!({}));
    let five = g.file("Search", json!({}));

    // A title key closes; a bare body mention only links.
    let titled = Pr { number: 20, branch: "feature-a", title: "ATL-1: webhooks", body: "ATL-2 is related.", ..PR };
    g.send("pull_request", pr(titled));
    assert_eq!((g.status(&g.one), g.status(&g.two)), (json!("in_progress"), json!("todo")));
    g.send("pull_request", pr(Pr { merged_at: Some("2026-10-03T00:00:00Z"), ..merged(titled) }));
    assert_eq!((g.status(&g.one), g.status(&g.two)), (json!("done"), json!("todo")));
    let links = g.links(&g.two);
    assert_eq!(links.len(), 1);
    assert_eq!((&links[0]["number"], &links[0]["state"]), (&json!(20), &json!("merged")));
    assert_eq!(
        g.lines(&g.two),
        ["linked pull request krnl/atlas#20 (merging it will not close this issue): ATL-1: webhooks"]
    );

    // "Part of" in the title only links, though the branch names the issue.
    let part = Pr { number: 21, branch: "atl-3-exports", title: "Part of ATL-3: the first half", ..PR };
    g.send("pull_request", pr(part));
    g.send("pull_request", pr(Pr { merged_at: Some("2026-10-03T00:00:00Z"), ..merged(part) }));
    assert_eq!(g.status(&three), "todo");
    assert_eq!(
        g.lines(&three),
        ["linked pull request krnl/atlas#21 (merging it will not close this issue): Part of ATL-3: the first half"]
    );

    // "Fixes" in the body closes. A branch key closes.
    let at = Some("2026-10-03T00:00:00Z");
    let fixes = Pr { number: 22, branch: "tidy", title: "Tidy up", body: "Fixes ATL-4.", merged_at: at, ..MERGED };
    g.send("pull_request", pr(fixes));
    assert_eq!(g.status(&four), "done");
    g.send("pull_request", pr(Pr { number: 23, branch: "atl-5-search", title: "Search", merged_at: at, ..MERGED }));
    assert_eq!(g.status(&five), "done");
    assert_eq!(
        g.lines(&five),
        [
            "moved it from Todo to Done: pull request krnl/atlas#23 was merged",
            "linked pull request krnl/atlas#23: Search"
        ]
    );

    // A release lists what was finished, not what was only part of the work or mentioned.
    let v2 = json!({
        "action": "published",
        "release": { "id": 7, "tag_name": "v2", "name": "v2", "body": "",
                     "html_url": "https://github.com/krnl/atlas/releases/v2", "author": { "login": "rohit" },
                     "prerelease": false, "draft": false, "published_at": "2026-10-04T00:00:00Z" },
    });
    g.send("release", v2);
    let entries: Vec<Vec<String>> = changelog(&g)
        .iter()
        .map(|e| {
            let mut k = keys(e);
            k.sort();
            k
        })
        .collect();
    assert_eq!(entries, [["ATL-1", "ATL-4", "ATL-5"]]);
}

/// `pr({ action: 'closed', merged: true, state: 'closed', ...o })`
fn merged(o: Pr<'_>) -> Pr<'_> {
    Pr { action: "closed", merged: true, state: "closed", ..o }
}

// TS: hub/convex/github.test.ts:226-252
#[test]
fn a_merge_sends_an_issue_with_a_done_when_list_to_in_review_and_by_hand_done_stays_done() {
    let g = world("ingest-done-when");
    g.connect(&g.project, true);
    let listed = g.w.issue(
        &g.s,
        json!({ "projectId": g.project, "title": "Drop old tables",
                "description": "Why.\n\n**Done when:**\n- the tables are gone" }),
    );
    let (id, key) = (listed["id"].as_str().unwrap(), listed["key"].as_str().unwrap());

    // With the list: In review, naming the pull request and the list. Its creator hears.
    let title = format!("{key}: drop them");
    g.send("pull_request", pr(Pr { number: 30, branch: "x", title: &title, ..MERGED }));
    assert_eq!(g.status(id), "in_review");
    assert_eq!(
        g.lines(id)[0],
        "moved it from Todo to In review: pull request krnl/atlas#30 was merged; confirm its Done when list, then mark it Done"
    );
    let previews: Vec<Value> = rows(&g, Table::Notifications).iter().map(|n| n["preview"].clone()).collect();
    assert!(
        previews.contains(&json!(
            "In review on GitHub: pull request krnl/atlas#30 was merged; confirm its Done when list, then mark it Done"
        )),
        "{previews:?}"
    );

    // A second merge naming it, while it is in review, says so again and leaves it there.
    let title = format!("{key}: the rest");
    g.send("pull_request", pr(Pr { number: 31, branch: "y", title: &title, ..MERGED }));
    assert_eq!(g.status(id), "in_review");
    assert_eq!(g.lines(id)[0], "pull request krnl/atlas#31 was merged; confirm its Done when list, then mark it Done");

    // Without the list: Done, as before.
    g.send("pull_request", pr(MERGED));
    assert_eq!(g.status(&g.one), "done");

    // Done by hand is unchanged.
    g.w.ui("issues:update", json!({ "issueId": id, "status": "done" }));
    assert_eq!(g.status(id), "done");
}

// TS: hub/convex/github.test.ts:254-269
#[test]
fn a_pull_request_on_the_suggested_branch_links_its_issue_though_the_title_and_body_forget_the_key() {
    let g = world("ingest-branch");
    g.connect(&g.project, true);
    // A title with things in it that look like other issue keys, which the branch must not carry over.
    let title = "Support 3D models in the v2-3 importer, top 10 first";
    let made = g.w.issue(&g.s, json!({ "projectId": g.project, "title": title }));
    let (id, key) = (made["id"].as_str().unwrap(), made["key"].as_str().unwrap());
    let branch = branch_name(key, title);
    assert_eq!(branch, "atl-3-support-models-v2-importer");
    g.send(
        "pull_request",
        pr(Pr { number: 12, branch: &branch, title: "Add importer support", body: "No key here.", ..PR }),
    );
    assert_eq!(g.status(id), "in_progress");
    assert_eq!((g.status(&g.one), g.status(&g.two)), (json!("todo"), json!("todo")));
    let links = g.links(id);
    assert_eq!(links.len(), 1);
    assert_eq!(
        (&links[0]["kind"], &links[0]["number"], &links[0]["branch"]),
        (&json!("pull"), &json!(12), &json!(branch))
    );
    assert!(g.links(&g.one).is_empty() && g.links(&g.two).is_empty());
}

// TS: hub/convex/github.test.ts:288-332
#[test]
fn a_pull_request_naming_an_issue_links_it_moves_it_forward_and_never_back() {
    let g = world("ingest-forward");
    g.connect(&g.project, true);
    assert_eq!(g.send("ping", json!({})), 200);

    // Opened, naming ATL-1 in its branch: linked, and moved to In progress, by GitHub.
    assert_eq!(g.send("pull_request", pr(PR)), 200);
    assert_eq!((g.status(&g.one), g.status(&g.two)), (json!("in_progress"), json!("todo")));
    let links = g.links(&g.one);
    assert_eq!(links.len(), 1);
    let l = &links[0];
    assert_eq!(
        [&l["kind"], &l["number"], &l["state"], &l["branch"], &l["author"]],
        [&json!("pull"), &json!(9), &json!("open"), &json!("atl-1-webhooks"), &json!("priya")]
    );
    let a = json!({ "issueId": g.one, "paginationOpts": { "numItems": 50, "cursor": null } });
    let moves: Vec<Value> = g.w.ui("issues:activity", a)["page"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| json!([a["entry"]["body"], a.get("author"), a["entry"]["github"]["login"]]))
        .collect();
    assert_eq!(
        moves,
        [
            json!(["moved it from Todo to In progress: pull request krnl/atlas#9 was opened", null, "priya"]),
            json!(["linked pull request krnl/atlas#9: Add webhooks", null, "priya"]),
        ]
    );

    // The same delivery again changes nothing.
    g.send_as("pull_request", pr(PR), Some("again"), None);
    g.send_as("pull_request", pr(PR), Some("again"), None);
    assert_eq!(g.links(&g.one).len(), 1);

    // Someone moves it back to Todo by hand. A new commit on the pull request leaves it there.
    g.w.ui("issues:update", json!({ "issueId": g.one, "status": "todo" }));
    g.send("pull_request", pr(Pr { action: "synchronize", sha: "bbb", ..PR }));
    assert_eq!(g.status(&g.one), "todo");

    // Merged: Done. The creator hears about it.
    g.send("pull_request", pr(Pr { sha: "bbb", ..MERGED }));
    assert_eq!(g.status(&g.one), "done");
    assert_eq!(g.links(&g.one)[0]["state"], "merged");

    // Reopened by a person after the merge: a later event does not close it again.
    g.w.ui("issues:update", json!({ "issueId": g.one, "status": "in_review" }));
    g.send("pull_request", pr(Pr { action: "edited", sha: "bbb", ..MERGED }));
    assert_eq!(g.status(&g.one), "in_review");

    // A closed, unmerged pull request moves nothing.
    let changelog = Pr { number: 10, branch: "x", title: "ATL-2: try a changelog", ..PR };
    g.send("pull_request", pr(changelog));
    assert_eq!(g.status(&g.two), "in_progress");
    g.w.ui("issues:update", json!({ "issueId": g.two, "status": "todo" }));
    g.send("pull_request", pr(Pr { action: "closed", state: "closed", ..changelog }));
    assert_eq!(g.status(&g.two), "todo");
    assert_eq!(rows(&g, Table::GithubDeliveries).len(), 7); // the ping is not kept
}

// TS: hub/convex/github.test.ts:334-357
#[test]
fn keys_link_only_in_projects_the_repository_is_connected_to_and_drafts_wait() {
    let g = world("ingest-connected-only");
    // Not connected yet: nothing happens.
    g.send("pull_request", pr(PR));
    assert!(g.links(&g.one).is_empty());

    g.connect(&g.project, true);
    // Another project with its own issue 1, not connected to this repository.
    let other = g.w.project(&g.s, "Vale");
    g.w.ui("projects:update", json!({ "projectId": other, "key": "VAL" }));
    let val1 = g.w.issue(&g.s, json!({ "projectId": other, "title": "Elsewhere" }));
    let both = Pr { number: 11, title: "VAL-1 and ATL-1", draft: true, branch: "feature", ..PR };
    g.send("pull_request", pr(both));
    assert!(g.links(val1["id"].as_str().unwrap()).is_empty());
    assert_eq!(g.links(&g.one)[0]["state"], "draft");
    assert_eq!(g.status(&g.one), "todo");
    g.send("pull_request", pr(Pr { action: "ready_for_review", draft: false, ..both }));
    assert_eq!(g.status(&g.one), "in_progress");
}

// TS: hub/convex/github.test.ts:359-367
#[test]
fn with_automation_off_pull_requests_link_but_move_nothing() {
    let g = world("ingest-automation-off");
    let repo = g.connect(&g.project, true);
    g.w.ui("github:setAutomation", json!({ "id": repo, "automation": false }));
    g.send("pull_request", pr(PR));
    g.send("pull_request", pr(MERGED));
    assert_eq!(g.status(&g.one), "todo");
    assert_eq!(g.links(&g.one).len(), 1);
}

// TS: hub/convex/github.test.ts:369-415
#[test]
fn commits_link_once_and_checks_report_on_pull_requests() {
    let g = world("ingest-commits-checks");
    g.connect(&g.project, true);
    let commits = json!([
        { "id": "c1", "message": "ATL-2: draft the changelog\n\nlonger text",
          "url": "https://github.com/krnl/atlas/commit/c1", "author": { "username": "priya" },
          "timestamp": "2026-10-10T09:00:00Z" },
        { "id": "c2", "message": "tidy", "url": "https://github.com/krnl/atlas/commit/c2",
          "author": { "name": "Rohit" }, "timestamp": "2026-10-10T09:01:00Z" },
    ]);
    g.send("push", json!({ "ref": "refs/heads/main", "commits": commits }));
    g.send("push", json!({ "ref": "refs/heads/release", "commits": commits })); // the same commits on another branch
    let links = g.links(&g.two);
    assert_eq!(links.len(), 1);
    let l = &links[0];
    assert_eq!(
        [&l["kind"], &l["sha"], &l["title"], &l["author"]],
        [&json!("commit"), &json!("c1"), &json!("ATL-2: draft the changelog"), &json!("priya")]
    );
    // Every commit on a branch named for an issue links to it.
    g.send("push", json!({ "ref": "refs/heads/atl-1-webhooks", "commits": [commits[1]] }));
    let shas: Vec<Value> = g.links(&g.one).iter().map(|l| l["sha"].clone()).collect();
    assert_eq!(shas, [json!("c2")]);

    g.send("pull_request", pr(PR));
    let suite = |status: &str, conclusion: Value, sha: &str| {
        let action = if status == "completed" { "completed" } else { "requested" };
        json!({ "action": action, "check_suite": { "head_sha": sha, "status": status, "conclusion": conclusion,
                                                    "pull_requests": [{ "number": 9 }] } })
    };
    let checks = || {
        let links = g.links(&g.one);
        links.iter().find(|l| l["kind"] == "pull").unwrap().get("checks").cloned()
    };
    g.send("check_suite", suite("queued", Value::Null, "aaa"));
    assert_eq!(checks(), Some(json!("pending")));
    g.send("check_suite", suite("completed", json!("success"), "aaa"));
    assert_eq!(checks(), Some(json!("success")));
    g.send("check_suite", suite("completed", json!("failure"), "aaa"));
    g.send("check_suite", suite("completed", json!("success"), "aaa"));
    assert_eq!(checks(), Some(json!("failure"))); // one failing suite fails the commit
    g.send("check_suite", suite("completed", json!("success"), "old")); // for another commit
    assert_eq!(checks(), Some(json!("failure")));
    g.send("pull_request", pr(Pr { action: "synchronize", sha: "ccc", ..PR }));
    assert_eq!(checks(), None);
}

// TS: hub/convex/github.ts:1137 and hub/server/engine/runtime.ts:1471. The write fails if slice splits a pair.
#[test]
fn a_commit_title_split_inside_an_emoji_rolls_back_the_delivery() {
    let g = world("ingest-split-commit-title");
    g.connect(&g.project, true);
    let push = |filler| {
        json!({ "ref": "refs/heads/atl-1-webhooks", "commits": [
            { "id": "first", "message": "A normal title", "url": "u" },
            { "id": "second", "message": format!("{}🙂 suffix", "a".repeat(filler)), "url": "u" },
        ] })
    };

    assert_eq!(g.send_as("push", push(299), Some("retry"), None), 500);
    assert!(rows(&g, Table::GithubLinks).is_empty());
    assert!(rows(&g, Table::GithubDeliveries).is_empty());

    assert_eq!(g.send_as("push", push(298), Some("retry"), None), 200);
    let links = rows(&g, Table::GithubLinks);
    assert_eq!(links.len(), 2);
    let second = links.iter().find(|l| l["sha"] == "second").unwrap();
    assert_eq!(second["title"], format!("{}🙂", "a".repeat(298)));
    assert_eq!(rows(&g, Table::GithubDeliveries).len(), 1);
}

// TS: hub/convex/lib/github.ts:257,269-270,303-308,346-349 and hub/server/engine/runtime.ts:1471,1494.
#[test]
fn split_webhook_fields_roll_back_delivery_and_repository_writes() {
    for (event, pointer, limit) in [
        ("pull_request", "/pull_request/title", 300),
        ("pull_request", "/pull_request/head/ref", 250),
        ("pull_request", "/pull_request/html_url", 500),
        ("pull_request", "/repository/full_name", 200),
        ("pull_request", "/repository/default_branch", 200),
        ("release", "/release/name", 300),
        ("release", "/release/body", 50_000),
    ] {
        let g = world("ingest-split-field");
        g.connect(&g.project, true);
        let repos = rows(&g, Table::GithubRepos);
        let mut payload = if event == "release" {
            release(7, "v2", "2026-10-04T00:00:00Z", "published")
        } else {
            pr(Pr { title: "ATL-1: Fix it", ..PR })
        };
        payload["repository"] = json!({ "id": 501, "full_name": "krnl/renamed", "default_branch": "trunk" });
        let prefix = "ATL-1 ".to_owned() + &"a".repeat(limit - 7);
        *payload.pointer_mut(pointer).unwrap() = json!(format!("{prefix}🙂 suffix"));
        assert_eq!(g.send_as(event, payload.clone(), Some("retry"), None), 500, "{pointer}");
        assert!(rows(&g, Table::GithubDeliveries).is_empty(), "{pointer}");
        assert_eq!(rows(&g, Table::GithubRepos), repos, "{pointer}");
        assert!(rows(&g, Table::GithubLinks).is_empty(), "{pointer}");
        assert!(rows(&g, Table::ChangelogEntries).is_empty(), "{pointer}");

        *payload.pointer_mut(pointer).unwrap() = json!(format!("{}🙂 suffix", &prefix[..prefix.len() - 1]));
        assert_eq!(g.send_as(event, payload, Some("retry"), None), 200, "{pointer}");
        assert_eq!(rows(&g, Table::GithubDeliveries).len(), 1, "{pointer}");
    }
}

// TS: hub/convex/github.test.ts:417-471
#[test]
fn a_release_becomes_a_changelog_entry_with_the_issues_merged_since_the_last_one() {
    let g = world("ingest-release");
    g.connect(&g.project, true);
    g.send("pull_request", pr(Pr { merged_at: Some("2026-10-01T00:00:00Z"), ..MERGED }));
    g.send(
        "push",
        json!({ "ref": "refs/heads/main",
                "commits": [{ "id": "c9", "message": "ATL-2 wip", "url": "u", "timestamp": "2026-10-01T00:00:00Z" }] }),
    );
    g.send("release", release(1, "v1.0", "2026-10-02T00:00:00Z", "published"));
    let at = Some("2026-10-05T00:00:00Z");
    g.send("pull_request", pr(Pr { number: 12, title: "ATL-2 changelog", branch: "b", merged_at: at, ..MERGED }));
    g.send("release", release(2, "v1.1", "2026-10-06T00:00:00Z", "published"));
    let again = release(2, "v1.1", "2026-10-06T00:00:00Z", "published");
    g.send_as("release", again, Some("redelivered-under-a-new-id"), None);

    let page = || -> Vec<Value> { changelog(&g).iter().map(|e| json!([e["tag"], e["name"], keys(e)])).collect() };
    assert_eq!(page(), [json!(["v1.1", "v1.1", ["ATL-2"]]), json!(["v1.0", "v1.0", ["ATL-1"]])]);
    assert_eq!((g.status(&g.one), g.status(&g.two)), (json!("done"), json!("done")));

    let mut edited = release(2, "v1.1", "2026-10-06T00:00:00Z", "edited");
    let mut renamed = release(2, "v1.1", "", "published")["release"].clone();
    renamed["name"] = json!("Changelog");
    renamed["body"] = json!("New notes");
    edited["release"] = renamed;
    g.send("release", edited.clone());
    let first = &changelog(&g)[0];
    assert_eq!((&first["name"], &first["notes"]), (&json!("Changelog"), &json!("New notes")));
    g.send("release", release(1, "v1.0", "2026-10-02T00:00:00Z", "deleted"));
    let tags: Vec<Value> = changelog(&g).iter().map(|e| e["tag"].clone()).collect();
    assert_eq!(tags, [json!("v1.1")]);

    let mut revised = edited.clone();
    revised["release"]["body"] = json!("Corrected notes");
    g.send("release", revised);
    g.send_as("release", edited.clone(), Some("late-edit-another-id"), None);
    assert_eq!(changelog(&g)[0]["notes"], "Corrected notes");
    edited["changes"] = json!({"body":{"from":"Corrected notes"}});
    g.send_as("release", edited, Some("intentional-edit-back"), None);
    assert_eq!(changelog(&g)[0]["notes"], "New notes");
    g.send_as("release", release(1, "v1.0", "2026-10-02T00:00:00Z", "published"), Some("late-publish"), None);
    assert_eq!(changelog(&g).iter().map(|e| e["tag"].clone()).collect::<Vec<_>>(), [json!("v1.1")]);
}

// TS: hub/convex/github.ts:1163-1169,1199-1213 and hub/server/engine/runtime.ts:97-106.
#[test]
fn release_notes_lose_nuls_on_insert_and_after_truncation_on_edit() {
    let g = world("ingest-release-nuls");
    g.connect(&g.project, true);
    let at = "2026-10-06T00:00:00Z";
    let mut published = release(2, "v1\0.1", at, "published");
    published["release"]["body"] = json!("first\0 notes");
    assert_eq!(g.send("release", published), 200);
    let entry = &rows(&g, Table::ChangelogEntries)[0];
    assert_eq!((&entry["tag"], &entry["notes"]), (&json!("v1.1"), &json!("first notes")));

    let mut edited = release(2, "v1.1", at, "edited");
    let filler = "a".repeat(49_996);
    edited["release"]["body"] = json!(format!("new\0{filler}cut"));
    assert_eq!(g.send("release", edited), 200);
    assert_eq!(rows(&g, Table::ChangelogEntries)[0]["notes"], format!("new{filler}"));
}

// TS: hub/convex/github.ts:1054-1106 and hub/server/engine/runtime.ts:97-106.
#[test]
fn pull_request_writes_drop_nuls_after_issue_keys_are_matched() {
    let g = world("ingest-pull-nuls");
    g.connect(&g.project, true);
    let pull = pr(Pr { title: "AT\0L-1 Add webhooks", branch: "work", ..PR });
    assert_eq!(g.send("pull_request", pull), 200);
    assert!(rows(&g, Table::GithubLinks).is_empty());

    let mut pull = pr(Pr { title: "Add\0 webhooks", branch: "work\0ing", body: "Fixes ATL-1", ..PR });
    pull["pull_request"]["user"]["login"] = json!("pri\0ya");
    pull["pull_request"]["html_url"] = json!("https://github.com/krnl/atlas/pu\0ll/9");
    pull["repository"] = json!({ "id": 501, "full_name": "krnl/new\0name" });
    assert_eq!(g.send("pull_request", pull), 200);
    assert_eq!(rows(&g, Table::GithubRepos)[0]["fullName"], "krnl/newname");
    let link = &rows(&g, Table::GithubLinks)[0];
    assert_eq!(
        (&link["title"], &link["branch"], &link["author"]),
        (&json!("Add webhooks"), &json!("working"), &json!("priya"))
    );
    let activity: Vec<Value> =
        rows(&g, Table::IssueActivity).into_iter().filter(|a| a.get("github").is_some()).collect();
    assert_eq!(activity.len(), 2);
    for a in activity {
        assert_eq!(a["github"], json!({ "login": "priya", "url": "https://github.com/krnl/atlas/pull/9" }));
        assert!(a["body"].as_str().unwrap().contains("krnl/newname#9"));
        assert!(!a["body"].as_str().unwrap().contains('\0'));
    }
}

// TS: hub/convex/github.test.ts:473-482
#[test]
fn uninstalling_or_taking_a_repository_away_disconnects_it() {
    let g = world("ingest-uninstall");
    g.connect(&g.project, true);
    let for_project = || g.w.ui("github:forProject", json!({ "projectId": g.project }));
    g.send("installation", json!({ "action": "suspend" }));
    assert_eq!(for_project()["installations"][0]["suspended"], true);
    g.send("installation_repositories", json!({ "action": "removed", "repositories_removed": [{ "id": 501 }] }));
    assert_eq!(for_project()["repos"], json!([]));
    g.send("installation", json!({ "action": "deleted" }));
    assert!(rows(&g, Table::GithubInstallations).is_empty());
}

// TS: hub/convex/github.test.ts:639-682, the deliveries that make and keep up the line; what the page shows of it,
// and dismissing it, are in github/tests.rs.
#[test]
fn a_pull_request_in_an_installed_repository_no_project_is_connected_to_shows_on_the_project_it_names() {
    let g = world("ingest-strays");
    g.installed();
    // A key no project has, or an issue that doesn't exist, shows nothing.
    g.send("pull_request", pr(Pr { number: 186, title: "UTF-8 names", branch: "utf-8", ..PR }));
    g.send("pull_request", pr(Pr { number: 186, title: "ATL-99: nothing", branch: "x", ..PR }));
    assert_eq!(g.strays(), json!([]));

    g.send("pull_request", pr(Pr { number: 187, title: "ATL-1: Webhooks", ..MERGED }));
    let strays = g.strays();
    let s = &strays[0];
    assert_eq!(strays.as_array().unwrap().len(), 1);
    assert_eq!(
        [&s["installationId"], &s["repoId"], &s["repo"], &s["number"], &s["key"], &s["url"]],
        [
            &json!(INSTALLATION),
            &json!(501),
            &json!("krnl/atlas"),
            &json!(187),
            &json!("ATL-1"),
            &json!("https://github.com/krnl/atlas/pull/187")
        ]
    );
    // Nothing moved or linked: the repository is not connected.
    assert_eq!(g.status(&g.one), "todo");
    assert!(g.links(&g.one).is_empty());
    // A later one replaces it: one line per repository.
    g.send("pull_request", pr(Pr { number: 190, title: "Tidy", body: "Fixes ATL-2", branch: "tidy", ..PR }));
    let strays = g.strays();
    assert_eq!(strays.as_array().unwrap().len(), 1);
    assert_eq!((&strays[0]["number"], &strays[0]["key"]), (&json!(190), &json!("ATL-2")));

    // Dismissed, it stays hidden, though later pull requests keep it current.
    g.w.ui("github:dismissStray", json!({ "id": strays[0]["_id"] }));
    g.send("pull_request", pr(Pr { number: 191, title: "ATL-1 again", ..PR }));
    assert_eq!(g.strays(), json!([]));
}

// TS: hub/convex/projectKeys.test.ts:137-180
#[test]
fn a_pull_request_naming_an_issue_by_its_projects_old_key_links_and_finishes_that_issue() {
    let g = G::new("ingest-old-key");
    let vale = g.w.project(&g.s, "Vale");
    g.w.ui("projects:update", json!({ "projectId": vale, "key": "VAL" }));
    let issue = g.w.issue(&g.s, json!({ "projectId": vale, "title": "Fix the export" }));
    let issue = issue["id"].as_str().unwrap();
    g.w.put(
        Table::GithubRepos,
        json!({ "workspaceId": g.s.ws, "projectId": vale, "installationId": 77, "repoId": 501, "fullName": "acme/app",
                "defaultBranch": "main", "private": true, "automation": true, "addedBy": g.s.owner }),
    );
    g.w.ui("projects:update", json!({ "projectId": vale, "key": "VLE" }));
    let pull = Pull {
        installation_id: 77.0,
        repo: RepoRef {
            id: 501.0,
            full_name: "acme/app".into(),
            default_branch: Some("main".into()),
            private: Some(true),
        },
        action: "opened".into(),
        number: 9.0,
        title: "VAL-1: fix the export".into(),
        body: "".into(),
        url: "https://github.com/acme/app/pull/9".into(),
        author: Some("test".into()),
        branch: "val-1-fix-export".into(),
        head_sha: "abc".into(),
        state: "open",
        merged_at: None,
        merge_sha: None,
        at: now_ms(),
    };
    let send = |delivery: &str, d: Pull| {
        g.w.app.store.write(|w| ingest(w, delivery, &Digest::Pull(d)).map_err(anyhow::Error::from)).unwrap();
    };
    send("open", pull.clone());
    let links = g.links(issue);
    assert_eq!((links.len(), &links[0]["state"]), (1, &json!("open")));
    send("merge", Pull { action: "closed".into(), state: "merged", merged_at: Some(now_ms()), ..pull });
    assert_eq!(g.status(issue), "done");
}
