//! Who hears of an issue: hub/convex/issues.test.ts's inbox cases (tellAssignee, the notice that tells whoever filed
//! an issue it is done, and the comment notices), using the shared test world. Rohit and Priya, in a project Vale.

use serde_json::{json, Value};

use super::world::World;
use crate::Identity;

fn vale(name: &str) -> (World, String, Identity, String) {
    let w = World::new(name);
    let vale = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
    let (priya, priya_id) = w.join("priya");
    (w, vale.as_str().unwrap().to_owned(), priya, priya_id)
}

fn inbox(w: &World, who: &Identity) -> Vec<Value> {
    let items = w.ok(who, "inbox:list", json!({ "workspaceId": w.ws }));
    items.as_array().unwrap().iter().map(|i| i["n"].clone()).collect()
}

fn kinds(items: &[Value]) -> Vec<&str> {
    items.iter().map(|n| n["kind"].as_str().unwrap()).collect()
}

// TS: hub/convex/issues.test.ts:18
#[test]
fn issues_get_sequential_keys_and_land_in_the_assignee_inbox() {
    let (w, vale, priya, priya_id) = vale("assignee-inbox");
    let a = w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Write the brief" }));
    let b = w.ok(
        &w.owner,
        "issues:create",
        json!({ "projectId": vale, "title": "Ship it", "assigneeId": priya_id, "priority": 1, "dueDate": "2026-10-01" }),
    );
    assert_eq!((&a["key"], &b["key"]), (&json!("VAL-1"), &json!("VAL-2")));
    let items = inbox(&w, &priya);
    assert_eq!(items.len(), 1);
    assert_eq!(
        (&items[0]["kind"], &items[0]["title"], &items[0]["preview"]),
        (&json!("assigned"), &json!("VAL-2 Ship it"), &json!("Rohit assigned this to you"))
    );
    assert_eq!((&items[0]["issueId"], &items[0]["actorId"]), (&b["id"], &json!(w.me)));
    let mine = w.ok(&priya, "issues:mine", json!({ "workspaceId": w.ws }));
    let keys: Vec<&Value> = mine.as_array().unwrap().iter().map(|m| &m["key"]).collect();
    assert_eq!(keys, [&json!("VAL-2")]);
    // No one is told of giving an issue to themselves.
    w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Mine", "assigneeId": w.me }));
    assert!(inbox(&w, &w.owner).is_empty());
}

// TS: hub/convex/issues.test.ts:29
#[test]
fn done_notifies_the_creator_and_a_new_assignee_hears() {
    let (w, vale, priya, priya_id) = vale("done-tells-creator");
    let x = w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "One" }));
    w.ok(
        &priya,
        "issues:update",
        json!({ "issueId": x["id"], "status": "done", "labels": ["Launch", "launch", " web "] }),
    );
    let items = inbox(&w, &w.owner);
    assert_eq!(items.len(), 1);
    assert_eq!(
        (&items[0]["kind"], &items[0]["title"], &items[0]["preview"]),
        (&json!("comment"), &json!("VAL-1 One"), &json!("Priya marked it done"))
    );
    // Marking your own issue done tells no one, and nor does moving it anywhere else.
    let y = w.ok(&w.owner, "issues:create", json!({ "projectId": vale, "title": "Two" }));
    w.ok(&w.owner, "issues:update", json!({ "issueId": y["id"], "status": "done" }));
    w.ok(&priya, "issues:update", json!({ "issueId": y["id"], "status": "in_progress" }));
    assert_eq!(inbox(&w, &w.owner).len(), 1);

    // A new assignee hears, by the issue's title after the change; one taken off it does not.
    w.ok(&w.owner, "issues:update", json!({ "issueId": y["id"], "title": "Two, renamed", "assigneeId": priya_id }));
    let theirs = inbox(&w, &priya);
    assert_eq!(kinds(&theirs), ["assigned"]);
    assert_eq!(theirs[0]["title"], "VAL-2 Two, renamed");
    w.ok(&w.owner, "issues:update", json!({ "issueId": y["id"], "assigneeId": null }));
    assert_eq!(inbox(&w, &priya).len(), 1);
}

