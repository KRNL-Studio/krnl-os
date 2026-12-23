//! Function-level ports of hub/convex/docMentions.test.ts. Docs rows are written directly.
//!
//! Seven of its ten tests apply here, at lines 67, 111, 131, 239, 248, 282 and 317.
//! Their editor, picker and docs endpoint assertions await those ports. The three other tests are:
//! - line 165, agent import/export: knowledge import/export and the agent endpoint are outside this port.
//! - line 220, restoring tells nobody: recordDocument decides not to call notifyMentions on restore.
//! - line 290, mention validation: checkDocument and inline validation belong to krnl-docs.

use krnl_core::access::{Viewer, Visible};
use krnl_docs::blocknote::{blocks_to_markdown, markdown_to_blocks};
use krnl_docs::document::{blocks_node, document_blocks};
use serde_json::json;

use super::*;
use crate::access::Perms;
use crate::functions::agent_dispatch::tests::agent_tool;
use crate::functions::fields;
use crate::functions::github_management::tests::post;
use crate::functions::world::World;

struct Page {
    w: World,
    vale: String,
    priya: String,
    client: String,
    outsider: String,
    doc: String,
}

fn page() -> Page {
    let w = World::new("doc-mentions");
    let project = |name: &str| {
        w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": name })).as_str().unwrap().to_owned()
    };
    let vale = project("Vale");
    let other = project("Other");
    let (_, priya) = w.join("priya");
    let guest = |name: &str, project: &str| {
        let member =
            w.put(Table::Members, json!({ "workspaceId": w.ws, "kind": "human", "role": "guest", "name": name }));
        w.put(
            Table::Grants,
            json!({ "workspaceId": w.ws, "memberId": member, "projectId": project, "perms": Perms::ALL_EDIT }),
        );
        member
    };
    let client = guest("Client", &vale);
    let outsider = guest("Outsider", &other);
    let doc = w.put(
        Table::Docs,
        json!({ "workspaceId": w.ws, "projectId": vale, "title": "Launch plan", "createdBy": w.me, "blocks": [] }),
    );
    Page { w, vale, priya, client, outsider, doc }
}

fn named(id: &str, name: &str) -> Value {
    json!({ "type": "mention", "props": { "memberId": id, "name": name } })
}

fn paragraph(id: &str, content: Vec<Value>) -> Value {
    json!({ "id": id, "type": "paragraph", "content": content })
}

fn stored_markdown(markdown: &str) -> Vec<Value> {
    // docsNode records checked documentBlocks, rather than the partial Markdown input.
    let partial = markdown_to_blocks(markdown).unwrap();
    document_blocks(&blocks_node(&json!(partial)).unwrap()).unwrap()
}

fn save(p: &Page, blocks: Vec<Value>) {
    save_by(p, &p.w.me, blocks);
}

/// The page becomes these blocks, written by member `by`.
fn save_by(p: &Page, by: &str, blocks: Vec<Value>) {
    let ctx = Ctx::new(&p.w.app, &p.w.owner);
    p.w.app
        .store
        .write(|w| {
            let doc = w.get(Table::Docs, &p.doc)?.unwrap();
            notify_mentions(&ctx, w, &doc, doc.get("blocks"), &blocks, by).map_err(anyhow::Error::from)?;
            w.patch(Table::Docs, &p.doc, fields(json!({ "blocks": blocks })))?;
            Ok(())
        })
        .unwrap();
}

fn notices(p: &Page) -> Vec<Doc> {
    p.w.app
        .store
        .read(|r| {
            let viewer = Viewer { user_id: String::new(), memberships: Default::default() };
            let rows = r
                .scan(Table::Notifications, &[("docId", json!(p.doc))], krnl_store::Order::Asc, None)?
                .visible_take(&viewer, &|_: &Viewer, _: &Doc| true, usize::MAX);
            Ok(rows.into_iter().map(Visible::into_inner).collect())
        })
        .unwrap()
}

fn names(p: &Page, me: &str, blocks: Vec<Value>) -> Vec<Value> {
    let ctx = Ctx::new(&p.w.app, &p.w.owner);
    p.w.app
        .store
        .read(|r| {
            let me = r.get(Table::Members, me)?.unwrap();
            with_current_names(&ctx, r, &me, blocks).map_err(anyhow::Error::from)
        })
        .unwrap()
}

