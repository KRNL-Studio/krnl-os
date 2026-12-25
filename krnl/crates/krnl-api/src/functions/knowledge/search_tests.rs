//! knowledge.test.ts's search, fetch and library tests, and the agent API's knowledge reads, on a
//! real store. Pages are put in the store as today's tests insert them with `t.run`, or as
//! importDocument leaves them.
//!
//! Ported (TS: hub/convex/knowledge.test.ts): 61 corpus traversal, 112 citation access (without
//! its board part; its details and exportPage parts are in write_tests.rs), 201 child folder
//! filtering, 349 local wrappers (search, fetch and docs_page; doc_revisions and doc_metadata are in
//! write_tests.rs), 481 title lookup (doc_read; doc_write is another track's), 749 matching-token
//! snippets, 938 cross-feature ranking, 1005 body snippets, 1016 filled library pages, 1062 project
//! scope, 1147 hidden-match starvation, and 1203 candidate pools (its page and isDone; the read
//! counts instrument Convex's query builder).

use krnl_core::{AppError, Table};
use serde_json::{json, Value};

use super::agent;
use crate::functions::agent_api::{tests::World as Agents, Args};
use crate::functions::now_ms;
use crate::functions::world::World;
use crate::rpc::Ctx;
use crate::Identity;

struct Library {
    w: World,
    project: String,
    folder: String,
    priya: (Identity, String),
    sam: (Identity, String),
}

/// TS: knowledge.test.ts:14 world(): Rohan's workspace with a project, Priya and Sam in it, and a
/// folder only Priya (and Rohan, its owner) can open.
fn library(name: &str) -> Library {
    let w = World::new(name);
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Research" }));
    let project = project.as_str().unwrap().to_owned();
    let priya = w.join("priya");
    let sam = w.join("sam");
    let folder = w.ok(&w.owner, "folders:create", json!({ "projectId": project, "name": "Private" }));
    let folder = folder.as_str().unwrap().to_owned();
    w.ok(&w.owner, "folders:setAccess", json!({ "folderId": folder, "members": [priya.1] }));
    Library { w, project, folder, priya, sam }
}

impl Library {
    /// A page as importDocument leaves one: in the project, by Rohan, at revision 1.
    fn page(&self, title: &str, markdown: &str, more: Value) -> String {
        let mut doc = json!({
            "workspaceId": self.w.ws, "projectId": self.project, "title": title, "markdown": markdown,
            "createdBy": self.w.me, "updatedBy": self.w.me, "updatedAt": now_ms(), "archived": false, "revision": 1,
        });
        for (k, v) in more.as_object().unwrap() {
            if v.is_null() {
                doc.as_object_mut().unwrap().remove(k);
            } else {
                doc[k] = v.clone();
            }
        }
        self.w.put(Table::Docs, doc)
    }

    fn search(&self, who: &Identity, args: Value) -> Result<Value, String> {
        let mut a = json!({ "workspaceId": self.w.ws, "paginationOpts": { "numItems": 10, "cursor": null } });
        for (k, v) in args.as_object().unwrap() {
            a[k] = v.clone();
        }
        self.w.call(who, "knowledge:search", a).map_err(|e| e.to_string())
    }

    /// TS: knowledge.test.ts:41 allSearch: every page, seven at a time, each cursor new.
    fn all(&self, who: &Identity, args: Value) -> Vec<Value> {
        let mut args = args;
        if args.get("projectId").is_none() {
            args["workspace"] = json!(true);
        }
        let mut hits = Vec::new();
        let mut cursor = Value::Null;
        let mut seen = std::collections::HashSet::new();
        for _ in 0..1000 {
            let mut a = args.clone();
            a["paginationOpts"] = json!({ "numItems": 7, "cursor": cursor });
            let got = self.search(who, a).unwrap();
            let page = got["page"].as_array().unwrap();
            assert!(page.len() <= 7);
            hits.extend(page.iter().cloned());
            if got["isDone"] == true {
                return hits;
            }
            let next = got["continueCursor"].as_str().unwrap().to_owned();
            assert!(!next.is_empty() && seen.insert(next.clone()));
            cursor = json!(next);
        }
        panic!("Search did not finish");
    }
}

fn ids(hits: &[Value]) -> Vec<String> {
    hits.iter().map(|h| h["id"].as_str().unwrap().to_owned()).collect()
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

// TS: hub/convex/knowledge.test.ts, "board search reads snapshots at the accepted nesting limit".
#[test]
fn board_search_reads_deep_snapshots_and_pending_text() {
    let l = library("search-deep-board");
    let w = &l.w;
    let snapshot = format!(
        r#"{{"cards":[{{"id":"card","components":[{{"id":"text","type":"text","text":"Cobalt survey"}}]}}],"metadata":{}0{}}}"#,
        "[".repeat(200),
        "]".repeat(200),
    );
    let board = w.ok(
        &w.owner,
        "boards:create",
        json!({"workspaceId": w.ws, "projectId": l.project, "name": "Deep board", "board": snapshot}),
    );
    let by = &l.sam.0;
    let search = |q| l.all(by, json!({"q": q, "type": "board"}));
    let hits = search("cobalt");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["id"], board);
    assert_eq!(hits[0]["citation"]["title"], "Deep board");
    assert!(l.all(by, json!({"q": "unrelated"})).is_empty());
    w.ok(
        &w.owner,
        "boards:appendOps",
        json!({"boardId": board, "ops": [{
            "hid": "edit", "label": "Edit", "op": r#"{"type":"patchComponent","cardId":"card","cmpId":"text","patch":{"text":"Golden survey"}}"#,
            "inv": r#"{"type":"noop"}"#,
        }]}),
    );
    assert!(search("cobalt").is_empty());
    let hits = search("golden");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["id"], board);
    assert_eq!(hits[0]["snippet"], "Golden survey");
}

