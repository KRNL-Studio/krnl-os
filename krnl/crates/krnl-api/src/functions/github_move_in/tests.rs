//! GitHub and release rows an earlier import kept aside in `importedRows`, moved into their tables. The kept rows
//! are put in as krnl-import kept them: the hosted app's ids, creation times and fields. The hosted app has no
//! move-in, so these are Rust's own.

use krnl_core::{new_id, Table};
use krnl_store::rusqlite::params;
use serde_json::{json, Value};

use super::move_in;
use crate::functions::purge::{purge, Options, Root, RootKind};
use crate::functions::world::World;

fn kept(w: &World, table: &str, id: &str, created: f64, doc: &str) {
    w.app
        .store
        .write(|t| {
            Ok(t.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, ?3, ?4, ?5)",
                params![id, table, created, doc, w.ws],
            )?)
        })
        .unwrap();
}

fn run(w: &World, args: Value) {
    w.app.store.write(|t| move_in(&w.app, t, args.clone()).map_err(anyhow::Error::from)).unwrap();
}

fn still_kept(w: &World) -> Vec<String> {
    w.app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare("select tbl || ' ' || id from importedRows order by tbl, id")?;
            let rows = stmt.query_map([], |row| row.get(0))?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
        .unwrap()
}

fn follow_ups(w: &World) -> Vec<Value> {
    w.app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare(
                "select doc from _scheduled_functions where json_extract(doc, '$.name') = 'github:moveIn' order by id",
            )?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
        })
        .unwrap()
}

fn logged(w: &World, id: &str) -> i64 {
    w.app
        .store
        .read(|r| Ok(r.conn().query_row("select count(*) from ops where id = ?1", [id], |row| row.get(0))?))
        .unwrap()
}

struct Rows {
    installation: String,
    repo: String,
    feed: String,
    link: String,
    entry: String,
}

/// One kept row of each table, of project `project` and issue `issue`, children first, so the move's own order is
/// what puts each table's rows in.
fn kept_rows(w: &World, project: &str, issue: &str) -> Rows {
    let rows = Rows {
        installation: new_id(Table::GithubInstallations),
        repo: new_id(Table::GithubRepos),
        feed: new_id(Table::ReleaseFeeds),
        link: new_id(Table::GithubLinks),
        entry: new_id(Table::ChangelogEntries),
    };
    let entry = json!({ "workspaceId": w.ws, "projectId": project, "repoId": 7, "repo": "krnl/atlas", "releaseId": 70,
        "tag": "v1.0.0", "name": "First", "notes": "- Webhooks", "url": "https://github.com/krnl/atlas/releases/v1.0.0",
        "prerelease": false, "publishedAt": 1793927226000.0_f64, "issueIds": [issue] });
    kept(w, "changelogEntries", &rows.entry, 1793927225005.0, &entry.to_string());
    let link = json!({ "workspaceId": w.ws, "projectId": project, "issueId": issue, "repoId": 7, "repo": "krnl/atlas",
        "kind": "pull", "number": 12, "title": "Webhooks", "url": "https://github.com/krnl/atlas/pull/12",
        "state": "merged", "mergedAt": 1793927225900.0_f64, "at": 1793927225900.0_f64 });
    kept(w, "githubLinks", &rows.link, 1793927225004.5, &link.to_string());
    let feed = json!({ "workspaceId": w.ws, "projectId": project, "productId": "tool-product",
        "githubRepoId": rows.repo, "repoId": 7, "mode": "pulls", "addedBy": w.me });
    kept(w, "releaseFeeds", &rows.feed, 1793927225003.0, &feed.to_string());
    let repo = json!({ "workspaceId": w.ws, "projectId": project, "installationId": 70, "repoId": 7,
        "fullName": "krnl/atlas", "defaultBranch": "main", "private": false, "automation": true, "addedBy": w.me });
    kept(w, "githubRepos", &rows.repo, 1793927225002.0, &repo.to_string());
    let installation = json!({ "workspaceId": w.ws, "installationId": 70, "account": "krnl",
        "accountType": "Organization", "addedBy": w.me });
    kept(w, "githubInstallations", &rows.installation, 1793927225001.0, &installation.to_string());
    rows
}