// TS: hub/convex/docMentions.test.ts:67
#[test]
fn one_item_links_to_the_first_increased_block_and_moves_do_not_repeat_it() {
    let p = page();
    let line =
        |id: &str, tail: &str| paragraph(id, vec![json!("Venue is booked. "), named(&p.priya, "Priya"), json!(tail)]);
    save(&p, vec![line("intro", " to confirm catering.")]);
    let got = notices(&p);
    assert_eq!(got.len(), 1);
    for (key, value) in [
        ("kind", json!("mention")),
        ("title", json!("Launch plan")),
        ("blockId", json!("intro")),
        ("preview", json!("Venue is booked. @Priya to confirm catering.")),
        ("actorId", json!(p.w.me)),
        ("docId", json!(p.doc)),
        ("workspaceId", json!(p.w.ws)),
    ] {
        assert_eq!(got[0][key], value);
    }
    save(&p, vec![line("intro", " to confirm catering by Friday.")]);
    let split = paragraph("split", vec![named(&p.priya, "Priya"), json!(" to confirm catering by Friday.")]);
    save(&p, vec![paragraph("intro", vec![json!("Venue is booked.")]), split.clone()]);
    assert_eq!(notices(&p).len(), 1);
    save(
        &p,
        vec![split, paragraph("budget", vec![json!("Budget: "), named(&p.priya, "Priya"), json!(" again, please.")])],
    );
    let mut ids = notices(&p).iter().map(|n| str_of(n, "blockId").to_owned()).collect::<Vec<_>>();
    ids.sort();
    assert_eq!(ids, ["budget", "intro"]);
    save(&p, vec![paragraph("self", vec![named(&p.w.me, "Rohan")])]);
    assert!(notices(&p).iter().all(|n| n["recipientId"] != p.w.me));
    // Naming her again after removing the mention is a new event.
    save(&p, vec![line("again", " after all.")]);
    assert_eq!(notices(&p).len(), 3);
}

// TS: hub/convex/docMentions.test.ts:111. Picker endpoints belong to docs.ts.
#[test]
fn only_members_who_can_read_on_their_own_are_told() {
    let p = page();
    let ctx = Ctx::new(&p.w.app, &p.w.owner);
    p.w.app
        .store
        .read(|r| {
            let folders = folders_of(&ctx, r, &p.w.ws).unwrap();
            for (id, allowed) in [(&p.priya, true), (&p.client, true), (&p.outsider, false)] {
                let m = r.get(Table::Members, id)?.unwrap();
                assert_eq!(reads_on_own(&ctx, r, &folders, &m, &Place::project(Some(&p.vale))).unwrap(), allowed);
            }
            Ok(())
        })
        .unwrap();
    save(&p, vec![paragraph("a", vec![named(&p.outsider, "Outsider"), json!(" and "), named(&p.client, "Client")])]);
    assert_eq!(notices(&p).iter().map(|n| str_of(n, "recipientId")).collect::<Vec<_>>(), [&p.client]);
}

// TS: hub/convex/docMentions.test.ts:131. Uses the core's Markdown converters instead of docsNode.
#[test]
fn markdown_mentions_round_trip_with_current_names_without_another_notice() {
    let p = page();
    let markdown = format!("Ask [@Priya](mention:{}) about the venue.\n", p.priya);
    let blocks = stored_markdown(&markdown);
    save(&p, blocks.clone());
    assert_eq!(notices(&p)[0]["preview"], "Ask @Priya about the venue.");
    assert_eq!(notices(&p).len(), 1);
    assert!(json!(blocks).to_string().contains(&format!("\"memberId\":\"{}\"", p.priya)));
    assert_eq!(blocks_to_markdown(&names(&p, &p.w.me, blocks.clone())), markdown);
    p.w.patch(Table::Members, &p.priya, json!({ "name": "Priya Shah" }));
    let renamed = blocks_to_markdown(&names(&p, &p.w.me, blocks));
    assert_eq!(renamed, format!("Ask [@Priya Shah](mention:{}) about the venue.\n", p.priya));
    let written = stored_markdown(&renamed);
    save(&p, written.clone());
    assert_eq!(notices(&p).len(), 1);
    assert_eq!(blocks_to_markdown(&names(&p, &p.w.me, written)), renamed);
}