// TS: hub/convex/issues.test.ts:48
#[test]
fn comments_notify_the_assignee_and_the_creator_once_each() {
    let (w, vale, priya, priya_id) = vale("comment-tells");
    let i = w.ok(&priya, "issues:create", json!({ "projectId": vale, "title": "Logo" }));
    w.ok(&w.owner, "issues:update", json!({ "issueId": i["id"], "assigneeId": priya_id }));
    w.ok(&w.owner, "issues:comment", json!({ "issueId": i["id"], "body": "Looks good" }));
    let items = inbox(&w, &priya);
    // Assignee and creator both, told once.
    assert_eq!(kinds(&items), ["comment", "assigned"]);
    assert_eq!((&items[0]["title"], &items[0]["preview"]), (&json!("VAL-1 Logo"), &json!("Looks good")));
    // Her own comment tells only the others.
    w.ok(&priya, "issues:comment", json!({ "issueId": i["id"], "body": "Thanks" }));
    assert_eq!(inbox(&w, &priya).len(), 2);
    assert!(inbox(&w, &w.owner).is_empty(), "Rohit neither filed it nor has it");
}

// TS: hub/convex/issues.ts:1130 (commentOn's mentions)
#[test]
fn a_comment_tells_those_it_mentions_and_then_the_rest() {
    let (w, vale, priya, priya_id) = vale("comment-mentions");
    let (sam, sam_id) = w.join("sam");
    let agent = w.add_agent("claude@mac");
    let i = w.ok(&priya, "issues:create", json!({ "projectId": vale, "title": "Logo", "assigneeId": priya_id }));
    let body = format!("<@{priya_id}> and <@{sam_id}>, see <@{agent}>'s draft; not <@{}>", "k".repeat(32));
    w.ok(&w.owner, "issues:comment", json!({ "issueId": i["id"], "body": body }));
    let hers = inbox(&w, &priya);
    // A mention takes the place of the comment notice she would get as its creator and assignee.
    assert_eq!(kinds(&hers), ["mention"]);
    assert_eq!(hers[0]["preview"], "@Priya and @Sam, see @claude@mac's draft; not @someone");
    assert_eq!(kinds(&inbox(&w, &sam)), ["mention"]);
    // The agent runs no runner, so it hears in its inbox only (lib/agentHooks.ts onAgentAddressed).
    let n = w.app.store.read(|r| r.count(krnl_core::Table::Notifications, &[("recipientId", json!(agent))])).unwrap();
    assert_eq!(n, 1);

    // An archived agent keeps its name in the comment and is told nothing.
    w.patch(krnl_core::Table::Members, &agent, json!({ "archivedAt": 1 }));
    w.ok(&w.owner, "issues:comment", json!({ "issueId": i["id"], "body": format!("<@{agent}> again") }));
    let n = w.app.store.read(|r| r.count(krnl_core::Table::Notifications, &[("recipientId", json!(agent))])).unwrap();
    assert_eq!(n, 1);
    assert_eq!(inbox(&w, &priya)[0]["preview"], "@claude@mac again");
}

// SQL-only legacy fixtures: hosted JSONB cannot hold these bytes.
pub(super) fn legacy_patch(store: &krnl_store::Store, table: krnl_core::Table, id: &str, patch: Value) {
    store
        .write(|tx| {
            let mut row = tx.get(table, id)?.unwrap();
            row.extend(super::fields(patch));
            row.remove("_id");
            row.remove("_creationTime");
            assert_eq!(
                tx.conn().execute(
                    &format!("update {} set doc=?2 where id=?1", table.name()),
                    [id, &json!(row).to_string()]
                )?,
                1
            );
            Ok(())
        })
        .unwrap();
}

