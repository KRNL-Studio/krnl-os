//! `search:all` on a real store: the cases of visibleListings.test.ts and folders.test.ts that ask it, and the
//! hit shapes search.ts gives. Rows today's tests insert with `t.run` are put in the store the same way.
//!
//! Ported (TS: hub/convex/): visibleListings.test.ts:23 visible boards, :42 hidden better matches, :66 a doc
//! by its title behind 500 others; folders.test.ts:66 a restricted folder's search part; databaseAgent.test.ts:203
//! a row's url. Not ported: deleteForever.test.ts:512 (comes with deletions.ts).

use krnl_core::Table;
use serde_json::{json, Value};

use crate::functions::now_ms;
use crate::functions::world::World;
use crate::Identity;

struct Atlas {
    w: World,
    project: String,
    admin: String,
    sam: Identity,
    sam_id: String,
}

/// TS: visibleListings.test.ts:7 world(): Rohan's workspace, a project, Sam in by a code, and a folder only Rohan
/// can open.
fn atlas(name: &str) -> Atlas {
    let w = World::new(name);
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
    let project = project.as_str().unwrap().to_owned();
    let (sam, sam_id) = w.join("sam");
    let admin = w.ok(&w.owner, "folders:create", json!({ "projectId": project, "name": "Admin" }));
    let admin = admin.as_str().unwrap().to_owned();
    w.ok(&w.owner, "folders:setAccess", json!({ "folderId": admin, "members": [w.me] }));
    Atlas { w, project, admin, sam, sam_id }
}

impl Atlas {
    fn search(&self, who: &Identity, q: &str) -> Vec<Value> {
        let hits = self.w.ok(who, "search:all", json!({ "workspaceId": self.w.ws, "q": q }));
        hits.as_array().unwrap().clone()
    }

    fn doc(&self, title: &str, markdown: &str, more: Value) -> String {
        let mut doc = json!({
            "workspaceId": self.w.ws, "projectId": self.project, "title": title, "markdown": markdown,
            "createdBy": self.w.me, "updatedBy": self.w.me, "updatedAt": now_ms(), "archived": false,
        });
        for (k, v) in more.as_object().unwrap() {
            doc[k] = v.clone();
        }
        self.w.put(Table::Docs, doc)
    }

    fn channel(&self, name: &str, folder: Option<&str>) -> String {
        let mut a = json!({ "workspaceId": self.w.ws, "projectId": self.project, "name": name });
        if let Some(f) = folder {
            a["folderId"] = json!(f);
        }
        self.w.ok(&self.w.owner, "channels:create", a).as_str().unwrap().to_owned()
    }

    fn message(&self, channel: &str, body: &str) -> String {
        self.w.put(
            Table::Messages,
            json!({ "workspaceId": self.w.ws, "authorId": self.w.me, "kind": "note", "mentions": [],
                    "channelId": channel, "body": body }),
        )
    }
}

fn titles(hits: &[Value], kind: &str) -> Vec<String> {
    hits.iter().filter(|h| h["kind"] == kind).map(|h| h["title"].as_str().unwrap().to_owned()).collect()
}

fn kinds(hits: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = hits.iter().map(|h| h["kind"].as_str().unwrap().to_owned()).collect();
    out.sort();
    out
}

// TS: hub/convex/visibleListings.test.ts:23
#[test]
fn boards_in_a_folder_i_cannot_open_do_not_hide_a_board_i_can_find() {
    let x = atlas("search-boards");
    let create = |name: &str, folder: Option<&str>| {
        let mut args = json!({"workspaceId":x.w.ws,"projectId":x.project,"name":name});
        if let Some(folder) = folder {
            args["folderId"] = json!(folder);
        }
        x.w.ok(&x.w.owner, "boards:create", args)
    };
    for n in 0..6 {
        create(&format!("Plan {n}"), Some(&x.admin));
    }
    let archived = create("Archived plan", None);
    x.w.ok(&x.w.owner, "boards:update", json!({"boardId":archived,"archived":true}));
    let open = create("Plan for everyone", None);
    let loose = x.w.ok(&x.w.owner, "boards:create", json!({"workspaceId":x.w.ws,"name":"Loose plan"}));
    assert_eq!(
        x.search(&x.sam, "  PLAN ").into_iter().filter(|h| h["kind"] == "board").collect::<Vec<_>>(),
        [
            json!({"kind":"board","id":open,"title":"Plan for everyone","sub":"Vale","projectId":x.project}),
            json!({"kind":"board","id":loose,"title":"Loose plan","sub":"Canvas"}),
        ],
    );
    assert_eq!(titles(&x.search(&x.w.owner, "plan"), "board"), ["Plan 0", "Plan 1", "Plan 2", "Plan 3", "Plan 4"]);
}