// TS: hub/convex/docMentions.test.ts:239
#[test]
fn someone_who_left_keeps_the_stored_name() {
    let p = page();
    let markdown = format!("[@Priya](mention:{}) please review.\n", p.priya);
    let blocks = stored_markdown(&markdown);
    save(&p, blocks.clone());
    p.w.patch(Table::Members, &p.priya, json!({ "removed": true, "name": "Private name after leaving" }));
    assert_eq!(blocks_to_markdown(&names(&p, &p.w.me, blocks)), markdown);
}

// TS: hub/convex/docMentions.test.ts:248. Device and folder rows replace HTTP check-in and filing.
#[test]
fn an_agents_device_owner_must_reach_the_page_and_runs_do_not_count() {
    let p = page();
    let key = p.w.put(Table::ApiKeys, json!({ "workspaceId": p.w.ws, "createdBy": p.priya, "perms": Perms::ALL_EDIT }));
    let agent = p.w.add_agent("review@device");
    p.w.patch(Table::Members, &agent, json!({ "agent": { "keyId": key } }));
    p.w.put(Table::Grants, json!({ "workspaceId": p.w.ws, "memberId": agent, "perms": Perms::ALL_EDIT }));
    let can_read = || {
        let ctx = Ctx::new(&p.w.app, &p.w.owner);
        p.w.app
            .store
            .read(|r| {
                let m = r.get(Table::Members, &agent)?.unwrap();
                let doc = r.get(Table::Docs, &p.doc)?.unwrap();
                let place = access(&ctx, r, &m).list_place(&doc, None).unwrap();
                let folders = folders_of(&ctx, r, &p.w.ws).unwrap();
                Ok(reads_on_own(&ctx, r, &folders, &m, &place).unwrap())
            })
            .unwrap()
    };
    assert!(can_read());
    // A run started by someone outside Vale would narrow an active read, but not this own-access check.
    p.w.put(
        Table::Runs,
        json!({ "workspaceId": p.w.ws, "agentId": agent, "startedBy": p.outsider, "status": "running" }),
    );
    assert!(can_read());
    let folder = p.w.put(Table::Folders, json!({ "workspaceId": p.w.ws, "projectId": p.vale, "name": "Restricted", "order": 1, "restrictedTo": [agent] }));
    p.w.patch(Table::Docs, &p.doc, json!({ "folderId": folder }));
    assert!(!can_read());
    save(&p, vec![paragraph("a", vec![named(&agent, "review")])]);
    assert!(notices(&p).is_empty());
    p.w.patch(Table::Folders, &folder, json!({ "restrictedTo": [agent, p.priya] }));
    assert!(can_read());
    save(&p, Vec::new());
    save(&p, vec![paragraph("a", vec![named(&agent, "review")])]);
    assert_eq!(notices(&p)[0]["recipientId"], agent);
    p.w.patch(Table::ApiKeys, &key, json!({ "revoked": true }));
    assert!(!can_read());
}

// TS: hub/convex/docMentions.test.ts:282
#[test]
fn a_table_mention_is_told_once_with_spaces_between_the_cells() {
    let p = page();
    let blocks = stored_markdown(&format!(
        "| Who | Task |\n| --- | --- |\n| [@Priya](mention:{}) | Review payroll |\n",
        p.priya
    ));
    save(&p, blocks);
    let got = notices(&p);
    assert_eq!(got.len(), 1);
    assert_eq!(got[0]["preview"], "Who Task @Priya Review payroll");
}

// TS: hub/convex/docMentions.test.ts:317
#[test]
fn unknown_removed_and_foreign_members_stay_in_the_page_and_are_not_told() {
    let p = page();
    let ghost = krnl_core::new_id(Table::Members);
    let foreign = p.w.put(Table::Members, json!({ "workspaceId": krnl_core::new_id(Table::Workspaces), "kind": "human", "role": "owner", "name": "Changed foreign" }));
    p.w.patch(Table::Members, &p.priya, json!({ "removed": true, "name": "Changed removed" }));
    let blocks = vec![paragraph(
        "g",
        vec![
            named(&ghost, "Ghost"),
            named("not an id!", "Invalid"),
            named(&p.priya, "Priya"),
            named(&foreign, "Foreign"),
        ],
    )];
    save(&p, blocks.clone());
    assert!(notices(&p).is_empty());
    assert_eq!(names(&p, &p.w.me, blocks.clone()), blocks);
}