// TS: hub/convex/knowledge.test.ts:61
#[test]
fn search_traverses_the_full_corpus_without_duplicate_or_discarded_matches_with_bound_cursors() {
    let l = library("search-corpus");
    let mut expected = Vec::new();
    for i in 0..237 {
        let body = if i % 2 == 1 { "riverboat forecasting" } else { "Nonmatching content" };
        let id = l.page(&format!("Planning {i}"), body, json!({}));
        if i % 2 == 1 {
            expected.push(id);
        }
    }
    let owner = l.w.owner.clone();
    let hits = l.all(&owner, json!({ "q": "RIVER fore", "type": "doc" }));
    assert_eq!(sorted(ids(&hits)), sorted(expected.clone()));
    assert_eq!(ids(&hits).into_iter().collect::<std::collections::HashSet<_>>().len(), hits.len());
    for hit in &hits {
        let id = hit["id"].as_str().unwrap();
        assert!(hit["snippet"].as_str().unwrap().contains("riverboat"));
        assert_eq!(hit["citation"]["id"], id);
        assert!(hit["url"].as_str().unwrap().ends_with(id));
    }
    assert!(l.all(&owner, json!({ "q": "iverboat", "type": "doc" })).is_empty());
    let first = l.search(
        &owner,
        json!({ "workspace": true, "q": "river", "paginationOpts": { "numItems": 1, "cursor": null } }),
    );
    let cursor = first.unwrap()["continueCursor"].clone();
    let reuse = |who: &Identity, q: &str| {
        l.search(who, json!({ "workspace": true, "q": q, "paginationOpts": { "numItems": 1, "cursor": cursor } }))
    };
    assert!(reuse(&owner, "forecast").unwrap_err().contains("Invalid knowledge cursor"));
    assert!(reuse(&l.sam.0, "river").unwrap_err().contains("Invalid knowledge cursor"));
    let big = l.search(
        &owner,
        json!({ "workspace": true, "q": "river", "paginationOpts": { "numItems": 101, "cursor": null } }),
    );
    assert!(big.unwrap_err().contains("Page size"));
}

// TS: hub/convex/knowledge.test.ts:112. Its board, knowledge.details and exportPage parts await
// those ports.
#[test]
fn shared_search_checks_each_feature_project_and_inherited_folder_before_returning_a_citation() {
    let l = library("search-citations");
    let w = &l.w;
    let parent = l.page("Cobalt private", "Initial content", json!({ "folderId": l.folder, "createdBy": l.priya.1 }));
    let child = l.page("Cobalt child", "Initial content", json!({ "parentId": parent }));
    let visible = l.page("Cobalt public", "Initial content", json!({}));
    let private = w.ok(
        &l.priya.0,
        "channels:create",
        json!({ "workspaceId": w.ws, "projectId": l.project, "folderId": l.folder, "name": "private" }),
    );
    w.ok(&l.priya.0, "messages:send", json!({ "channelId": private, "body": "cobalt hidden chat" }));
    let public = w.ok(&w.owner, "channels:create", json!({ "workspaceId": w.ws, "name": "public" }));
    let message = w.ok(&w.owner, "messages:send", json!({ "channelId": public, "body": "cobalt public chat" }));
    let issue = w.ok(
        &w.owner,
        "issues:create",
        json!({ "projectId": l.project, "title": "Ticket", "description": "Cobalt only in description" }),
    );
    let hidden_issue = w.ok(
        &l.priya.0,
        "issues:create",
        json!({ "projectId": l.project, "folderId": l.folder, "title": "Cobalt private ticket" }),
    );
    let hits = l.all(&l.sam.0, json!({ "q": "cobalt" }));
    let message = message.as_str().map(str::to_owned).unwrap_or_else(|| message["id"].as_str().unwrap().to_owned());
    let issue = issue["id"].as_str().unwrap().to_owned();
    assert_eq!(sorted(ids(&hits)), sorted(vec![visible, message.clone(), issue]));
    let mut kinds: Vec<&str> = hits.iter().map(|h| h["type"].as_str().unwrap()).collect();
    kinds.sort();
    assert_eq!(kinds, ["doc", "issue", "message"]);
    assert!(!ids(&hits).contains(&child));
    assert!(!ids(&hits).contains(&hidden_issue["id"].as_str().unwrap().to_owned()));
    let in_project = l.all(&l.sam.0, json!({ "projectId": l.project, "q": "cobalt" }));
    assert!(!ids(&in_project).contains(&message));
    // Priya sees her folder: the private page, its child, her chat and her ticket.
    let hers = ids(&l.all(&l.priya.0, json!({ "q": "cobalt" })));
    assert!(hers.contains(&parent) && hers.contains(&child));
    assert_eq!(hers.len(), 7, "{hers:?}");
}

// TS: hub/convex/knowledge.test.ts:201
#[test]
fn page_filtering_follows_a_child_folder_even_when_its_parent_is_outside_this_page() {
    let l = library("library-child-folder");
    let w = &l.w;
    let parent = l.page("Knowledge page", "Initial content", json!({ "folderId": l.folder }));
    let child = l.page(
        "Child",
        "Initial content",
        json!({ "parentId": parent, "docType": "procedure", "tags": ["guide"], "reviewDueAt": 123 }),
    );
    let first = w.ok(
        &w.owner,
        "knowledge:page",
        json!({ "workspaceId": w.ws, "projectId": l.project, "folderIds": [l.folder], "docType": "procedure",
                "tag": "guide", "paginationOpts": { "numItems": 1, "cursor": null } }),
    );
    let page = first["page"].as_array().unwrap();
    assert_eq!(ids_of(page), [child.as_str()]);
    assert_eq!(page[0]["effectiveFolderId"], l.folder);
    assert!(["blocks", "markdown", "searchTail"].iter().all(|words| page[0].get(words).is_none()));
    assert_eq!(page[0]["reviewDueAt"], 123);
    assert_eq!(page[0]["updatedByLabel"], "Rohan");
    assert_eq!(
        (&page[0]["docType"], &page[0]["status"], &page[0]["shownStatus"]),
        (&json!("procedure"), &json!("draft"), &json!("draft"))
    );
    let cursor = first["continueCursor"].clone();
    let refused = w.refused(
        &w.owner,
        "knowledge:page",
        json!({ "workspaceId": w.ws, "projectId": l.project, "folderId": null,
                "paginationOpts": { "numItems": 1, "cursor": cursor } }),
    );
    assert!(refused.contains("Invalid knowledge cursor"), "{refused}");
    // Sam is not let into the folder, so neither page is listed for him.
    let his = w.ok(
        &l.sam.0,
        "knowledge:page",
        json!({ "workspaceId": w.ws, "projectId": l.project, "paginationOpts": { "numItems": 10, "cursor": null } }),
    );
    assert_eq!(his["page"], json!([]));
    assert_eq!(his["isDone"], true);
}