// TS: hub/convex/search.ts:53 and hub/convex/lib/access.ts:570
#[test]
fn template_pages_are_searchable_where_their_database_is_visible() {
    let x = atlas("search-template");
    let database = x.w.ok(
        &x.w.owner,
        "databases:create",
        json!({"workspaceId":x.w.ws,"projectId":x.project,"folderId":x.admin,"name":"Private",
               "properties":[{"id":"title","name":"Name","type":"title"}]}),
    );
    x.w.ok(
        &x.w.owner,
        "databaseTemplates:save",
        json!({"databaseId":database,"name":"Quillwort template","values":{}}),
    );
    assert_eq!(titles(&x.search(&x.w.owner, "quillwort"), "doc"), ["Quillwort template"]);
    assert!(x.search(&x.sam, "quillwort").is_empty());
    x.w.ok(&x.w.owner, "folders:setAccess", json!({"folderId":x.admin,"members":null}));
    assert_eq!(titles(&x.search(&x.sam, "quillwort"), "doc"), ["Quillwort template"]);
}

// TS: hub/convex/visibleListings.test.ts:42
#[test]
fn search_finds_what_i_can_see_behind_ten_better_matches_i_cannot() {
    let x = atlas("search-hidden");
    let open = x.channel("open", None);
    let closed = x.channel("closed", Some(&x.admin));
    x.w.ok(&x.w.owner, "issues:create", json!({ "projectId": x.project, "title": "Budget review" }));
    x.w.ok(&x.w.owner, "issues:create", json!({ "projectId": x.project, "folderId": x.admin, "title": "Spare" }));
    x.doc("Notes", "budget for everyone", json!({}));
    x.message(&open, "budget for everyone");
    for i in 1..=10 {
        x.w.put(
            Table::Issues,
            json!({ "workspaceId": x.w.ws, "projectId": x.project, "folderId": x.admin, "status": "todo",
                    "priority": 0, "creatorId": x.w.me, "labels": [], "number": 100 + i,
                    "title": format!("Budget {i}"), "rank": i }),
        );
        x.doc(&format!("Budget {i}"), "budget budget", json!({ "folderId": x.admin }));
        x.message(&closed, "budget budget");
    }
    let hits = x.search(&x.sam, "budget");
    assert_eq!(titles(&hits, "issue"), ["Budget review"]);
    assert_eq!(titles(&hits, "doc"), ["Notes"]);
    assert_eq!(titles(&hits, "message"), ["budget for everyone"]);
    // Rohan sees them all, the first ten of each.
    let all = x.search(&x.w.owner, "budget");
    assert_eq!(titles(&all, "issue").len(), 10);
    assert_eq!(titles(&all, "message").len(), 10);
}

// TS: hub/convex/visibleListings.test.ts:66
#[test]
fn search_finds_a_doc_by_its_title_however_many_docs_came_before_it() {
    let x = atlas("search-title");
    for i in 1..=500 {
        x.doc(&format!("Other {i}"), "", json!({}));
    }
    x.doc("Budget plan", "", json!({}));
    assert_eq!(titles(&x.search(&x.sam, "budget"), "doc"), ["Budget plan"]);
}

