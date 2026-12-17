//! Moving issues to another project (KOB-52): hub/convex/issueBulk.test.ts's move cases, the agent API's issue_move
//! (agentDecisions.test.ts), and what a move does to a family (subIssues.test.ts) and to old keys
//! (projectKeys.test.ts), and what merges and releases do after an issue changes project.

use krnl_core::{access::Visible, Table};
use krnl_store::{Doc, Index, Order};
use serde_json::{json, Value};

use super::agent_api::tests::{message, Studio, World};
use super::github_ingest::ingest;
use super::github_lib::{Digest, Pull, Release, RepoRef};
use super::keys::sha256;
use super::now_ms;
use super::world::person;
use crate::Identity;

const LEAD: &str = "lead@mac";
const WIDER: &str = "More people would see it there, which only an owner or admin can allow. Ask an admin.";

/// Rohit owns the workspace and a MacBook whose runner hosts lead@mac. Priya is a member. Vale and Ops are projects.
// TS: hub/convex/issueBulk.test.ts:11 (world)
struct Moves {
    w: World,
    s: Studio,
    vale: String,
    ops: String,
    priya: Identity,
    priya_id: String,
    lead: String,
    key_id: String,
    hash: String,
}

impl Moves {
    fn new(name: &str) -> Moves {
        let w = World::new(name);
        let s = w.studio("KRNL");
        let vale = w.project(&s, "Vale");
        let ops = w.project(&s, "Ops");
        let code = w.ui("rooms:createCode", json!({ "workspaceId": s.ws }));
        let priya = person("priya");
        w.ui_as(&priya, "users:ensure", json!({})).unwrap();
        w.ui_as(&priya, "rooms:enter", json!({ "code": code["display"] })).unwrap();
        let priya_id = w.member(&s, "Priya");
        let made = w.ui("keys:create", json!({ "workspaceId": s.ws, "label": "MacBook" }));
        let key_id = made["id"].as_str().unwrap().to_owned();
        let hash = sha256(made["key"].as_str().unwrap());
        w.ok(&hash, LEAD, "runner_poll", json!({ "device": "mac", "agents": [LEAD], "sealed": true, "levels": true }));
        let lead = w.member(&s, LEAD);
        Moves { w, s, vale, ops, priya, priya_id, lead, key_id, hash }
    }

    fn file_by(&self, title: &str, by: &Identity, project: &str) -> Value {
        self.w.ui_as(by, "issues:create", json!({ "projectId": project, "title": title })).unwrap()
    }

    /// An issue Rohit files in Vale, by id.
    fn file(&self, title: &str) -> String {
        self.w.ui("issues:create", json!({ "projectId": self.vale, "title": title }))["id"].as_str().unwrap().to_owned()
    }

    fn folder(&self, project: &str, name: &str, members: &[&str]) -> String {
        let f = self.w.ui("folders:create", json!({ "projectId": project, "name": name })).as_str().unwrap().to_owned();
        self.w.ui("folders:setAccess", json!({ "folderId": f, "members": members }));
        f
    }

    fn moving(&self, by: &Identity, a: Value) -> krnl_core::AppResult<Value> {
        self.w.ui_as(by, "issueBulk:move", a)
    }

    fn move_(&self, a: Value) -> Value {
        self.w.ui("issueBulk:move", a)
    }

    fn key(&self, issue: &str) -> String {
        self.w.ui("issues:get", json!({ "issueId": issue }))["key"].as_str().unwrap().to_owned()
    }

    fn issue(&self, id: &str) -> Doc {
        self.w.app.store.read(|r| r.get(Table::Issues, id)).unwrap().unwrap()
    }

    fn lines(&self, id: &str) -> Vec<String> {
        let a = json!({ "issueId": id, "paginationOpts": { "numItems": 20, "cursor": null } });
        let page = self.w.ui("issues:activity", a);
        page["page"].as_array().unwrap().iter().map(|x| x["entry"]["body"].as_str().unwrap().to_owned()).collect()
    }

    fn agent(&self, action: &str, args: Value) -> Value {
        self.w.ok(&self.hash, LEAD, action, args)
    }

    fn rohit(&self) -> Identity {
        self.w.app.identity.clone()
    }

    /// A repository connected to `project`, as linking it does (schema.ts:861-871).
    fn repo(&self, project: &str, repo_id: i64, full_name: &str) {
        self.w.put(
            Table::GithubRepos,
            json!({ "workspaceId": self.s.ws, "projectId": project, "installationId": 77, "repoId": repo_id,
                    "fullName": full_name, "defaultBranch": "main", "private": true, "automation": true,
                    "addedBy": self.s.owner }),
        );
    }

