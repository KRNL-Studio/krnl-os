//! hub/convex/deleteForever.test.ts, the deleteForever parts of knowledgeBulk.test.ts, and the cases of
//! issues.test.ts, runs.test.ts and subIssues.test.ts that delete an issue for good. Moving a project's
//! knowledge (moveKnowledge.ts) is ported in move_knowledge.rs and tested in move_knowledge/tests.rs. Where
//! today's tests move it, these set the project's `moving` and `movingIn` and move rows by hand, as that move
//! leaves them, only to isolate the deleteForever answers.

use std::collections::HashMap;

use krnl_core::id::new_id_numbered;
use krnl_core::parents::number_of;
use krnl_core::{AppError, Table};
use krnl_store::Doc;
use serde_json::{json, Value};

use crate::functions::agent_api::tests::{Studio, World};
use crate::functions::purge::PURGE_BATCH;
use crate::functions::world::person;
use crate::functions::{fields, now_ms};
use crate::Identity;

/// deleteForever.test.ts:14 world: Rohit owns KRNL and its project Vale; Priya and Sam came in by a code.
pub(crate) struct Fx {
    pub w: World,
    pub s: Studio,
    pub vale: String,
    pub rohit: Identity,
    pub priya: Identity,
    pub priya_id: String,
    pub sam: Identity,
    /// Vale's #general.
    pub general: String,
}

impl Fx {
    pub(crate) fn new(name: &str) -> Fx {
        let w = World::new(name);
        let s = w.studio("KRNL");
        let vale = w.project(&s, "Vale");
        let code = w.ui("rooms:createCode", json!({ "workspaceId": s.ws }));
        let join = |letters: &str| {
            let who = person(letters);
            w.ui_as(&who, "users:ensure", json!({})).unwrap();
            w.ui_as(&who, "rooms:enter", json!({ "code": code["display"] })).unwrap();
            let id = w.member(&s, &who.name);
            (who, id)
        };
        let (priya, priya_id) = join("priya");
        let (sam, _) = join("sam");
        let general = w.channel(&s, Some(&vale));
        let rohit = w.app.identity.clone();
        Fx { w, s, vale, rohit, priya, priya_id, sam, general }
    }

    pub(crate) fn call(&self, who: &Identity, path: &str, a: Value) -> Result<Value, AppError> {
        self.w.ui_as(who, path, a)
    }

    pub(crate) fn ok(&self, who: &Identity, path: &str, a: Value) -> Value {
        self.call(who, path, a).unwrap_or_else(|e| panic!("{path}: {e}"))
    }

    pub(crate) fn no(&self, who: &Identity, path: &str, a: Value) -> String {
        match self.call(who, path, a) {
            Err(e) => e.to_string(),
            Ok(v) => panic!("{path} was not refused: {v}"),
        }
    }

    pub(crate) fn doc(&self, who: &Identity, title: &str, parent: Option<&str>) -> String {
        let mut a = json!({ "workspaceId": self.s.ws, "projectId": self.vale, "title": title });
        if let Some(p) = parent {
            a["parentId"] = json!(p);
        }
        self.ok(who, "docs:create", a).as_str().unwrap().to_owned()
    }

    pub(crate) fn made(&self, who: &Identity, path: &str, a: Value) -> String {
        self.ok(who, path, a).as_str().unwrap().to_owned()
    }

    pub(crate) fn row(&self, table: Table, id: &str) -> Option<Doc> {
        self.w.app.store.read(|r| r.get(table, id)).unwrap()
    }

    pub(crate) fn gone(&self, table: Table, id: &str) -> bool {
        self.row(table, id).is_none()
    }

    pub(crate) fn remove(&self, who: &Identity, kind: &str, id: &str, confirm: &str) -> Result<Value, AppError> {
        self.call(who, "deleteForever:remove", json!({ "target": { "kind": kind, "id": id }, "confirm": confirm }))
    }

    pub(crate) fn what_goes(&self, who: &Identity, kind: &str, id: &str) -> Value {
        self.ok(who, "deleteForever:whatGoes", json!({ "target": { "kind": kind, "id": id } }))
    }

    pub(crate) fn archive_project(&self, id: &str) {
        self.ok(&self.rohit, "projects:update", json!({ "projectId": id, "status": "archived" }));
    }

    /// deleteForever.test.ts:395 crowded: pages put straight into a project, more than one call takes.
    pub(crate) fn crowded(&self, project: &str, n: i64) {
        let (ws, me) = (self.s.ws.clone(), self.s.owner.clone());
        self.w
            .app
            .store
            .write(|tx| {
                for i in 0..n {
                    let doc = json!({ "workspaceId": ws, "projectId": project, "title": format!("Page {i}"),
                                      "markdown": "", "archived": false, "createdBy": me, "updatedAt": 0, "updatedBy": me });
                    tx.insert(Table::Docs, fields(doc))?;
                }
                Ok(())
            })
            .unwrap();
    }

    fn pending(&self) -> i64 {
        self.w
            .app
            .store
            .read(|r| {
                Ok(r.conn().query_row(
                    "select count(*) from _scheduled_functions where doc ->> '$.state.kind' = 'pending'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .unwrap()
    }

    fn pending_names(&self) -> Vec<String> {
        self.w
            .app
            .store
            .read(|r| {
                let mut stmt = r.conn().prepare(
                    "select doc ->> '$.name' from _scheduled_functions where doc ->> '$.state.kind' = 'pending'",
                )?;
                let names = stmt.query_map([], |row| row.get(0))?;
                Ok(names.collect::<Result<Vec<String>, _>>()?)
            })
            .unwrap()
    }

    /// As `t.finishAllScheduledFunctions`: every job, however far off, and the ones they schedule, until none is
    /// left. A queued run's half-hourly check is among them.
    pub(crate) fn settle(&self) {
        for _ in 0..200 {
            if self.pending() == 0 {
                return;
            }
            for action in crate::scheduler::run_due(&self.w.app, now_ms() + 2.0 * 3_600_000.0).unwrap().actions {
                action.join().unwrap();
            }
        }
        panic!("the jobs never settled: {:?}", self.pending_names());
    }

    /// deleteForever.test.ts:365 deleteStoppingPartWay: Vale is deleted for good with its next batch failing, as a
    /// batch can, so the deletion stops part way and the project stays, marked as being deleted.
    pub(crate) fn delete_stopping_part_way(&self) {
        assert_eq!(self.remove(&self.rohit, "project", &self.vale, "Vale").unwrap(), json!({ "done": false }));
        self.w
            .app
            .store
            .write(|tx| {
                Ok(tx.conn().execute(
                    "update _scheduled_functions set doc = json_set(doc, '$.state.kind', 'failed')
                     where doc ->> '$.name' = 'deletions:step' and doc ->> '$.state.kind' = 'pending'",
                    [],
                )?)
            })
            .unwrap();
        self.settle();
    }

    /// Notifications in a channel, so a purge from it outlasts the first batch.
    pub(crate) fn notes_in(&self, channel: &str, n: i64) {
        let (ws, me) = (self.s.ws.clone(), self.s.owner.clone());
        self.w
            .app
            .store
            .write(|tx| {
                for i in 0..n {
                    let note = json!({ "workspaceId": ws, "recipientId": me, "kind": "mention", "channelId": channel,
                                       "title": format!("Note {i}") });
                    tx.insert(Table::Notifications, fields(note))?;
                }
                Ok(())
            })
            .unwrap();
    }
}

fn goes(preview: &Value) -> &Vec<Value> {
    preview["goes"].as_array().unwrap()
}

// TS: hub/convex/deleteForever.test.ts:34
#[test]
fn whoever_made_a_doc_or_an_owner_or_admin_deletes_it_for_good_by_typing_its_title() {
    let x = Fx::new("df-doc");
    let doc = x.doc(&x.priya, "Launch plan", None);
    let child = x.doc(&x.priya, "Venues", Some(&doc));

    // The dialog's list: the page beneath it goes too.
    let preview = x.what_goes(&x.priya, "doc", &doc);
    assert_eq!(
        (&preview["kind"], &preview["name"], &preview["pages"]),
        (&json!("doc"), &json!("Launch plan"), &json!(["Venues"]))
    );
    assert!(preview.get("refused").is_none());
    assert!(goes(&preview).contains(&json!({ "count": 1, "words": "page" })), "{preview}");
    // Someone else with edit access sees why not.
    let theirs = x.what_goes(&x.sam, "doc", &doc);
    assert!(theirs["refused"].as_str().unwrap().contains("Only whoever made this doc"), "{theirs}");
    let refusal = x.remove(&x.sam, "doc", &doc, "Launch plan").unwrap_err().to_string();
    assert!(refusal.contains("Only whoever made this doc"), "{refusal}");

    let refusal = x.remove(&x.priya, "doc", &doc, "Launch").unwrap_err().to_string();
    assert_eq!(refusal, "Type Launch plan to delete it for good");
    assert_eq!(x.remove(&x.priya, "doc", &doc, " Launch plan ").unwrap(), json!({ "done": true }));
    x.settle();
    assert!(x.gone(Table::Docs, &doc));
    assert!(x.gone(Table::Docs, &child));
    assert_eq!(x.what_goes(&x.priya, "doc", &doc), Value::Null);

    // An owner deletes anyone's.
    let sams = x.doc(&x.sam, "Notes", None);
    x.remove(&x.rohit, "doc", &sams, "Notes").unwrap();
    assert!(x.gone(Table::Docs, &sams));
}

// TS: hub/convex/deleteForever.test.ts:71
#[test]
fn databases_and_boards_follow_the_same_rule_and_nobody_outside_a_folder_learns_they_exist() {
    let x = Fx::new("df-database-board");
    let database =
        x.made(&x.priya, "databases:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Venues" }));
    let board =
        x.made(&x.priya, "boards:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Launch map" }));
    let refusal = x.remove(&x.sam, "database", &database, "Venues").unwrap_err().to_string();
    assert!(refusal.contains("Only whoever made"), "{refusal}");
    x.remove(&x.priya, "database", &database, "Venues").unwrap();
    x.remove(&x.priya, "board", &board, "Launch map").unwrap();
    assert!(x.gone(Table::Databases, &database));
    assert!(x.gone(Table::Boards, &board));

    // In a folder Sam is not let into, it is simply not there for him.
    let hr = x.made(&x.rohit, "folders:create", json!({ "projectId": x.vale, "name": "HR" }));
    x.ok(&x.rohit, "folders:setAccess", json!({ "folderId": hr, "members": [x.priya_id] }));
    let hidden = x.made(
        &x.priya,
        "docs:create",
        json!({ "workspaceId": x.s.ws, "projectId": x.vale, "folderId": hr, "title": "Salaries" }),
    );
    assert_eq!(x.what_goes(&x.sam, "doc", &hidden), Value::Null);
    assert_eq!(x.remove(&x.sam, "doc", &hidden, "Salaries").unwrap_err().to_string(), "No such doc");
}

// TS: hub/convex/deleteForever.test.ts:100, only its deleteForever:remove line for #general, and the preview's refusal
// for it. Archiving, restoring, the lists, renaming and channels:remove are channels/tests.rs's.
#[test]
fn general_is_never_deleted_for_good() {
    let x = Fx::new("df-general");
    let refusal = x.remove(&x.rohit, "channel", &x.general, "#general").unwrap_err().to_string();
    assert_eq!(refusal, "Every room keeps its general channel");
    let preview = x.what_goes(&x.rohit, "channel", &x.general);
    assert_eq!(preview["refused"], "Every room keeps its general channel");
}

