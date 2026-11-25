//! refreshLinksFor tests on a real store. knowledge.test.ts has no direct call of the helper.
//! Lines 774 and 787 supply its link-limit and accepted-link assertions below. Their import,
//! history and readable-backlink assertions are in write_tests.rs.
//! Search, fetch, the library list and the agent API's knowledge reads are in search_tests.rs.
//!
//! The other knowledge.test.ts tests are in search_tests.rs and write_tests.rs, which list what is
//! still unported. 1266 (formatting within words) is krnl-docs' (knowledge.rs, rich_text).

use super::*;
use crate::functions::world::World;

use krnl_core::sync_types::{BatchProvenance, RowMutation, Scope, TypedRowId};
use krnl_store::sign_in::{self, Via};
use krnl_store::sync_seed::{BaselineManifestV2, BaselineOriginV2, BaselinePageV2, BaselineTargetV2};
use sha2::{Digest, Sha256};

pub(super) const AUTHORITY_DEVICE: [u8; 32] = [7; 32];
pub(super) const PEER_DEVICE: [u8; 32] = [8; 32];

pub(super) fn pair(source: &World) -> World {
    let sha256 = |bytes: &[u8]| Sha256::digest(bytes).into();
    let workspace = TypedRowId::new(Table::Workspaces, source.ws.clone()).unwrap();
    let peer = World {
        _dir: None,
        ws: source.ws.clone(),
        me: source.me.clone(),
        general: source.general.clone(),
        ..World::new("knowledge-peer")
    };
    let (manifest, page) = source
        .app
        .store
        .write(|w| {
            let rows = w
                .baseline_workspace_rows_v2(&workspace)?
                .into_iter()
                .map(|row| Ok(w.baseline_row_v2(row, BaselineOriginV2::Legacy, |_| true)?.unwrap()))
                .collect::<anyhow::Result<_>>()?;
            let page = BaselinePageV2::new(0, rows);
            let manifest = BaselineManifestV2::new(workspace, None, vec![page.digest(sha256)?]);
            let pin = manifest.digest(sha256)?;
            let legacy_head = w.baseline_legacy_head_v2()?;
            w.begin_baseline_v2(pin, &manifest, BaselineTargetV2::Source { legacy_head }, sha256)?;
            w.install_baseline_page_v2(pin, &page, sha256)?;
            w.activate_baseline_v2(pin, AUTHORITY_DEVICE)?;
            Ok((manifest, page))
        })
        .unwrap();
    peer.app
        .store
        .write(|w| {
            let pin = manifest.digest(sha256)?;
            w.begin_baseline_v2(pin, &manifest, BaselineTargetV2::Replica, sha256)?;
            w.install_baseline_page_v2(pin, &page, sha256)?;
            w.activate_baseline_v2(pin, PEER_DEVICE)?;
            let member = w.get(Table::Members, &source.me)?.unwrap();
            sign_in::bind(w, &peer.owner.token_identifier, str_of(&member, "userId"), Via::Ensure)
        })
        .unwrap();
    peer
}

pub(super) fn apply_docs(peer: &World, scope: Scope, sequence: u64, mutations: &[RowMutation]) {
    peer.app
        .store
        .write(|w| {
            let batch_hash = Sha256::digest(serde_json::to_vec(&(&scope, sequence, mutations))?).into();
            w.apply_batch_v2(&BatchProvenance { scope, author: AUTHORITY_DEVICE, sequence, batch_hash }, mutations)
        })
        .unwrap();
}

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