    /// `n` pull requests in a repository linked to an issue where it is, numbered from `first` (schema.ts:962-982).
    fn links(&self, issue: &str, repo_id: i64, repo: &str, n: i64, first: i64) {
        let project = self.issue(issue)["projectId"].clone();
        self.w
            .app
            .store
            .write(|w| {
                for number in first..first + n {
                    w.insert(
                        Table::GithubLinks,
                        super::fields(json!({ "workspaceId": self.s.ws, "projectId": project, "issueId": issue,
                            "repoId": repo_id, "repo": repo, "kind": "pull", "number": number, "state": "open",
                            "title": "Linked", "url": format!("https://github.com/{repo}/pull/{number}"),
                            "at": now_ms() })),
                    )?;
                }
                Ok(())
            })
            .unwrap();
    }
}

fn wider(issue: &str) -> Value {
    json!([{ "issueId": issue, "reason": WIDER }])
}

// TS: hub/convex/issueBulk.test.ts:193
#[test]
fn issues_move_to_another_project_with_a_new_key_and_the_old_key_still_finds_them() {
    let m = Moves::new("move-keys");
    let one = m.file("Move me");
    m.w.ui("issues:update", json!({ "issueId": one, "assigneeId": m.priya_id }));
    let moved = m.move_(json!({ "issueIds": [one], "projectId": m.ops }));
    assert_eq!(moved, json!({ "moved": [{ "issueId": one, "key": "OPS-1" }], "skipped": [] }));
    assert_eq!(m.key(&one), "OPS-1");
    assert!(m.lines(&one).contains(&"moved it from VAL-1 to OPS-1".to_owned()));
    // The old key finds it, for an agent and for GitHub, and its number is never given out again.
    let found = m.agent("issue", json!({ "id": "VAL-1" }));
    assert_eq!((found["key"].as_str(), found["title"].as_str()), (Some("OPS-1"), Some("Move me")));
    let kept = m.w.first(Table::IssueMoves, &[("projectId", json!(m.vale)), ("number", json!(1))]).unwrap();
    assert_eq!((kept["issueId"].as_str(), kept["key"].as_str()), (Some(one.as_str()), Some("VAL-1")));
    assert_eq!(m.key(&m.file("Next")), "VAL-2");
    // Moving it back gives it a new number there too, and both old keys still find it.
    m.move_(json!({ "issueIds": [one], "projectId": m.vale }));
    assert_eq!(m.key(&one), "VAL-3");
    assert_eq!(m.agent("issue", json!({ "id": "OPS-1" }))["key"], "VAL-3");
    assert_eq!(m.agent("issue", json!({ "id": "VAL-1" }))["key"], "VAL-3");

    // Nothing moves into a project being deleted for good, nor out of one (KOB-35), even for its owner.
    m.w.patch(Table::Projects, &m.ops, json!({ "deletingAt": now_ms() }));
    assert!(m.moving(&m.rohit(), json!({ "issueIds": [one], "projectId": m.ops })).is_err());
    m.w.patch(Table::Projects, &m.ops, json!({ "deletingAt": null }));
    m.w.patch(Table::Projects, &m.vale, json!({ "deletingAt": now_ms() }));
    assert_eq!(
        m.move_(json!({ "issueIds": [one], "projectId": m.ops })),
        json!({ "moved": [], "skipped": [{ "issueId": one, "reason": "you can’t edit it" }] })
    );
}