// TS: hub/convex/deleteForever.test.ts:142
#[test]
fn a_deleted_chat_root_keeps_its_deleted_line_only_while_it_has_replies() {
    let x = Fx::new("df-chat-root");
    let root = x.made(&x.priya, "messages:send", json!({ "channelId": x.general, "body": "Who has the keys?" }));
    let reply = x.made(&x.rohit, "messages:send", json!({ "channelId": x.general, "body": "I do", "parentId": root }));
    x.ok(&x.priya, "messages:remove", json!({ "id": root }));
    let thread = x.ok(&x.rohit, "messages:thread", json!({ "rootId": root }));
    assert!(thread["root"]["message"]["body"].as_str().unwrap().contains("deleted"), "{thread}");
    // The last reply goes, and the empty line goes with it.
    x.ok(&x.rohit, "messages:remove", json!({ "id": reply }));
    assert!(x.gone(Table::Messages, &reply));
    assert!(x.gone(Table::Messages, &root));
    // A root nobody answered goes at once.
    let lone = x.made(&x.priya, "messages:send", json!({ "channelId": x.general, "body": "Typo" }));
    x.ok(&x.priya, "messages:remove", json!({ "id": lone }));
    assert!(x.gone(Table::Messages, &lone));
}

// TS: hub/convex/deleteForever.test.ts:158
#[test]
fn an_issue_is_deleted_for_good_by_its_key() {
    let x = Fx::new("df-issue");
    let issue = x.ok(&x.priya, "issues:create", json!({ "projectId": x.vale, "title": "Book the hall" }));
    let (id, key) = (issue["id"].as_str().unwrap(), issue["key"].as_str().unwrap());
    let preview = x.what_goes(&x.priya, "issue", id);
    assert_eq!(preview["name"], key);
    // Deleting an issue leaves its sub-issues as issues of their own, and the question says so.
    assert_eq!(
        preview["stays"],
        json!(["Chat messages about it stay in their channels.", "Any sub-issues stay as issues of their own."])
    );
    let refusal = x.remove(&x.sam, "issue", id, key).unwrap_err().to_string();
    assert!(refusal.contains("Only whoever made this issue"), "{refusal}");
    let refusal = x.remove(&x.priya, "issue", id, "Book the hall").unwrap_err().to_string();
    assert_eq!(refusal, format!("Type {key} to delete it for good"));
    x.remove(&x.rohit, "issue", id, key).unwrap();
    assert!(x.gone(Table::Issues, id));
}