// TS: hub/convex/folders.test.ts:66, its search part.
#[test]
fn a_restricted_folder_and_everything_in_it_is_out_of_search_for_anyone_it_does_not_name() {
    let x = atlas("search-folder");
    let (priya, priya_id) = x.w.join("priya");
    x.w.ok(&x.w.owner, "folders:setAccess", json!({ "folderId": x.admin, "members": [priya_id] }));
    let payroll = x.w.ok(
        &priya,
        "channels:create",
        json!({ "workspaceId": x.w.ws, "projectId": x.project, "folderId": x.admin, "name": "payroll" }),
    );
    x.w.ok(&priya, "issues:create", json!({ "projectId": x.project, "folderId": x.admin, "title": "Salary review" }));
    x.doc("Salaries", "", json!({ "folderId": x.admin }));
    x.w.ok(&priya, "messages:send", json!({ "channelId": payroll, "body": "salary bands are in" }));
    for who in [&priya, &x.w.owner] {
        assert_eq!(kinds(&x.search(who, "Admin")), ["folder"]);
        assert_eq!(kinds(&x.search(who, "salary")), ["issue", "message"]);
    }
    for q in ["salary", "Salaries", "Admin"] {
        assert_eq!(x.search(&x.sam, q), Vec::<Value>::new(), "{q}");
    }
    // Opened to everyone, it is all found again.
    x.w.ok(&x.w.owner, "folders:setAccess", json!({ "folderId": x.admin, "members": null }));
    assert_eq!(kinds(&x.search(&x.sam, "Salaries")), ["doc"]);
}

// TS: hub/convex/search.ts:39-128, the shape of each kind of hit.
#[test]
fn each_hit_says_where_it_is() {
    let x = atlas("search-shapes");
    let sub =
        x.w.ok(&x.w.owner, "folders:create", json!({ "projectId": x.project, "parentId": x.admin, "name": "Ledger" }));
    let issue = x.w.ok(&x.w.owner, "issues:create", json!({ "projectId": x.project, "title": "Ledger totals" }));
    let doc = x.doc("Ledger notes", "", json!({}));
    let loose = x.w.put(
        Table::Docs,
        json!({ "workspaceId": x.w.ws, "title": "Ledger loose", "markdown": "", "createdBy": x.w.me, "archived": false }),
    );
    let sam_id = &x.sam_id;
    let root = x.message(&x.w.general, &format!("the ledger\n\n  is  <@{sam_id}>'s and <@{}>'s", "k".repeat(32)));
    x.w.patch(Table::Messages, &root, json!({ "mentions": [sam_id] }));
    // Its author has gone since.
    let gone = x.w.add_agent("gone@mac");
    x.w.app.store.write(|w| w.delete(Table::Members, &gone)).unwrap();
    let reply = x.w.put(
        Table::Messages,
        json!({ "workspaceId": x.w.ws, "authorId": gone, "kind": "note", "mentions": [], "channelId": x.w.general,
                "parentId": root, "body": format!("ledger {}", "x".repeat(200)) }),
    );
    let hits = x.search(&x.w.owner, "  ledger ");
    let of = |id: &str| hits.iter().find(|h| h["id"] == id).cloned().unwrap_or_else(|| panic!("{id} in {hits:?}"));
    let sub_of_issue = format!("{} · Vale", issue["key"].as_str().unwrap());
    assert_eq!(
        of(issue["id"].as_str().unwrap()),
        json!({ "kind": "issue", "id": issue["id"], "title": "Ledger totals", "sub": sub_of_issue, "projectId": x.project })
    );
    assert_eq!(
        of(&doc),
        json!({ "kind": "doc", "id": doc, "title": "Ledger notes", "sub": "Vale", "projectId": x.project })
    );
    assert_eq!(of(&loose), json!({ "kind": "doc", "id": loose, "title": "Ledger loose", "sub": "Doc" }));
    assert_eq!(
        of(sub.as_str().unwrap()),
        json!({ "kind": "folder", "id": sub, "title": "Ledger", "sub": "Vale / Admin", "projectId": x.project })
    );
    assert_eq!(
        of(&root),
        json!({ "kind": "message", "id": root, "title": "the ledger is @Sam's and @someone's", "sub": "Rohan · #general",
                "channelId": x.w.general, "threadId": root })
    );
    let long = of(&reply);
    assert_eq!(long["title"].as_str().unwrap().encode_utf16().count(), 120);
    assert_eq!((&long["sub"], &long["threadId"]), (&json!("someone · #general"), &json!(root)));
}