// TS: hub/convex/issueBulk.test.ts:223
#[test]
fn anyone_but_an_admin_moves_issues_only_where_nobody_new_would_see_them() {
    let m = Moves::new("move-wider");
    // A client who can see Ops, and nothing in Vale.
    let perms = json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "none" });
    let code = m.w.ui("rooms:createCode", json!({ "workspaceId": m.s.ws, "projectId": m.ops, "perms": perms }));
    let client = person("client");
    m.w.ui_as(&client, "users:ensure", json!({})).unwrap();
    m.w.ui_as(&client, "rooms:enter", json!({ "code": code["display"] })).unwrap();
    let one = m.file_by("Internal", &m.priya, &m.vale)["id"].as_str().unwrap().to_owned();
    assert_eq!(
        m.moving(&m.priya, json!({ "issueIds": [one], "projectId": m.ops })).unwrap(),
        json!({ "moved": [], "skipped": wider(&one) })
    );
    // A folder of Ops the client is not in is no wider than Vale.
    let team = m.folder(&m.ops, "Team", &[&m.s.owner, &m.priya_id, &m.lead]);
    let moved = m.moving(&m.priya, json!({ "issueIds": [one], "projectId": m.ops, "folderId": team })).unwrap();
    assert_eq!(moved["moved"].as_array().unwrap().len(), 1);
    // An admin can widen it, and an assignee who cannot see it there is taken off.
    let two = m.file("Shared");
    m.w.ui("issues:update", json!({ "issueId": two, "assigneeId": m.priya_id }));
    let shut = m.folder(&m.ops, "Owner only", &[&m.s.owner]);
    m.move_(json!({ "issueIds": [two], "projectId": m.ops, "folderId": shut }));
    assert!(m.issue(&two).get("assigneeId").is_none());
    assert!(m.lines(&two).contains(&"unassigned Priya, who cannot see it in Ops".to_owned()));
    // Nobody moves an issue they cannot edit, or into a project they cannot edit.
    assert!(m.moving(&client, json!({ "issueIds": [one], "projectId": m.ops })).is_err());
}

#[test]
fn an_archived_destination_is_named_only_to_someone_who_could_move_issues_into_it() {
    let m = Moves::new("move-archived-name");
    // A client who can edit issues in Ops, and sees nothing of Vale.
    let perms = json!({ "chat": "view", "issues": "edit", "docs": "view", "boards": "view", "agents": "none" });
    let code = m.w.ui("rooms:createCode", json!({ "workspaceId": m.s.ws, "projectId": m.ops, "perms": perms }));
    let client = person("client");
    m.w.ui_as(&client, "users:ensure", json!({})).unwrap();
    m.w.ui_as(&client, "rooms:enter", json!({ "code": code["display"] })).unwrap();
    let one = m.file_by("Theirs", &client, &m.ops)["id"].as_str().unwrap().to_owned();
    m.w.ui("projects:update", json!({ "projectId": m.vale, "status": "archived" }));
    let said = m.moving(&client, json!({ "issueIds": [one], "projectId": m.vale })).unwrap_err().to_string();
    assert!(!said.contains("Vale") && !said.contains("archived"), "{said}");
    // Someone who could move issues there is told why they cannot.
    let said = m.moving(&m.rohit(), json!({ "issueIds": [one], "projectId": m.vale })).unwrap_err().to_string();
    assert!(said.contains("Vale is archived. Restore it to move issues into it."), "{said}");
}

// TS: hub/convex/issueBulk.test.ts:374
#[test]
fn who_may_see_a_moved_issue_is_decided_by_lasting_access_not_by_a_run_that_narrows_an_agent_for_now() {
    let m = Moves::new("move-lasting");
    let sam = person("sam");
    let code = m.w.ui("rooms:createCode", json!({ "workspaceId": m.s.ws }));
    m.w.ui_as(&sam, "users:ensure", json!({})).unwrap();
    m.w.ui_as(&sam, "rooms:enter", json!({ "code": code["display"] })).unwrap();
    let sam_id = m.w.member(&m.s, "Sam");
    let none = json!({ "chat": "none", "issues": "none", "docs": "none", "boards": "none", "agents": "none" });
    let with = |k: &str, level: &str| {
        let mut p = none.clone();
        p[k] = json!(level);
        p
    };
    // lead@mac sees Ops's issues and nothing of Vale's. Sam can start its runs, and sees Vale's issues only.
    m.w.ui("members:setAccess", json!({ "memberId": m.lead, "perms": none }));
    m.w.ui("members:setAccess", json!({ "memberId": m.lead, "projectId": m.ops, "perms": with("issues", "view") }));
    m.w.ui("members:setAccess", json!({ "memberId": sam_id, "perms": with("agents", "edit") }));
    m.w.ui("members:setAccess", json!({ "memberId": sam_id, "projectId": m.vale, "perms": with("issues", "view") }));
    m.w.ui(
        "runLimits:update",
        json!({ "keyId": m.key_id, "settings": { "allowed": [sam_id], "dailyLimit": 20, "overrides": [] } }),
    );
    let secret = m.file("Confidential source");
    // While Sam's run holds the device, lead@mac can see nothing of Ops. Moving there still lets it in later.
    let run = m.w.ui_as(&sam, "runs:start", json!({ "agentId": m.lead, "prompt": "Look around" })).unwrap();
    let claim = json!({ "id": run, "device": "mac", "runner": "r1", "hold": true, "levels": true });
    assert_eq!(m.agent("run_claim", claim)["won"], true);
    assert_eq!(
        m.moving(&m.priya, json!({ "issueIds": [secret], "projectId": m.ops })).unwrap(),
        json!({ "moved": [], "skipped": wider(&secret) })
    );
}