fn project_and_issue(w: &World, name: &str) -> (String, String) {
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": name }));
    let project = project.as_str().unwrap().to_owned();
    let issue = w.ok(&w.owner, "issues:create", json!({ "projectId": project, "title": "Webhooks", "status": "todo" }));
    (project, issue["id"].as_str().unwrap().to_owned())
}

/// The kept rows of each table move in with the ids and creation times they came with, through the change log,
/// and today's reads find them in their tables.
#[test]
fn kept_github_rows_move_into_their_tables_through_the_change_log() {
    let w = World::new("github-move-in");
    let (project, issue) = project_and_issue(&w, "Atlas");
    let rows = kept_rows(&w, &project, &issue);
    // A row another table's id names stays where it is, and holds nothing up.
    let stray = new_id(Table::Docs);
    kept(&w, "githubRepos", &stray, 1793927225007.0, &json!({ "workspaceId": w.ws, "projectId": project }).to_string());

    run(&w, json!({}));

    assert_eq!(still_kept(&w), [format!("githubRepos {stray}")]);
    assert!(follow_ups(&w).is_empty());
    let get = |table: Table, id: &str| w.app.store.read(|r| r.get(table, id)).unwrap().unwrap();
    assert_eq!(get(Table::GithubInstallations, &rows.installation)["_creationTime"], json!(1793927225001_i64));
    assert_eq!(get(Table::GithubRepos, &rows.repo)["fullName"], "krnl/atlas");
    assert_eq!(get(Table::ReleaseFeeds, &rows.feed)["githubRepoId"], json!(rows.repo));
    assert_eq!(get(Table::GithubLinks, &rows.link)["_creationTime"], json!(1793927225004.5));
    assert_eq!(get(Table::ChangelogEntries, &rows.entry)["issueIds"], json!([issue]));
    // Each is in the change log, so sync sends it on.
    for id in [&rows.installation, &rows.repo, &rows.feed, &rows.link, &rows.entry] {
        assert!(logged(&w, id) > 0, "{id}");
    }
    // The reads find them where they are now.
    let page = json!({ "numItems": 10, "cursor": null });
    let changelog = w.ok(&w.owner, "github:changelog", json!({ "projectId": project, "paginationOpts": page }));
    assert_eq!(changelog["page"][0]["_id"], json!(rows.entry));
    assert_eq!(changelog["page"][0]["issues"][0]["key"], "ATL-1");
    let links = w.ok(&w.owner, "github:issueLinks", json!({ "issueId": issue }));
    assert_eq!(links[0]["_id"], json!(rows.link));

    // A copy of a row that has moved in already (here, or on a device sync brought it from) goes, and the row is
    // left as it is; so does one that was moved in and deleted since.
    let older = json!({ "workspaceId": w.ws, "projectId": project, "fullName": "krnl/older" });
    kept(&w, "githubRepos", &rows.repo, 1793927225002.0, &older.to_string());
    w.app.store.write(|t| t.delete(Table::GithubLinks, &rows.link)).unwrap();
    kept(&w, "githubLinks", &rows.link, 1793927225004.5, &json!({ "workspaceId": w.ws }).to_string());
    run(&w, json!({}));
    assert_eq!(get(Table::GithubRepos, &rows.repo)["fullName"], "krnl/atlas");
    assert!(w.app.store.read(|r| r.get(Table::GithubLinks, &rows.link)).unwrap().is_none());
    assert_eq!(still_kept(&w), [format!("githubRepos {stray}")]);
}

/// A run looks at a batch of rows at most and hands on to the next, after the last row it looked at, in the
/// table it stopped in.
#[test]
fn a_full_batch_hands_on_to_the_next_run() {
    let w = World::new("github-move-in-batch");
    let (project, issue) = project_and_issue(&w, "Atlas");
    let mut links: Vec<String> = (0..205).map(|_| new_id(Table::GithubLinks)).collect();
    links.sort();
    for (i, id) in links.iter().enumerate() {
        let doc = json!({ "workspaceId": w.ws, "projectId": project, "issueId": issue, "repoId": 7, "repo": "krnl/atlas",
            "kind": "commit", "sha": format!("{i:040}"), "title": "Commit", "url": "https://github.com/krnl/atlas",
            "at": i as f64 });
        kept(&w, "githubLinks", id, 1.0 + i as f64, &doc.to_string());
    }
    let entry = new_id(Table::ChangelogEntries);
    kept(&w, "changelogEntries", &entry, 1.0, &json!({ "workspaceId": w.ws, "projectId": project }).to_string());
    let count = |table: Table| w.app.store.read(|r| r.count(table, &[])).unwrap();
    run(&w, json!({}));
    let next = follow_ups(&w);
    assert_eq!(next.len(), 1);
    assert_eq!(next[0]["args"][0], json!({ "table": "githubLinks", "after": links[199] }));
    assert_eq!((count(Table::GithubLinks), count(Table::ChangelogEntries)), (200, 0));
    run(&w, next[0]["args"][0].clone());
    assert_eq!((count(Table::GithubLinks), count(Table::ChangelogEntries)), (205, 1));
    assert!(still_kept(&w).is_empty());
    assert_eq!(follow_ups(&w).len(), 1);
}