// TS: hub/convex/search.ts:27, :53 and :101
#[test]
fn short_words_strangers_archived_channels_and_row_pages_find_nothing() {
    let x = atlas("search-nothing");
    x.doc("Kestrel", "kestrel", json!({ "databaseRowId": "x" }));
    x.doc("Kestrel old", "kestrel", json!({ "archived": true }));
    let quiet = x.channel("quiet", None);
    x.message(&quiet, "kestrel sighting");
    x.w.ok(&x.w.owner, "channels:setArchived", json!({ "channelId": quiet, "archived": true }));
    assert!(x.search(&x.w.owner, "kestrel").is_empty());
    x.doc("Owl", "", json!({}));
    assert!(x.search(&x.w.owner, " o ").is_empty());
    let stranger = crate::functions::world::person("zed");
    x.w.ok(&stranger, "users:ensure", json!({}));
    assert!(x.search(&stranger, "owl").is_empty());
}

// TS: hub/convex/databaseAgent.test.ts:203, for a database in a project (lib/databaseComputed.ts:169 the url).
#[test]
fn a_database_row_is_found_with_its_url() {
    let x = atlas("search-row");
    let database = x.w.put(
        Table::Databases,
        json!({ "workspaceId": x.w.ws, "projectId": x.project, "name": "Leads",
                "properties": [{ "id": "t", "name": "Name", "type": "title" }], "archived": false }),
    );
    let row = x.w.put(
        Table::DatabaseRows,
        json!({ "workspaceId": x.w.ws, "databaseId": database, "values": { "t": "Riverboat" },
                "searchText": "Riverboat", "editedAt": now_ms(), "archived": false }),
    );
    let hits = x.search(&x.w.owner, "river");
    let found = hits.iter().find(|h| h["kind"] == "row").unwrap();
    assert_eq!(
        found,
        &json!({ "kind": "row", "id": row, "title": "Riverboat", "sub": "Vale", "projectId": x.project,
                 "url": format!("/w/{}/p/{}/databases/{database}/rows/{row}", x.w.ws, x.project) })
    );
}

/// A page behind a table's row is found by its words, among pages that are behind none. Those are not read.
#[test]
fn a_search_reads_the_words_of_no_page_but_one_behind_a_row() {
    let x = atlas("search-row-page");
    let database = x.w.put(
        Table::Databases,
        json!({ "workspaceId": x.w.ws, "projectId": x.project, "name": "Leads",
                "properties": [{ "id": "t", "name": "Name", "type": "title" }], "archived": false }),
    );
    let row = x.w.put(
        Table::DatabaseRows,
        json!({ "workspaceId": x.w.ws, "databaseId": database, "values": { "t": "Arlo Finch" },
                "searchText": "Arlo Finch", "editedAt": now_ms(), "archived": false }),
    );
    let behind = x.doc("Arlo Finch", "Asked about the quartzline", json!({ "databaseRowId": row }));
    x.w.patch(Table::DatabaseRows, &row, json!({ "pageId": behind }));
    let words = "quartzline and many other words ".repeat(1000);
    for i in 0..30 {
        x.doc(&format!("Report {i}"), &words, json!({}));
    }
    let (hits, read) = krnl_store::test_support::decoded(|| x.search(&x.w.owner, "quartzline"));
    assert_eq!(titles(&hits, "row"), ["Arlo Finch"]);
    assert_eq!(titles(&hits, "doc").len(), 10);
    assert!(read < words.len(), "{read} bytes read, where one page has {}", words.len());
}

// TS: hub/convex/visibleListings.test.ts:88
#[test]
fn a_name_is_found_by_its_words_in_any_order() {
    let x = atlas("search-words");
    let (ws, owner) = (&x.w.ws, &x.w.owner);
    x.doc("Launch plan for spring", "", json!({}));
    x.w.ok(owner, "boards:create", json!({ "workspaceId": ws, "name": "Launch plan map" }));
    x.w.ok(owner, "databases:create", json!({ "workspaceId": ws, "name": "Launch plan costs" }));
    x.w.ok(owner, "folders:create", json!({ "projectId": x.project, "name": "Launch plan drafts" }));
    let found = |q: &str| {
        let mut names: Vec<_> = x.search(owner, q).iter().map(|h| h["title"].as_str().unwrap().to_owned()).collect();
        names.sort();
        names
    };
    let all = ["Launch plan costs", "Launch plan drafts", "Launch plan for spring", "Launch plan map"];
    assert_eq!(found("plan  launch"), all);
    assert_eq!(found("Launch plan"), all);
    // Every word has to be there.
    assert_eq!(found("map launch"), ["Launch plan map"]);
    assert_eq!(found("plan winter"), [""; 0]);
}