// TS: hub/convex/issueBulk.test.ts:402
#[test]
fn a_move_compares_at_most_500_members_people_and_agents_counted_together() {
    let m = Moves::new("move-bounded");
    let one = m.file("Bounded");
    let human = m.w.app.store.read(|r| r.get(Table::Members, &m.priya_id)).unwrap().unwrap();
    let agent = m.w.app.store.read(|r| r.get(Table::Members, &m.lead)).unwrap().unwrap();
    m.w.app
        .store
        .write(|t| {
            // With Rohit, Priya and lead@mac, 502 in all: neither kind alone is over.
            let copy = |like: &Doc, drop: &[&str], name: String| {
                let mut doc = like.clone();
                for k in drop {
                    doc.remove(*k);
                }
                doc.insert("name".into(), json!(name));
                doc
            };
            for i in 0..249 {
                t.insert(Table::Members, copy(&human, &["_id", "_creationTime", "userId"], format!("Person {i}")))?;
            }
            for i in 0..250 {
                t.insert(Table::Members, copy(&agent, &["_id", "_creationTime"], format!("agent{i}@mac")))?;
            }
            Ok(())
        })
        .unwrap();
    let r = m.moving(&m.priya, json!({ "issueIds": [one], "projectId": m.ops })).unwrap();
    assert_eq!(r["skipped"], wider(&one));
}

// TS: hub/convex/issueBulk.test.ts:833-853
#[test]
fn a_held_issue_with_many_links_is_skipped_and_the_rest_still_move() {
    let m = Moves::new("move-held");
    let (held, free) = (m.file("Held"), m.file("Free"));
    let queue = json!({ "dependsOn": [], "reviewerId": m.s.owner, "budgetMinutes": 30, "maxAttempts": 1, "attempts": 0,
                        "revision": 1, "state": "queued" });
    m.w.patch(Table::Issues, &held, json!({ "workQueue": queue }));
    m.links(&held, 501, "acme/app", 1001, 1);
    // Links are counted only when the project they go to is connected to a repository.
    m.repo(&m.ops, 501, "acme/app");
    assert_eq!(
        m.move_(json!({ "issueIds": [held, free], "projectId": m.ops })),
        json!({
            "moved": [{ "issueId": free, "key": "OPS-1" }],
            "skipped": [{ "issueId": held, "reason": "it is part of open Work queue jobs" }],
        })
    );
    // Links to a repository Ops is not connected to stay where they are, so they count for nothing.
    let other = m.file("Linked elsewhere");
    m.links(&other, 600, "acme/other", 1001, 1);
    let moved = m.move_(json!({ "issueIds": [other], "projectId": m.ops }));
    assert_eq!(moved["moved"].as_array().unwrap().len(), 1);
}

// TS: hub/convex/issueBulk.test.ts:417-452 and :519-529. The pull requests' links are put in the store as the webhook makes them on opening.
#[test]
fn a_pull_requests_link_goes_with_its_issue_where_the_new_project_is_connected_to_its_repository() {
    let m = Moves::new("move-links");
    let both = m.file("Tracked in both");
    let left = m.file("Tracked here only");
    let part = m.file("Only part done");
    for project in [&m.vale, &m.ops] {
        m.repo(project, 501, "acme/app");
    }
    m.repo(&m.vale, 502, "acme/site");
    m.links(&both, 501, "acme/app", 1, 9);
    m.links(&left, 502, "acme/site", 1, 4);
    m.links(&part, 501, "acme/app", 1, 11);
    m.move_(json!({ "issueIds": [both, left, part], "projectId": m.ops }));
    // A link goes with its issue where Ops is connected to its repository, and stays where Ops is not.
    let link_of = |issue: &str| m.w.first(Table::GithubLinks, &[("issueId", json!(issue))]).unwrap();
    assert_eq!(link_of(&both)["projectId"], json!(m.ops));
    assert_eq!(link_of(&left)["projectId"], json!(m.vale));
    assert_eq!(link_of(&part)["projectId"], json!(m.ops));

    // A move takes at most 1000 links with its issues, counted before anything moves.
    let busy = m.file("Linked a lot");
    m.links(&busy, 501, "acme/app", 1001, 1000);
    let refused = m.moving(&m.rohit(), json!({ "issueIds": [busy], "projectId": m.ops })).unwrap_err();
    assert_eq!(message(refused), "These issues have more than 1000 GitHub links between them. Move fewer at once.");
    assert_eq!(m.issue(&busy)["projectId"], json!(m.vale));
    // Exactly 1000 go.
    let full = m.file("Linked to the limit");
    m.links(&full, 501, "acme/app", 1000, 1);
    m.move_(json!({ "issueIds": [full], "projectId": m.ops }));
    let there =
        m.w.app.store.read(|r| r.count(Table::GithubLinks, &[("issueId", json!(full)), ("projectId", json!(m.ops))]));
    assert_eq!(there.unwrap(), 1000);
}