// TS: hub/convex/deleteForever.test.ts:171, its delete forever part: who may, archiving first, and that the deletion
// takes the issue and leaves what moved out. Its moveKnowledge part (the refusals, the copied folders and their access)
// is tested in move_knowledge/tests.rs, archived_project_moves_knowledge_under_restricted_folder_copies; here a page
// and a database are put in Ridge by hand, as the move leaves them.
#[test]
fn a_project_is_deleted_only_once_archived_and_what_moved_out_stays() {
    let x = Fx::new("df-project");
    let plan = x.doc(&x.rohit, "Plan", None);
    let database =
        x.made(&x.rohit, "databases:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "People" }));
    let issue = x.ok(&x.rohit, "issues:create", json!({ "projectId": x.vale, "title": "Goes with it" }));
    let issue = issue["id"].as_str().unwrap().to_owned();

    let refusal = x.remove(&x.priya, "project", &x.vale, "Vale").unwrap_err().to_string();
    assert!(refusal.contains("owner or admin"), "{refusal}");
    let refusal = x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap_err().to_string();
    assert_eq!(refusal, "Archive the project first. Archiving can be undone.");
    let ridge = x.w.project(&x.s, "Ridge");
    x.archive_project(&x.vale);
    x.w.patch(Table::Docs, &plan, json!({ "projectId": ridge }));
    x.w.patch(Table::Databases, &database, json!({ "projectId": ridge }));
    // Priya still reaches the page where it is now.
    assert_ne!(x.what_goes(&x.priya, "doc", &plan), Value::Null);

    // Now it goes, with its issues, and what moved stays.
    assert!(goes(&x.what_goes(&x.rohit, "project", &x.vale)).contains(&json!({ "count": 1, "words": "issue" })));
    x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap();
    x.settle();
    assert!(x.gone(Table::Projects, &x.vale));
    assert!(x.gone(Table::Issues, &issue));
    assert!(!x.gone(Table::Docs, &plan));
    assert!(!x.gone(Table::Databases, &database));
}

// TS: hub/convex/deleteForever.test.ts:253, only its "still moving" refusal, with the move marked on the project by hand
// as moveKnowledge.start marks it. The move carrying on in batches is tested in move_knowledge/tests.rs,
// batches_lock_both_projects_and_clear_their_marks_after_scheduler_completion.
#[test]
fn a_project_cannot_be_deleted_while_its_knowledge_is_still_moving() {
    let x = Fx::new("df-moving");
    let ridge = x.w.project(&x.s, "Ridge");
    x.archive_project(&x.vale);
    x.w.patch(Table::Projects, &x.vale, json!({ "moving": { "to": ridge, "folders": [] } }));
    let refusal = x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap_err().to_string();
    assert_eq!(
        refusal,
        "Its docs, databases and boards are still moving to another project. Try again once they are there."
    );
    x.w.patch(Table::Projects, &x.vale, json!({ "moving": null }));
    x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap();
}

// TS: hub/convex/deleteForever.test.ts:332
#[test]
fn nobody_who_may_not_delete_a_project_is_told_what_it_holds() {
    let x = Fx::new("df-guest");
    let code = x.ok(&x.rohit, "rooms:createCode", json!({ "workspaceId": x.s.ws, "projectId": x.vale }));
    let guest = person("guest");
    x.ok(&guest, "users:ensure", json!({}));
    x.ok(&guest, "rooms:enter", json!({ "code": code["display"] }));
    let folder = x.made(&x.rohit, "folders:create", json!({ "projectId": x.vale, "name": "Private" }));
    x.ok(&x.rohit, "folders:setAccess", json!({ "folderId": folder, "members": [] }));
    let secret = x.made(
        &x.rohit,
        "docs:create",
        json!({ "workspaceId": x.s.ws, "projectId": x.vale, "folderId": folder, "title": "Acquisition" }),
    );
    assert_eq!(x.ok(&guest, "docs:get", json!({ "docId": secret })), Value::Null);
    let mut seen = x.what_goes(&guest, "project", &x.vale);
    let refused = seen.as_object_mut().unwrap().remove("refused").unwrap();
    assert!(refused.as_str().unwrap().contains("owner or admin"), "{refused}");
    assert_eq!(
        seen,
        json!({ "kind": "project", "name": "Vale", "goes": [], "files": 0, "more": false, "pages": [], "stays": [] })
    );
    // An owner, who sees every folder, is told once the project can go.
    x.archive_project(&x.vale);
    let pages = x.what_goes(&x.rohit, "project", &x.vale)["pages"].clone();
    assert!(pages.as_array().unwrap().contains(&json!("Acquisition")), "{pages}");
}

// TS: hub/convex/deleteForever.test.ts:484: not restored and not deleted again while it goes, then gone. Its
// moveKnowledge.start refusal (not moved into, :499) is tested in move_knowledge/tests.rs,
// deleting_target_is_refused_before_any_move. Here each call is its own transaction, where today's runs them in one.
#[test]
fn a_project_being_deleted_for_good_is_not_restored_or_deleted_again() {
    let x = Fx::new("df-going");
    let ridge = x.w.project(&x.s, "Ridge");
    x.crowded(&x.vale, PURGE_BATCH);
    x.archive_project(&x.vale);
    x.archive_project(&ridge);
    assert_eq!(x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap(), json!({ "done": false }));
    let refusal = x.no(&x.rohit, "projects:update", json!({ "projectId": x.vale, "status": "active" }));
    assert!(refusal.contains("being deleted"), "{refusal}");
    let refusal = x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap_err().to_string();
    assert_eq!(refusal, "It is being deleted for good already");
    x.settle();
    assert!(x.gone(Table::Projects, &x.vale));
}

// TS: hub/convex/deleteForever.test.ts:507
#[test]
fn an_archived_channel_is_out_of_search_and_its_messages_can_be_deleted_but_not_changed() {
    let x = Fx::new("df-archived-channel");
    let chan =
        x.made(&x.rohit, "channels:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "old-room" }));
    let said = x.made(&x.rohit, "messages:send", json!({ "channelId": chan, "body": "Secretword shortlist" }));
    let asked = x.made(&x.rohit, "messages:send", json!({ "channelId": chan, "body": "Who has the Secretword?" }));
    let search = || x.ok(&x.priya, "search:all", json!({ "workspaceId": x.s.ws, "q": "Secretword" }));
    assert_eq!(search().as_array().unwrap().len(), 2);
    x.ok(&x.rohit, "channels:setArchived", json!({ "channelId": chan, "archived": true }));
    assert_eq!(search(), json!([]));
    assert_eq!(x.ok(&x.priya, "messages:channel", json!({ "channelId": chan }))["canPost"], false);
    let body = format!("Secretword <@{}>", x.priya_id);
    let refusal = x.no(&x.rohit, "messages:edit", json!({ "id": said, "body": body }));
    assert!(refusal.contains("#old-room is archived"), "{refusal}");
    let refusal = x.no(&x.rohit, "messages:resolve", json!({ "id": asked, "resolved": true }));
    assert!(refusal.contains("#old-room is archived"), "{refusal}");
    assert_eq!(x.ok(&x.priya, "inbox:list", json!({ "workspaceId": x.s.ws })), json!([]));
    x.ok(&x.rohit, "messages:remove", json!({ "id": said }));
}

// TS: hub/convex/deleteForever.test.ts:528
#[test]
fn a_deleted_root_goes_once_its_last_reply_has_however_that_reply_went() {
    let x = Fx::new("df-root-last-reply");
    // A root deleted before deletedAt existed is known by its words.
    let legacy = x.made(&x.priya, "messages:send", json!({ "channelId": x.general, "body": "Old question" }));
    let answer =
        x.made(&x.rohit, "messages:send", json!({ "channelId": x.general, "body": "Old answer", "parentId": legacy }));
    x.w.patch(Table::Messages, &legacy, json!({ "body": "_This message was deleted._", "editedAt": 1 }));
    x.ok(&x.rohit, "messages:remove", json!({ "id": answer }));
    assert!(x.gone(Table::Messages, &legacy));

    // A reply that takes more than one call to go: its root goes when it does.
    let root = x.made(&x.priya, "messages:send", json!({ "channelId": x.general, "body": "Root" }));
    let reply = x.made(&x.rohit, "messages:send", json!({ "channelId": x.general, "body": "Reply", "parentId": root }));
    x.ok(&x.priya, "messages:remove", json!({ "id": root }));
    let (ws, me, general) = (x.s.ws.clone(), x.s.owner.clone(), x.general.clone());
    x.w.app
        .store
        .write(|tx| {
            for i in 0..PURGE_BATCH {
                let reader =
                    json!({ "workspaceId": ws, "kind": "human", "name": format!("Reader {i}"), "role": "member" });
                let recipient = tx.insert(Table::Members, fields(reader))?;
                let note = json!({ "workspaceId": ws, "recipientId": recipient, "kind": "reply", "messageId": reply,
                                   "channelId": general, "actorId": me, "title": "A reply" });
                tx.insert(Table::Notifications, fields(note))?;
            }
            Ok(())
        })
        .unwrap();
    x.ok(&x.rohit, "messages:remove", json!({ "id": reply }));
    x.settle();
    assert!(x.gone(Table::Messages, &reply));
    assert!(x.gone(Table::Messages, &root));
}

// TS: hub/convex/deleteForever.test.ts:567, only its deleteForever refusal ("moving into this project"), with movingIn
// set by hand as moveKnowledge.start sets it. The copied folder, shareMention's refusal and movingIn clearing when the
// move ends are tested in move_knowledge/tests.rs,
// batches_lock_both_projects_and_clear_their_marks_after_scheduler_completion.
#[test]
fn a_move_into_a_project_keeps_it_from_being_deleted() {
    let x = Fx::new("df-moving-in");
    let ridge = x.w.project(&x.s, "Ridge");
    x.w.patch(Table::Projects, &ridge, json!({ "movingIn": x.vale }));
    x.archive_project(&ridge);
    let refusal = x.remove(&x.rohit, "project", &ridge, "Ridge").unwrap_err().to_string();
    assert_eq!(
        refusal,
        "Docs, databases and boards are still moving into this project. Try again once they are there."
    );
}

// TS: hub/convex/deleteForever.test.ts:601
#[test]
fn a_projects_preview_lists_its_what_changed_links_to_owners_and_admins_only_and_none_of_their_secrets() {
    let x = Fx::new("df-links");
    x.archive_project(&x.vale);
    x.w.patch(
        Table::Projects,
        &x.vale,
        json!({ "whatChanged": [{ "origin": "https://changes.example", "productId": "p1", "credential": "sealed-secret",
                                   "tokenId": "t1", "name": "Vale app" }] }),
    );
    let seen = x.what_goes(&x.rohit, "project", &x.vale);
    assert_eq!(seen["deleting"], false);
    assert_eq!(seen["links"], json!([{ "productId": "p1", "name": "Vale app", "slug": null }]));
    assert_eq!(seen["refused"], "Unlink the project’s what changed? products first, so their tokens are revoked");
    let text = seen.to_string();
    for secret in ["sealed-secret", "t1", "changes.example"] {
        assert!(!text.contains(secret), "{text}");
    }
    let refused = x.what_goes(&x.priya, "project", &x.vale);
    assert_eq!(refused["refused"], "Only an owner or admin can delete a project");
    assert!(refused.get("links").is_none());
    assert!(refused.get("deleting").is_none());
}

// TS: hub/convex/deleteForever.test.ts:628: nothing added to it, the preview says it is going, workspaces:get gives it
// no docs, and docs:list gives a member nothing. whatChanged:status (not in the core yet) is left out, and each call is
// its own transaction, where today's runs them in one.
#[test]
fn a_project_being_deleted_is_closed() {
    let x = Fx::new("df-closed");
    x.crowded(&x.vale, PURGE_BATCH);
    x.archive_project(&x.vale);
    assert_eq!(x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap(), json!({ "done": false }));
    x.no(&x.rohit, "docs:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "title": "Late" }));
    x.no(&x.rohit, "issues:create", json!({ "projectId": x.vale, "title": "Late" }));
    x.no(&x.rohit, "channels:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "late" }));
    // The dialog's preview says so instead of failing, so a page open on it stays up.
    let seen = x.what_goes(&x.rohit, "project", &x.vale);
    assert_eq!((&seen["deleting"], &seen["links"]), (&json!(true), &json!([])));
    let got = x.ok(&x.rohit, "workspaces:get", json!({ "workspaceId": x.s.ws }));
    let vale = got["projects"].as_array().unwrap().iter().find(|p| p["project"]["_id"] == json!(x.vale));
    assert_eq!(vale.unwrap()["perms"]["docs"], "none");
    assert_eq!(x.ok(&x.priya, "docs:list", json!({ "workspaceId": x.s.ws, "projectId": x.vale })), Value::Null);
}

// TS: hub/convex/deleteForever.test.ts:651, all of it, with the failed batch made by marking the step's job failed
// (deleteStoppingPartWay) rather than by a step that throws.
#[test]
fn a_project_being_deleted_takes_no_run_even_one_asked_for_by_its_channel_alone() {
    let x = Fx::new("df-no-run");
    let (_, key) = x.w.key(&x.s, "Laptop");
    let agent = "claude-code@laptop";
    x.w.ok(&key, agent, "checkin", json!({}));
    let agent_id = x.w.member(&x.s, agent);
    // Enough beneath its #general that it outlasts the first batch.
    x.notes_in(&x.general, PURGE_BATCH + 1);
    x.archive_project(&x.vale);
    x.delete_stopping_part_way();
    assert!(!x.gone(Table::Channels, &x.general));
    let refusal = x.no(
        &x.rohit,
        "runs:start",
        json!({ "agentId": agent_id, "channelId": x.general, "prompt": "Sum up the channel" }),
    );
    assert!(refusal.contains("No such project"), "{refusal}");
    x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap();
    x.settle();
    assert!(x.gone(Table::Projects, &x.vale));
}

// TS: hub/convex/deleteForever.test.ts:682: the run is kept but listed nowhere (runs:list, the agent's runs, the
// workspace export), and the database, if still there, is not opened. The failed batch is made by marking the step's
// job failed.
#[test]
fn a_finished_run_and_a_database_show_nothing_once_their_project_is_being_deleted() {
    let x = Fx::new("df-finished-run");
    let (_, key) = x.w.key(&x.s, "Laptop");
    let agent = "claude-code@laptop";
    x.w.ok(&key, agent, "checkin", json!({}));
    let agent_id = x.w.member(&x.s, agent);
    let run = x.ok(
        &x.rohit,
        "runs:start",
        json!({ "agentId": agent_id, "channelId": x.general, "prompt": "Sum up the channel" }),
    );
    let run = run.as_str().unwrap().to_owned();
    let claim = json!({ "id": run, "device": "laptop", "runner": "r1", "hold": true, "levels": true });
    assert_eq!(x.w.ok(&key, agent, "run_claim", claim)["won"], true);
    x.w.ok(&key, agent, "run_update", json!({ "id": run, "status": "done", "tail": "What the channel said" }));
    let database = x.made(
        &x.rohit,
        "databases:create",
        json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Suppliers" }),
    );
    x.notes_in(&x.general, PURGE_BATCH + 1);
    x.archive_project(&x.vale);
    x.delete_stopping_part_way();
    assert!(!x.gone(Table::Runs, &run));
    let listed = x.ok(&x.rohit, "runs:list", json!({ "workspaceId": x.s.ws }));
    assert!(!listed.as_array().unwrap().iter().any(|r| r["run"]["_id"] == json!(run)), "{listed}");
    let runs = x.w.ok(&key, agent, "runs", json!({}));
    assert!(!runs.to_string().contains(&run), "{runs}");
    let exported = x.ok(&x.rohit, "exports:page", json!({ "workspaceId": x.s.ws, "table": "runs", "cursor": null }));
    assert!(!exported["rows"].as_array().unwrap().iter().any(|r| r["_id"] == json!(run)), "{exported}");
    if !x.gone(Table::Databases, &database) {
        let refusal = x.no(&x.rohit, "databases:open", json!({ "databaseId": database }));
        assert!(refusal.contains("No such database"), "{refusal}");
    }
}

// TS: hub/convex/deleteForever.test.ts:725
#[test]
fn a_mention_in_a_channel_that_is_then_archived_leaves_the_inbox_and_the_unread_count() {
    let x = Fx::new("df-mention-archived");
    let chan =
        x.made(&x.rohit, "channels:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "old-room" }));
    x.ok(&x.rohit, "messages:send", json!({ "channelId": chan, "body": format!("Over to <@{}>", x.priya_id) }));
    assert_eq!(x.ok(&x.priya, "inbox:unreadCount", json!({ "workspaceId": x.s.ws })), json!(1));
    x.ok(&x.rohit, "channels:setArchived", json!({ "channelId": chan, "archived": true }));
    assert_eq!(x.ok(&x.priya, "inbox:list", json!({ "workspaceId": x.s.ws })), json!([]));
    assert_eq!(x.ok(&x.priya, "inbox:unreadCount", json!({ "workspaceId": x.s.ws })), json!(0));
}

// TS: hub/convex/deleteForever.test.ts:737, all of it, with the failed batch made by marking the step's job failed
// rather than by a step that throws.
#[test]
fn a_project_deletion_whose_next_batch_failed_carries_on_when_asked_again_and_stays_closed_meanwhile() {
    let x = Fx::new("df-carry-on");
    x.crowded(&x.vale, PURGE_BATCH);
    x.archive_project(&x.vale);
    x.delete_stopping_part_way();
    assert!(!x.gone(Table::Projects, &x.vale));
    let refusal = x.no(&x.rohit, "projects:update", json!({ "projectId": x.vale, "status": "active" }));
    assert!(refusal.contains("being deleted"), "{refusal}");
    // Asking again counts what is left and carries on.
    assert!(x.what_goes(&x.rohit, "project", &x.vale).get("refused").is_none());
    x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap();
    x.settle();
    assert!(x.gone(Table::Projects, &x.vale));
}

/* ------------------------------------------------------------------ several at once (knowledgeBulk.test.ts) */

fn many(x: &Fx, who: &Identity, targets: &Value, confirm: &str) -> Result<Value, AppError> {
    x.call(who, "deleteForever:removeMany", json!({ "workspaceId": x.s.ws, "targets": targets, "confirm": confirm }))
}

// TS: hub/convex/knowledgeBulk.test.ts:113
#[test]
fn delete_several_for_good_typed_as_a_count_one_someone_else_made_is_skipped() {
    let x = Fx::new("df-many");
    let mine = x.doc(&x.priya, "Mine", None);
    let beneath = x.doc(&x.priya, "Beneath", Some(&mine));
    let theirs = x.doc(&x.rohit, "Theirs", None);
    let board = x.made(&x.priya, "boards:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Map" }));
    let targets = json!([
        { "kind": "doc", "id": mine }, { "kind": "doc", "id": beneath }, { "kind": "doc", "id": theirs },
        { "kind": "board", "id": board },
    ]);
    let not_theirs = "Only whoever made this doc, or an owner or admin, can delete it for good";

    // The dialog's preview: each one's name, why one may not go, and what goes with the rest.
    let preview = x.ok(&x.priya, "deleteForever:whatGoesMany", json!({ "workspaceId": x.s.ws, "targets": targets }));
    assert_eq!(
        preview["items"],
        json!([
            { "id": mine, "name": "Mine" }, { "id": beneath, "name": "Beneath" },
            { "id": theirs, "name": "Theirs", "refused": not_theirs }, { "id": board, "name": "Map" },
        ])
    );
    let pages = goes(&preview).iter().find(|g| g["words"].as_str().unwrap().contains("page")).unwrap();
    assert_eq!(pages["count"], 1);

    assert_eq!(many(&x, &x.priya, &targets, "Mine").unwrap_err().to_string(), "Type 4 to delete all 4 for good");
    assert_eq!(
        many(&x, &x.priya, &targets, "4").unwrap(),
        json!({ "done": 3, "going": 0, "skipped": [{ "id": theirs, "reason": not_theirs }] })
    );
    x.settle();
    assert!(x.gone(Table::Docs, &mine) && x.gone(Table::Docs, &beneath) && x.gone(Table::Boards, &board));
    assert!(!x.gone(Table::Docs, &theirs));
}

// TS: hub/convex/knowledgeBulk.test.ts:148
#[test]
fn delete_several_for_good_they_share_one_calls_worth_and_what_does_not_fit_carries_on() {
    let x = Fx::new("df-many-budget");
    let mut databases = Vec::new();
    for name in ["One", "Two"] {
        let id =
            x.made(&x.rohit, "databases:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": name }));
        // Each row has a line of history too, so this is most of PURGE_BATCH and two do not fit.
        let rows: Vec<Value> = (0..PURGE_BATCH * 3 / 10).map(|_| json!({})).collect();
        x.ok(&x.rohit, "databases:rowsAdd", json!({ "databaseId": id, "rows": rows }));
        databases.push(id);
    }
    let targets: Vec<Value> = databases.iter().map(|id| json!({ "kind": "database", "id": id })).collect();
    assert_eq!(many(&x, &x.rohit, &json!(targets), "2").unwrap(), json!({ "done": 2, "going": 1, "skipped": [] }));
    assert!(x.gone(Table::Databases, &databases[0]));
    assert!(!x.gone(Table::Databases, &databases[1]));
    x.settle();
    assert!(x.gone(Table::Databases, &databases[1]));
}

// TS: hub/convex/knowledgeBulk.test.ts:169, its "Delete forever" part, with the rows made and duplicated through the
// agent API as there. The duplicate's values and page (db_query, db_row_page) are database_agent/tests.rs's; here
// only that the copy of a sub-item stays under its parent, so it goes with it.
#[test]
fn rows_are_deleted_for_good_with_their_sub_items_and_counted_out_of_the_database() {
    let x = Fx::new("df-rows");
    let (_, key) = x.w.key(&x.s, "MacBook");
    let call = |action: &str, a: Value| x.w.ok(&key, "codex@mac", action, a);
    let properties = json!([{ "name": "Name", "type": "title" }, { "name": "Notes", "type": "text" }]);
    let database = call("db_create", json!({ "name": "Leads", "properties": properties }))["id"].clone();
    let ids = call("db_rows_add", json!({ "database": database, "rows": [{ "Name": "Acme", "Notes": "quoted" }, { "Name": "Bee" }, { "Name": "Cove" }] }))["ids"].clone();
    let (acme, bee, cove) = (ids[0].as_str().unwrap(), ids[1].as_str().unwrap(), ids[2].as_str().unwrap());
    let child =
        call("db_rows_add", json!({ "database": database, "parent": bee, "rows": [{ "Name": "Bee follow-up" }] }))
            ["ids"][0]
            .as_str()
            .unwrap()
            .to_owned();
    let copies = call("db_rows_duplicate", json!({ "database": database, "rows": [acme, child] }));
    assert_eq!(copies["duplicated"], 2);
    let copy_of_child = copies["ids"][1].as_str().unwrap().to_owned();
    assert_eq!(x.row(Table::DatabaseRows, &copy_of_child).unwrap()["parentId"], json!(bee));
    let database = database.as_str().unwrap();
    assert_eq!(x.what_goes(&x.rohit, "row", bee)["name"], "Bee");

    // Bee goes with both its sub-items, the database counts three fewer, and Cove's history goes with it.
    let before = x.row(Table::Databases, database).unwrap()["rowCount"].as_f64().unwrap();
    let targets = json!([{ "kind": "row", "id": bee }, { "kind": "row", "id": cove }]);
    assert_eq!(many(&x, &x.rohit, &targets, "2").unwrap(), json!({ "done": 2, "going": 0, "skipped": [] }));
    x.settle();
    for row in [bee, &child, &copy_of_child, cove] {
        assert!(x.gone(Table::DatabaseRows, row), "{row}");
    }
    assert_eq!(x.row(Table::Databases, database).unwrap()["rowCount"].as_f64().unwrap(), before - 4.0);
    let history = x.w.app.store.read(|r| r.count(Table::DatabaseChanges, &[("rowId", json!(cove))])).unwrap();
    assert_eq!(history, 0);
}

/* ------------------------------------------------------------------ deleting an issue, from other files */

// TS: hub/convex/issues.test.ts:48, only its deleteForever line (:64): someone who can only view issues cannot delete
// one. Its comments and edits are issues_tests.rs's.
#[test]
fn a_client_who_can_only_view_issues_cannot_delete_one() {
    let x = Fx::new("df-view-only");
    let i = x.ok(&x.priya, "issues:create", json!({ "projectId": x.vale, "title": "Logo" }));
    let perms = json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "none" });
    let code =
        x.ok(&x.rohit, "rooms:createCode", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "perms": perms }));
    let client = person("client");
    x.ok(&client, "users:ensure", json!({}));
    x.ok(&client, "rooms:enter", json!({ "code": code["display"] }));
    let refusal = x.remove(&client, "issue", i["id"].as_str().unwrap(), i["key"].as_str().unwrap()).unwrap_err();
    assert!(refusal.to_string().contains("edit access to issues"), "{refusal}");
}