/// The library says what pages are called and how they are filed. It once read all their words for that, twice over.
#[test]
fn a_library_page_does_not_read_the_words_of_its_pages() {
    let l = library("library-words");
    let pages: Vec<String> = (0..4).map(|n| l.page(&format!("Page {n}"), "Short", json!({}))).collect();
    let list = || {
        let ask = json!({ "workspaceId": l.w.ws, "paginationOpts": { "numItems": 10, "cursor": null } });
        let (got, read) = krnl_store::test_support::decoded(|| l.w.ok(&l.w.owner, "knowledge:page", ask));
        assert_eq!(ids_of(got["page"].as_array().unwrap()), pages.iter().rev().collect::<Vec<_>>());
        read
    };
    let short = list();
    for id in &pages {
        l.w.patch(Table::Docs, id, json!({ "markdown": "word ".repeat(50_000), "searchTail": "tail ".repeat(10_000) }));
    }
    let long = list();
    assert!(long < short + 2_000, "{long} bytes for long pages, {short} for short ones");
}

fn ids_of(page: &[Value]) -> Vec<&str> {
    page.iter().map(|d| d["_id"].as_str().unwrap()).collect()
}

// TS: hub/convex/knowledge.test.ts:749
#[test]
fn search_snippets_quote_a_matching_token_instead_of_an_earlier_substring_in_an_unrelated_word() {
    let l = library("search-token-snippet");
    let doc = l.page("Driver guidance", &format!("{}\n\nRiver policy evidence", "driver ".repeat(100)), json!({}));
    let hits = l.all(&l.w.owner, json!({ "q": "river", "type": "doc" }));
    assert_eq!(ids(&hits), [doc]);
    assert!(hits[0]["snippet"].as_str().unwrap().contains("River policy evidence"));
}

// TS: hub/convex/knowledge.test.ts:938. Approval is set on the row: updateMetadata is not ported.
#[test]
fn one_search_ranks_approved_documents_first_across_documents_issues_and_chat_and_fetch_reads_any_hit() {
    let l = library("search-ranking");
    let w = &l.w;
    let draft = l.page("Pricing notes", "zeppelin pricing draft", json!({}));
    let approved = l.page("Zeppelin pricing", "final zeppelin pricing", json!({ "status": "approved", "revision": 3 }));
    w.ok(&w.owner, "issues:create", json!({ "projectId": l.project, "title": "Fix zeppelin pricing page" }));
    let hidden = l.page("Zeppelin secret", "zeppelin pricing secret", json!({ "folderId": l.folder }));
    let channel = w
        .app
        .store
        .read(|r| r.first(Table::Channels, &[("workspaceId", json!(w.ws)), ("projectId", json!(l.project))]))
        .unwrap()
        .unwrap();
    let channel = channel["_id"].as_str().unwrap().to_owned();
    // Older chat than any scan window still comes back through the full-text index.
    for i in 0..300 {
        w.put(
            Table::Messages,
            json!({ "workspaceId": w.ws, "channelId": channel, "authorId": w.me, "body": format!("filler {i}"),
                    "kind": "note", "mentions": [] }),
        );
    }
    let message = w.ok(
        &w.owner,
        "messages:send",
        json!({ "channelId": channel, "body": "We agreed zeppelin pricing stays at five" }),
    );
    let message = message.as_str().map(str::to_owned).unwrap_or_else(|| message["id"].as_str().unwrap().to_owned());
    let result = l.search(&w.owner, json!({ "workspace": true, "q": "zeppelin pricing" })).unwrap();
    assert_eq!(result["isDone"], true);
    let page = result["page"].as_array().unwrap().clone();
    let all = ids(&page);
    assert_eq!(all[0], approved);
    assert!(all.contains(&draft) && all.contains(&message));
    let mut kinds: Vec<&str> = page.iter().map(|h| h["type"].as_str().unwrap()).collect();
    kinds.sort();
    assert_eq!(kinds, ["doc", "doc", "doc", "issue", "message"]);
    assert_eq!(
        page[0]["citation"],
        json!({ "id": approved, "url": page[0]["url"], "title": "Zeppelin pricing", "revision": 3 })
    );
    // Sam is not in the private folder: the hidden page is neither listed nor fetchable.
    let his =
        ids(l.search(&l.sam.0, json!({ "workspace": true, "q": "zeppelin" })).unwrap()["page"].as_array().unwrap());
    assert!(!his.contains(&hidden) && his.contains(&approved));
    let paged = l
        .search(
            &w.owner,
            json!({ "workspace": true, "q": "zeppelin pricing", "paginationOpts": { "numItems": 2, "cursor": null } }),
        )
        .unwrap();
    let rest = l
        .search(
            &w.owner,
            json!({ "workspace": true, "q": "zeppelin pricing",
                    "paginationOpts": { "numItems": 10, "cursor": paged["continueCursor"] } }),
        )
        .unwrap();
    let mut both = ids(paged["page"].as_array().unwrap());
    both.extend(ids(rest["page"].as_array().unwrap()));
    assert_eq!(both, all);
    let sam = w.app.store.read(|r| r.get(Table::Members, &l.sam.1)).unwrap().unwrap();
    let ctx = Ctx::new(&w.app, &l.sam.0);
    let fetch = |id: &str| w.app.store.read(|r| Ok(super::search::fetch_for(&ctx, r, &sam, id))).unwrap();
    let fetched = fetch(&format!("message:{message}")).unwrap().into_inner();
    assert!(fetched["text"].as_str().unwrap().contains("five"));
    let refused = fetch(&format!("doc:{hidden}")).unwrap_err();
    assert!(matches!(&refused, AppError::App { message, .. } if message.contains("not visible")), "{refused}");
    // A page's id alone fetches the page, as its Markdown.
    let page = fetch(&approved).unwrap().into_inner();
    assert_eq!(page["text"], "# Zeppelin pricing\n\nfinal zeppelin pricing");
    assert!(fetch(&format!("board:{approved}")).is_err());
}