#[test]
fn search_puts_an_exact_title_first_and_keeps_the_order_of_the_other_hits() {
    let x = atlas("search-exact");
    x.w.ok(&x.w.owner, "issues:create", json!({ "projectId": x.project, "title": "Mac walk test issue" }));
    x.doc("Revision test", "", json!({}));
    x.doc("Notes", "revision test", json!({}));
    let hits = x.search(&x.w.owner, "  rEvIsIoN TeSt  ");
    let titles: Vec<_> = hits.iter().map(|h| h["title"].as_str().unwrap()).collect();
    assert_eq!(titles, ["Revision test", "Mac walk test issue", "Notes"]);
}

// F06: an issue by its key, written as people write it, first, and only for whoever may see it.
#[test]
fn an_issue_key_finds_its_issue_first_however_it_is_written() {
    let x = atlas("search-key");
    let first = x.w.ok(&x.w.owner, "issues:create", json!({ "projectId": x.project, "title": "Header overlaps" }));
    let second = x.w.ok(&x.w.owner, "issues:create", json!({ "projectId": x.project, "title": "Footer links" }));
    // Another issue whose title has words the key's parts start with comes after the issue the key names.
    x.w.ok(&x.w.owner, "issues:create", json!({ "projectId": x.project, "title": "2 footers on the page" }));
    let key = second["key"].as_str().unwrap().to_owned();
    let (project_key, number) = key.split_once('-').unwrap();
    assert_eq!(number, "2", "{key}");
    for q in [key.clone(), key.to_lowercase(), format!("{project_key} {number}"), format!(" {project_key}{number} ")] {
        let hits = x.search(&x.w.owner, &q);
        assert_eq!(hits[0]["id"], second["id"], "{q}: {hits:?}");
        assert_eq!(hits[0]["kind"], "issue");
        assert_eq!(hits.iter().filter(|h| h["id"] == second["id"]).count(), 1, "{q}: listed once");
    }
    let hits = x.search(&x.w.owner, &format!("{project_key}-1"));
    assert_eq!(hits[0]["id"], first["id"]);
    // A key no issue has finds no issue by key.
    assert!(x
        .search(&x.w.owner, &format!("{project_key}-99"))
        .iter()
        .all(|h| h["kind"] != "issue" || h["id"] != first["id"]));
    // An issue in a folder Sam cannot open stays out, by key as by title.
    let hidden = x.w.ok(
        &x.w.owner,
        "issues:create",
        json!({ "projectId": x.project, "folderId": x.admin, "title": "Salary bands" }),
    );
    let hidden_key = hidden["key"].as_str().unwrap();
    assert_eq!(x.search(&x.w.owner, hidden_key)[0]["id"], hidden["id"]);
    assert!(x.search(&x.sam, hidden_key).iter().all(|h| h["id"] != hidden["id"]));
}

// F06: emoji are not words to the search indexes, so a query of emoji alone reads issue and page titles instead.
#[test]
fn an_emoji_finds_the_issues_and_pages_whose_titles_hold_it() {
    let x = atlas("search-emoji");
    let issue = x.w.ok(&x.w.owner, "issues:create", json!({ "projectId": x.project, "title": "Launch day 🚀" }));
    x.w.ok(&x.w.owner, "issues:create", json!({ "projectId": x.project, "title": "Launch day" }));
    let doc = x.doc("🚀 Rocket notes", "", json!({}));
    let hidden = x.w.ok(
        &x.w.owner,
        "issues:create",
        json!({ "projectId": x.project, "folderId": x.admin, "title": "Secret 🚀 plan" }),
    );
    let hits = x.search(&x.w.owner, "🚀");
    assert_eq!(titles(&hits, "issue"), ["Secret 🚀 plan", "Launch day 🚀"]);
    assert_eq!(titles(&hits, "doc"), ["🚀 Rocket notes"]);
    let sams = x.search(&x.sam, " 🚀 ");
    assert!(sams.iter().any(|h| h["id"] == issue["id"]) && sams.iter().any(|h| h["id"] == doc));
    assert!(sams.iter().all(|h| h["id"] != hidden["id"]), "{sams:?}");
    // Punctuation alone still finds nothing, as on today's backend.
    x.w.ok(&x.w.owner, "issues:create", json!({ "projectId": x.project, "title": "Why?!" }));
    assert!(x.search(&x.w.owner, "?!").is_empty());
}