// TS: hub/convex/issues.test.ts:169
#[test]
fn deleting_a_busy_issue_removes_all_of_its_activity() {
    let x = Fx::new("df-busy-issue");
    let i = x.ok(&x.rohit, "issues:create", json!({ "projectId": x.vale, "title": "Busy" }));
    let (id, key) = (i["id"].as_str().unwrap(), i["key"].as_str().unwrap());
    let author = x.priya_id.clone();
    x.w.app
        .store
        .write(|tx| {
            for n in 0..600 {
                let note = json!({ "issueId": id, "authorId": author, "kind": "comment", "body": format!("Note {n}") });
                tx.insert(Table::IssueActivity, fields(note))?;
            }
            Ok(())
        })
        .unwrap();
    x.remove(&x.rohit, "issue", id, key).unwrap();
    x.settle();
    let left = x.w.app.store.read(|r| r.count(Table::IssueActivity, &[("issueId", json!(id))])).unwrap();
    assert_eq!(left, 0);
}

// TS: hub/convex/issues.test.ts:67
#[test]
fn a_creator_whose_issue_access_is_revoked_cannot_delete_the_issue() {
    let x = Fx::new("df-revoked");
    let mine = x.ok(&x.priya, "issues:create", json!({ "projectId": x.vale, "title": "Unfiled" }));
    let (id, key) = (mine["id"].as_str().unwrap(), mine["key"].as_str().unwrap());
    let view = json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "none" });
    x.ok(&x.rohit, "members:setAccess", json!({ "memberId": x.priya_id, "perms": view }));
    let refusal = x.remove(&x.priya, "issue", id, key).unwrap_err().to_string();
    assert!(refusal.contains("edit access to issues"), "{refusal}");
    assert!(!x.gone(Table::Issues, id));
    // The creator still can, once it can edit again.
    x.ok(&x.rohit, "members:setAccess", json!({ "memberId": x.priya_id, "perms": null }));
    let mut edit = view.clone();
    edit["issues"] = json!("edit");
    x.ok(&x.rohit, "members:setAccess", json!({ "memberId": x.priya_id, "projectId": x.vale, "perms": edit }));
    x.remove(&x.priya, "issue", id, key).unwrap();
    assert!(x.gone(Table::Issues, id));
}

// TS: hub/convex/runs.test.ts:109, only its deleteForever lines: refused while the run waits, gone with the issue once it
// is stopped. The run is put in the store as runs:start queues it, and stopped by setting its status, not runs:cancel;
// the restricted folder's view of it (runs:list, runs:cancel for Priya) is runs' to test.
#[test]
fn the_issue_a_run_is_about_is_not_deleted_while_the_run_waits() {
    let x = Fx::new("df-live-run");
    let agent = x.w.put(
        Table::Members,
        json!({ "workspaceId": x.s.ws, "name": "Scout", "kind": "agent", "role": "member",
                "agent": { "runtime": "local", "createdBy": x.s.owner } }),
    );
    let issue = x.ok(&x.rohit, "issues:create", json!({ "projectId": x.vale, "title": "Salary review" }));
    let (id, key) = (issue["id"].as_str().unwrap(), issue["key"].as_str().unwrap());
    let run = x.w.put(
        Table::Runs,
        json!({ "workspaceId": x.s.ws, "agentId": agent, "projectId": x.vale, "issueId": id, "requestedBy": x.s.owner,
                "prompt": "Work out the salary bands", "status": "queued" }),
    );
    let refusal = x.remove(&x.rohit, "issue", id, key).unwrap_err();
    assert_eq!(refusal.to_string(), "Stop the runs on this first (1 running or queued)");
    x.w.patch(Table::Runs, &run, json!({ "status": "cancelled", "endedAt": now_ms() }));
    x.remove(&x.rohit, "issue", id, key).unwrap();
    x.settle();
    assert!(x.gone(Table::Runs, &run));
}

// TS: hub/convex/subIssues.test.ts:115, only its deleting part: the sub-issue left behind is out of the family and says
// so. The move to another project, and the parent's count after it, are issue_bulk_move_tests.rs's.
#[test]
fn deleting_an_issue_for_good_takes_it_out_of_its_family() {
    let x = Fx::new("df-family");
    let parent = x.ok(&x.rohit, "issues:create", json!({ "projectId": x.vale, "title": "Parent" }));
    let b = x.ok(&x.rohit, "issues:create", json!({ "projectId": x.vale, "title": "Stays", "parentId": parent["id"] }));
    let (pid, pkey) = (parent["id"].as_str().unwrap(), parent["key"].as_str().unwrap());
    x.remove(&x.rohit, "issue", pid, pkey).unwrap();
    let b_id = b["id"].as_str().unwrap();
    assert!(!x.row(Table::Issues, b_id).unwrap().contains_key("parentId"));
    let page = x.ok(
        &x.rohit,
        "issues:activity",
        json!({ "issueId": b_id, "paginationOpts": { "numItems": 20, "cursor": null } }),
    );
    let said: Vec<&str> =
        page["page"].as_array().unwrap().iter().map(|e| e["entry"]["body"].as_str().unwrap()).collect();
    let line = format!("is no longer a sub-issue of {pkey}: deleted for good");
    assert!(said.iter().any(|s| s.contains(&line)), "{said:?}");
}

/* ------------------------------------------------------------------ refusals no TS test reaches */

#[test]
fn a_database_page_goes_with_its_row_not_on_its_own() {
    let x = Fx::new("df-row-page");
    let database =
        x.made(&x.rohit, "databases:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Leads" }));
    let row = x.ok(&x.rohit, "databases:rowsAdd", json!({ "databaseId": database, "rows": [{}] }))["ids"][0].clone();
    let page = x.doc(&x.rohit, "Row page", None);
    x.w.patch(Table::Docs, &page, json!({ "databaseRowId": row }));
    x.w.patch(Table::DatabaseRows, row.as_str().unwrap(), json!({ "pageId": page }));
    let refusal = x.remove(&x.rohit, "doc", &page, "Row page").unwrap_err().to_string();
    assert_eq!(refusal, "A database page goes with its row or template, not on its own");
}

#[test]
fn a_row_is_not_deleted_while_a_property_is_being_converted() {
    let x = Fx::new("df-converting");
    let database =
        x.made(&x.rohit, "databases:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Leads" }));
    let added = x.ok(&x.rohit, "databases:rowsAdd", json!({ "databaseId": database, "rows": [{}] }));
    let row = added["ids"][0].as_str().unwrap().to_owned();
    x.w.patch(Table::Databases, &database, json!({ "conversion": { "propertyId": "p" } }));
    let refusal = x.remove(&x.rohit, "row", &row, "Untitled").unwrap_err().to_string();
    assert_eq!(refusal, "A property is being converted. Try again when it finishes.");
    assert_eq!(
        x.what_goes(&x.rohit, "row", &row)["refused"],
        "A property is being converted. Try again when it finishes."
    );
}

#[test]
fn a_project_with_a_what_changed_or_docs_link_change_still_going_is_not_deleted() {
    let x = Fx::new("df-leases");
    x.archive_project(&x.vale);
    let soon = now_ms() + 60_000.0;
    let try_it = || x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap_err().to_string();
    x.w.patch(Table::Projects, &x.vale, json!({ "whatChangedLease": { "until": soon } }));
    assert_eq!(try_it(), "A change to its what changed? products is still going. Try again in a minute.");
    x.w.patch(Table::Projects, &x.vale, json!({ "whatChangedLease": { "until": 1 }, "whatChangedOpen": ["p1"] }));
    assert_eq!(
        try_it(),
        "An Enable releases did not finish, and what changed? may still hold a token for it. KRNL OS is revoking it: try again later."
    );
    x.w.patch(Table::Projects, &x.vale, json!({ "whatChangedOpen": [], "whatsTrueLease": { "until": soon } }));
    assert_eq!(try_it(), "A change to its docs link is still going. Try again in a minute.");
    x.w.patch(Table::Projects, &x.vale, json!({ "whatsTrueLease": null }));
    x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap();
}

// TS: hub/convex/deleteForever.ts:189 (a project with docs linked is refused until they are unlinked).
#[test]
fn a_project_with_a_whats_true_link_is_refused_until_it_is_unlinked() {
    let x = Fx::new("df-docs-link");
    x.archive_project(&x.vale);
    // Another project's link is not Vale's.
    let ridge = x.w.project(&x.s, "Ridge");
    x.w.put(Table::WhatsTrueLinks, json!({ "workspaceId": x.s.ws, "projectId": ridge }));
    assert!(x.what_goes(&x.rohit, "project", &x.vale).get("refused").is_none());
    let link = krnl_core::new_id(Table::WhatsTrueLinks);
    let doc = json!({ "workspaceId": x.s.ws, "projectId": x.vale, "origin": "https://true.example", "productId": "p1",
        "name": "Vale docs", "slug": "vale" });
    x.w.app
        .store
        .write(|w| {
            Ok(w.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, 'whatsTrueLinks', 1, ?2, ?3)",
                [&link, &doc.to_string(), &x.s.ws],
            )?)
        })
        .unwrap();
    let words = "Unlink the project’s docs first, on its Docs page, so the token is revoked";
    assert_eq!(x.what_goes(&x.rohit, "project", &x.vale)["refused"], words);
    assert_eq!(x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap_err().to_string(), words);
    assert!(!x.gone(Table::Projects, &x.vale));
    // A link an import brought has no token to revoke, so unlinking it asks what's true? nothing (D6).
    let unlinked = x.ok(&x.rohit, "whatsTrue:unlink", json!({ "projectId": x.vale }));
    assert_eq!(unlinked["revoked"], false);
    x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap();
    x.settle();
    assert!(x.gone(Table::Projects, &x.vale));
}