// TS: hub/convex/knowledge.test.ts:1005
#[test]
fn snippets_quote_the_body_rather_than_repeat_a_title_heading() {
    let l = library("search-title-heading");
    l.page("Launch plan", "# Launch plan\n\nWe launch the kestrel pilot in March.", json!({}));
    let got = l.search(&l.w.owner, json!({ "workspace": true, "q": "launch" })).unwrap();
    let hit = &got["page"][0];
    assert_eq!(hit["title"], "Launch plan");
    let snippet = hit["snippet"].as_str().unwrap();
    assert!(snippet.contains("We launch the kestrel pilot"), "{snippet}");
    assert!(!snippet.starts_with("Launch plan"), "{snippet}");
}

// TS: hub/convex/knowledge.test.ts:1016
#[test]
fn library_pages_are_filled_with_matching_documents_not_a_fixed_slice_that_filters_thin_out() {
    let l = library("library-filled");
    let w = &l.w;
    let elsewhere = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Elsewhere" }));
    let elsewhere = elsewhere.as_str().unwrap().to_owned();
    let mut approved = Vec::new();
    for i in 0..7 {
        approved.push(l.page(&format!("Library approved {i}"), "Library body", json!({ "status": "approved" })));
    }
    // Newer than every approved page, and in another project: the old walk returned these as empty pages.
    for i in 0..150 {
        l.page(&format!("Library draft {i}"), "Library body", json!({ "status": "draft", "projectId": elsewhere }));
    }
    let walk = |args: Value| {
        let mut out: Vec<String> = Vec::new();
        let mut cursor = Value::Null;
        for _ in 0..200 {
            let mut a = args.clone();
            a["workspaceId"] = json!(w.ws);
            a["paginationOpts"] = json!({ "numItems": 2, "cursor": cursor });
            let got = w.ok(&w.owner, "knowledge:page", a);
            let page = got["page"].as_array().unwrap();
            assert!(!(page.is_empty() && got["isDone"] == false));
            out.extend(ids_of(page).into_iter().map(str::to_owned));
            if got["isDone"] == true {
                return out;
            }
            cursor = got["continueCursor"].clone();
        }
        panic!("Library walk did not finish");
    };
    let want = sorted(approved.clone());
    assert_eq!(sorted(walk(json!({ "projectId": l.project, "status": "approved", "archived": false }))), want);
    assert_eq!(sorted(walk(json!({ "projectId": l.project, "archived": false }))), want);
    let drafts = walk(json!({ "projectId": elsewhere, "status": "draft", "archived": false }));
    assert_eq!(drafts.len(), 150);
    assert_eq!(drafts.iter().collect::<std::collections::HashSet<_>>().len(), 150);
}

// TS: hub/convex/knowledge.test.ts:1062
#[test]
fn search_is_scoped_to_the_project_unless_the_whole_workspace_is_asked_for_and_hits_name_their_project_and_folder() {
    let l = library("search-scope");
    let w = &l.w;
    let elsewhere = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Elsewhere" }));
    let here = l.page("Zinc here", "zinc note", json!({ "folderId": l.folder }));
    let there = l.page("Zinc there", "zinc note", json!({ "projectId": elsewhere }));
    let scoped = l.search(&w.owner, json!({ "projectId": l.project, "q": "zinc", "type": "doc" })).unwrap();
    assert_eq!(ids(scoped["page"].as_array().unwrap()), std::slice::from_ref(&here));
    assert_eq!(scoped["page"][0]["projectId"], l.project);
    assert_eq!(scoped["page"][0]["folderId"], l.folder);
    let wide = l.search(&w.owner, json!({ "workspace": true, "q": "zinc", "type": "doc" })).unwrap();
    assert_eq!(sorted(ids(wide["page"].as_array().unwrap())), sorted(vec![here, there]));
    assert!(l.search(&w.owner, json!({ "q": "zinc" })).unwrap_err().contains("Search a project"));
    let both = l.search(&w.owner, json!({ "projectId": l.project, "workspace": true, "q": "zinc" }));
    assert!(both.unwrap_err().contains("not both"));
    // No words to search for: an empty, finished page.
    let none = l.search(&w.owner, json!({ "workspace": true, "q": " !? " })).unwrap();
    assert_eq!(none, json!({ "page": [], "isDone": true, "continueCursor": "" }));
}

// TS: hub/convex/knowledge.test.ts:1147
#[test]
fn restricted_matches_cannot_starve_a_readable_older_match_out_of_search() {
    let l = library("search-starvation");
    let readable = l.page("Readable", "Quartzline notes", json!({ "updatedAt": 1, "status": "draft" }));
    // Newer than the readable page and in a folder Sam cannot read: they fill the first candidate pool.
    for i in 0..300 {
        l.page(&format!("Restricted {i}"), "Quartzline notes", json!({ "folderId": l.folder, "updatedAt": 2 + i }));
    }
    let hits = l.all(&l.sam.0, json!({ "projectId": l.project, "q": "quartzline" }));
    assert_eq!(ids(&hits), [readable]);
}

// TS: hub/convex/knowledge.test.ts:1203. Today's test also counts what the query builder reads.
#[test]
fn search_loads_a_page_of_large_documents_and_stops_at_the_candidate_pools() {
    let l = library("search-pools");
    let body = "quartzline ".repeat(2000);
    for i in 0..300 {
        l.page(&format!("Large {i}"), &format!("{body}{i}"), json!({ "updatedAt": 1_000 + i, "status": "draft" }));
    }
    let got = l
        .search(
            &l.w.owner,
            json!({ "workspace": true, "q": "quartzline", "type": "doc",
                                    "paginationOpts": { "numItems": 5, "cursor": null } }),
        )
        .unwrap();
    assert_eq!(got["page"].as_array().unwrap().len(), 5);
    assert_eq!(got["isDone"], false);
    assert_eq!(got["truncated"], false);
}