/// A row whose fields do not read keeps its place; the rest move in. None of these tables has a field merged per
/// key, so a dotted field name moves in as it is.
#[test]
fn a_row_that_cannot_move_stays_kept() {
    let w = World::new("github-move-in-refused");
    let (project, _) = project_and_issue(&w, "Atlas");
    let (fine, odd, broken) = (new_id(Table::GithubRepos), new_id(Table::GithubRepos), new_id(Table::GithubRepos));
    kept(
        &w,
        "githubRepos",
        &fine,
        1.0,
        &json!({ "workspaceId": w.ws, "projectId": project, "last.at": 1 }).to_string(),
    );
    // JSON, but not an object of fields.
    kept(&w, "githubRepos", &odd, 2.0, "[1, 2]");
    kept(&w, "githubRepos", &broken, 3.0, "{ not json");
    run(&w, json!({}));
    let mut refused = [format!("githubRepos {odd}"), format!("githubRepos {broken}")];
    refused.sort();
    assert_eq!(still_kept(&w), refused);
    let moved = w.app.store.read(|r| r.get(Table::GithubRepos, &fine)).unwrap().unwrap();
    assert_eq!(moved["last.at"], json!(1));
}

#[test]
fn a_release_feed_stays_kept_when_logging_its_move_fails() {
    let w = World::new("github-move-in-log-failure");
    let (project, issue) = project_and_issue(&w, "Atlas");
    let rows = kept_rows(&w, &project, &issue);
    // Refuse a field after insert_moved has inserted the feed and logged its creation time.
    w.app
        .store
        .write(|t| {
            Ok(t.conn().execute_batch(&format!(
                "create trigger refuse_moved_feed before insert on ops
                 when new.tbl = {} and new.field = 'workspaceId'
                 begin select raise(abort, 'refuse moved feed field'); end",
                Table::ReleaseFeeds.number()
            ))?)
        })
        .unwrap();

    run(&w, json!({}));

    assert_eq!(still_kept(&w), [format!("releaseFeeds {}", rows.feed)]);
    assert!(w.app.store.read(|r| r.get(Table::ReleaseFeeds, &rows.feed)).unwrap().is_none());
    assert_eq!(logged(&w, &rows.feed), 0);
    assert!(w.app.store.read(|r| r.get(Table::GithubLinks, &rows.link)).unwrap().is_some());

    w.app.store.write(|t| Ok(t.conn().execute_batch("drop trigger refuse_moved_feed")?)).unwrap();
    run(&w, json!({}));
    assert!(still_kept(&w).is_empty());
    assert!(w.app.store.read(|r| r.get(Table::ReleaseFeeds, &rows.feed)).unwrap().is_some());
    assert!(logged(&w, &rows.feed) > 0);
}

fn purge_all(w: &World, root: Root) {
    let mut deletion_id = None;
    for _ in 0..100 {
        let progress = w
            .app
            .store
            .write(|t| {
                purge(t, &root, Options { by: None, deletion_id: deletion_id.clone() }).map_err(anyhow::Error::from)
            })
            .unwrap();
        if progress.done {
            return;
        }
        deletion_id = Some(progress.deletion_id);
    }
    panic!("the purge never finished");
}