/// Raw documents and operations, including activity, history, notices, runs and job pieces.
/// Scheduler failure bookkeeping is compared separately when `scheduler` is false.
pub(super) fn issue_snapshot(store: &krnl_store::Store, scheduler: bool) -> Vec<(String, Vec<String>)> {
    store
        .read(|r| {
            let mut out = Vec::new();
            for table in krnl_core::Table::ALL.iter().map(|t| t.name()).chain([
                "ops",
                "fileChunks",
                "importedRows",
                "importedFiles",
            ]) {
                if !scheduler && table == krnl_core::Table::ScheduledFunctions.name() {
                    continue;
                }
                let order = if table == "ops" {
                    "seq"
                } else if table == "fileChunks" {
                    "id,n"
                } else {
                    "id"
                };
                let mut s = r.conn().prepare(&format!("select * from {table} order by {order}"))?;
                let columns = s.column_count();
                let rows = s.query_map([], |row| {
                    (0..columns)
                        .map(|i| Ok(format!("{:?}", row.get_ref(i)?)))
                        .collect::<krnl_store::rusqlite::Result<Vec<_>>>()
                        .map(|r| r.join("|"))
                })?;
                out.push((table.to_owned(), rows.collect::<krnl_store::rusqlite::Result<Vec<_>>>()?));
            }
            Ok(out)
        })
        .unwrap()
}

#[test]
fn legacy_description_capture_refuses_loss_and_keeps_public_history_and_pruning_intact() {
    use krnl_core::Table;
    let (w, p, _, _) = vale("legacy-description");
    let i = w.ok(&w.owner, "issues:create", json!({"projectId":p,"title":"Old", "description":"seed"}));
    let id = i["id"].as_str().unwrap();
    // Fill the pruning boundary, so a successful bad capture would also delete an old entry.
    for revision in 0..50 {
        w.put(
            Table::IssueDescriptions,
            json!({"issueId":id,"authorId":w.me,"description":format!("History {revision}"),"revision":revision}),
        );
    }
    legacy_patch(&w.app.store, Table::Issues, id, json!({"description":"A\0B","descriptionRevision":50}));
    let history = w.ok(&w.owner, "issues:descriptionHistory", json!({"issueId":id}));
    assert_eq!(history.as_array().unwrap().len(), 50);
    let before = issue_snapshot(&w.app.store, true);
    let result =
        w.call(&w.owner, "issues:update", json!({"issueId":id,"description":"replacement","descriptionRevision":50}));
    let after = w.ok(&w.owner, "issues:descriptionHistory", json!({"issueId":id}));
    assert!(result.is_err(), "capture lost original bytes: {after}");
    assert!(matches!(result.unwrap_err(), krnl_core::AppError::Internal(e) if e.to_string().contains("U+0000")));
    assert_eq!(after, history);
    assert_eq!(issue_snapshot(&w.app.store, true), before);
}

#[test]
fn legacy_description_capture_rolls_back_a_proven_earlier_registered_update() {
    use krnl_core::Table;
    let (w, p, _, _) = vale("legacy-description-rollback");
    let good = w.ok(&w.owner, "issues:create", json!({"projectId":p,"title":"Good","description":"before"}));
    let bad = w.ok(&w.owner, "issues:create", json!({"projectId":p,"title":"Bad"}));
    legacy_patch(&w.app.store, Table::Issues, bad["id"].as_str().unwrap(), json!({"description":"A\0B"}));
    let before = issue_snapshot(&w.app.store, true);
    let super::Run::Mutation(update) = super::find("issues:update", "mutation").unwrap() else { panic!() };
    let ctx = crate::rpc::Ctx::new(&w.app, &w.owner);
    let result = w.app.store.write(|tx| {
        update(&ctx, tx, json!({"issueId":good["id"],"description":"after","priority":2}))?;
        assert_eq!(tx.get(Table::Issues, good["id"].as_str().unwrap())?.unwrap()["description"], "after");
        assert_eq!(tx.count(Table::IssueDescriptions, &[("issueId", good["id"].clone())])?, 1);
        assert!(tx.count(Table::IssueActivity, &[("issueId", good["id"].clone())])? > 1);
        update(&ctx, tx, json!({"issueId":bad["id"],"description":"replacement"}))?;
        Ok(())
    });
    assert!(result.is_err(), "unsafe history capture committed after an earlier actual edit");
    assert_eq!(issue_snapshot(&w.app.store, true), before);
}