/// A page is found by its title, its words and its age, and is still read once. One of another project, or put away,
/// is not read at all.
#[test]
fn a_search_reads_the_words_of_each_page_it_could_show_once() {
    let l = library("search-reads-once");
    let other = l.w.ok(&l.w.owner, "projects:create", json!({ "workspaceId": l.w.ws, "name": "Elsewhere" }));
    let words = "quartzline and many other words ".repeat(1000);
    let blocks = json!([{ "type": "paragraph", "content": [{ "type": "text", "text": words, "styles": {} }] }]);
    for i in 0..10 {
        let title = format!("Quartzline {i}");
        l.page(&title, &words, json!({}));
        l.page(&title, "", json!({ "blocks": blocks, "projectId": other }));
        l.page(&title, &words, json!({ "archived": true }));
    }
    let ask = json!({ "projectId": l.project, "q": "quartzline", "type": "doc",
                      "paginationOpts": { "numItems": 2, "cursor": null } });
    let (got, read) = krnl_store::test_support::decoded(|| l.search(&l.w.owner, ask.clone()).unwrap());
    assert_eq!(got["page"].as_array().unwrap().len(), 2);
    // Ten to rank them, and the two that are shown.
    let pages = read as f64 / words.len() as f64;
    assert!((12.0..13.0).contains(&pages), "read as much as {pages} pages hold");
}

/// How a page is laid out takes many times as much to write down as what it says.
#[test]
fn a_search_reads_what_pages_say_and_not_how_they_are_laid_out() {
    let l = library("search-reads-text");
    let props = json!({ "backgroundColor": "default", "textColor": "default", "note": "x".repeat(2000) });
    let blocks: Vec<Value> = (0..20)
        .map(|_| {
            json!({ "type": "paragraph", "props": props, "children": [],
                    "content": [{ "type": "text", "text": "quartzline and other words", "styles": {} }] })
        })
        .collect();
    let page = json!(blocks).to_string().len();
    for i in 0..30 {
        l.page(&format!("Page {i}"), "", json!({ "blocks": blocks }));
    }
    let ask = |q: &str| json!({ "projectId": l.project, "q": q, "type": "doc", "paginationOpts": { "numItems": 2, "cursor": null } });
    for (q, shown) in [("quartzline", 2), ("zebrafinch", 0)] {
        let (got, read) = krnl_store::test_support::decoded(|| l.search(&l.w.owner, ask(q)).unwrap());
        assert_eq!(got["page"].as_array().unwrap().len(), shown);
        assert!(read < (shown + 1) * page, "read {read} bytes, where one page is {page}");
    }
}

/// The word index keeps `os.krnl.studio` as one word and has no tags, and the newest pages are read whatever they say.
/// These are older than those, and are found by what they say.
#[test]
fn an_old_page_is_found_by_words_the_index_does_not_keep() {
    let l = library("search-old-words");
    let runs = json!([{ "type": "paragraph", "content": [
        { "type": "text", "text": "la", "styles": {} }, { "type": "text", "text": "un", "styles": { "bold": true } },
        { "type": "text", "text": "chpad", "styles": {} }] }]);
    let site = l.page("Address", "It is at os.krnl.studio today", json!({}));
    let half = l.page("Half bold", "", json!({ "blocks": runs }));
    let tagged = l.page("Tagged", "Nothing", json!({ "tags": ["quartzline"] }));
    let said =
        l.page("Japanese", "", json!({ "blocks": [{ "type": "paragraph", "content": "\u{65e5}\u{672c}\u{8a9e}" }] }));
    for i in 0..210 {
        l.page(&format!("Newer {i}"), "Other", json!({}));
    }
    for (q, page) in [("krnl", site), ("launchpad", half), ("quartzline", tagged), ("\u{65e5}\u{672c}", said)] {
        let hits = l.all(&l.w.owner, json!({ "q": q, "type": "doc" }));
        assert_eq!(ids(&hits), [page], "{q}");
    }
}

/// A page's words are kept beside it when it is saved. Not being able to read them never stops the save, and a search
/// says what it always said of such a page.
#[test]
fn a_page_too_deep_to_read_is_saved_and_answered_for_as_before() {
    let l = library("search-deep-page");
    let nested = |depth: usize| (0..depth).fold(json!("quartzline"), |inside, _| json!([inside]));
    let page = l.page("Deep", "", json!({ "blocks": nested(101) }));
    let ask = json!({ "workspace": true, "q": "quartzline", "type": "doc" });
    let refused = l.search(&l.w.owner, ask.clone()).unwrap_err();
    assert!(refused.contains("Content nesting is too deep to search"), "{refused}");
    l.w.patch(Table::Docs, &page, json!({ "blocks": nested(100) }));
    assert_eq!(ids(&l.all(&l.w.owner, ask.clone())), [page.as_str()]);
    l.w.patch(Table::Docs, &page, json!({ "blocks": nested(101) }));
    assert!(l.search(&l.w.owner, ask.clone()).is_err(), "what it said before is not what it says now");
    l.w.patch(Table::Docs, &page, json!({ "archived": true }));
    assert!(l.all(&l.w.owner, ask).is_empty());
}

#[test]
fn only_people_search_and_list_and_arguments_are_checked_first() {
    let l = library("search-people");
    let w = &l.w;
    let stranger = crate::functions::world::person("zed");
    w.put(Table::Users, json!({ "tokenIdentifier": stranger.token_identifier, "name": "Zed" }));
    let refused = l.search(&stranger, json!({ "workspace": true, "q": "x" })).unwrap_err();
    assert!(refused.contains("You are not in this workspace"), "{refused}");
    let bad = l.search(&w.owner, json!({ "workspace": true, "q": "x", "type": "history" })).unwrap_err();
    assert!(!bad.is_empty());
    let bad = l.search(&w.owner, json!({ "workspace": true, "q": "x", "projectId": "nope" })).unwrap_err();
    assert!(bad.contains("projectId"), "{bad}");
    let end = l
        .search(&w.owner, json!({ "workspace": true, "q": "x", "paginationOpts": { "numItems": 1, "cursor": null, "endCursor": "e" } }))
        .unwrap_err();
    assert!(end.contains("offset cursors"), "{end}");
    let folders = vec![json!(l.folder); 2001];
    let many = w.refused(
        &w.owner,
        "knowledge:page",
        json!({ "workspaceId": w.ws, "folderIds": folders, "paginationOpts": { "numItems": 1, "cursor": null } }),
    );
    assert!(many.contains("Too many folder filters"), "{many}");
}

