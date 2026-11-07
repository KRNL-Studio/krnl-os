//! refreshLinksFor tests on a real store. knowledge.test.ts has no direct call of the helper.
//! Lines 774 and 787 supply its link-limit and accepted-link assertions below. Their import, PM,
//! history and readable-backlink endpoint assertions await the rest of knowledge.ts and docsNode.
//! The other 27 tests cover search, import/export, files, wrappers, OAuth, review and hierarchy,
//! none of which refreshLinksFor implements.
//!
//! Unported hub tests, identified by their source lines:
//! - 61 corpus traversal, 112 citation access, 153 live board search, 201 child folder filtering,
//!   481 title lookup, 749 matching-token snippets, 938 cross-feature ranking, 1005 body snippets,
//!   1016 filled library pages, 1062 project scope, 1147 hidden-match starvation, 1203 candidate pools,
//!   1266 formatting within words. These test search and text extraction, outside this port.
//! - 235 rich import/export, 685 source baselines, 718 concurrent import deduplication,
//!   760 hidden source collisions, 1243 identical reimport. These need import/export and live PM.
//! - 300 attached file access. This needs the files endpoint.
//! - 349 local wrappers, 388 remote OAuth. These need the tool and authentication endpoints.
//! - 647 final create access. This needs the knowledge creation transaction.
//! - 1098 stale details save. This needs the details mutation and its revision guard.
//! - 807 review transitions. This needs the review mutations and revision recording.
//! - 865 successor cycles, 887 hierarchy reads and moves, 1112 database parents and removed templates.
//!   These need document metadata, hierarchy and database placement, outside this port.

use super::*;
use crate::functions::world::World;

fn doc(w: &World, title: &str) -> String {
    w.put(Table::Docs, json!({ "workspaceId": w.ws, "title": title }))
}

fn links(w: &World, from: &str) -> Vec<Doc> {
    w.app
        .store
        .read(|r| {
            let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
            let range = Index::get(Table::DocLinks, "by_fromId")?.eq("fromId", from);
            Ok(r.walk(&range, Order::Asc, None)?
                .visible_take(&anyone, &|_: &Viewer, _: &Doc| true, usize::MAX)
                .into_iter()
                .map(Visible::into_inner)
                .collect())
        })
        .unwrap()
}

fn refresh(w: &World, id: &str, markdown: &str, blocks: Option<&[Value]>) {
    w.app.store.write(|tx| refresh_links_for(tx, id, markdown, blocks).map_err(anyhow::Error::from)).unwrap();
}

// TS: hub/convex/knowledge.test.ts:787. Backlink access checks belong to knowledge.details.
#[test]
fn link_indexes_follow_accepted_edits_and_blocks_supply_rich_links() {
    let w = World::new("knowledge-links");
    let target = doc(&w, "Target");
    let rich_target = doc(&w, "Rich target");
    let linking = doc(&w, "Linking");
    let markdown = format!("[Target](atlas://doc/{target}) and [again](/w/example/docs/{target})");
    let blocks =
        vec![json!({ "content": [{ "type": "link", "href": format!("atlas://doc/{rich_target}"), "content": [] }] })];
    refresh(&w, &linking, &markdown, Some(&blocks));
    let got = links(&w, &linking);
    assert_eq!(got.iter().map(|d| str_of(d, "toId")).collect::<Vec<_>>(), [&target, &rich_target]);
    assert!(got.iter().all(|d| d["workspaceId"] == w.ws && d["fromId"] == linking));
    refresh(&w, &linking, &markdown, Some(&blocks));
    assert_eq!(links(&w, &linking), got, "unchanged links keep their row ids");
    refresh(&w, &linking, "Removed link", Some(&[]));
    assert!(links(&w, &linking).is_empty());
}

#[test]
fn duplicate_and_stale_links_are_deleted_but_the_first_wanted_row_is_kept() {
    let w = World::new("knowledge-duplicates");
    let source = doc(&w, "Source");
    let target = doc(&w, "Target");
    let stale = doc(&w, "Stale");
    let link = |to: &str| w.put(Table::DocLinks, json!({ "workspaceId": w.ws, "fromId": source, "toId": to }));
    let first = link(&target);
    link(&target);
    link(&stale);
    refresh(&w, &source, &format!("atlas://doc/{target} atlas://doc/{source}"), None);
    let got = links(&w, &source);
    assert_eq!(got.len(), 2);
    assert_eq!(got[0]["_id"], first);
    assert_eq!(got[1]["toId"], source, "self links are allowed");
    refresh(&w, &source, "", None);
    assert!(links(&w, &source).is_empty());
}