// F06: a database by its name, listed with the rows, linking the database, where the member may see it.
#[test]
fn a_database_is_found_by_its_name_with_a_link_to_it() {
    let x = atlas("search-database");
    let put = |name: &str, more: Value| {
        let mut d = json!({ "workspaceId": x.w.ws, "projectId": x.project, "name": name,
                            "properties": [{ "id": "t", "name": "Name", "type": "title" }], "archived": false });
        for (k, v) in more.as_object().unwrap() {
            d[k] = v.clone();
        }
        x.w.put(Table::Databases, d)
    };
    let tasks = put("Imported tasks", json!({}));
    put("Imported old tasks", json!({ "archived": true }));
    let loose = x.w.put(
        Table::Databases,
        json!({ "workspaceId": x.w.ws, "name": "Launch tasks", "properties": [], "archived": false }),
    );
    let hidden = put("Imported salaries", json!({ "folderId": x.admin }));
    let hits = x.search(&x.w.owner, "Imported tasks");
    let found = hits.iter().find(|h| h["id"] == tasks).unwrap_or_else(|| panic!("{hits:?}"));
    assert_eq!(
        found,
        &json!({ "kind": "row", "id": tasks, "title": "Imported tasks", "sub": "Database · Vale", "projectId": x.project,
                 "url": format!("/w/{}/p/{}/databases/{tasks}", x.w.ws, x.project) })
    );
    assert_eq!(found, &hits[0], "an exact name comes first");
    let launch = x.search(&x.w.owner, "launch tasks");
    assert_eq!(
        launch.iter().find(|h| h["id"] == loose).unwrap(),
        &json!({ "kind": "row", "id": loose, "title": "Launch tasks", "sub": "Database",
                 "url": format!("/w/{}/databases/{loose}", x.w.ws) })
    );
    let imported = x.search(&x.w.owner, "imported");
    assert_eq!(titles(&imported, "row"), ["Imported salaries", "Imported tasks"], "no archived database");
    assert!(x.search(&x.sam, "imported").iter().all(|h| h["id"] != hidden), "nor one in a folder Sam cannot open");
}

// F06: row pages and archived databases are passed over without counting towards the title budget, so a page or a
// database older than thousands of them is still found.
#[test]
fn an_old_page_or_database_is_found_behind_thousands_of_row_pages_and_archived_databases() {
    let x = atlas("search-budget");
    let page = x.doc("🚀 Rocket notes", "", json!({}));
    let tasks = x.w.put(
        Table::Databases,
        json!({ "workspaceId": x.w.ws, "projectId": x.project, "name": "Imported tasks", "properties": [],
                "archived": false }),
    );
    x.w.app
        .store
        .write(|w| {
            for n in 0..2001 {
                w.insert(
                    Table::Docs,
                    crate::functions::fields(json!({
                        "workspaceId": x.w.ws, "projectId": x.project, "title": format!("Row {n} 🚀"),
                        "markdown": "", "databaseRowId": format!("r{n}"), "createdBy": x.w.me,
                        "updatedBy": x.w.me, "updatedAt": now_ms(), "archived": false,
                    })),
                )?;
                w.insert(
                    Table::Databases,
                    crate::functions::fields(json!({
                        "workspaceId": x.w.ws, "projectId": x.project, "name": format!("Imported tasks {n}"),
                        "properties": [], "archived": true,
                    })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let rockets = x.search(&x.w.owner, "🚀");
    assert_eq!(rockets.iter().filter(|h| h["kind"] == "doc").map(|h| &h["id"]).collect::<Vec<_>>(), [&json!(page)]);
    let imported = x.search(&x.w.owner, "imported tasks");
    assert_eq!(imported.iter().filter(|h| h["kind"] == "row").map(|h| &h["id"]).collect::<Vec<_>>(), [&json!(tasks)]);
}