/// A database in the private folder, with one row whose page has a child page.
fn database_in_folder(l: &Library) -> (String, String, String) {
    let w = &l.w;
    let database = w.put(
        Table::Databases,
        json!({ "workspaceId": w.ws, "projectId": l.project, "folderId": l.folder, "name": "Animals",
                "properties": [{ "id": "t", "name": "Name", "type": "title" }], "archived": false }),
    );
    let row = w.put(
        Table::DatabaseRows,
        json!({ "workspaceId": w.ws, "databaseId": database, "values": { "t": "Numbat" },
                "searchText": "Numbat", "editedAt": now_ms(), "archived": false }),
    );
    let page = l.page("Numbat", "Numbat row page", json!({ "databaseRowId": row }));
    w.patch(Table::DatabaseRows, &row, json!({ "pageId": page }));
    let child = l.page("Numbat feeding", "Termites, mostly", json!({ "parentId": page, "tags": ["animals"] }));
    (row, page, child)
}

// TS: hub/convex/knowledge.test.ts:1112 (its listing part), and review-332's finding 1: a page
// under a database row's page is filed where the database is, so a restricted one is hidden from a
// list or search as any restricted page is, and the answer is the same as when nothing matches.
#[test]
fn pages_under_a_database_row_or_a_missing_template_are_placed_and_hidden_like_any_other() {
    let l = library("search-database-pages");
    let w = &l.w;
    let (row, page, child) = database_in_folder(&l);
    let orphan = l.page(
        "Numbat template child",
        "Termites",
        json!({ "parentId": l.page("T", "", json!({ "databaseTemplateId": "gone" })), "tags": ["animals"] }),
    );
    let list = |who: &Identity| {
        w.ok(
            who,
            "knowledge:page",
            json!({ "workspaceId": w.ws, "tag": "animals", "paginationOpts": { "numItems": 10, "cursor": null } }),
        )
    };
    let mine = list(&w.owner);
    assert_eq!(ids_of(mine["page"].as_array().unwrap()), [orphan.as_str(), child.as_str()]);
    assert_eq!(mine["page"][1]["effectiveFolderId"], l.folder);
    assert_eq!(mine["page"][0]["effectiveFolderId"], crate::access::UNRESOLVED);
    let his = list(&l.sam.0);
    assert_eq!(his["page"], json!([]));
    assert_eq!(his["isDone"], true);
    // Search: the child page, and the row by its own pool and its page's; Sam sees none of them.
    let hits = ids(&l.all(&w.owner, json!({ "q": "numbat" })));
    assert!(hits.contains(&child) && hits.contains(&row) && !hits.contains(&page), "{hits:?}");
    let rows = l.all(&w.owner, json!({ "q": "numbat", "type": "row" }));
    assert_eq!(ids(&rows), std::slice::from_ref(&row));
    assert_eq!(rows[0]["docId"], page);
    assert_eq!(rows[0]["title"], "Numbat");
    assert_eq!(rows[0]["folderId"], l.folder);
    assert!(l.all(&l.sam.0, json!({ "q": "numbat" })).is_empty());
    assert!(l.all(&l.sam.0, json!({ "q": "termites" })).is_empty());
}

// ------------------------------------------------------------------ the agent API's reads

/// An agent with a workspace key that edits everything, checked in, and its member row.
struct Reader {
    w: Agents,
    ws: String,
    project: String,
    me: krnl_store::Doc,
}

fn reader(name: &str) -> Reader {
    let w = Agents::new(name);
    let s = w.studio("Knowledge");
    let project = w.project(&s, "Research");
    let (_, key) = w.key(&s, "Wrapper test");
    w.ok(&key, "reader", "checkin", json!({}));
    let me = w.first(Table::Members, &[("workspaceId", json!(s.ws)), ("name", json!("reader"))]).unwrap();
    Reader { w, ws: s.ws, project, me }
}

type Tool =
    fn(&Ctx, &krnl_store::Read, &krnl_store::Doc, &Args) -> krnl_core::AppResult<krnl_core::access::Visible<Value>>;

impl Reader {
    fn read(&self, tool: Tool, args: Value) -> Result<Value, String> {
        let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
        let ctx = Ctx::new(&self.w.app, &nobody);
        let args = args.as_object().unwrap().clone();
        self.w
            .app
            .store
            .read(|r| Ok(tool(&ctx, r, &self.me, &args).map(|v| v.into_inner())))
            .unwrap()
            .map_err(|e| e.to_string())
    }

    fn page(&self, title: &str, markdown: &str, more: Value) -> String {
        let mut doc = json!({
            "workspaceId": self.ws, "projectId": self.project, "title": title, "markdown": markdown,
            "createdBy": self.me["_id"], "updatedBy": self.me["_id"], "updatedAt": now_ms(), "archived": false,
            "revision": 1,
        });
        for (k, v) in more.as_object().unwrap() {
            if v.is_null() {
                doc.as_object_mut().unwrap().remove(k);
            } else {
                doc[k] = v.clone();
            }
        }
        self.w.put(Table::Docs, doc)
    }
}

// TS: hub/convex/knowledge.test.ts:349. With no public origin, links stay relative.
#[test]
fn local_agent_knowledge_wrappers_return_complete_cursor_aliases_and_validate_untyped_tool_input() {
    let a = reader("knowledge-wrappers");
    a.w.app.mcp.set(|_| None);
    let doc = a.page("Agent manual", "A cobalt manual\n", json!({}));
    let search =
        a.read(agent::knowledge_search, json!({ "query": "cobalt", "type": "doc", "project": a.project, "limit": 1 }));
    let search = search.unwrap();
    assert_eq!(ids(search["results"].as_array().unwrap()), std::slice::from_ref(&doc));
    // One compact list: each entry's url and revision are its citation.
    assert!(search.get("page").is_none());
    let hit = &search["results"][0];
    assert_eq!(
        (&hit["type"], &hit["title"], &hit["revision"], &hit["status"]),
        (&json!("doc"), &json!("Agent manual"), &json!(1), &json!("draft"))
    );
    assert_eq!(hit["url"], format!("/w/{}/p/{}/docs/{doc}", a.ws, a.project));
    assert!(hit["updatedAt"].as_str().unwrap().ends_with('Z'));
    assert_eq!((&search["isDone"], &search["nextCursor"]), (&json!(true), &Value::Null));
    let fetched = a.read(agent::knowledge_fetch, json!({ "id": format!("doc:{doc}") })).unwrap();
    assert_eq!(fetched["id"], format!("doc:{doc}"));
    assert_eq!((&fetched["title"], &fetched["url"]), (&json!("Agent manual"), &hit["url"]));
    assert_eq!(fetched["text"], "# Agent manual\n\nA cobalt manual\n");
    let library = a.read(agent::docs_page, json!({ "project": a.project, "limit": 1 })).unwrap();
    assert_eq!(library["documents"][0]["id"], doc);
    assert!(library["documents"][0]["excerpt"].as_str().unwrap().contains("cobalt"));
    assert_eq!(library["page"][0]["_id"], doc);
    // A full page stops the walk, so it is not known to be the last: its cursor is given.
    assert_eq!(library["isDone"], false);
    assert_eq!(library["nextCursor"], library["continueCursor"]);
    let refused = |tool: Tool, args: Value| a.read(tool, args).unwrap_err();
    assert!(refused(agent::knowledge_search, json!({ "query": "cobalt", "type": "private-history" }))
        .contains("Invalid type"));
    assert!(refused(agent::docs_page, json!({ "limit": "100" })).contains("limit must be an integer"));
    assert!(refused(agent::docs_page, json!({ "status": "published" })).contains("Invalid status"));
    assert!(refused(agent::docs_page, json!({ "archived": "yes" })).contains("archived must be a boolean"));
    assert!(refused(agent::knowledge_search, json!({ "query": "  " })).contains("query must be nonempty text"));
    assert!(refused(agent::knowledge_search, json!({})).contains("query is required"));
    assert!(refused(agent::knowledge_fetch, json!({ "id": "doc:nope" })).contains("not visible"));
}