#[test]
fn one_named_twice_is_typed_as_one_and_more_than_a_hundred_are_refused() {
    let x = Fx::new("df-many-limits");
    let doc = x.doc(&x.rohit, "Once", None);
    let twice = json!([{ "kind": "doc", "id": doc }, { "kind": "doc", "id": doc }]);
    assert_eq!(many(&x, &x.rohit, &twice, "2").unwrap_err().to_string(), "Type 1 to delete it for good");
    assert_eq!(many(&x, &x.rohit, &twice, "1").unwrap(), json!({ "done": 1, "going": 0, "skipped": [] }));
    let docs: Vec<String> = (0..101).map(|i| x.doc(&x.rohit, &format!("Page {i}"), None)).collect();
    let targets: Vec<Value> = docs.iter().map(|id| json!({ "kind": "doc", "id": id })).collect();
    assert_eq!(
        many(&x, &x.rohit, &json!(targets), "101").unwrap_err().to_string(),
        "ids: change at most 100 things at once, not 101"
    );
    let preview = x.ok(&x.rohit, "deleteForever:whatGoesMany", json!({ "workspaceId": x.s.ws, "targets": targets }));
    assert_eq!(preview, Value::Null);
}

#[test]
fn someone_outside_the_workspace_is_told_nothing_and_deletes_nothing() {
    let x = Fx::new("df-outsider");
    let doc = x.doc(&x.rohit, "Ours", None);
    let out = person("out");
    x.ok(&out, "users:ensure", json!({}));
    assert_eq!(x.what_goes(&out, "doc", &doc), Value::Null);
    let targets = json!([{ "kind": "doc", "id": doc }]);
    assert_eq!(
        x.ok(&out, "deleteForever:whatGoesMany", json!({ "workspaceId": x.s.ws, "targets": targets })),
        Value::Null
    );
    assert_eq!(x.remove(&out, "doc", &doc, "Ours").unwrap_err().to_string(), "You are not in this workspace");
    assert!(!x.gone(Table::Docs, &doc));
}

/* ------------------------------------------------------------------ what goes, in words */

/// The WORDS list in hub/convex/deleteForever.ts, read from the file: (table, one, many), in its order.
fn todays_words() -> Vec<(String, String, String)> {
    let source =
        std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../hub/convex/deleteForever.ts")).unwrap();
    let start = source.find("const WORDS").expect("deleteForever.ts has WORDS");
    let block = &source[start..];
    let block = &block[..block.find("\n};").expect("WORDS ends")];
    block
        .lines()
        .skip(1)
        .map(|line| {
            let (name, rest) = line.trim().split_once(": [").unwrap_or_else(|| panic!("a WORDS line: {line}"));
            let quoted: Vec<&str> = rest.split('\'').collect();
            (name.to_owned(), quoted[1].to_owned(), quoted[3].to_owned())
        })
        .collect()
}

// TS: hub/convex/deleteForever.ts:217 WORDS. The list here is today's, read from the file itself rather than from a
// second copy, so a word or a table name that drifts fails here.
#[test]
fn every_table_is_named_in_todays_words_and_each_the_core_has_is_said_so() {
    let ours: Vec<(String, String, String)> =
        super::WORDS.iter().map(|&(t, one, many)| (t.to_owned(), one.to_owned(), many.to_owned())).collect();
    assert_eq!(ours, todays_words());
    for &(name, one, many) in super::WORDS {
        assert_eq!(super::words(name), Some((one, many)), "{name}");
    }
    let named: Vec<&str> = Table::ALL.into_iter().map(Table::name).filter(|t| super::words(t).is_some()).collect();
    assert!(named.contains(&"sites") && named.contains(&"pins"), "{named:?}");
}

// TS: hub/convex/deleteForever.ts:217, the pins and sites lines: a project's site, and the pins under it, are said
// in words, not counted as other records.
#[test]
fn a_projects_site_and_its_pins_are_said_in_words() {
    let x = Fx::new("df-sites-pins");
    let site = x.w.put(Table::Sites, json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Vale app" }));
    for route in ["/", "/pricing"] {
        x.w.put(Table::Pins, json!({ "workspaceId": x.s.ws, "siteId": site, "route": route }));
    }
    x.archive_project(&x.vale);
    let goes = x.what_goes(&x.rohit, "project", &x.vale)["goes"].clone();
    let goes = goes.as_array().unwrap();
    assert!(goes.contains(&json!({ "count": 2, "words": "pins" })), "{goes:?}");
    assert!(goes.contains(&json!({ "count": 1, "words": "site" })), "{goes:?}");
    assert!(!goes.iter().any(|g| g["words"].as_str().unwrap().starts_with("other record")), "{goes:?}");
}

/* ------------------------------------------------------------------ what krnl-import kept aside */

impl Fx {
    /// Rows written straight into `importedRows` of workspace `ws`, as krnl-import keeps them aside: (label, table,
    /// doc). Each gets a new id of its table (its label, for a table with no number), its label kept in its doc for `kept_ids`, and a field naming an earlier
    /// row's label names that row's id instead.
    fn keep(&self, ws: &str, rows: &[(&str, &str, Value)]) {
        let mut ids: HashMap<String, String> = HashMap::new();
        for (label, tbl, doc) in rows {
            let id = number_of(tbl).map_or_else(|| (*label).to_owned(), new_id_numbered);
            let mut doc = doc.clone();
            for value in doc.as_object_mut().unwrap().values_mut() {
                if let Some(id) = value.as_str().and_then(|v| ids.get(v)) {
                    *value = json!(id);
                }
            }
            self.keep_as(ws, &id, label, tbl, doc);
            ids.insert((*label).to_owned(), id);
        }
    }

    /// One row written into `importedRows` with the id given.
    fn keep_as(&self, ws: &str, id: &str, label: &str, tbl: &str, mut doc: Value) {
        use krnl_store::rusqlite::params;
        doc["label"] = json!(label);
        self.w
            .app
            .store
            .write(|tx| {
                Ok(tx.conn().execute(
                    "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, 1.0, ?3, ?4)",
                    params![id, tbl, doc.to_string(), ws],
                )?)
            })
            .unwrap();
    }

    /// Files kept as krnl-import keeps one: its `_storage` row in `importedRows`, beside its bytes in `importedFiles`.
    fn keep_files(&self, ws: &str, ids: &[String]) {
        use krnl_store::rusqlite::params;
        self.w
            .app
            .store
            .write(|tx| {
                for id in ids {
                    tx.conn().execute(
                        "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, '_storage', 1.0, '{}', ?2)",
                        params![id, ws],
                    )?;
                    tx.conn().execute(
                        "insert into importedFiles (id, workspaceId, contentType, size, sha256, content)
                         values (?1, ?2, 'image/png', 3, '', x'010203')",
                        params![id, ws],
                    )?;
                }
                Ok(())
            })
            .unwrap();
    }

    /// What is left in `importedRows`, by label (a file's `_storage` row by its id), and the ids left in
    /// `importedFiles`, each sorted.
    fn kept_ids(&self) -> (Vec<String>, Vec<String>) {
        let ids = |sql: &str| -> Vec<String> {
            self.w
                .app
                .store
                .read(|r| {
                    let mut stmt = r.conn().prepare(sql)?;
                    let ids = stmt.query_map([], |row| row.get(0))?;
                    Ok(ids.collect::<Result<Vec<String>, _>>()?)
                })
                .unwrap()
        };
        let mut rows = ids("select coalesce(doc ->> '$.label', id) from importedRows");
        rows.sort();
        (rows, ids("select id from importedFiles order by id"))
    }
}

fn names(ids: &[&str]) -> Vec<String> {
    let mut out: Vec<String> = ids.iter().map(|id| (*id).to_owned()).collect();
    out.sort();
    out
}

/// What a preview counts as other records.
fn other_records(preview: &Value) -> i64 {
    goes(preview)
        .iter()
        .find(|g| g["words"].as_str().unwrap().starts_with("other record"))
        .map_or(0, |g| g["count"].as_i64().unwrap())
}

// TS: none (today's backend has these rows in their own tables, and lib/purge.ts:108 `cascade` takes them with the
// page; the editor's with lib/purge.ts:623). An imported page goes for good with what krnl-import kept aside for it: its pictures' claims with their
// files, and the editor's copy of its text. Another page's, and another workspace's, stay.
#[test]
fn a_page_goes_for_good_with_its_kept_pictures_and_editor_text() {
    let x = Fx::new("df-kept-page");
    let page = x.doc(&x.rohit, "Imported", None);
    let other = x.doc(&x.rohit, "Other", None);
    let ws = x.s.ws.as_str();
    x.keep(
        ws,
        &[
            ("media-1", "docMedia", json!({ "workspaceId": ws, "docId": page, "storageId": "file-1" })),
            ("snapshot-1", "prosemirrorSync/snapshots", json!({ "id": page, "version": 1, "content": "{}" })),
            ("delta-1", "prosemirrorSync/deltas", json!({ "id": page, "version": 2, "clientId": "c", "steps": [] })),
            ("media-2", "docMedia", json!({ "workspaceId": ws, "docId": other, "storageId": "file-2" })),
        ],
    );
    x.keep(
        "elsewhere",
        &[("media-3", "docMedia", json!({ "workspaceId": "elsewhere", "docId": page, "storageId": "file-3" }))],
    );
    x.keep_files(ws, &names(&["file-1", "file-2"]));
    x.keep_files("elsewhere", &names(&["file-3"]));

    // The editor's copy goes with the page uncounted, as the component's rows do today: only the picture is counted.
    let preview = x.what_goes(&x.rohit, "doc", &page);
    assert_eq!(other_records(&preview), 1, "{preview}");
    assert_eq!(preview["files"], 1);
    x.remove(&x.rohit, "doc", &page, "Imported").unwrap();
    x.settle();
    assert!(x.gone(Table::Docs, &page));
    let left = names(&["file-2", "file-3", "media-2", "media-3"]);
    assert_eq!(x.kept_ids(), (left, names(&["file-2", "file-3"])));
}

// Kept rows can have zero or negative SQLite rowids: the sweep and preview must start before those too.
#[test]
fn kept_rows_with_negative_and_zero_rowids_go_with_their_page() {
    use krnl_store::rusqlite::params;
    let x = Fx::new("df-kept-negative-rowid");
    let page = x.doc(&x.rohit, "Pictures", None);
    x.w.app
        .store
        .write(|tx| {
            for rowid in [-5, 0] {
                tx.conn().execute(
                    "insert into importedRows (rowid, id, tbl, created, doc, workspaceId)
                     values (?1, ?2, 'docMedia', 1, ?3, ?4)",
                    params![rowid, krnl_core::new_id(Table::DocMedia), json!({ "docId": page }).to_string(), x.s.ws],
                )?;
            }
            Ok(())
        })
        .unwrap();

    let preview = x.what_goes(&x.rohit, "doc", &page);
    assert_eq!(other_records(&preview), 2, "{preview}");
    x.remove(&x.rohit, "doc", &page, "Pictures").unwrap();
    x.settle();
    assert!(x.gone(Table::Docs, &page));
    assert_eq!(x.kept_ids(), (Vec::new(), Vec::new()));
}

// TS: none, as above. A board's kept pictures and comments go with it, and are said as today's dialog says them: the
// comments in words, the pictures as other records.
#[test]
fn a_board_goes_for_good_with_its_kept_pictures_and_comments() {
    let x = Fx::new("df-kept-board");
    let new_board = |name: &str| {
        x.made(&x.rohit, "boards:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": name }))
    };
    let (board, other) = (new_board("Launch map"), new_board("Other map"));
    let ws = x.s.ws.as_str();
    x.keep(
        ws,
        &[
            ("media-1", "boardMedia", json!({ "workspaceId": ws, "boardId": board, "storageId": "file-1" })),
            ("comment-1", "boardComments", json!({ "workspaceId": ws, "boardId": board, "body": "Move this" })),
            ("comment-2", "boardComments", json!({ "workspaceId": ws, "boardId": board, "body": "Done" })),
            ("comment-3", "boardComments", json!({ "workspaceId": ws, "boardId": other, "body": "Stays" })),
        ],
    );
    x.keep_files(ws, &names(&["file-1"]));

    let preview = x.what_goes(&x.rohit, "board", &board);
    assert!(goes(&preview).contains(&json!({ "count": 2, "words": "comments" })), "{preview}");
    assert_eq!(other_records(&preview), 1, "{preview}");
    assert_eq!(preview["files"], 1);
    x.remove(&x.rohit, "board", &board, "Launch map").unwrap();
    x.settle();
    assert!(x.gone(Table::Boards, &board));
    assert_eq!(x.kept_ids(), (names(&["comment-3"]), Vec::new()));
}