// review-310 finding 10: TS keeps Maps, so a page naming many people costs one lookup per mention.
#[test]
fn a_page_naming_fifty_thousand_people_is_counted_in_one_pass_in_first_named_order() {
    const PEOPLE: usize = 50_000;
    let blocks: Vec<Value> = (0..2 * PEOPLE)
        .map(|i| paragraph(&format!("block{i}"), vec![named(&format!("m{}", i % PEOPLE), "Someone")]))
        .collect();
    let started = std::time::Instant::now();
    let got = mentions_in(&blocks);
    // Comparing every id with every earlier one takes over a billion string comparisons here.
    assert!(started.elapsed() < std::time::Duration::from_secs(20), "took {:?}", started.elapsed());
    let got: Vec<(String, Named)> = got.into_iter().collect();
    assert_eq!(got.len(), PEOPLE);
    for i in [0, 1, PEOPLE - 1] {
        let (id, named) = &got[i];
        assert_eq!(id, &format!("m{i}"));
        assert_eq!(named.count, 2);
        assert_eq!(named.blocks, Ordered::from(vec![(format!("block{i}"), 1), (format!("block{}", i + PEOPLE), 1)]));
    }
}

#[test]
fn nested_mentions_keep_map_order_and_count_only_inline_content() {
    let blocks = json!([
        null, false, 0, "text", [],
        { "content": { "rows": [{ "cells": [[named("b", "B"), named("a", "A")], { "content": named("b", "B") }] }] },
          "children": [{ "id": "child", "content": [{ "content": [named("a", "A")] }] }] },
        { "id": "second", "content": [named("b", "B"), { "type": "mention", "props": { "memberId": 4 } }],
          "children": "not an array" },
        { "id": "ignored", "type": "mention", "props": { "memberId": "block-itself" } }
    ]);
    assert_eq!(
        mentions_in(items_of(Some(&blocks))),
        Ordered::from(vec![
            ("b".into(), Named { count: 2, blocks: Ordered::from(vec![("".into(), 1), ("second".into(), 1)]) }),
            ("a".into(), Named { count: 1, blocks: Ordered::from(vec![("child".into(), 1)]) }),
        ])
    );
    for bad in [None, Some(json!(null)), Some(json!({"content": [named("a", "A")]})), Some(json!("bad"))] {
        assert!(mentions_in(items_of(bad.as_ref())).is_empty());
    }
    assert_eq!(
        block_text(
            items_of(Some(&json!([{ "id": "same", "content": "" }, { "id": "same", "content": "later" }]))),
            "same"
        ),
        ""
    );
    assert_eq!(
        block_text(
            items_of(Some(&json!([{ "children": [{ "id": "nested", "content": "\u{feff} é😀 \u{85}" }] }]))),
            "nested"
        ),
        "é😀 \u{85}"
    );
    assert_eq!(
        block_text(
            items_of(Some(
                &json!([{ "id": "empty-name", "content": [{ "type": "mention", "props": { "name": false } }] }])
            )),
            "empty-name"
        ),
        "@"
    );
    assert_eq!(block_text(items_of(Some(&blocks)), "missing"), "");
}

#[test]
fn the_cap_counts_readable_members_in_mention_order_even_when_notify_skips_one() {
    let p = page();
    let mut recipients = Vec::new();
    let mut content = vec![named("invalid", "Invalid"), named(&p.outsider, "Outsider"), named(&p.w.me, "Me")];
    for i in 0..MENTIONS_TOLD + 2 {
        let member = p.w.put(Table::Members, json!({ "workspaceId": p.w.ws, "kind": if i == 0 { "agent" } else { "human" }, "role": "owner", "name": format!("Person {i}") }));
        if i == 0 {
            let key = p
                .w
                .put(Table::ApiKeys, json!({ "workspaceId": p.w.ws, "createdBy": p.w.me, "perms": Perms::ALL_EDIT }));
            p.w.patch(Table::Members, &member, json!({ "archivedAt": 1, "agent": { "keyId": key } }));
        }
        content.push(named(&member, "Stored"));
        recipients.push(member);
    }
    save(&p, vec![paragraph("first", content)]);
    let got = notices(&p);
    assert_eq!(got.len(), MENTIONS_TOLD - 1);
    assert_eq!(
        got.iter().map(|n| str_of(n, "recipientId")).collect::<Vec<_>>(),
        recipients[1..MENTIONS_TOLD].iter().map(String::as_str).collect::<Vec<_>>()
    );
}