#[test]
fn rows_left_behind_by_a_project_purge_are_dropped_but_other_rows_move_in() {
    let w = World::new("github-move-in-project-gone");
    let (gone, gone_issue) = project_and_issue(&w, "Gone");
    let (here, here_issue) = project_and_issue(&w, "Here");
    purge_all(&w, Root { kind: RootKind::Project, id: gone.clone() });
    // Recreate what an older purge left in importedRows.
    let lost = kept_rows(&w, &gone, &gone_issue);
    let alive = kept_rows(&w, &here, &here_issue);
    let never_imported = kept_rows(&w, &new_id(Table::Projects), &new_id(Table::Issues));

    run(&w, json!({}));

    assert!(still_kept(&w).is_empty());
    for (table, id) in [
        (Table::GithubRepos, lost.repo),
        (Table::ReleaseFeeds, lost.feed),
        (Table::GithubLinks, lost.link),
        (Table::ChangelogEntries, lost.entry),
    ] {
        assert!(w.app.store.read(|r| r.get(table, &id)).unwrap().is_none());
        assert_eq!(logged(&w, &id), 0);
    }
    for (table, id) in [
        (Table::GithubInstallations, lost.installation),
        (Table::GithubRepos, alive.repo),
        (Table::GithubLinks, alive.link),
        (Table::GithubLinks, never_imported.link),
    ] {
        assert!(w.app.store.read(|r| r.get(table, &id)).unwrap().is_some());
    }
}

#[test]
fn a_link_left_behind_by_an_issue_purge_is_dropped_in_a_live_project() {
    let w = World::new("github-move-in-issue-gone");
    let (project, issue) = project_and_issue(&w, "Atlas");
    purge_all(&w, Root { kind: RootKind::Issue, id: issue.clone() });
    let rows = kept_rows(&w, &project, &issue);

    run(&w, json!({}));

    assert!(still_kept(&w).is_empty());
    assert!(w.app.store.read(|r| r.get(Table::GithubLinks, &rows.link)).unwrap().is_none());
    assert_eq!(logged(&w, &rows.link), 0);
    assert!(w.app.store.read(|r| r.get(Table::ChangelogEntries, &rows.entry)).unwrap().is_some());
}

#[test]
fn a_kept_installation_whose_workspace_is_gone_is_dropped() {
    let w = World::new("github-move-in-workspace-gone");
    w.app.store.write(|t| t.delete(Table::Workspaces, &w.ws)).unwrap();
    let id = new_id(Table::GithubInstallations);
    let doc = json!({ "workspaceId": w.ws, "installationId": 70, "account": "krnl",
        "accountType": "Organization", "addedBy": w.me });
    kept(&w, "githubInstallations", &id, 1.0, &doc.to_string());

    run(&w, json!({}));

    assert!(still_kept(&w).is_empty());
    assert!(w.app.store.read(|r| r.get(Table::GithubInstallations, &id)).unwrap().is_none());
    assert_eq!(logged(&w, &id), 0);
}

/// Until they move in, kept rows still go with the project or issue they hang under, as a purge of their home
/// takes the same rows in their tables: so what moves in later always has its home.
#[test]
fn kept_rows_go_with_their_home_before_they_move_in() {
    let w = World::new("github-move-in-purged");
    let (gone, gone_issue) = project_and_issue(&w, "Gone");
    let (here, here_issue) = project_and_issue(&w, "Here");
    let lost = kept_rows(&w, &gone, &gone_issue);
    let staying = kept_rows(&w, &here, &here_issue);
    // A link whose issue goes, in a project that stays.
    let doomed = w.ok(&w.owner, "issues:create", json!({ "projectId": here, "title": "Doomed", "status": "todo" }));
    let doomed = doomed["id"].as_str().unwrap().to_owned();
    let lost_link = new_id(Table::GithubLinks);
    let doc = json!({ "workspaceId": w.ws, "projectId": here, "issueId": doomed, "repoId": 7, "repo": "krnl/atlas",
        "kind": "pull", "number": 13, "title": "Doomed", "url": "https://github.com/krnl/atlas/pull/13", "at": 1 });
    kept(&w, "githubLinks", &lost_link, 1.0, &doc.to_string());
    purge_all(&w, Root { kind: RootKind::Project, id: gone.clone() });
    purge_all(&w, Root { kind: RootKind::Issue, id: doomed });
    // The installations are the workspace's, which stays.
    let mut left = vec![
        format!("changelogEntries {}", staying.entry),
        format!("githubInstallations {}", staying.installation),
        format!("githubInstallations {}", lost.installation),
        format!("githubLinks {}", staying.link),
        format!("githubRepos {}", staying.repo),
        format!("releaseFeeds {}", staying.feed),
    ];
    left.sort();
    assert_eq!(still_kept(&w), left);
}