// TS: none, as above. A project's kept GitHub repository goes with it, and the release feeds under that repository
// with it, one of them found only through the repository. Another project's stay.
#[test]
fn a_project_goes_for_good_with_its_kept_repository_and_the_feeds_under_it() {
    let x = Fx::new("df-kept-project");
    let ridge = x.w.project(&x.s, "Ridge");
    x.archive_project(&x.vale);
    let before = x.what_goes(&x.rohit, "project", &x.vale);
    let ws = x.s.ws.as_str();
    x.keep(
        ws,
        &[
            ("repo-1", "githubRepos", json!({ "workspaceId": ws, "projectId": x.vale, "name": "vale" })),
            ("feed-1", "releaseFeeds", json!({ "workspaceId": ws, "projectId": x.vale, "githubRepoId": "repo-1" })),
            ("feed-2", "releaseFeeds", json!({ "workspaceId": ws, "githubRepoId": "repo-1" })),
            ("repo-2", "githubRepos", json!({ "workspaceId": ws, "projectId": ridge, "name": "ridge" })),
            ("feed-3", "releaseFeeds", json!({ "workspaceId": ws, "projectId": ridge, "githubRepoId": "repo-2" })),
        ],
    );

    let preview = x.what_goes(&x.rohit, "project", &x.vale);
    assert!(goes(&preview).contains(&json!({ "count": 1, "words": "GitHub repository link" })), "{preview}");
    assert_eq!(other_records(&preview), other_records(&before) + 2, "{preview}");
    x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap();
    x.settle();
    assert!(x.gone(Table::Projects, &x.vale));
    assert_eq!(x.kept_ids(), (names(&["feed-3", "repo-2"]), Vec::new()));
}

// A field named storageId on a kept row outside the media tables claims no file.
#[test]
fn a_kept_repository_goes_with_its_project_without_taking_a_file_it_names() {
    let x = Fx::new("df-kept-repo-file");
    x.archive_project(&x.vale);
    let ws = x.s.ws.as_str();
    x.keep(ws, &[("repo", "githubRepos", json!({ "workspaceId": ws, "projectId": x.vale, "storageId": "unclaimed" }))]);
    x.keep_files(ws, &names(&["unclaimed"]));

    let preview = x.what_goes(&x.rohit, "project", &x.vale);
    assert!(goes(&preview).contains(&json!({ "count": 1, "words": "GitHub repository link" })), "{preview}");
    assert_eq!(preview["files"], 0);
    x.remove(&x.rohit, "project", &x.vale, "Vale").unwrap();
    x.settle();
    assert!(x.gone(Table::Projects, &x.vale));
    assert_eq!(x.kept_ids(), (names(&["unclaimed"]), names(&["unclaimed"])));
}

// SQLite returns arrays and objects as text, but neither names a file even when its printed form is a file id.
#[test]
fn kept_media_with_array_or_object_storage_ids_go_without_claiming_files() {
    let x = Fx::new("df-kept-json-files");
    let page = x.doc(&x.rohit, "Pictures", None);
    let ws = x.s.ws.as_str();
    x.keep(
        ws,
        &[
            ("array", "docMedia", json!({ "workspaceId": ws, "docId": page, "storageId": [] })),
            ("object", "docMedia", json!({ "workspaceId": ws, "docId": page, "storageId": {} })),
        ],
    );
    x.keep_files(ws, &names(&["[]", "{}"]));

    let preview = x.what_goes(&x.rohit, "doc", &page);
    assert_eq!(other_records(&preview), 2, "{preview}");
    assert_eq!(preview["files"], 0);
    x.remove(&x.rohit, "doc", &page, "Pictures").unwrap();
    x.settle();
    assert!(x.gone(Table::Docs, &page));
    assert_eq!(x.kept_ids(), (names(&["[]", "{}"]), names(&["[]", "{}"])));
}

// TS: hub/convex/lib/purge.ts:652 pass, its batch: kept rows and their files count against the same call's worth as
// live ones. An issue with live activity and more kept screenshots than one call takes is not done after it: that
// call removed at most PURGE_BATCH rows and files, live and kept together, and the next steps take the rest.
#[test]
fn an_issue_with_more_kept_screenshots_than_one_call_takes_goes_in_steps() {
    let x = Fx::new("df-kept-shots");
    let issue = x.ok(&x.rohit, "issues:create", json!({ "projectId": x.vale, "title": "Crowded" }));
    let (id, key) = (issue["id"].as_str().unwrap().to_owned(), issue["key"].as_str().unwrap().to_owned());
    let ws = x.s.ws.as_str();
    for i in 0..PURGE_BATCH / 5 {
        x.w.put(Table::IssueActivity, json!({ "issueId": id, "kind": "comment", "body": format!("Note {i}") }));
    }
    let activity = || x.w.app.store.read(|r| r.count(Table::IssueActivity, &[("issueId", json!(id))])).unwrap() as i64;
    let live = activity();
    let n = PURGE_BATCH * 6 / 10;
    let shots: Vec<(String, Value)> = (0..n)
        .map(|i| {
            (format!("shot-{i:03}"), json!({ "workspaceId": ws, "issueId": id, "storageId": format!("file-{i:03}") }))
        })
        .collect();
    let rows: Vec<(&str, &str, Value)> =
        shots.iter().map(|(sid, doc)| (sid.as_str(), "issueMedia", doc.clone())).collect();
    x.keep(ws, &rows);
    let files: Vec<String> = (0..n).map(|i| format!("file-{i:03}")).collect();
    x.keep_files(ws, &files);

    let preview = x.what_goes(&x.rohit, "issue", &id);
    assert_eq!(other_records(&preview), n, "{preview}");
    assert_eq!(preview["files"], n);
    assert_eq!(x.remove(&x.rohit, "issue", &id, &key).unwrap(), json!({ "done": false }));
    assert!(!x.gone(Table::Issues, &id));
    let (rows_left, files_left) = x.kept_ids();
    let live_taken = live - activity();
    let shots_taken = n - rows_left.iter().filter(|r| r.starts_with("shot-")).count() as i64;
    let files_taken = n - files_left.len() as i64;
    println!(
        "the first call took {live_taken} live activity rows, {shots_taken} kept screenshots and {files_taken} files"
    );
    assert_eq!(live_taken, live, "the live rows come first, and all fit");
    assert!(shots_taken > 0 && shots_taken < n, "{shots_taken}");
    assert!(live_taken + shots_taken + files_taken <= PURGE_BATCH);
    x.settle();
    assert!(x.gone(Table::Issues, &id));
    assert_eq!(activity(), 0);
    assert_eq!(x.kept_ids(), (Vec::new(), Vec::new()));
}

// TS: hub/convex/lib/purge.ts:608 dropFile, for a kept file: it goes with the last kept claim on it, not the first.
#[test]
fn a_kept_file_two_kept_screenshots_share_goes_only_with_the_second() {
    let x = Fx::new("df-kept-shared");
    let issue = |title: &str| {
        let made = x.ok(&x.rohit, "issues:create", json!({ "projectId": x.vale, "title": title }));
        (made["id"].as_str().unwrap().to_owned(), made["key"].as_str().unwrap().to_owned())
    };
    let ((one, one_key), (two, two_key)) = (issue("One"), issue("Two"));
    let ws = x.s.ws.as_str();
    x.keep(
        ws,
        &[
            ("shot-1", "issueMedia", json!({ "workspaceId": ws, "issueId": one, "storageId": "shared" })),
            ("shot-2", "issueMedia", json!({ "workspaceId": ws, "issueId": two, "storageId": "shared" })),
        ],
    );
    x.keep_files(ws, &names(&["shared"]));
    x.remove(&x.rohit, "issue", &one, &one_key).unwrap();
    assert_eq!(x.kept_ids(), (names(&["shared", "shot-2"]), names(&["shared"])));
    x.remove(&x.rohit, "issue", &two, &two_key).unwrap();
    assert_eq!(x.kept_ids(), (Vec::new(), Vec::new()));
}

// TS: none, as above. A database here goes for good with what is still kept aside under it: a form (the core has no
// forms yet) and a row an earlier import kept that databases:moveIn has not moved in.
#[test]
fn a_database_goes_for_good_with_its_kept_form_and_rows() {
    let x = Fx::new("df-kept-database");
    let database =
        x.made(&x.rohit, "databases:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Venues" }));
    let ws = x.s.ws.as_str();
    x.keep(
        ws,
        &[
            ("form-1", "databaseForms", json!({ "workspaceId": ws, "databaseId": database, "name": "Suggest one" })),
            ("row-1", "databaseRows", json!({ "workspaceId": ws, "databaseId": database, "values": {} })),
        ],
    );
    let preview = x.what_goes(&x.rohit, "database", &database);
    assert!(goes(&preview).contains(&json!({ "count": 1, "words": "form" })), "{preview}");
    x.remove(&x.rohit, "database", &database, "Venues").unwrap();
    x.settle();
    assert!(x.gone(Table::Databases, &database));
    assert_eq!(x.kept_ids(), (Vec::new(), Vec::new()));
}

#[test]
fn deleting_a_row_takes_its_kept_sub_items_and_incoming_edges() {
    let x = Fx::new("purge-kept-sub-items");
    let db = x.made(&x.rohit, "databases:create", json!({ "workspaceId": x.s.ws, "name": "Home" }));
    let other = x.made(&x.rohit, "databases:create", json!({ "workspaceId": x.s.ws, "name": "Elsewhere" }));
    let row = x.ok(&x.rohit, "databases:rowsAdd", json!({ "databaseId": db, "rows": [{}] }))["ids"][0].clone();
    let ws = x.s.ws.as_str();
    x.keep(
        ws,
        &[
            ("child", "databaseRows", json!({ "workspaceId": ws, "databaseId": db, "parentId": row })),
            ("grandchild", "databaseRows", json!({ "workspaceId": ws, "databaseId": db, "parentId": "child" })),
            ("incoming", "databaseRelationEdges", json!({ "databaseId": other, "targetId": "grandchild" })),
            ("wrong-db", "databaseRows", json!({ "workspaceId": ws, "databaseId": other, "parentId": row })),
        ],
    );
    x.remove(&x.rohit, "row", row.as_str().unwrap(), "Untitled").unwrap();
    x.settle();
    assert!(x.gone(Table::DatabaseRows, row.as_str().unwrap()));
    assert_eq!(x.kept_ids(), (names(&["wrong-db"]), Vec::new()));
}