#[test]
fn missing_foreign_and_wrong_table_targets_are_ignored_without_an_access_filter() {
    let w = World::new("knowledge-targets");
    let source = doc(&w, "Source");
    let restricted = w.put(
        Table::Docs,
        json!({ "workspaceId": w.ws, "title": "Restricted", "folderId": krnl_core::new_id(Table::Folders) }),
    );
    let foreign =
        w.put(Table::Docs, json!({ "workspaceId": krnl_core::new_id(Table::Workspaces), "title": "Foreign" }));
    let missing = krnl_core::new_id(Table::Docs);
    let markdown = [&restricted, &foreign, &missing, &w.me, "notAnId"]
        .into_iter()
        .map(|id| format!("atlas://doc/{id}"))
        .collect::<Vec<_>>()
        .join(" ");
    refresh(&w, &source, &markdown, None);
    assert_eq!(links(&w, &source).iter().map(|d| str_of(d, "toId")).collect::<Vec<_>>(), [&restricted]);
    let error =
        w.app.store.write(|tx| refresh_links_for(tx, &missing, "", None).map_err(anyhow::Error::from)).unwrap_err();
    assert!(
        matches!(error.downcast_ref::<AppError>(), Some(AppError::App { code, message, .. }) if *code == "not_found" && message == "No such document")
    );
}

// TS: hub/convex/knowledge.test.ts:774. The calling write is atomic when the link limit refuses it.
#[test]
fn a_link_limit_failure_rolls_back_the_calling_document_write() {
    let w = World::new("knowledge-link-limit");
    let markdown = (0..=MAX_LINKS).map(|i| format!("[{i}](atlas://doc/target{i})")).collect::<Vec<_>>().join("\n");
    let error = w
        .app
        .store
        .write(|tx| {
            let id = tx.insert(
                Table::Docs,
                fields(json!({ "workspaceId": w.ws, "sourceId": "too-many-links", "title": "Too many" })),
            )?;
            refresh_links_for(tx, &id, &markdown, None).map_err(anyhow::Error::from)
        })
        .unwrap_err();
    assert!(
        matches!(error.downcast_ref::<AppError>(), Some(AppError::App { code, message, .. }) if *code == "bad_request" && message == "A document may link to at most 500 pages")
    );
    assert!(w.app.store.read(|r| r.first(Table::Docs, &[("sourceId", json!("too-many-links"))])).unwrap().is_none());
    // Exactly 500 syntactic targets are accepted, even if no such documents exist.
    let id = doc(&w, "At the limit");
    let markdown = (0..MAX_LINKS).map(|i| format!("atlas://doc/target{i}")).collect::<Vec<_>>().join(" ");
    refresh(&w, &id, &markdown, None);
    assert!(links(&w, &id).is_empty());
}

#[test]
fn the_existing_link_limit_is_checked_before_any_link_is_changed() {
    let w = World::new("knowledge-existing-limit");
    let source = doc(&w, "Source");
    w.app
        .store
        .write(|tx| {
            for _ in 0..=MAX_LINKS {
                tx.insert(Table::DocLinks, fields(json!({ "workspaceId": w.ws, "fromId": source, "toId": source })))?;
            }
            Ok(())
        })
        .unwrap();
    let before = links(&w, &source);
    let error =
        w.app.store.write(|tx| refresh_links_for(tx, &source, "", None).map_err(anyhow::Error::from)).unwrap_err();
    assert!(
        matches!(error.downcast_ref::<AppError>(), Some(AppError::App { code, message, .. }) if *code == "bad_request" && message == "Too many existing document links to update safely")
    );
    assert_eq!(links(&w, &source), before);
    w.app.store.write(|tx| tx.delete(Table::DocLinks, str_of(before.last().unwrap(), "_id"))).unwrap();
    refresh(&w, &source, &format!("atlas://doc/{source}"), None);
    assert_eq!(links(&w, &source).len(), 1);
}