// TS: hub/convex/issueBulk.test.ts:463-517
#[test]
fn merges_releases_and_refs_follow_issues_after_a_project_move() {
    let m = Moves::new("move-merge-release");
    let both = m.file("Tracked in both");
    let left = m.file("Tracked here only");
    let part = m.file("Only part done");
    for project in [&m.vale, &m.ops] {
        m.repo(project, 501, "acme/app");
    }
    m.repo(&m.vale, 502, "acme/site");
    let repo = |id, name: &str| RepoRef {
        id,
        full_name: name.into(),
        default_branch: Some("main".into()),
        private: Some(true),
    };
    let app = repo(501.0, "acme/app");
    let site = repo(502.0, "acme/site");
    let at = now_ms();
    let send = |delivery: &str, event: Digest| {
        m.w.app.store.write(|w| ingest(w, delivery, &event).map_err(anyhow::Error::from)).unwrap()
    };
    let open = |repo: &RepoRef, number, title: &str, body: &str, branch: &str| Pull {
        installation_id: 77.0,
        repo: repo.clone(),
        action: "opened".into(),
        number,
        title: title.into(),
        body: body.into(),
        branch: branch.into(),
        url: "https://github.com/acme/app/pull/1".into(),
        author: Some("test".into()),
        head_sha: "abc".into(),
        state: "open",
        merged_at: None,
        merge_sha: None,
        at,
    };
    let merge = |p: Pull| Pull { action: "closed".into(), state: "merged", merged_at: Some(at), ..p };
    let both_pr = open(&app, 9.0, "VAL-1: tracked", "", "b-9");
    let left_pr = open(&site, 4.0, "VAL-2: tracked", "", "b-4");
    let partly = open(&app, 11.0, "Some of it", "Refs VAL-3", "b-11");
    for (delivery, pr) in [("app-open", &both_pr), ("site-open", &left_pr), ("part-open", &partly)] {
        send(delivery, Digest::Pull(pr.clone()));
    }
    m.move_(json!({"issueIds":[both,left,part],"projectId":m.ops}));
    send("app-merge", Digest::Pull(merge(both_pr)));
    send("site-merge", Digest::Pull(merge(left_pr)));
    send("part-merge", Digest::Pull(merge(Pull { branch: "ops-3-work".into(), ..partly })));
    let state = |id: &str| m.w.ui("github:issueLinks", json!({"issueId":id}))[0]["state"].clone();
    assert_eq!(m.issue(&both)["status"], "done");
    assert_eq!(state(&both), "merged");
    assert_ne!(m.issue(&part)["status"], "done");
    assert_eq!(state(&left), "merged");
    assert_ne!(m.issue(&left)["status"], "done");
    send(
        "release",
        Digest::Release(Release {
            installation_id: 77.0,
            repo: app.clone(),
            action: "published",
            id: 1.0,
            tag: "v1".into(),
            name: "v1".into(),
            notes: "".into(),
            url: "https://github.com/acme/app/releases/v1".into(),
            author: None,
            prerelease: false,
            published_at: at + 1000.0,
        }),
    );
    // TS: hub/convex/issueBulk.test.ts:477-478. Compare the full bounded list in published order.
    let releases =
        m.w.app
            .store
            .read(|r| {
                let range = Index::get(Table::ChangelogEntries, "by_projectId_and_repoId_and_publishedAt")?
                    .eq("projectId", json!(m.ops))
                    .eq("repoId", json!(501));
                Ok(r.walk(&range, Order::Asc, None)?
                    .visible_take(&super::runs::anyone(), &|_: &krnl_core::Viewer, _: &Doc| true, 5)
                    .into_iter()
                    .map(Visible::into_inner)
                    .map(|mut e| e.remove("issueIds").unwrap_or(Value::Null))
                    .collect::<Vec<_>>())
            })
            .unwrap();
    assert_eq!(releases, vec![json!([both])]);

    let moved = |title| {
        let id = m.file(title);
        let old = m.key(&id);
        m.move_(json!({"issueIds":[id],"projectId":m.ops}));
        let current = m.key(&id).to_lowercase();
        (id, old, current)
    };
    let (later, old, now) = moved("Moved, then Vale let go");
    let old_repo = m.w.first(Table::GithubRepos, &[("projectId", json!(m.vale)), ("repoId", json!(501))]).unwrap();
    m.w.app.store.write(|w| w.delete(Table::GithubRepos, old_repo["_id"].as_str().unwrap())).unwrap();
    let refs = |number, old: &str, now: &str| {
        let pr = open(&app, number, "More of it", &format!("Refs {old}"), &format!("{now}-work"));
        send(&format!("refs-{number}-open"), Digest::Pull(pr.clone()));
        send(&format!("refs-{number}-merge"), Digest::Pull(merge(pr)));
    };
    refs(12.0, &old, &now);
    assert_ne!(m.issue(&later)["status"], "done");
    let (renamed, was, there) = moved("Moved, then Vale renamed");
    m.w.ui("projects:update", json!({"projectId":m.vale,"key":"NEW"}));
    refs(13.0, &was, &there);
    assert_ne!(m.issue(&renamed)["status"], "done");
    let elsewhere = m.w.studio("Elsewhere");
    let vane = m.w.project(&elsewhere, "Vane");
    m.w.ui("projects:update", json!({"projectId":vane,"key":"VAL"}));
    m.w.put(
        Table::GithubRepos,
        json!({"workspaceId":elsewhere.ws,"projectId":vane,"installationId":77,"repoId":501,
        "fullName":"acme/app","defaultBranch":"main","private":true,"automation":true,"addedBy":elsewhere.owner}),
    );
    refs(15.0, &was, &there);
    assert_ne!(m.issue(&renamed)["status"], "done");
    let valley = m.w.project(&m.s, "Valley");
    let refused = m.w.ui_as(&m.rohit(), "projects:update", json!({"projectId":valley,"key":"VAL"})).unwrap_err();
    assert!(message(refused).contains("VAL was the key of Vale"));
    refs(14.0, &was, &there);
    assert_ne!(m.issue(&renamed)["status"], "done");
}