/// The window's list says nothing of what its pages hold. An AI is given the opening words of each.
#[test]
fn the_docs_page_tool_gives_the_opening_words_of_each_page() {
    let a = reader("knowledge-excerpts");
    let words = "word ".repeat(30);
    a.page("Long", &format!("# Paint\n\n{words}abc\u{1f3a8} and more"), json!({}));
    a.page(
        "Rich",
        "",
        json!({ "blocks": [{ "type": "paragraph", "content": [{ "type": "text", "text": "Ask Marlene" }] }] }),
    );
    a.page("Empty", "", json!({}));
    let list = a.read(agent::docs_page, json!({ "project": a.project })).unwrap();
    let excerpt = |n: usize| list["documents"][n]["excerpt"].as_str().unwrap();
    assert_eq!((excerpt(0), excerpt(1)), ("", "Ask Marlene"));
    // 160 units, and the last of them is half a picture.
    assert_eq!(excerpt(2), format!("Paint {words}abc\u{fffd}"));
    assert_eq!(list["page"][2]["excerpt"], excerpt(2));
    assert!(list["page"][2].get("markdown").is_none() && list["page"][1].get("blocks").is_none());
}

/// A list reads the words of a page only to count them, and a title is found without the words of any.
#[test]
fn an_ai_lists_pages_and_finds_a_title_without_reading_every_page() {
    let a = reader("knowledge-lists-read-less");
    let words = "quartz lamp ".repeat(3000);
    let held = |read: usize| read as f64 / words.len() as f64;
    let page = |title: &str, extra: Value| a.page(title, &words, extra);
    let long = page("Harbour lights", json!({}));
    page("Old lights", json!({ "archived": true }));
    let folder = a.w.put(Table::Folders, json!({ "workspaceId": a.ws, "projectId": a.project, "name": "Away" }));
    for n in 0..8 {
        page(&format!("Filed {n}"), json!({ "folderId": folder }));
    }
    let top = a.page("Top", "Two words", json!({}));
    let under = a.page("Under it", "", json!({ "parentId": top }));

    let ask = |tool: Tool, args: Value| krnl_store::test_support::decoded(|| a.read(tool, args).unwrap());
    let (list, read) = ask(agent::docs, json!({ "project": a.project }));
    let said = |id: &str| {
        let page = list.as_array().unwrap().iter().find(|page| page["id"] == id).unwrap();
        (page["words"].as_u64().unwrap(), page.get("folder").cloned())
    };
    assert_eq!(list.as_array().unwrap().len(), 11);
    assert_eq!((said(&long), said(&top), said(&under)), ((6000, None), (2, None), (0, None)));
    assert!((9.0..9.5).contains(&held(read)), "read as much as {} pages hold", held(read));

    let (found, read) = ask(agent::doc_read, json!({ "id": "HARBOUR lights", "project": a.project }));
    assert_eq!((&found["id"], &found["markdown"]), (&json!(long), &json!(words)));
    assert!((1.0..1.5).contains(&held(read)), "read as much as {} pages hold", held(read));
}

// TS: hub/convex/knowledge.test.ts:481, its doc_read part (doc_write is another track's).
#[test]
fn title_lookup_resolves_exact_matches_beyond_500_docs_and_never_treats_a_saturated_or_hidden_match_as_found() {
    let a = reader("knowledge-titles");
    let early = a.page("Early Legacy Page", "Initial content", json!({}));
    let read = |args: Value| a.read(agent::doc_read, args);
    assert_eq!(read(json!({ "id": "early legacy page", "project": a.project })).unwrap()["id"], early);
    let missing = read(json!({ "id": "Nowhere", "project": a.project })).unwrap_err();
    assert!(missing.contains("No doc \"Nowhere\""), "{missing}");
    for i in 0..501 {
        a.page(&format!("Filler {i}"), "", json!({}));
    }
    let late = a.page("Beyond Scan Page", "Original late page", json!({}));
    assert_eq!(read(json!({ "id": "Beyond Scan Page", "project": a.project })).unwrap()["id"], late);
    let got = read(json!({ "id": late })).unwrap();
    assert_eq!(got, json!({ "id": late, "title": "Beyond Scan Page", "markdown": "Original late page" }));
    // Past 500 pages, a case-insensitive title cannot be resolved safely.
    let saturated = read(json!({ "id": "beyond scan page", "project": a.project })).unwrap_err();
    assert!(saturated.contains("use a document ID from docs_page"), "{saturated}");
    let other = a
        .w
        .project(&super::super::agent_api::tests::Studio { ws: a.ws.clone(), owner: String::new() }, "Other project");
    let theirs = a.page("Beyond Scan Page", "", json!({ "projectId": other }));
    assert_eq!(read(json!({ "id": "Beyond Scan Page", "project": a.project })).unwrap()["id"], late);
    assert_eq!(read(json!({ "id": "Beyond Scan Page", "project": other })).unwrap()["id"], theirs);
    let wrong = read(json!({ "id": late, "project": other })).unwrap_err();
    assert!(wrong.contains("That doc is not in Other project"), "{wrong}");
    a.page("Beyond Scan Page", "Duplicate title", json!({}));
    let two = read(json!({ "id": "Beyond Scan Page", "project": a.project })).unwrap_err();
    assert!(two.contains("use a document ID from docs_page"), "{two}");
    assert_eq!(read(json!({ "id": late })).unwrap()["id"], late);
    assert!(read(json!({ "id": late, "project": "" })).unwrap_err().contains("project must name one"));
}