#[test]
fn legacy_description_capture_checks_borrowed_author_and_revision_only_when_used() {
    use krnl_core::Table;
    let (w, p, _, _) = vale("legacy-description-metadata");
    for metadata in [
        json!({"descriptionBy":format!("{}\0",w.me)}),
        json!({"descriptionRevision":{"old":"r\0"}}),
        json!({"creatorId":format!("{}\0",w.me)}),
    ] {
        let made = w.ok(&w.owner, "issues:create", json!({"projectId":p,"title":"Metadata","description":"clean"}));
        let id = made["id"].as_str().unwrap();
        legacy_patch(&w.app.store, Table::Issues, id, metadata);
        let before = issue_snapshot(&w.app.store, true);
        let result = w.call(&w.owner, "issues:update", json!({"issueId":id,"description":"new"}));
        assert!(
            matches!(result,Err(krnl_core::AppError::Internal(ref e)) if e.to_string().contains("U+0000")),
            "borrowed metadata cleaned: {result:?}"
        );
        assert_eq!(issue_snapshot(&w.app.store, true), before);
    }
    let empty = w.ok(&w.owner, "issues:create", json!({"projectId":p,"title":"Empty"}));
    legacy_patch(&w.app.store, Table::Issues, empty["id"].as_str().unwrap(), json!({"descriptionBy":"old\0"}));
    w.ok(&w.owner, "issues:update", json!({"issueId":empty["id"],"description":"fresh\0text"}));
    assert_eq!(
        w.app.store.read(|r| r.get(Table::Issues, empty["id"].as_str().unwrap())).unwrap().unwrap()["description"],
        "freshtext"
    );
}

// TS: hub/convex/issueFixes.test.ts:93-106 (stale revision refusal only, plus legacy order controls).
#[test]
fn legacy_description_capture_keeps_stale_access_queue_and_same_value_order() {
    use krnl_core::{AppError, Table};
    let (w, p, priya, _) = vale("legacy-description-order");
    let i = w.ok(&w.owner, "issues:create", json!({"projectId":p,"title":"Old"}));
    let id = i["id"].as_str().unwrap();
    legacy_patch(&w.app.store, Table::Issues, id, json!({"description":"A\0B","descriptionRevision":4}));
    let before = issue_snapshot(&w.app.store, true);
    assert_eq!(
        w.refused(&w.owner, "issues:update", json!({"issueId":id,"description":"new","descriptionRevision":3})),
        "The description changed since you opened it. Copy your text, reload, and add it to the new version."
    );
    assert_eq!(issue_snapshot(&w.app.store, true), before);
    for (state, message) in [
        ("queued", "Queued scope is fixed. Cancel this job and create a new issue to change it"),
        ("accepted", "Reviewed scope is fixed. Create a new issue to change it"),
    ] {
        w.patch(Table::Issues, id, json!({"workQueue":{"state":state}}));
        assert_eq!(
            w.refused(&w.owner, "issues:update", json!({"issueId":id,"description":"new","descriptionRevision":3})),
            message
        );
    }
    let shut = w.ok(&w.owner, "folders:create", json!({"projectId":p,"name":"Private"}));
    w.ok(&w.owner, "folders:setAccess", json!({"folderId":shut,"members":[w.me]}));
    w.patch(Table::Issues, id, json!({"folderId":shut}));
    assert!(matches!(
        w.call(&priya, "issues:update", json!({"issueId":id,"description":"new","descriptionRevision":3})),
        Err(AppError::App { code: "not_found" | "forbidden", .. })
    ));
    w.patch(Table::Issues, id, json!({"workQueue":null}));
    // An unchanged description with a stale revision is not captured; unrelated edits do not consume it.
    w.ok(&w.owner, "issues:update", json!({"issueId":id,"description":"A\0B","descriptionRevision":0,"priority":2}));
    w.ok(&w.owner, "issues:update", json!({"issueId":id,"priority":3}));
    assert_eq!(w.app.store.read(|r| r.get(Table::Issues, id)).unwrap().unwrap()["description"], "A\0B");
    assert_eq!(w.ok(&w.owner, "issues:descriptionHistory", json!({"issueId":id})), json!([]));
}