#[test]
fn purging_a_page_preserves_its_kept_file_for_a_surviving_revision() {
    let x = Fx::new("purge-kept-referenced-page-file");
    let ws = x.s.ws.as_str();
    let source = x.doc(&x.rohit, "Pictures", None);
    let other = x.doc(&x.rohit, "Other page", None);
    let file = krnl_core::new_id(Table::Storage);
    let claim = krnl_core::new_id(Table::DocMedia);
    x.keep_files(ws, std::slice::from_ref(&file));
    x.keep_as(
        ws,
        &claim,
        "claim",
        "docMedia",
        json!({ "workspaceId": ws, "docId": source, "storageId": file, "name": "Picture" }),
    );
    x.w.put(
        Table::DocRevisions,
        json!({
            "workspaceId": ws, "docId": other, "revision": 1,
            "markdown": format!("![](atlas://file/{file})"),
        }),
    );

    x.remove(&x.rohit, "doc", &source, "Pictures").unwrap();
    x.settle();
    assert!(x.gone(Table::Docs, &source));
    x.w.app
        .store
        .read(|r| {
            let row: String =
                r.conn().query_row("select doc from importedRows where id = ?1", [&claim], |r| r.get(0))?;
            let row: Value = serde_json::from_str(&row)?;
            assert_eq!(row["docId"], other);
            assert_eq!(row["retainedPlace"]["projectId"], x.vale);
            let bytes: Vec<u8> =
                r.conn().query_row("select content from importedFiles where id = ?1", [&file], |r| r.get(0))?;
            assert_eq!(bytes, [1, 2, 3]);
            Ok(())
        })
        .unwrap();
}

#[test]
fn workspace_purge_does_not_transfer_bytes_on_a_stale_kept_claim() {
    let x = Fx::new("purge-stale-kept-claim");
    let ws = x.s.ws.as_str();
    let other = x.made(&x.rohit, "workspaces:create", json!({ "name": "Still here" }));
    let board = x.w.put(Table::Boards, json!({ "workspaceId": other, "name": "Pictures" }));
    let other_file = krnl_core::new_id(Table::Storage);
    let claim = x.w.put(Table::BoardMedia, json!({ "boardId": board, "storageId": other_file, "name": "Picture" }));
    let old_file = krnl_core::new_id(Table::Storage);
    x.keep_files(ws, std::slice::from_ref(&old_file));
    x.keep_as(
        &other,
        &claim,
        "old claim",
        "boardMedia",
        json!({ "boardId": board, "storageId": old_file, "name": "Old picture" }),
    );
    x.w.app
        .store
        .write(|w| {
            use crate::functions::purge::{purge, Options, Root, RootKind};
            assert!(purge(w, &Root { kind: RootKind::Workspace, id: ws.to_owned() }, Options::default())?.done);
            Ok(())
        })
        .unwrap();
    assert_eq!(x.kept_ids().1, Vec::<String>::new());
    assert_eq!(x.row(Table::BoardMedia, &claim).unwrap()["storageId"], other_file);
}

#[test]
fn a_kept_file_follows_its_surviving_claim_when_the_import_workspace_goes() {
    let x = Fx::new("purge-shared-kept-file");
    let ws = x.s.ws.as_str();
    let other = x.made(&x.rohit, "workspaces:create", json!({ "name": "Still here" }));
    let doc = x.made(&x.rohit, "docs:create", json!({ "workspaceId": other, "title": "Pictures" }));
    x.keep_files(ws, &names(&["shared"]));
    x.keep(&other, &[("claim", "docMedia", json!({ "workspaceId": other, "docId": doc, "storageId": "shared" }))]);
    x.w.app
        .store
        .write(|w| {
            crate::functions::purge::purge(
                w,
                &crate::functions::purge::Root {
                    kind: crate::functions::purge::RootKind::Workspace,
                    id: ws.to_owned(),
                },
                crate::functions::purge::Options::default(),
            )?;
            Ok(())
        })
        .unwrap();
    x.settle();
    assert_eq!(x.kept_ids(), (names(&["claim", "shared"]), names(&["shared"])));
    x.w.app
        .store
        .read(|r| {
            for table in ["importedRows", "importedFiles"] {
                let owner: String =
                    r.conn().query_row(&format!("select workspaceId from {table} where id = 'shared'"), [], |row| {
                        row.get(0)
                    })?;
                assert_eq!(owner, other);
            }
            Ok(())
        })
        .unwrap();
}

// A kept row whose id is not of its table is no parent of anything, and stays (database_move_in.rs `move_one` leaves
// it too): a kept row of the database named by a page's id does not take the changes of another database that name
// that page's id as their row.
#[test]
fn a_kept_row_whose_id_is_another_tables_stays_and_is_no_parent() {
    let x = Fx::new("df-kept-wrong-id");
    let new_database = |name: &str| {
        x.made(&x.rohit, "databases:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": name }))
    };
    let (database, other) = (new_database("Venues"), new_database("Other"));
    let ws = x.s.ws.as_str();
    let page_id = krnl_core::new_id(Table::Docs);
    x.keep_as(ws, &page_id, "not-a-row", "databaseRows", json!({ "workspaceId": ws, "databaseId": database }));
    x.keep(
        ws,
        &[
            ("row-1", "databaseRows", json!({ "workspaceId": ws, "databaseId": database })),
            ("change-1", "databaseChanges", json!({ "workspaceId": ws, "databaseId": other, "rowId": page_id })),
        ],
    );
    let preview = x.what_goes(&x.rohit, "database", &database);
    assert!(goes(&preview).contains(&json!({ "count": 1, "words": "row" })), "{preview}");
    x.remove(&x.rohit, "database", &database, "Venues").unwrap();
    x.settle();
    assert!(x.gone(Table::Databases, &database));
    assert_eq!(x.kept_ids(), (names(&["change-1", "not-a-row"]), Vec::new()));
}

// A kept copy of a live row is stale: it stays without taking its held page or the kept rows beneath it,
// even when its old database goes. The preview counts none of them.
#[test]
fn a_kept_row_with_a_live_copy_stays_and_takes_nothing_through_it() {
    let x = Fx::new("df-kept-live-copy");
    let new_database = |name: &str| {
        x.made(&x.rohit, "databases:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": name }))
    };
    let (database, other) = (new_database("Venues"), new_database("Other"));
    let page = x.doc(&x.rohit, "Hall", None);
    let ws = x.s.ws.as_str();
    let row = x.w.put(Table::DatabaseRows, json!({ "workspaceId": ws, "databaseId": other, "pageId": page }));
    x.w.patch(Table::Docs, &page, json!({ "databaseRowId": row }));
    x.settle();
    let before = x.what_goes(&x.rohit, "database", &database);
    let (live_row, live_page) = (x.row(Table::DatabaseRows, &row), x.row(Table::Docs, &page));
    x.keep_as(
        ws,
        &row,
        "stale-row",
        "databaseRows",
        json!({ "workspaceId": ws, "databaseId": database, "pageId": page }),
    );
    x.keep(ws, &[("change", "databaseChanges", json!({ "workspaceId": ws, "databaseId": other, "rowId": row }))]);

    assert_eq!(x.what_goes(&x.rohit, "database", &database), before);
    x.remove(&x.rohit, "database", &database, "Venues").unwrap();
    x.settle();
    assert!(x.gone(Table::Databases, &database));
    assert_eq!(x.row(Table::DatabaseRows, &row), live_row);
    assert_eq!(x.row(Table::Docs, &page), live_page);
    assert_eq!(x.kept_ids(), (names(&["change", "stale-row"]), Vec::new()));
}

// TS: hub/convex/lib/purge.ts:608 dropFile and lib/media.ts:12 claimsOf, which asks by the file alone: a file goes only
// once no claim on it is left, live or kept, in any workspace. A kept claim whose field is not a text claims nothing.
#[test]
fn a_file_goes_only_once_no_claim_is_left_live_or_kept_in_any_workspace() {
    let x = Fx::new("df-kept-claims");
    let page = x.doc(&x.rohit, "Pictures", None);
    let issue = x.ok(&x.rohit, "issues:create", json!({ "projectId": x.vale, "title": "Shots" }));
    let (issue, key) = (issue["id"].as_str().unwrap().to_owned(), issue["key"].as_str().unwrap().to_owned());
    let ws = x.s.ws.as_str();
    // A live file of the page, which a row krnl-import kept for another workspace also claims.
    let live = x.w.put(Table::Storage, json!({ "path": "picture", "contentType": "image/png", "size": 3 }));
    x.w.put(Table::DocMedia, json!({ "workspaceId": ws, "docId": page, "storageId": live, "name": "picture" }));
    x.keep("elsewhere", &[("theirs", "boardMedia", json!({ "workspaceId": "elsewhere", "storageId": live }))]);
    // A kept file of the issue, which another workspace's kept page also claims; and a claim that is a number.
    x.keep(
        ws,
        &[
            ("shot", "issueMedia", json!({ "workspaceId": ws, "issueId": issue, "storageId": "shared" })),
            ("odd", "issueMedia", json!({ "workspaceId": ws, "issueId": issue, "storageId": 42 })),
        ],
    );
    x.keep("elsewhere", &[("their-page", "docMedia", json!({ "workspaceId": "elsewhere", "storageId": "shared" }))]);
    x.keep_files(ws, &names(&["shared"]));

    x.remove(&x.rohit, "doc", &page, "Pictures").unwrap();
    x.remove(&x.rohit, "issue", &issue, &key).unwrap();
    x.settle();
    assert!(x.gone(Table::Docs, &page) && x.gone(Table::Issues, &issue));
    assert!(!x.gone(Table::Storage, &live), "a kept row elsewhere still claims the page's file");
    assert_eq!(x.kept_ids(), (names(&["shared", "their-page", "theirs"]), names(&["shared"])));
}

// TS: hub/convex/lib/purge.ts:619 removeRow, for an issue's `workQueue`: today a field of the issue, which krnl-import
// keeps aside by the issue's id while its job is open. It goes with the issue and is not counted apart from it.
#[test]
fn an_issues_saved_work_queue_goes_with_it_uncounted() {
    let x = Fx::new("df-kept-queue");
    let issue = x.ok(&x.rohit, "issues:create", json!({ "projectId": x.vale, "title": "Queued" }));
    let (id, key) = (issue["id"].as_str().unwrap().to_owned(), issue["key"].as_str().unwrap().to_owned());
    let other = x.ok(&x.rohit, "issues:create", json!({ "projectId": x.vale, "title": "Also queued" }));
    let other = other["id"].as_str().unwrap().to_owned();
    let ws = x.s.ws.as_str();
    let before = x.what_goes(&x.rohit, "issue", &id);
    x.keep_as(ws, &id, "queue", "issues.workQueue", json!({ "workQueue": { "state": "queued" } }));
    x.keep_as(ws, &other, "other-queue", "issues.workQueue", json!({ "workQueue": { "state": "queued" } }));
    assert_eq!(x.what_goes(&x.rohit, "issue", &id), before);
    x.remove(&x.rohit, "issue", &id, &key).unwrap();
    x.settle();
    assert!(x.gone(Table::Issues, &id));
    assert_eq!(x.kept_ids(), (names(&["other-queue"]), Vec::new()));
}

// TS: hub/convex/lib/purge.ts:667, the `held` link, for a row krnl-import kept aside (one databases:moveIn refused): a
// kept row's page goes with it when the page names the row back as its own, as database_move_in.rs's `holds_its_page`
// asks. A page that names another row stays.
#[test]
fn a_kept_rows_own_page_goes_with_it_and_another_page_stays() {
    let x = Fx::new("df-kept-held");
    let database =
        x.made(&x.rohit, "databases:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Venues" }));
    let (own, stray) = (x.doc(&x.rohit, "Hall", None), x.doc(&x.rohit, "Not its own", None));
    let (row, other_row) = (krnl_core::new_id(Table::DatabaseRows), krnl_core::new_id(Table::DatabaseRows));
    x.w.patch(Table::Docs, &own, json!({ "databaseRowId": row }));
    x.w.patch(Table::Docs, &stray, json!({ "databaseRowId": krnl_core::new_id(Table::DatabaseRows) }));
    let ws = x.s.ws.as_str();
    x.keep_as(ws, &row, "row", "databaseRows", json!({ "workspaceId": ws, "databaseId": database, "pageId": own }));
    x.keep_as(
        ws,
        &other_row,
        "other-row",
        "databaseRows",
        json!({ "workspaceId": ws, "databaseId": database, "pageId": stray }),
    );
    let preview = x.what_goes(&x.rohit, "database", &database);
    assert!(goes(&preview).contains(&json!({ "count": 2, "words": "rows" })), "{preview}");
    assert!(goes(&preview).contains(&json!({ "count": 1, "words": "page" })), "{preview}");
    assert_eq!(preview["pages"], json!(["Hall"]));
    x.remove(&x.rohit, "database", &database, "Venues").unwrap();
    x.settle();
    assert!(x.gone(Table::Databases, &database) && x.gone(Table::Docs, &own));
    assert!(!x.gone(Table::Docs, &stray));
    assert_eq!(x.kept_ids(), (Vec::new(), Vec::new()));
}