#[test]
fn the_docs_tool_lists_a_projects_pages_with_their_folders_and_word_counts() {
    let a = reader("knowledge-docs-tool");
    let folder = a.w.ui("folders:create", json!({ "projectId": a.project, "name": "Guides" }));
    let filed = a.page("Filed", "one two  three\nfour", json!({ "folderId": folder }));
    let loose = a.page("Loose", "", json!({}));
    a.page("Gone", "archived", json!({ "archived": true }));
    a.page("Unfiled", "", json!({ "projectId": null }));
    let got = a.read(agent::docs, json!({ "project": a.project })).unwrap();
    let rows = got.as_array().unwrap();
    assert_eq!(ids(rows), [filed.clone(), loose]);
    assert_eq!((&rows[0]["folder"], &rows[0]["words"]), (&json!("Guides"), &json!(4)));
    assert!(rows[1].get("folder").is_none());
    assert!(rows[0]["updated"].as_str().unwrap().ends_with('Z'));
    let only = a.read(agent::docs, json!({ "project": a.project, "folder": "Guides" })).unwrap();
    assert_eq!(ids(only.as_array().unwrap()), [filed]);
}

#[test]
fn a_board_too_deep_to_read_is_found_by_name_and_does_not_break_search() {
    let l = library("search-unreadable-board");
    let w = &l.w;
    l.page("Cobalt notes", "The cobalt survey, written up.", json!({}));
    let board = w.ok(
        &w.owner,
        "boards:create",
        json!({"workspaceId": w.ws, "projectId": l.project, "name": "Nickel board", "board": r#"{"cards":[]}"#}),
    );
    let board = board.as_str().unwrap();
    // A legacy snapshot nested deeper than search reads: kept as it came, as boards:create would not make it.
    let deep = format!(r#"{{"cards":[],"metadata":{}0{}}}"#, "[".repeat(240), "]".repeat(240));
    w.patch(Table::Boards, board, json!({ "board": deep }));

    // Before: every untyped search failed with "Content nesting is too deep to search".
    let by = &w.owner;
    assert_eq!(ids(&l.all(by, json!({"q": "cobalt"}))).len(), 1);
    assert_eq!(ids(&l.all(by, json!({"q": "nickel"}))), [board]);
    assert_eq!(ids(&l.all(by, json!({"q": "nickel", "type": "board"}))), [board]);
}

#[test]
fn snippets_keep_opening_words_and_drop_only_a_complete_title_heading() {
    let l = library("snippet-openings");
    let w = &l.w;
    let paragraph = |text| json!({"type":"paragraph", "content":[{"type":"text","text":text}]});
    let heading = |text| json!({"type":"heading", "content":[{"type":"text","text":text}]});
    l.page(
        "Riverwatch",
        "",
        json!({"blocks":[heading("Riverwatch"), paragraph("Riverwatch covers rainshadow data.")]}),
    );
    l.page("Plan", "Plan for the rainshadow survey.", json!({}));
    l.page("River", "", json!({"blocks":[heading("Riverbanks"), paragraph("The rainshadow habitat.")]}));
    l.page("Rainshadow graph", "Check the axes.", json!({}));
    w.ok(
        &w.owner,
        "issues:create",
        json!({"projectId": l.project, "title": "Budget", "description": "Budget covers rainshadow costs."}),
    );
    let channel = w.ok(&w.owner, "channels:create", json!({"workspaceId": w.ws, "name": "launch"}));
    w.ok(&w.owner, "messages:send", json!({"channelId": channel, "body": "Launch follows the rainshadow study."}));
    let hits = l.all(&w.owner, json!({"q":"rainshadow"}));
    let mut snippets: Vec<_> = hits.iter().map(|hit| hit["snippet"].as_str().unwrap()).collect();
    snippets.sort();
    assert_eq!(
        snippets,
        [
            "Budget covers rainshadow costs.",
            "Check the axes.",
            "Launch follows the rainshadow study.",
            "Plan for the rainshadow survey.",
            "Riverbanks The rainshadow habitat.",
            "Riverwatch covers rainshadow data.",
        ]
    );
}

#[test]
fn snippets_quote_the_matching_tag_only_when_the_body_has_no_match() {
    let l = library("snippet-tags");
    let tags = json!({"tags":["other","marshonly"]});
    l.page("Fieldwork", "No dates yet.", tags.clone());
    l.page("Notebook", "", tags.clone());
    l.page("Survey", "Marshonly data.", tags);
    let hits = l.all(&l.w.owner, json!({"q":"marshonly","type":"doc"}));
    let mut snippets: Vec<_> = hits.iter().map(|hit| hit["snippet"].as_str().unwrap()).collect();
    snippets.sort();
    assert_eq!(snippets, ["Marshonly data.", "marshonly", "marshonly"]);
}

#[test]
fn snippets_drop_a_matching_raw_heading_ending_in_a_lone_carriage_return() {
    let l = library("snippet-cr");
    l.page("Freshplan", "# Freshplan\r", json!({}));
    let hits = l.all(&l.w.owner, json!({"q":"Freshplan","type":"doc"}));
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["snippet"], "");
}

#[test]
fn board_search_separates_the_name_from_the_first_card() {
    let l = library("search-board-name");
    let w = &l.w;
    let board = w.ok(
        &w.owner,
        "boards:create",
        json!({"workspaceId": w.ws, "projectId": l.project, "name": "Marshboard",
            "board": r#"{"name":"Marshboard","cards":[{"id":"card","components":[{"type":"text","text":"Marshcard"}]}]}"#}),
    );
    let hits = l.all(&l.sam.0, json!({"q": "Marshcard", "type": "board"}));
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["id"], board);
    assert_eq!(hits[0]["snippet"], "Marshcard");
}