// TS: hub/convex/issueBulk.test.ts:857
#[test]
fn dropping_a_card_back_where_it_was_keeps_undo_and_so_does_a_hundred_at_a_time() {
    let m = Moves::new("move-hundred");
    let ids = [m.file("One"), m.file("Two"), m.file("Three")];
    let set = m.w.ui("issueBulk:update", json!({ "workspaceId": m.s.ws, "issueIds": [ids[1]], "priority": 2 }));
    let rank = |id: &str| m.issue(id)["rank"].as_f64().unwrap();
    // Two is between the others, whichever way new cards are added.
    let above = if rank(&ids[0]) < rank(&ids[1]) { &ids[0] } else { &ids[2] };
    m.w.ui("issues:move", json!({ "issueId": ids[1], "status": "todo", "before": above }));
    let undone = m.w.ui("issueBulk:undo", json!({ "workspaceId": m.s.ws, "items": set["undo"] }));
    assert_eq!((undone["restored"].as_f64(), undone["kept"].as_f64()), (Some(1.0), Some(0.0)));
    // A move takes at most a hundred issues a call; the app sends more in parts.
    let one = m.issue(&ids[0]);
    let mut many: Vec<String> = ids.to_vec();
    m.w.app
        .store
        .write(|t| {
            for n in 4..=101 {
                let mut doc = one.clone();
                doc.remove("_id");
                doc.remove("_creationTime");
                doc.insert("number".into(), json!(n));
                doc.insert("title".into(), json!(format!("Issue {n}")));
                doc.insert("rank".into(), json!(n * 1024));
                many.push(t.insert(Table::Issues, doc)?);
            }
            Ok(())
        })
        .unwrap();
    let refused = m.moving(&m.rohit(), json!({ "issueIds": many, "projectId": m.ops })).unwrap_err();
    assert_eq!(message(refused), "Move at most 100 issues at once, not 101");
}