#[test]
fn empty_block_ids_titles_and_previews_and_non_array_previous_blocks_follow_javascript() {
    let p = page();
    p.w.patch(Table::Docs, &p.doc, json!({ "title": "", "blocks": { "unexpected": true } }));
    save(&p, vec![paragraph("", vec![named(&p.priya, "Priya")]), paragraph("later", vec![named(&p.priya, "Priya")])]);
    let got = notices(&p);
    assert_eq!(got[0]["title"], "Untitled");
    assert!(!got[0].contains_key("blockId"));
    assert!(!got[0].contains_key("preview"));
    save(&p, Vec::new());
    save(&p, vec![json!({ "id": "dup", "content": " \u{feff} " }), paragraph("dup", vec![named(&p.priya, "Priya")])]);
    let got = notices(&p);
    assert_eq!(got.len(), 2);
    assert_eq!(got[1]["blockId"], "dup");
    assert!(!got[1].contains_key("preview"));
    // A missing parent becomes restricted. This is not a failure to save the page.
    p.w.patch(Table::Docs, &p.doc, json!({ "parentId": krnl_core::new_id(Table::Docs) }));
    save(&p, Vec::new());
    save(&p, vec![paragraph("orphan", vec![named(&p.priya, "Priya")])]);
    assert_eq!(notices(&p).len(), 2);
}

#[test]
fn names_walk_tables_and_children_but_respect_guest_visibility_and_archived_fields() {
    let p = page();
    let archived = p.w.add_agent("New archived name");
    p.w.patch(Table::Members, &archived, json!({ "archivedAt": 0 }));
    let empty =
        p.w.put(Table::Members, json!({ "workspaceId": p.w.ws, "kind": "human", "name": "", "role": "member" }));
    p.w.patch(Table::Members, &p.priya, json!({ "name": "Priya now" }));
    let blocks = vec![json!({
        "id": "table", "props": { "keep": true },
        "content": { "rows": [{ "cells": [[named(&p.priya, "Old"), named(&p.outsider, "Hidden")], { "content": [named(&archived, "Archived"), named(&empty, "Stored empty")] }] }] },
        "children": [{ "id": "child", "content": named(&p.priya, "Old again"), "other": 1 }]
    })];
    let got = names(&p, &p.client, blocks.clone());
    assert_eq!(got[0]["content"]["rows"][0]["cells"][0][0]["props"]["name"], "Priya now");
    assert_eq!(got[0]["content"]["rows"][0]["cells"][0][1]["props"]["name"], "Hidden");
    assert_eq!(got[0]["content"]["rows"][0]["cells"][1]["content"][0]["props"]["name"], "Archived");
    assert_eq!(got[0]["content"]["rows"][0]["cells"][1]["content"][1]["props"]["name"], "Stored empty");
    assert_eq!(got[0]["children"][0]["content"]["props"]["name"], "Priya now");
    assert_eq!(got[0]["props"], blocks[0]["props"]);
    assert_eq!(blocks[0]["children"][0]["content"]["props"]["name"], "Old again");
    let mut terminal = named(&p.priya, "Old");
    terminal["content"] = json!([named(&p.priya, "Nested old")]);
    let got = names(
        &p,
        &p.w.me,
        vec![paragraph("p", vec![terminal, json!(null), json!(false), json!([named(&p.priya, "Array old")])])],
    );
    assert_eq!(got[0]["content"][0]["content"][0]["props"]["name"], "Nested old");
    assert_eq!(got[0]["content"][3][0]["props"]["name"], "Priya now");
    assert_eq!(
        names(&p, &p.w.me, vec![json!([1, 2]), json!(false), json!("ab")]),
        vec![json!({"0": 1, "1": 2}), json!({}), json!({"0": "a", "1": "b"})]
    );
}

#[test]
fn malformed_null_blocks_fail_and_string_spreads_that_need_lone_surrogates_are_refused() {
    let p = page();
    for (value, refused) in [(Value::Null, false), (json!("😀"), true), (json!("a😀b"), true)] {
        let ctx = Ctx::new(&p.w.app, &p.w.owner);
        let error =
            p.w.app
                .store
                .read(|r| {
                    let me = r.get(Table::Members, &p.w.me)?.unwrap();
                    Ok(with_current_names(&ctx, r, &me, vec![value]).unwrap_err())
                })
                .unwrap();
        let named = matches!(&error, krnl_core::AppError::App { code: "bad_request", message }
            if message == super::TEXT_BLOCK_OUTSIDE_BMP);
        assert_eq!(named, refused, "{error}");
    }
}