#[test]
fn legacy_description_fresh_strings_keep_hosted_cleanup_and_clean_history_prunes() {
    use krnl_core::Table;
    let (w, p, _, _) = vale("fresh-description-history");
    let i = w.ok(&w.owner, "issues:create", json!({"projectId":p,"title":"Fresh","description":"A\0B"}));
    let id = i["id"].as_str().unwrap();
    for revision in 0..50 {
        w.put(
            Table::IssueDescriptions,
            json!({"issueId":id,"authorId":w.me,"description":format!("old{revision}"),"revision":revision}),
        );
    }
    w.patch(Table::Issues, id, json!({"descriptionRevision":50}));
    w.ok(&w.owner, "issues:update", json!({"issueId":id,"description":"new\0text","descriptionRevision":50}));
    let row = w.app.store.read(|r| r.get(Table::Issues, id)).unwrap().unwrap();
    assert_eq!(row["description"], "newtext");
    assert_eq!(row["descriptionRevision"], 51);
    let history = w.ok(&w.owner, "issues:descriptionHistory", json!({"issueId":id}));
    assert_eq!(history.as_array().unwrap().len(), 50);
    assert_eq!(history[0]["description"], "AB");
    assert_eq!(history[0]["revision"], 50);
    assert_eq!(history[0]["author"]["_id"], w.me);
    assert_eq!(history[49]["revision"], 1);
    w.ok(&w.owner, "issues:update", json!({"issueId":id,"description":r"literal\u0000"}));
    assert_eq!(w.app.store.read(|r| r.get(Table::Issues, id)).unwrap().unwrap()["description"], r"literal\u0000");
}

fn single_label_fixture(name: &str, label: &str) -> (World, String, String, Identity) {
    let (w, project, priya, _) = vale(name);
    let made = w.ok(&w.owner, "issues:create", json!({"projectId":project,"title":"Legacy labels"}));
    let id = made["id"].as_str().unwrap().to_owned();
    legacy_patch(&w.app.store, krnl_core::Table::Issues, &id, json!({"labels":[label,"x"]}));
    (w, project, id, priya)
}

// IssueDetail.tsx:230 sends the retained raw labels plus the newly entered label.
#[test]
fn legacy_single_labels_uppercase_editor_payload_refuses_without_aliasing() {
    let (w, _, id, _) = single_label_fixture("single-label-uppercase", "X\0");
    let before = issue_snapshot(&w.app.store, true);
    let result = w.call(&w.owner, "issues:update", json!({"issueId":id,"labels":["X\0","x","new"]}));
    let error = result.expect_err("the editor must not turn the retained X+NUL into a second clean x");
    assert!(error.to_string().contains("U+0000"), "{error}");
    assert_eq!(issue_snapshot(&w.app.store, true), before);
}

#[test]
fn legacy_single_labels_whitespace_editor_payload_refuses_and_rolls_back_earlier_writes() {
    use krnl_core::Table;
    let (w, project, id, _) = single_label_fixture("single-label-whitespace", " x\0 ");
    let good = w.ok(&w.owner, "issues:create", json!({"projectId":project,"title":"Before"}));
    let args = json!({"issueId":id,"labels":[" x\0 ","x","new"]});
    let before = issue_snapshot(&w.app.store, true);
    let error = w.call(&w.owner, "issues:update", args.clone()).expect_err("trimming a retained old label must refuse");
    assert!(error.to_string().contains("U+0000"), "{error}");
    assert_eq!(issue_snapshot(&w.app.store, true), before);
    let super::Run::Mutation(update) = super::find("issues:update", "mutation").unwrap() else { panic!() };
    let ctx = crate::rpc::Ctx::new(&w.app, &w.owner);
    let result = w.app.store.write(|tx| {
        update(&ctx, tx, json!({"issueId":good["id"],"title":"Staged","priority":2}))?;
        assert_eq!(tx.get(Table::Issues, good["id"].as_str().unwrap())?.unwrap()["title"], "Staged");
        assert!(tx.count(Table::IssueActivity, &[("issueId", good["id"].clone())])? > 1);
        update(&ctx, tx, args)?;
        Ok(())
    });
    let error = result.expect_err("the unsafe editor write must roll back the earlier actual update");
    assert!(error.to_string().contains("U+0000"), "{error}");
    assert_eq!(issue_snapshot(&w.app.store, true), before);
}