// TS: hub/convex/agentDecisions.test.ts:376. Its issues are filed in the app here: issue_add is not ported yet.
#[test]
fn an_agent_moves_issues_to_another_project_and_their_old_keys_still_find_them() {
    let m = Moves::new("move-agent");
    let docs = m.w.project(&m.s, "Docs site");
    m.w.ui("projects:update", json!({ "projectId": docs, "key": "DOC" }));
    let keys: Vec<String> = ["Navbar", "Footer"]
        .into_iter()
        .map(|t| m.file_by(t, &m.rohit(), &m.vale)["key"].as_str().unwrap().to_owned())
        .collect();
    let r = m.agent("issue_move", json!({ "ids": [keys[0], keys[1], "VAL-999"], "project": "Docs site" }));
    assert_eq!(r["moved"], json!([{ "from": keys[0], "to": "DOC-1" }, { "from": keys[1], "to": "DOC-2" }]));
    assert_eq!(r["skipped"], json!([{ "issue": "VAL-999", "reason": "no such issue here" }]));
    let found = m.agent("issue", json!({ "id": keys[0] }));
    assert_eq!((found["key"].as_str(), found["title"].as_str()), (Some("DOC-1"), Some("Navbar")));
    let nowhere = m.w.call(&m.hash, LEAD, "issue_move", json!({ "ids": keys, "project": "Nowhere" })).unwrap_err();
    assert!(message(nowhere).starts_with("No project \"Nowhere\""));
}

// Not in today's tests: what issue_move refuses before anything moves, and a move that finds nothing.
#[test]
fn issue_move_refuses_what_it_cannot_take_before_anything_moves() {
    let m = Moves::new("move-agent-refusals");
    let one = m.file("One");
    let refused = |a: Value| message(m.w.call(&m.hash, LEAD, "issue_move", a).unwrap_err());
    assert_eq!(refused(json!({ "ids": ["VAL-1"] })), "project is required");
    assert_eq!(
        refused(json!({ "ids": "VAL-1", "project": "Ops" })),
        "ids must be a list of issue keys or ids, like [\"VAL-3\", \"VAL-4\"]"
    );
    let many: Vec<String> = (1..=101).map(|n| format!("VAL-{n}")).collect();
    assert_eq!(refused(json!({ "ids": many, "project": "Ops" })), "ids has 101 items; the limit is 100");
    assert_eq!(
        m.agent("issue_move", json!({ "ids": ["VAL-7"], "project": "Ops" })),
        json!({ "moved": [], "skipped": [{ "issue": "VAL-7", "reason": "no such issue here" }] })
    );
    // An issue in the project already stays, and says so by its key.
    assert_eq!(
        m.agent("issue_move", json!({ "ids": ["VAL-1"], "project": "Vale" })),
        json!({ "moved": [], "skipped": [{ "issue": "VAL-1", "reason": "it is in Vale already" }] })
    );
    m.w.put(Table::Pins, json!({ "issueId": one }));
    assert_eq!(
        m.agent("issue_move", json!({ "ids": ["VAL-1"], "project": "Ops" })),
        json!({ "moved": [], "skipped": [{ "issue": "VAL-1", "reason": "it was pinned on a site, which stays in its project" }] })
    );
    assert_eq!(m.key(&one), "VAL-1");
}

// TS: hub/convex/subIssues.test.ts:113, the move. Its second half deletes the parent for good, which is
// deleteForever.remove, not in the core yet; moving the parent instead takes its children out the same way.
#[test]
fn moving_to_another_project_takes_an_issue_out_of_its_family() {
    let m = Moves::new("move-family");
    let make = |title: &str, parent: Option<&str>| {
        let mut a = json!({ "projectId": m.vale, "title": title });
        if let Some(p) = parent {
            a["parentId"] = json!(p);
        }
        let made = m.w.ui("issues:create", a);
        (made["id"].as_str().unwrap().to_owned(), made["key"].as_str().unwrap().to_owned())
    };
    let (parent, parent_key) = make("Parent", None);
    let (a, a_key) = make("Goes to Ops", Some(&parent));
    let (b, _) = make("Stays", Some(&parent));
    m.move_(json!({ "issueIds": [a], "projectId": m.ops }));
    assert!(m.issue(&a).get("parentId").is_none());
    assert_eq!(m.issue(&parent)["children"], json!({ "done": 0, "total": 1 }));
    assert!(m.lines(&parent).contains(&format!("removed sub-issue {a_key}: moved to Ops")));

    m.move_(json!({ "issueIds": [parent], "projectId": m.ops }));
    assert!(m.issue(&b).get("parentId").is_none());
    assert!(m.issue(&parent).get("children").is_none());
    assert!(m.lines(&b).contains(&format!("is no longer a sub-issue of {parent_key}: moved to Ops")));
}