// TS: lib/document.ts:118,241 and docsNode.ts:25. Reads and transfers project blocks from
// the checked live document, so a primitive cannot reach withCurrentNames through these routes.
#[tokio::test]
async fn public_document_writes_cannot_persist_primitive_blocks_for_read_or_transfer() {
    let w = World::new("primitive-document-blocks");
    let key = w.ok(&w.owner, "keys:create", json!({ "workspaceId": w.ws, "label": "Document key" }));
    let key = key["key"].as_str().unwrap();
    const AGENT: &str = "codex@doc";
    let (status, made) = agent_tool(
        &w.app,
        key,
        AGENT,
        "doc_write",
        json!({ "title": "Persisted page", "markdown": "An ordinary 😀 character" }),
    )
    .await;
    assert_eq!(status, 200, "{made}");
    let page = &made["result"];
    let args = json!({ "id": page["id"], "format": "blocks" });
    let before = agent_tool(&w.app, key, AGENT, "doc_read", args.clone()).await;
    assert_eq!(before.0, 200, "{:?}", before.1);
    assert_eq!(before.1["result"]["blocks"][0]["content"][0]["text"], "An ordinary 😀 character");

    for blocks in [json!(["😀"]), json!([{ "type": "paragraph", "children": ["😀"] }])] {
        for (action, input) in [
            ("doc_write", json!({ "id": page["id"], "expectedRevision": page["revision"], "blocks": blocks })),
            (
                "knowledge_import",
                json!({ "title": "Invalid import", "sourceId": "invalid-block", "sourceHash": "v1",
                "blocks": blocks }),
            ),
        ] {
            let (status, body) = agent_tool(&w.app, key, AGENT, action, input).await;
            assert_eq!(
                (status, &body["error"]),
                (
                    400,
                    &json!({
                        "code": "bad_request", "message": "Invalid document blocks"
                    })
                )
            );
        }
    }

    // The legacy blocks column can contain arbitrary JSON. The read and transfer project fresh
    // blocks from the stored live content, whose objects already passed the editor schema.
    w.patch(Table::Docs, page["id"].as_str().unwrap(), json!({ "blocks": ["😀"] }));
    assert_eq!(agent_tool(&w.app, key, AGENT, "doc_read", args).await, before);
    let (status, exported) = post(
        &w.app,
        "/api/rpc",
        Some(&w.app.token),
        json!({ "calls": [{ "kind": "action", "path": "knowledge:exportPage", "args": { "docId": page["id"] } }] }),
    )
    .await;
    assert_eq!(status, 200, "{exported}");
    let exported = &exported["results"][0];
    assert_eq!(exported["status"], "success", "{exported}");
    assert_eq!(exported["value"]["blocks"], before.1["result"]["blocks"]);
}

// TS: hub/convex/docMentions.test.ts, "a guest's mention tells no one their directory hides"
#[test]
fn a_guests_mention_tells_no_one_their_directory_hides() {
    let p = page();
    // An agent on Rohan's device holds a workspace-wide grant: it reads the page, and a guest of Vale does not see it.
    let key = p.w.put(Table::ApiKeys, json!({ "workspaceId": p.w.ws, "createdBy": p.w.me, "perms": Perms::ALL_EDIT }));
    let codex = p.w.add_agent("codex@rog");
    p.w.patch(Table::Members, &codex, json!({ "agent": { "keyId": key } }));
    p.w.put(Table::Grants, json!({ "workspaceId": p.w.ws, "memberId": codex, "perms": Perms::ALL_EDIT }));
    let client = p.client.clone();
    save_by(&p, &client, vec![paragraph("a", vec![named(&codex, "codex@rog"), json!("check the venue")])]);
    assert!(notices(&p).is_empty());
    // A member's mention of the same agent tells it.
    let priya = p.priya.clone();
    save_by(
        &p,
        &priya,
        vec![
            paragraph("a", vec![named(&codex, "codex@rog"), json!("check the venue")]),
            paragraph("b", vec![named(&codex, "codex@rog"), json!("and the menu")]),
        ],
    );
    let told = notices(&p);
    assert_eq!(told.len(), 1);
    assert_eq!(told[0]["recipientId"], json!(codex));
}