#[test]
fn legacy_single_labels_keep_canonical_refusal_order_and_non_label_edits() {
    use krnl_core::{AppError, Table};
    let (w, project, id, priya) = single_label_fixture("single-label-order", "X\0");
    let before = issue_snapshot(&w.app.store, true);
    assert!(w
        .refused(&w.owner, "issues:update", json!({"issueId":id,"labels":["X\0","x","new"],"priority":99}))
        .contains("priority must be a whole number"));
    assert!(w
        .refused(&w.owner, "issues:update", json!({"issueId":id,"labels":["X\0","x","a".repeat(31)]}))
        .contains("Labels can be at most 30 characters"));
    assert_eq!(issue_snapshot(&w.app.store, true), before);
    w.patch(Table::Issues, &id, json!({"workQueue":{"state":"queued"}}));
    let before = issue_snapshot(&w.app.store, true);
    assert_eq!(
        w.refused(&w.owner, "issues:update", json!({"issueId":id,"labels":["X\0","x","new"],"status":"in_progress"})),
        "Use Work queue to claim, review or cancel this issue"
    );
    assert_eq!(issue_snapshot(&w.app.store, true), before);
    w.patch(Table::Issues, &id, json!({"workQueue":null}));
    let shut = w.ok(&w.owner, "folders:create", json!({"projectId":project,"name":"Private"}));
    w.ok(&w.owner, "folders:setAccess", json!({"folderId":shut,"members":[w.me]}));
    w.patch(Table::Issues, &id, json!({"folderId":shut}));
    let before = issue_snapshot(&w.app.store, true);
    assert!(matches!(
        w.call(&priya, "issues:update", json!({"issueId":id,"labels":["X\0","x","new"]})),
        Err(AppError::App { code: "not_found" | "forbidden", .. })
    ));
    assert_eq!(issue_snapshot(&w.app.store, true), before);
    w.ok(&w.owner, "issues:update", json!({"issueId":id,"priority":2}));
    assert_eq!(w.app.store.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap()["labels"], json!(["X\0", "x"]));
}

#[test]
fn legacy_single_labels_keep_fresh_cleanup_unchanged_carries_and_explicit_removals() {
    use krnl_core::Table;
    let (w, _, id, _) = single_label_fixture("single-label-fresh", "x\0");
    w.ok(&w.owner, "issues:update", json!({"issueId":id,"labels":["x\0","x","new\0"]}));
    assert_eq!(w.app.store.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap()["labels"], json!(["x\0", "x", "new"]));
    w.ok(&w.owner, "issues:update", json!({"issueId":id,"labels":["x","new"]}));
    assert_eq!(w.app.store.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap()["labels"], json!(["x", "new"]));
    legacy_patch(&w.app.store, Table::Issues, &id, json!({"labels":["X\0","x"]}));
    // The old label is explicitly removed; these are fresh strings, not carried values.
    w.ok(&w.owner, "issues:update", json!({"issueId":id,"labels":["fresh\0",r"literal\u0000"]}));
    assert_eq!(
        w.app.store.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap()["labels"],
        json!(["fresh", r"literal\u0000"])
    );
}

// TRACKER m-label-displacement remains OPEN: the positional store guard conservatively refuses this safe carry.
#[test]
fn known_limit_m_label_displacement_refuses_clean_removal_before_raw_carry() {
    use krnl_core::Table;
    let (w, _, id, _) = single_label_fixture("known-label-displacement", "x");
    legacy_patch(&w.app.store, Table::Issues, &id, json!({"labels":["x","y\0"]}));
    let before = issue_snapshot(&w.app.store, true);
    assert!(w
        .refused(&w.owner, "issues:update", json!({"issueId":id,"labels":["y\0"],"priority":99}))
        .contains("priority must be a whole number"));
    let error = w.call(&w.owner, "issues:update", json!({"issueId":id,"labels":["y\0"]})).unwrap_err();
    assert!(error.to_string().contains("U+0000 in a displaced legacy string"), "{error}");
    assert_eq!(issue_snapshot(&w.app.store, true), before);
    assert_eq!(w.app.store.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap()["labels"], json!(["x", "y\0"]));
    w.ok(&w.owner, "issues:update", json!({"issueId":id,"labels":["x"]}));
    assert_eq!(w.app.store.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap()["labels"], json!(["x"]));
    w.ok(&w.owner, "issues:update", json!({"issueId":id,"labels":["x","y"]}));
    w.ok(&w.owner, "issues:update", json!({"issueId":id,"labels":["y"]}));
    assert_eq!(w.app.store.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap()["labels"], json!(["y"]));
}