// TS: hub/convex/lib/purge.ts:108 `cascade`, its order: under an issue a census meets its GitHub pull request links
// before its runs, kept or live, so equal counts come out in today's order.
#[test]
fn a_census_meets_kept_and_live_tables_in_todays_order() {
    let x = Fx::new("df-kept-order");
    let issue = x.ok(&x.rohit, "issues:create", json!({ "projectId": x.vale, "title": "Linked" }));
    let id = issue["id"].as_str().unwrap().to_owned();
    let ws = x.s.ws.as_str();
    x.w.put(Table::Runs, json!({ "workspaceId": ws, "issueId": id, "status": "done", "endedAt": 1.0 }));
    x.keep(ws, &[("link", "githubLinks", json!({ "workspaceId": ws, "issueId": id, "number": 7 }))]);
    let preview = x.what_goes(&x.rohit, "issue", &id);
    let words: Vec<&str> = goes(&preview).iter().map(|g| g["words"].as_str().unwrap()).collect();
    let at = |w: &str| words.iter().position(|g| *g == w).unwrap_or_else(|| panic!("{w} in {words:?}"));
    assert!(at("GitHub pull request link") < at("run"), "{words:?}");
}

// TS: hub/convex/lib/purge.ts:738 census, its limit: a kept copy of a row already met is passed over before the limit
// counts it, so the rows past it are still met and the census says when there is more.
#[test]
fn a_kept_copy_of_a_row_met_already_does_not_use_up_the_census() {
    use crate::functions::purge::{census, Root, RootKind};
    let x = Fx::new("df-kept-limit");
    let issue = x.ok(&x.rohit, "issues:create", json!({ "projectId": x.vale, "title": "Shots" }));
    let id = issue["id"].as_str().unwrap().to_owned();
    let ws = x.s.ws.as_str();
    let count = |limit: i64| {
        x.w.app.store.read(|r| Ok(census(r, &Root { kind: RootKind::Issue, id: id.clone() }, limit)?)).unwrap()
    };
    let before = count(2000).rows.iter().map(|(_, n)| n).sum::<i64>();
    for i in 0..2 {
        let live =
            x.w.put(Table::IssueMedia, json!({ "workspaceId": ws, "issueId": id, "storageId": format!("live-{i}") }));
        x.keep_as(ws, &live, &format!("copy-{i}"), "issueMedia", json!({ "workspaceId": ws, "issueId": id }));
    }
    x.keep(
        ws,
        &[
            ("shot-1", "issueMedia", json!({ "workspaceId": ws, "issueId": id })),
            ("shot-2", "issueMedia", json!({ "workspaceId": ws, "issueId": id })),
        ],
    );
    let all = count(2000);
    assert_eq!(all.rows.iter().map(|(_, n)| n).sum::<i64>(), before + 4);
    assert!(!all.more);
    let cut = count(before + 3);
    assert_eq!(cut.rows.iter().map(|(_, n)| n).sum::<i64>(), before + 3);
    assert!(cut.more, "the fourth screenshot is past the limit");
}

// TS: hub/convex/deleteForever.test.ts:755
#[test]
fn an_unfinished_doc_or_database_purge_blocks_use_and_resumes_the_same_log() {
    for kind in ["doc", "database"] {
        let f = Fx::new("ongoing-delete");
        let name = "Going away";
        let id = if kind == "doc" {
            f.doc(&f.rohit, name, None)
        } else {
            f.ok(
                &f.rohit,
                "databases:create",
                json!({
                    "workspaceId":f.s.ws, "projectId":f.vale, "name":name,
                }),
            )
            .as_str()
            .unwrap()
            .to_owned()
        };
        let child = (kind == "doc").then(|| f.doc(&f.rohit, "Child", Some(&id)));
        let app = &f.w.app;
        let log = f.w.put(
            Table::Deletions,
            json!({
                "kind":kind, "rootId":id, "workspaceId":f.s.ws, "startedAt":now_ms(), "rows":7, "files":0, "bytes":0,
            }),
        );
        let next = app
            .store
            .write(|w| Ok(crate::scheduler::run_after(w, 60_000.0, "deletions:step", json!({"deletionId":log}))?))
            .unwrap();
        f.w.patch(Table::Deletions, &log, json!({"next":next}));
        let request = json!({"target":{"kind":kind,"id":id},"confirm":name});
        assert_eq!(f.no(&f.rohit, "deleteForever:remove", request.clone()), "It is being deleted for good already");
        if let Some(child) = child {
            assert!(f.ok(&f.rohit, "docs:get", json!({"docId":id})).is_null());
            assert!(f.ok(&f.rohit, "docs:get", json!({"docId":child})).is_null());
            assert_eq!(
                f.no(
                    &f.rohit,
                    "docs:create",
                    json!({
                        "workspaceId":f.s.ws, "projectId":f.vale, "parentId":child, "title":"Late",
                    })
                ),
                "No such page"
            );
        } else {
            assert_eq!(f.no(&f.rohit, "databases:open", json!({"databaseId":id})), "No such database");
            assert_eq!(
                f.no(
                    &f.rohit,
                    "databases:rowsAdd",
                    json!({
                        "databaseId":id, "rows":[{"title":"Late"}],
                    })
                ),
                "No such database"
            );
        }
        app.store.write(|w| Ok(crate::scheduler::cancel(w, &next)?)).unwrap();
        assert_eq!(f.ok(&f.rohit, "deleteForever:remove", request), json!({"done":true}));
        let log = app.store.read(|r| r.get(Table::Deletions, &log)).unwrap().unwrap();
        assert!(log["finishedAt"].is_number());
    }
}

// TS: hub/convex/deleteForever.test.ts (an editor who did not create the page)
#[test]
fn a_non_creator_cannot_learn_that_a_page_has_an_active_purge() {
    use crate::scheduler;
    let f = Fx::new("purge-authorisation");
    let doc = f.doc(&f.priya, "Launch plan", None);
    let expected = "Only whoever made this doc, or an owner or admin, can delete it for good";
    assert_eq!(f.remove(&f.sam, "doc", &doc, "Launch plan").unwrap_err().to_string(), expected);
    f.w.app
        .store
        .write(|w| {
            let log = w.insert(
                Table::Deletions,
                fields(json!({
                    "kind":"doc","rootId":doc,"workspaceId":f.s.ws,"startedAt":now_ms(),"rows":0,"files":0,"bytes":0,
                })),
            )?;
            let next = scheduler::run_after(w, 60_000.0, "deletions:step", json!({"deletionId":log}))?;
            w.patch(Table::Deletions, &log, fields(json!({"next":next})))?;
            Ok(())
        })
        .unwrap();
    assert_eq!(f.remove(&f.sam, "doc", &doc, "Launch plan").unwrap_err().to_string(), expected);
}

// TS: hub/convex/deleteForever.test.ts (the purge sweep recovers a hidden database)
#[test]
fn the_purge_sweep_recovers_a_hidden_database_and_fences_old_logs_and_jobs() {
    use crate::functions::{job, Job};
    use crate::scheduler;
    let f = Fx::new("purge-recovery-fencing");
    let database = f.made(
        &f.rohit,
        "databases:create",
        json!({
            "workspaceId":f.s.ws,"projectId":f.vale,"name":"Venues",
        }),
    );
    let app = &f.w.app;
    let (older, earlier, current, stale) = app.store.write(|w| {
        let insert = |rows| w.insert(Table::Deletions, fields(json!({
            "kind":"database","rootId":database,"workspaceId":f.s.ws,"startedAt":now_ms(),"rows":rows,"files":0,"bytes":0,
        })));
        let older = insert(2)?;
        let earlier = scheduler::run_after(w, 60_000.0, "deletions:step", json!({"deletionId":older}))?;
        w.patch(Table::Deletions, &older, fields(json!({"next":earlier})))?;
        let current = insert(3)?;
        let stale = scheduler::run_after(w, 60_000.0, "deletions:step", json!({"deletionId":current}))?;
        let failed = scheduler::run_after(w, 60_000.0, "deletions:step", json!({"deletionId":current}))?;
        scheduler::cancel(w, &failed)?;
        w.patch(Table::Deletions, &current, fields(json!({"next":failed})))?;
        Ok((older, earlier, current, stale))
    }).unwrap();
    let Some(Job::Mutation(step)) = job("deletions:step") else { panic!("missing deletions:step") };
    for (deletion_id, scheduled_id) in [(&older, earlier), (&current, stale)] {
        let result = app
            .store
            .write(|w| Ok(step(app, w, json!({"deletionId":deletion_id,"scheduledId":scheduled_id}))?))
            .unwrap();
        assert_eq!(result["removed"], json!({"rows":0,"bytes":0,"files":0}));
    }
    assert!(!f.gone(Table::Databases, &database));
    assert_eq!(f.no(&f.rohit, "databases:get", json!({"databaseId":database})), "No such database");
    scheduler::run_periodic(app);
    let Some(next) = f.row(Table::Deletions, &current).unwrap()["next"].as_str().map(str::to_owned) else {
        panic!("sweep left the purge stalled")
    };
    let result = app.store.write(|w| Ok(step(app, w, json!({"deletionId":current,"scheduledId":next}))?)).unwrap();
    assert_eq!(result["done"], true);
    assert!(f.gone(Table::Databases, &database));
    let replaced = f.row(Table::Deletions, &older).unwrap();
    assert_eq!(replaced["rows"], 0);
    assert_eq!(replaced["supersededBy"], current);
    assert!(replaced["finishedAt"].is_number());
    let total = f.row(Table::Deletions, &current).unwrap();
    assert_eq!(total["rows"], 7);
    assert!(total["finishedAt"].is_number());
}

// TS: hub/convex/folders.test.ts (removing a folder leaves a purging database filed there)
#[test]
fn removing_a_folder_moves_other_databases_and_leaves_its_active_purge_in_place() {
    use crate::functions::{job, Job};
    let f = Fx::new("folder-ongoing-purge");
    let folder = f.made(&f.rohit, "folders:create", json!({"projectId":f.vale,"name":"Folder"}));
    let database = |name| {
        f.made(
            &f.rohit,
            "databases:create",
            json!({
                "workspaceId":f.s.ws,"projectId":f.vale,"folderId":folder,"name":name,
            }),
        )
    };
    let purging = database("Purging");
    let kept = database("Kept");
    let log = f.w.put(
        Table::Deletions,
        json!({
            "kind":"database","rootId":purging,"workspaceId":f.s.ws,"startedAt":now_ms(),"rows":0,"files":0,"bytes":0,
        }),
    );
    assert_eq!(f.ok(&f.rohit, "folders:remove", json!({"folderId":folder})), json!({"moved":1}));
    assert_eq!(f.row(Table::Databases, &purging).unwrap()["folderId"], folder);
    assert!(f.row(Table::Databases, &kept).unwrap().get("folderId").is_none());
    assert!(!f.gone(Table::Folders, &folder));
    let app = &f.w.app;
    for (path, args) in
        [("deletions:step", json!({"deletionId":log})), ("folders:removeRest", json!({"folderId":folder}))]
    {
        let Some(Job::Mutation(run)) = job(path) else { panic!("missing {path}") };
        app.store.write(|w| Ok(run(app, w, args)?)).unwrap();
    }
    assert!(f.gone(Table::Databases, &purging));
    assert!(f.gone(Table::Folders, &folder));
    assert!(!f.gone(Table::Databases, &kept));
}