// TS: hub/convex/projectKeys.test.ts:97, up to Vale taking its old key back. Deleting Vale for good after it is
// deleteForever.remove, not in the core yet.
#[test]
fn an_old_key_still_names_its_projects_issues_and_a_moved_issues_old_key_still_finds_it() {
    let m = Moves::new("move-old-keys");
    m.w.ui("issues:create", json!({ "projectId": m.vale, "title": "Written about as VAL-1" }));
    let moving = m.file("Moves to Ops as VAL-2");
    m.move_(json!({ "issueIds": [moving], "projectId": m.ops }));
    m.w.ui("projects:update", json!({ "projectId": m.vale, "key": "VLE" }));

    // VAL-1 still finds Vale's issue, by its new key too, and the moved issue's old key still finds it.
    let found = m.agent("issue", json!({ "id": "VAL-1" }));
    assert_eq!((found["key"].as_str(), found["title"].as_str()), (Some("VLE-1"), Some("Written about as VAL-1")));
    assert_eq!(m.agent("issue", json!({ "id": "VLE-1" }))["key"], "VLE-1");
    let moved = m.agent("issue", json!({ "id": "VAL-2" }));
    assert_eq!((moved["key"].as_str(), moved["title"].as_str()), (Some("OPS-1"), Some("Moves to Ops as VAL-2")));

    // Nobody else can take VAL, by hand or by a new project's name; the refusal says whose it was.
    let taken = m.w.ui_as(&m.rohit(), "projects:update", json!({ "projectId": m.ops, "key": "val" })).unwrap_err();
    assert_eq!(
        message(taken),
        "VAL was the key of Vale, and its old issue keys still name its issues. Pick another key."
    );
    let valerie = m.w.project(&m.s, "Valerie");
    let key_of = |id: &str| m.w.app.store.read(|r| r.get(Table::Projects, id)).unwrap().unwrap()["key"].clone();
    assert_ne!(key_of(&valerie), "VAL");
    assert_eq!(m.agent("issue", json!({ "id": "VAL-1" }))["key"], "VLE-1");

    // Vale may take its old key back; then VLE is the one kept for it.
    m.w.ui("projects:update", json!({ "projectId": m.vale, "key": "VAL" }));
    assert_eq!(m.agent("issue", json!({ "id": "VLE-1" }))["key"], "VAL-1");
    let again = m.w.ui_as(&m.rohit(), "projects:update", json!({ "projectId": m.ops, "key": "VLE" })).unwrap_err();
    assert!(message(again).starts_with("VLE was the key of Vale"));
    let kept = m.w.first(Table::RetiredKeys, &[("projectId", json!(m.vale))]).unwrap();
    assert_eq!(kept["key"], "VLE");
    assert!(m.w.first(Table::RetiredKeys, &[("projectId", json!(m.vale)), ("key", json!("VAL"))]).is_none());
}

// TS: hub/convex/claims.test.ts:240 (a cross-project move cannot drop another session's live claim).
#[test]
fn moving_projects_cannot_drop_someone_elses_live_claim() {
    let m = Moves::new("move-live-claim");
    let issue = m.file("Held issue");
    let key = m.key(&issue);
    let (_, other_key) = m.w.key(&m.s, "Other device");
    let other = "codex@other";
    m.w.ok(&other_key, other, "issue_update", json!({ "id": key, "claim": true }));
    let folder = m.folder(&m.ops, "Team", &[&m.s.owner, &m.lead]);

    let reply = m.agent("issue_move", json!({ "ids": [key], "project": "Ops", "folder": "Team" }));
    assert_eq!(reply["moved"], json!([]));
    assert!(reply["skipped"][0]["reason"].as_str().unwrap().contains("holds this issue"));
    let held = m.issue(&issue);
    assert_eq!(held["projectId"], m.vale);
    assert_eq!(held["claim"]["memberId"], m.w.member(&m.s, other));

    let moved = m.move_(json!({ "issueIds": [issue], "projectId": m.ops, "folderId": folder }));
    assert_eq!(moved["moved"].as_array().unwrap().len(), 1);
    let moved = m.issue(&issue);
    assert_eq!(moved["projectId"], m.ops);
    assert!(!moved.contains_key("assigneeId"));
    assert!(!moved.contains_key("claim"));
}
