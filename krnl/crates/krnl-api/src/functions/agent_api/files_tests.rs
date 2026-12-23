//! Filing, attachment and session cases from the TypeScript agent tests.

use krnl_core::{AppError, Table};
use krnl_store::Doc;
use serde_json::{json, Value};

use super::tests::{message, Studio, World};
use crate::functions::agent_dispatch::{dispatch, Dispatch, Reply, Session};
use crate::functions::{fields, now_ms};
use crate::storage::{self, UploadRecord};

const BOT: &str = "codex@test";
const A: &str = "7f3a91c2-0d4e-4b6a-9c1f-2e5d8a7b6c40";
const B: &str = "c0d4e5f6-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const C: &str = "019a1801-50a0-7df2-89f5-c10200fb2e06";

fn row(w: &World, table: Table, id: &str) -> Doc {
    w.app.store.read(|r| r.get(table, id)).unwrap().unwrap()
}

fn folder(w: &World, project: &str, name: &str) -> String {
    w.ui("folders:create", json!({ "projectId": project, "name": name })).as_str().unwrap().to_owned()
}

fn doc(w: &World, s: &Studio, project: Option<&str>, title: &str) -> String {
    let mut args = json!({ "workspaceId": s.ws, "title": title });
    if let Some(p) = project {
        args["projectId"] = json!(p);
    }
    w.ui("docs:create", args).as_str().unwrap().to_owned()
}

fn database(w: &World, s: &Studio, project: Option<&str>) -> String {
    let mut args = json!({ "workspaceId": s.ws, "name": "Venues" });
    if let Some(p) = project {
        args["projectId"] = json!(p);
    }
    w.ui("databases:create", args).as_str().unwrap().to_owned()
}

fn refusal(w: &World, key: &str, action: &str, args: Value, code: &str, text: &str) {
    match w.call(key, BOT, action, args).unwrap_err() {
        AppError::App { code: got, message } => assert_eq!((got, message.as_str()), (code, text)),
        other => panic!("{other:?}"),
    }
}

fn attach(w: &World, s: &Studio, doc: &str, name: &str) -> String {
    let storage = w
        .app
        .store
        .write(|db| {
            storage::put_bytes(db, name, b"pdf")?;
            storage::record_upload(
                db,
                &UploadRecord {
                    path: name.into(),
                    store: "postgres".into(),
                    key: name.into(),
                    workspace_id: s.ws.clone(),
                    owner: "unused-owner".into(),
                    size: 3,
                    sha256: "test".into(),
                    content_type: Some("application/pdf".into()),
                    grant: None,
                },
            )
        })
        .unwrap();
    w.put(
        Table::DocMedia,
        json!({ "workspaceId": s.ws, "docId": doc, "storageId": storage,
        "name": name, "size": 3, "contentType": "application/pdf", "createdBy": s.owner }),
    );
    storage
}

fn claims(w: &World, storage: &str) -> u64 {
    w.app.store.read(|r| r.count(Table::DocMedia, &[("storageId", json!(storage))])).unwrap()
}

// TS: hub/convex/agentParity.test.ts:749
// All action assertions are kept; uploads use the core's storage record instead of Postgres SQL.
#[test]
fn an_agent_removes_an_attachment_from_a_document() {
    let w = World::new("files-remove");
    let s = w.studio("KRNL");
    let page = doc(&w, &s, None, "Launch plan");
    let (_, key) = w.key(&s, "Files");
    w.ok(&key, BOT, "doc_details", json!({ "id": page }));
    let brief = attach(&w, &s, &page, "doc-file-a");
    assert_eq!(claims(&w, &brief), 1);
    assert_eq!(
        w.ok(&key, BOT, "doc_file_remove", json!({ "id": page, "storageId": brief })),
        json!({ "ok": true, "docId": page })
    );
    assert_eq!(claims(&w, &brief), 0);
    for storage in [&brief, "nope"] {
        refusal(
            &w,
            &key,
            "doc_file_remove",
            json!({ "id": page, "storageId": storage }),
            "not_found",
            "That file is not attached to this page",
        );
    }
    let kept = attach(&w, &s, &page, "doc-file-b");
    let (_, reader) = w.key(&s, "Reader");
    assert!(w.ok(&reader, "claude@test", "file_read", json!({ "storageId": kept }))["url"].is_string());
    let agent = w.member(&s, BOT);
    w.set_access(
        &agent,
        None,
        json!({ "chat": "edit", "issues": "edit", "docs": "comment", "boards": "edit", "agents": "edit" }),
    );
    refusal(
        &w,
        &key,
        "doc_file_remove",
        json!({ "id": page, "storageId": kept }),
        "forbidden",
        "No edit access to that document",
    );
    assert_eq!(claims(&w, &kept), 1);
}

// TS: hub/convex/agentParity.test.ts:1417
// No action assertions are left out.
#[test]
fn an_agent_files_a_database_and_takes_it_out() {
    let w = World::new("files-database");
    let s = w.studio("KRNL");
    let project = w.project(&s, "Launch");
    let research = folder(&w, &project, "Research");
    let venues = database(&w, &s, Some(&project));
    let (_, key) = w.key(&s, "Files");
    assert_eq!(
        w.ok(&key, BOT, "file", json!({ "database": venues, "folder": "Research" })),
        json!({ "ok": true, "database": venues, "folder": "Research" })
    );
    assert_eq!(row(&w, Table::Databases, &venues)["folderId"], research);
    w.ok(&key, BOT, "file", json!({ "database": venues, "folder": "" }));
    assert!(!row(&w, Table::Databases, &venues).contains_key("folderId"));
    let elsewhere = w.studio("Private");
    let hidden = database(&w, &elsewhere, None);
    refusal(&w, &key, "file", json!({ "database": hidden, "folder": "" }), "not_found", "No such database");
}

// TS: hub/convex/agentParity.test.ts:1454
// The second thing to file and doc_update are kept; property settings and board_update belong to other units.
#[test]
fn a_second_thing_to_file_is_refused_before_either_moves() {
    let w = World::new("files-two");
    let s = w.studio("KRNL");
    let project = w.project(&s, "Launch");
    folder(&w, &project, "Research");
    let page = doc(&w, &s, Some(&project), "Plan");
    let venues = database(&w, &s, Some(&project));
    let (_, key) = w.key(&s, "Files");
    refusal(
        &w,
        &key,
        "file",
        json!({ "doc": page, "database": venues, "folder": "Research" }),
        "bad_request",
        "File one thing a call; not doc and database",
    );
    assert!(!row(&w, Table::Docs, &page).contains_key("folderId"));
    assert!(!row(&w, Table::Databases, &venues).contains_key("folderId"));
    refusal(
        &w,
        &key,
        "doc_update",
        json!({ "id": page, "project": false, "title": "Renamed" }),
        "bad_request",
        "project must name one; leave it out to name none",
    );
    assert_eq!(row(&w, Table::Docs, &page)["title"], "Plan");
}

// TS: hub/convex/agentParity.test.ts:1660
// file and doc_update are kept; board_update belongs to another unit.
#[test]
fn a_project_named_beside_an_id_must_be_the_items_own() {
    let w = World::new("files-project");
    let s = w.studio("KRNL");
    let vale = w.project(&s, "Vale");
    let ops = w.project(&s, "Ops");
    for p in [&vale, &ops] {
        folder(&w, p, "Shared");
    }
    let venues = database(&w, &s, Some(&vale));
    let (_, key) = w.key(&s, "Files");
    refusal(
        &w,
        &key,
        "file",
        json!({ "database": venues, "project": "Ops", "folder": "Shared" }),
        "bad_request",
        "That database is in Vale, not Ops",
    );
    assert!(!row(&w, Table::Databases, &venues).contains_key("folderId"));
    let page = doc(&w, &s, Some(&ops), "Plan");
    refusal(
        &w,
        &key,
        "doc_update",
        json!({ "id": page, "project": "Vale", "title": "Moved" }),
        "bad_request",
        "That doc is not in Vale",
    );
}

// TS: hub/convex/agentParity.test.ts:1679
// Only file is kept; property actions and channel_update belong to other units.
#[test]
fn an_unseen_channel_is_missing_without_disclosing_its_project() {
    let w = World::new("files-channel");
    let s = w.studio("KRNL");
    w.project(&s, "Launch");
    let theirs = w.studio("Elsewhere");
    let secret = w.project(&theirs, "Secret acquisition");
    let channel = w.ui("channels:create", json!({ "workspaceId": theirs.ws, "projectId": secret, "name": "deal" }));
    let (_, key) = w.key(&s, "Files");
    let text = message(
        w.call(&key, BOT, "file", json!({ "channel": channel, "project": "Launch", "folder": "" })).unwrap_err(),
    );
    assert_eq!(text, format!("No channel \"{}\"", channel.as_str().unwrap()));
    assert!(!text.contains("Secret"));
}

// TS: hub/convex/folders.test.ts:203
// The file steps and their reads are kept; folder_add, issue_add, channel_add and board_create setup uses UI calls. The board_create step is in boards_tests.rs.
#[test]
fn agents_file_issues_into_folders_and_out_again() {
    let w = World::new("files-issue");
    let s = w.studio("KRNL");
    let project = w.project(&s, "ResumeGuru");
    let marketing = folder(&w, &project, "Marketing");
    let campaigns = w.ui("folders:create", json!({ "projectId": project, "parentId": marketing, "name": "Campaigns" }));
    let issue = w.issue(&s, json!({ "projectId": project, "folderId": campaigns, "title": "Write the launch email" }));
    let (_, key) = w.key(&s, "Files");
    assert_eq!(w.ok(&key, BOT, "issue", json!({ "id": issue["key"] }))["folder"], "Marketing / Campaigns");
    w.ok(&key, BOT, "file", json!({ "issue": issue["key"], "folder": "Marketing" }));
    let listed = w.ok(&key, BOT, "issues", json!({ "project": "ResumeGuru", "folder": "Marketing" }));
    assert_eq!(
        listed["issues"].as_array().unwrap().iter().map(|i| i["key"].clone()).collect::<Vec<_>>(),
        vec![json!("RES-1")]
    );
    assert_eq!(row(&w, Table::Issues, issue["id"].as_str().unwrap())["folderId"], marketing);
    w.ok(&key, BOT, "file", json!({ "issue": issue["key"], "folder": "" }));
    assert!(w.ok(&key, BOT, "issue", json!({ "id": issue["key"] })).get("folder").is_none());
    assert!(!row(&w, Table::Issues, issue["id"].as_str().unwrap()).contains_key("folderId"));
}

// TS: hub/convex/knowledgeBulk.test.ts:202
// Only file with items is kept, with a second doc; filing a board among the items is in boards_tests.rs. Archive and delete_forever belong to other units.
#[test]
fn agents_file_items_together_and_refuse_a_single_selector_beside_them() {
    let w = World::new("files-items");
    let s = w.studio("KRNL");
    let vale = w.project(&s, "Vale");
    let hr = folder(&w, &vale, "HR");
    let a = doc(&w, &s, Some(&vale), "A");
    let b = doc(&w, &s, Some(&vale), "B");
    let (_, key) = w.key(&s, "Files");
    let items = json!([{ "kind": "doc", "id": a }, { "kind": "doc", "id": b }]);
    assert_eq!(
        w.ok(&key, BOT, "file", json!({ "items": items, "folder": "HR" })),
        json!({ "filed": 2, "skipped": [], "folder": "HR" })
    );
    for page in [&a, &b] {
        assert_eq!(row(&w, Table::Docs, page)["folderId"], hr);
    }
    refusal(
        &w,
        &key,
        "file",
        json!({ "items": [{ "kind": "doc", "id": a }], "doc": b, "folder": "HR" }),
        "bad_request",
        "Give items, or one of issue, doc, board, channel or database, not both",
    );
}

// TS: hub/convex/knowledge.test.ts:300
// All file_read assertions are kept; uploads use the core's storage record instead of Postgres SQL.
#[test]
fn an_agent_reads_only_files_attached_to_docs_it_can_see() {
    let w = World::new("files-read");
    let s = w.studio("KRNL");
    let p = w.project(&s, "Papers");
    let shut = folder(&w, &p, "Private");
    let open = doc(&w, &s, Some(&p), "Brief");
    let hidden = doc(&w, &s, Some(&p), "Private brief");
    w.patch(Table::Docs, &hidden, json!({ "folderId": shut }));
    w.ui("folders:setAccess", json!({ "folderId": shut, "members": [s.owner] }));
    let shown = attach(&w, &s, &open, "file-read-a");
    let kept = attach(&w, &s, &hidden, "file-read-b");
    let (_, key) = w.key(&s, "Files");
    w.ok(&key, BOT, "checkin", json!({}));
    let args = json!({ "storageId": shown });
    let nobody = crate::Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
    let ctx = crate::rpc::Ctx::new(&w.app, &nobody);
    let read = super::Call { token_hash: &key, agent: BOT, action: "file_read", args: &args, session: None };
    let result = w.app.store.read(|r| Ok(super::handle_read(&ctx, r, &read).unwrap())).unwrap();
    assert!(matches!(result, super::Answered::Done(v) if v.get()["url"].is_string()));
    refusal(&w, &key, "file_read", json!({ "storageId": kept }), "forbidden", "No access to that file");
    refusal(&w, &key, "file_read", json!({ "storageId": "not-a-file" }), "not_found", "No such file");
}

fn session_call(w: &World, key: &str, session: &str, action: &str, args: Value) -> Result<Value, String> {
    match dispatch(
        &w.app,
        &Dispatch {
            token_hash: key,
            agent: BOT,
            action,
            arg_keys: args.as_object().unwrap().keys().cloned().collect(),
            args: &args,
            grant_token_hash: None,
            session: Some(Session {
                cli: if session == C { "codex" } else { "claude" }.into(),
                id: session.into(),
                cwd: None,
            }),
        },
    ) {
        Reply::Result(v) => Ok(v),
        Reply::Refused { code, message, .. } => Err(format!("{code}: {message}")),
        other => panic!("{other:?}"),
    }
}

fn session_ok(w: &World, key: &str, session: &str, action: &str, args: Value) -> Value {
    session_call(w, key, session, action, args).unwrap_or_else(|e| panic!("{action}: {e}"))
}

fn sessions(w: &World, s: &Studio) -> (String, String, String) {
    let (key_id, key) = w.key(s, "ROG");
    for session in [A, B] {
        session_ok(w, &key, session, "checkin", json!({}));
    }
    (key_id, key, w.member(s, BOT))
}

fn previews(waiting: &Value) -> Vec<Value> {
    waiting["waiting"].as_array().unwrap().iter().map(|x| x["preview"].clone()).collect()
}

// TS: hub/convex/sessionInbox.test.ts:99
// The session_end path is kept; quiet-session timing is left to session_route tests.
#[test]
fn an_ended_sessions_items_are_shared_again() {
    let w = World::new("files-session-end-inbox");
    let s = w.studio("KRNL");
    let p = w.project(&s, "Inbox");
    let general = w.channel(&s, Some(&p));
    let (_, key, agent) = sessions(&w, &s);
    w.send(&s, &general, &format!("<@{agent}>#7f3a can you rebase the claims branch?"), &[&agent]);
    assert_eq!(session_ok(&w, &key, B, "checkin", json!({}))["waiting"], json!([]));
    assert_eq!(session_ok(&w, &key, A, "session_end", json!({})), Value::Null);
    let b = session_ok(&w, &key, B, "checkin", json!({}));
    assert_eq!(b["waiting"][0]["message"]["text"], format!("@{BOT}#7f3a can you rebase the claims branch?"));
    assert_eq!(b["waiting"][0]["for"], "every session");
    let ended = w.first(Table::LiveSessions, &[("agentId", json!(agent)), ("cliSessionId", json!(A))]);
    assert!(ended.unwrap()["endedAt"].is_number());
    w.send(&s, &general, &format!("<@{agent}>#7f3a are you still there?"), &[&agent]);
    let b = session_ok(&w, &key, B, "checkin", json!({}));
    assert_eq!(b["waiting"][0]["message"]["text"], format!("@{BOT}#7f3a are you still there?"));
    assert_eq!(b["waiting"][0]["for"], "every session");
}

// TS: hub/convex/sessionInbox.test.ts:118
// All session_end assertions are kept; the issue is made through its core UI function.
#[test]
fn an_ended_session_lets_go_of_its_claim_at_once() {
    let w = World::new("files-session-end-claim");
    let s = w.studio("KRNL");
    let p = w.project(&s, "Inbox");
    let (_, key, _) = sessions(&w, &s);
    let issue = w.issue(&s, json!({ "projectId": p, "title": "Rebase the claims branch" }));
    session_ok(&w, &key, A, "issue_update", json!({ "id": issue["key"], "claim": true }));
    assert!(session_call(&w, &key, B, "issue_update", json!({ "id": issue["key"], "claim": true }))
        .unwrap_err()
        .contains("Your session 7f3a holds this issue"));
    session_ok(&w, &key, A, "session_end", json!({}));
    let b = session_ok(&w, &key, B, "issue_update", json!({ "id": issue["key"], "claim": true }));
    assert_eq!(b["claim"]["session"], "c0d4");
    assert_eq!(b["claim"]["lapsed"], false);
    let claim = row(&w, Table::Issues, issue["id"].as_str().unwrap())["claim"].clone();
    assert_eq!(row(&w, Table::LiveSessions, claim["sessionId"].as_str().unwrap())["cliSessionId"], B);
}

// TS: hub/convex/sessionPush.test.ts:104
// All session_waiting assertions are kept; sessionPush queries belong to the live-session module.
#[test]
fn a_codex_turn_hears_only_its_session_from_people_allowed_to_reach_it() {
    let w = World::new("files-session-waiting");
    let s = w.studio("KRNL");
    let p = w.project(&s, "Push");
    let general = w.channel(&s, Some(&p));
    let (_, key, agent) = sessions(&w, &s);
    let invite = w.ui("rooms:createCode", json!({ "workspaceId": s.ws }));
    let priya = crate::functions::world::person("priya");
    w.ui_as(&priya, "users:ensure", json!({})).unwrap();
    w.ui_as(&priya, "rooms:enter", json!({ "code": invite["display"] })).unwrap();
    session_ok(&w, &key, C, "heartbeat", json!({}));
    w.send(&s, &general, &format!("<@{agent}>#019a review the hooks PR"), &[&agent]);
    w.ui_as(&priya, "messages:send", json!({ "channelId": general, "body": format!("<@{agent}>#019a and mine") }))
        .unwrap();
    w.send(&s, &general, &format!("<@{agent}>#7f3a not yours"), &[&agent]);
    assert_eq!(
        previews(&session_ok(&w, &key, C, "session_waiting", json!({}))),
        vec![json!(format!("@{BOT}#019a review the hooks PR"))]
    );
    assert_eq!(
        previews(&session_ok(&w, &key, A, "session_waiting", json!({}))),
        vec![json!(format!("@{BOT}#7f3a not yours"))]
    );
    assert_eq!(w.ok(&key, BOT, "session_waiting", json!({})), json!({ "waiting": [] }));
}

// TS: hub/convex/sessionPush.test.ts:131
// Only session_waiting is kept; sessionPush queries belong to the live-session module.
#[test]
fn a_codex_turn_omits_what_the_agent_can_no_longer_see() {
    let w = World::new("files-session-hidden");
    let s = w.studio("KRNL");
    let p = w.project(&s, "Push");
    let general = w.channel(&s, Some(&p));
    let (_, key, agent) = sessions(&w, &s);
    w.send(&s, &general, &format!("<@{agent}>#7f3a in a channel about to close"), &[&agent]);
    assert_eq!(session_ok(&w, &key, A, "session_waiting", json!({}))["waiting"].as_array().unwrap().len(), 1);
    w.patch(Table::Channels, &general, json!({ "archivedAt": now_ms() }));
    assert_eq!(session_ok(&w, &key, A, "session_waiting", json!({})), json!({ "waiting": [] }));
}

#[test]
fn file_refuses_invalid_selectors_items_and_folders_in_ts_order() {
    let w = World::new("files-refusals");
    let s = w.studio("KRNL");
    let p = w.project(&s, "Launch");
    let page = doc(&w, &s, Some(&p), "Plan");
    let venues = database(&w, &s, Some(&p));
    let (_, key) = w.key(&s, "Files");
    for args in [json!({}), json!({ "folder": null }), json!({ "folder": 3, "doc": page, "database": venues })] {
        refusal(&w, &key, "file", args, "bad_request", "Give folder: a folder of its project, or \"\" to take it out");
    }
    refusal(
        &w,
        &key,
        "file",
        json!({ "folder": "" }),
        "bad_request",
        "Give one of issue, doc, board, channel or database",
    );
    for value in [Value::Null, json!(""), json!(3)] {
        refusal(
            &w,
            &key,
            "file",
            json!({ "doc": value, "folder": "" }),
            "bad_request",
            "doc must name one; leave it out to name none",
        );
    }
    for value in [Value::Null, json!(false), json!({})] {
        refusal(
            &w,
            &key,
            "file",
            json!({ "doc": page, "project": value, "folder": "" }),
            "bad_request",
            "project must name one; leave it out to name none",
        );
    }
    refusal(
        &w,
        &key,
        "file",
        json!({ "doc": "x".repeat(201), "folder": "" }),
        "bad_request",
        "doc is 201 characters; the limit is 200",
    );
    refusal(
        &w,
        &key,
        "file",
        json!({ "doc": page, "folder": "x".repeat(201) }),
        "bad_request",
        "folder is 201 characters; the limit is 200",
    );
    refusal(
        &w,
        &key,
        "file",
        json!({ "doc": page, "folder": "Absent" }),
        "not_found",
        "No folder \"Absent\" in Launch. The folders tool lists them.",
    );
    for list in [Value::Null, json!([]), json!("all")] {
        refusal(
            &w,
            &key,
            "file",
            json!({ "items": list, "folder": "" }),
            "bad_request",
            "items must be a list of {kind, id}",
        );
    }
    refusal(
        &w,
        &key,
        "file",
        json!({ "items": vec![json!({ "kind": "doc", "id": page }); 101], "folder": "" }),
        "bad_request",
        "items: at most 100 at once, not 101",
    );
    for item in [Value::Null, json!({}), json!({ "kind": 1, "id": page }), json!({ "kind": "doc", "id": "" })] {
        refusal(
            &w,
            &key,
            "file",
            json!({ "items": [item], "folder": "" }),
            "bad_request",
            "Each of items is {kind, id}",
        );
    }
    refusal(
        &w,
        &key,
        "file",
        json!({ "items": [{ "kind": "row", "id": page }], "folder": "" }),
        "bad_request",
        "kind is issue, doc, board, channel or database",
    );
    refusal(&w, &key, "file", json!({ "database": "nope", "folder": "" }), "not_found", "No such database");
    refusal(
        &w,
        &key,
        "file",
        json!({ "channel": "nope", "project": p, "folder": "" }),
        "not_found",
        "No channel \"nope\"",
    );
    let root = w.channel(&s, None);
    refusal(
        &w,
        &key,
        "file",
        json!({ "channel": root, "project": p, "folder": "" }),
        "bad_request",
        "That channel is in no project, not Launch",
    );
    assert!(!row(&w, Table::Docs, &page).contains_key("folderId"));
}

#[test]
fn a_board_stops_at_the_first_board_read() {
    let w = World::new("files-board");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Files");
    let p = w.project(&s, "Launch");
    let page = doc(&w, &s, Some(&p), "Plan");
    // One board is found by boardFor, by id or by name.
    refusal(
        &w,
        &key,
        "file",
        json!({ "board": "Map", "folder": "" }),
        "not_found",
        "No board \"Map\". The boards tool lists them.",
    );
    // In a list a board is filed by id, as TS fileManyFor does: a name finds none, and the rest still go.
    refusal(
        &w,
        &key,
        "file",
        json!({ "items": [{ "kind": "board", "id": "Map" }], "project": false, "folder": "" }),
        "bad_request",
        "project must name one; leave it out to name none",
    );
    let research = folder(&w, &p, "Research");
    assert_eq!(
        w.call(
            &key,
            BOT,
            "file",
            json!({ "items": [{ "kind": "doc", "id": page }, { "kind": "board", "id": "Map" }], "folder": "Research" })
        )
        .unwrap(),
        json!({ "filed": 1, "skipped": [{ "id": "Map", "reason": "No such canvas" }], "folder": "Research" })
    );
    assert_eq!(row(&w, Table::Docs, &page)["folderId"], json!(research));
    refusal(
        &w,
        &key,
        "file",
        json!({ "board": "Map", "project": false, "folder": "" }),
        "bad_request",
        "project must name one; leave it out to name none",
    );
    refusal(
        &w,
        &key,
        "file",
        json!({ "board": "Map", "doc": page, "folder": "" }),
        "bad_request",
        "File one thing a call; not doc and board",
    );
}

#[test]
fn single_and_bulk_filing_resolve_all_supported_kinds() {
    let w = World::new("files-kinds");
    let s = w.studio("KRNL");
    let p = w.project(&s, "Launch");
    let research = folder(&w, &p, "Research");
    let page = doc(&w, &s, Some(&p), "Plan");
    let venues = database(&w, &s, Some(&p));
    let issue = w.issue(&s, json!({ "projectId": p, "title": "Rota" }));
    let channel = w.ui("channels:create", json!({ "workspaceId": s.ws, "projectId": p, "name": "notes" }));
    let (_, key) = w.key(&s, "Files");
    for (kind, reference, table, id) in [
        ("doc", json!("Plan"), Table::Docs, json!(page)),
        ("database", json!(venues), Table::Databases, json!(venues)),
        ("issue", issue["key"].clone(), Table::Issues, issue["id"].clone()),
        ("channel", json!("#notes"), Table::Channels, channel.clone()),
    ] {
        assert_eq!(
            w.ok(&key, BOT, "file", json!({ kind: reference, "project": p, "folder": "Research" })),
            json!({ "ok": true, kind: reference, "folder": "Research" })
        );
        assert_eq!(row(&w, table, id.as_str().unwrap())["folderId"], research);
        assert_eq!(w.ok(&key, BOT, "file", json!({ kind: id, "folder": "" }))["folder"], Value::Null);
        assert!(!row(&w, table, id.as_str().unwrap()).contains_key("folderId"));
    }
    let items = json!([{ "kind": "issue", "id": issue["key"] }, { "kind": "doc", "id": page },
        { "kind": "channel", "id": channel }, { "kind": "database", "id": venues }, { "kind": "doc", "id": page }, { "kind": "issue", "id": "NOPE-1" }]);
    let result = w.ok(&key, BOT, "file", json!({ "items": items, "folder": "Research" }));
    assert_eq!(
        result,
        json!({ "filed": 4, "folder": "Research", "skipped": [{ "id": "NOPE-1", "reason": "No such issue" }] })
    );
    assert_eq!(w.ok(&key, BOT, "file", json!({ "items": items, "folder": "" }))["filed"], 4);
    w.ui("folders:setAccess", json!({ "folderId": research, "members": [s.owner] }));
    w.patch(Table::Channels, channel.as_str().unwrap(), json!({ "folderId": research }));
    refusal(
        &w,
        &key,
        "file",
        json!({ "channel": channel, "project": p, "folder": "" }),
        "not_found",
        &format!("No channel \"{}\"", channel.as_str().unwrap()),
    );
}

#[test]
fn attachment_arguments_and_a_file_still_in_the_page_are_refused() {
    let w = World::new("files-storage-args");
    let s = w.studio("KRNL");
    let page = doc(&w, &s, None, "Plan");
    let (_, key) = w.key(&s, "Files");
    for action in ["file_read", "doc_file_remove"] {
        refusal(&w, &key, action, json!({ "id": page }), "bad_request", "storageId is required");
        for value in [Value::Null, json!(3), json!(" "), json!("x".repeat(101))] {
            refusal(
                &w,
                &key,
                action,
                json!({ "id": page, "storageId": value }),
                "bad_request",
                "storageId must be nonempty text of at most 100 characters",
            );
        }
    }
    refusal(&w, &key, "doc_file_remove", json!({}), "bad_request", "id is required");
    refusal(
        &w,
        &key,
        "doc_file_remove",
        json!({ "id": "Missing", "storageId": "nope" }),
        "not_found",
        "No doc \"Missing\". The docs tool lists them.",
    );
    let file = attach(&w, &s, &page, "still-shown");
    w.patch(Table::Docs, &page, json!({ "markdown": format!("[PDF](atlas://file/{file})") }));
    refusal(
        &w,
        &key,
        "doc_file_remove",
        json!({ "id": page, "storageId": file }),
        "conflict",
        "The page still shows this file. Remove it from the page first.",
    );
    assert_eq!(claims(&w, &file), 1);
}

#[test]
fn session_end_only_ends_its_own_live_row_and_ignores_unverified_arguments() {
    let w = World::new("files-session-guards");
    let s = w.studio("KRNL");
    let (_, key, agent) = sessions(&w, &s);
    let own = w.first(Table::LiveSessions, &[("agentId", json!(agent)), ("cliSessionId", json!(A))]).unwrap();
    let id = own["_id"].as_str().unwrap();
    assert_eq!(w.ok(&key, BOT, "session_end", json!({ "__sessionId": id })), Value::Null);
    assert!(!row(&w, Table::LiveSessions, id).contains_key("endedAt"));
    let nobody = crate::Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
    let ctx = crate::rpc::Ctx::new(&w.app, &nobody);
    let me = row(&w, Table::Members, &agent);
    let foreign = w.put(
        Table::LiveSessions,
        json!({ "workspaceId": s.ws, "agentId": s.owner, "cliSessionId": C, "lastSeenAt": now_ms() }),
    );
    for session in [id, &foreign, "missing"] {
        w.app
            .store
            .write(|db| {
                super::files::session_end(
                    &ctx,
                    db,
                    &me,
                    &fields(json!({})),
                    &super::Verified { run: None, session: Some(session.into()) },
                )?;
                Ok(())
            })
            .unwrap();
    }
    let ended = row(&w, Table::LiveSessions, id)["endedAt"].clone();
    assert!(ended.is_number());
    assert!(!row(&w, Table::LiveSessions, &foreign).contains_key("endedAt"));
    w.app
        .store
        .write(|db| {
            super::files::session_end(
                &ctx,
                db,
                &me,
                &fields(json!({})),
                &super::Verified { run: None, session: Some(id.into()) },
            )?;
            Ok(())
        })
        .unwrap();
    assert_eq!(row(&w, Table::LiveSessions, id)["endedAt"], ended);
}

#[test]
fn session_waiting_filters_before_its_limit_and_keeps_the_ts_shape() {
    let w = World::new("files-session-page");
    let s = w.studio("KRNL");
    let (_, key, agent) = sessions(&w, &s);
    let own = w.first(Table::LiveSessions, &[("agentId", json!(agent)), ("cliSessionId", json!(A))]).unwrap();
    let id = own["_id"].as_str().unwrap();
    let mut notices = Vec::new();
    for n in 0..12 {
        notices.push(w.put(Table::Notifications, json!({ "workspaceId": s.ws, "recipientId": agent,
            "actorId": s.owner, "sessionId": id, "kind": "mention", "title": format!("Item {n}"), "preview": "x".repeat(201) })));
    }
    w.put(
        Table::Notifications,
        json!({ "workspaceId": s.ws, "recipientId": agent, "sessionId": id, "kind": "mention", "title": "No actor" }),
    );
    w.put(
        Table::Notifications,
        json!({ "workspaceId": s.ws, "recipientId": agent, "actorId": s.owner, "kind": "mention", "title": "Shared" }),
    );
    w.put(Table::Notifications, json!({ "workspaceId": s.ws, "recipientId": agent, "actorId": s.owner, "sessionId": id, "kind": "mention", "title": "Done", "doneAt": now_ms() }));
    let result = session_ok(&w, &key, A, "session_waiting", json!({}));
    let waiting = result["waiting"].as_array().unwrap();
    assert_eq!(waiting.len(), 10);
    for (n, item) in waiting.iter().enumerate() {
        assert_eq!(
            item,
            &json!({ "id": notices[11 - n], "title": format!("Item {}", 11 - n), "preview": "x".repeat(200) })
        );
    }
    let empty = w.put(Table::Notifications, json!({ "workspaceId": s.ws, "recipientId": agent, "actorId": s.owner, "sessionId": id, "kind": "mention", "title": "No preview", "preview": "" }));
    assert_eq!(
        session_ok(&w, &key, A, "session_waiting", json!({}))["waiting"][0],
        json!({ "id": empty, "title": "No preview" })
    );
    let nobody = crate::Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
    let ctx = crate::rpc::Ctx::new(&w.app, &nobody);
    let mut me = row(&w, Table::Members, &agent);
    me["agent"]["keyId"] = json!("missing");
    w.app
        .store
        .write(|db| {
            let result = super::files::session_waiting(
                &ctx,
                db,
                &me,
                &fields(json!({})),
                &super::Verified { session: Some(id.into()), run: None },
            )?;
            assert_eq!(result.into_inner(), json!({ "waiting": [] }));
            Ok(())
        })
        .unwrap();
}

// TS: hub/convex/sessionPush.test.ts:102 (a Codex session hears only what is meant for it).
#[test]
fn session_waiting_keeps_its_budget_for_its_own_session() {
    let w = World::new("files-session-budget");
    let s = w.studio("KRNL");
    let (_, key, agent) = sessions(&w, &s);
    let own = w.first(Table::LiveSessions, &[("agentId", json!(agent)), ("cliSessionId", json!(A))]).unwrap();
    let id = own["_id"].as_str().unwrap();
    let sibling = w.first(Table::LiveSessions, &[("agentId", json!(agent)), ("cliSessionId", json!(B))]).unwrap();
    let asked = w.put(
        Table::Notifications,
        json!({ "workspaceId": s.ws, "recipientId": agent, "actorId": s.owner,
        "sessionId": id, "kind": "mention", "title": "For you" }),
    );
    w.app.store.write(|db| {
        for _ in 0..200 {
            db.insert(Table::Notifications, fields(json!({ "workspaceId": s.ws, "recipientId": agent, "actorId": s.owner, "kind": "mention", "title": "Another session", "sessionId": sibling["_id"] })))?;
        }
        Ok(())
    }).unwrap();
    assert_eq!(
        session_ok(&w, &key, A, "session_waiting", json!({})),
        json!({ "waiting": [{ "id": asked, "title": "For you" }] })
    );
}

fn perms(docs: &str) -> Value {
    json!({ "chat": "edit", "issues": "edit", "docs": docs, "boards": "edit", "agents": "edit" })
}

// TS: hub/convex/agentParity.test.ts:134 "an agent renames a page, sets its icon and font, and archives and
// restores it with its subpages". Nothing left out.
#[test]
fn an_agent_renames_a_page_sets_its_icon_and_font_and_archives_and_restores_it() {
    let w = World::new("doc-update");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Rohan's device");
    let page = doc(&w, &s, None, "Launch plan");
    let sub = w.ui("docs:create", json!({ "workspaceId": s.ws, "parentId": page, "title": "Venues" }));
    let sub = sub.as_str().unwrap();
    assert_eq!(
        w.ok(&key, BOT, "doc_update", json!({ "id": page, "title": "Launch brief", "icon": "🚀", "font": "serif" })),
        json!({ "id": page, "title": "Launch brief", "icon": "🚀", "font": "serif", "archived": false })
    );
    let cleared = w.ok(&key, BOT, "doc_update", json!({ "id": page, "icon": null, "font": "default" }));
    assert_eq!((&cleared["icon"], &cleared["font"]), (&Value::Null, &json!("default")));
    refusal(
        &w,
        &key,
        "doc_update",
        json!({ "id": page, "font": "comic" }),
        "bad_request",
        "Invalid font: use default, sans, serif",
    );
    assert_eq!(w.ok(&key, BOT, "doc_update", json!({ "id": "Launch brief", "archived": true }))["archived"], true);
    assert_eq!(row(&w, Table::Docs, sub)["archived"], true);
    refusal(
        &w,
        &key,
        "doc_update",
        json!({ "id": "Launch brief", "archived": false }),
        "not_found",
        "No doc \"Launch brief\". The docs tool lists them.",
    );
    w.ok(&key, BOT, "doc_update", json!({ "id": page, "archived": false }));
    assert_eq!(
        (&row(&w, Table::Docs, &page)["archived"], &row(&w, Table::Docs, sub)["archived"]),
        (&json!(false), &json!(false))
    );

    w.set_access(&w.member(&s, BOT), None, perms("view"));
    let refused = w.call(&key, BOT, "doc_update", json!({ "id": page, "title": "Mine now" })).unwrap_err();
    assert!(message(refused).contains("edit access to docs"));
    assert_eq!(row(&w, Table::Docs, &page)["title"], "Launch brief");

    let elsewhere = w.studio("Private");
    let hidden = doc(&w, &elsewhere, None, "Private");
    let refused = w.call(&key, "claude@test", "doc_update", json!({ "id": hidden, "archived": true })).unwrap_err();
    assert_eq!(message(refused), format!("No doc \"{hidden}\". The docs tool lists them."));
    assert_eq!(row(&w, Table::Docs, &hidden)["archived"], false);
}

// TS: hub/convex/agentParity.test.ts:902
// Only doc_update is kept here; board_update belongs to another unit and project_update is in admin_tests.rs.
#[test]
fn an_empty_title_becomes_untitled() {
    let w = World::new("doc-update-untitled");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Rohan's device");
    let page = doc(&w, &s, None, "Document");
    assert_eq!(w.ok(&key, BOT, "doc_update", json!({ "id": page, "title": "" }))["title"], "Untitled");
}

// TS: hub/convex/agentParity.test.ts:1147
// Only doc_update is kept here; the database actions are in database_agent/tests.rs, and board, project and
// folder changes belong to other units.
#[test]
fn a_null_title_is_refused_and_a_row_page_takes_its_rows_longer_title() {
    let w = World::new("doc-update-row-title");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Rohan's device");
    let page = doc(&w, &s, None, "Document");
    refusal(&w, &key, "doc_update", json!({ "id": page, "title": null }), "bad_request", "title must be text");
    let database = database(&w, &s, None);
    let row_id =
        w.ok(&key, BOT, "db_rows_add", json!({ "database": database, "rows": [{ "Name": "Row" }] }))["ids"][0].clone();
    let page_id = w.ok(&key, BOT, "db_row_files", json!({ "database": database, "row": row_id }))["pageId"].clone();
    let long = "r".repeat(300);
    assert_eq!(w.ok(&key, BOT, "doc_update", json!({ "id": page_id, "title": long }))["title"], json!(long));
    let title = row(&w, Table::Databases, &database)["properties"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["type"] == "title")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(row(&w, Table::DatabaseRows, row_id.as_str().unwrap())["values"][&title], json!(long));
}

// TS: hub/convex/agentParity.test.ts:1236
// Only doc_update is kept here; board_update, done, project_update, message_edit and db_update are other units'.
#[test]
fn a_null_archived_is_refused_before_the_title_changes() {
    let w = World::new("doc-update-null");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Rohan's device");
    let page = doc(&w, &s, None, "Document");
    refusal(
        &w,
        &key,
        "doc_update",
        json!({ "id": page, "title": "Renamed", "archived": null }),
        "bad_request",
        "archived must be true or false; got null",
    );
    assert_eq!(row(&w, Table::Docs, &page)["title"], "Document");
}

// TS: hub/convex/agentParity.test.ts:1358
// Only the page icon is kept here; the template, conversion and database icon cases are in
// database_agent/tests.rs.
#[test]
fn a_page_icon_takes_the_apps_limit_and_an_empty_one_is_kept() {
    let w = World::new("doc-update-icon");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Rohan's device");
    let page = doc(&w, &s, None, "Plan");
    let ui = w.ui_as(&w.app.identity, "docs:update", json!({ "docId": page, "icon": "x".repeat(33) })).unwrap_err();
    assert_eq!(message(ui), "An icon is at most 32 characters");
    refusal(
        &w,
        &key,
        "doc_update",
        json!({ "id": page, "icon": "x".repeat(33) }),
        "bad_request",
        "An icon is at most 32 characters",
    );
    assert_eq!(w.ok(&key, BOT, "doc_update", json!({ "id": page, "icon": "" }))["icon"], "");
    assert_eq!(row(&w, Table::Docs, &page)["icon"], "");
}

// TS: hub/convex/agentParity.test.ts:1712
// Only doc_update is kept here; doc_metadata, file, board_update, board_read and the MCP catalogue are
// other units', and the database parts are in database_agent/tests.rs.
#[test]
fn a_null_project_beside_a_page_is_refused() {
    let w = World::new("doc-update-null-project");
    let s = w.studio("KRNL");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "Rohan's device");
    let old = doc(&w, &s, Some(&vale), "Old plan");
    refusal(
        &w,
        &key,
        "doc_update",
        json!({ "id": old, "project": null, "title": "Renamed" }),
        "bad_request",
        "project must name one; leave it out to name none",
    );
}

// TS: hub/convex/agentParity.test.ts:1742
// Only doc_update is kept here; the database selectors are in database_agent/tests.rs, and board_update,
// folder_update, file and project_update are other units'.
#[test]
fn an_empty_project_or_an_unknown_font_is_refused() {
    let w = World::new("doc-update-empty-project");
    let s = w.studio("KRNL");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "Rohan's device");
    let page = doc(&w, &s, Some(&vale), "Plan");
    refusal(
        &w,
        &key,
        "doc_update",
        json!({ "id": page, "project": "", "title": "Changed" }),
        "bad_request",
        "project must name one; leave it out to name none",
    );
    refusal(
        &w,
        &key,
        "doc_update",
        json!({ "id": page, "font": "mono" }),
        "bad_request",
        "Invalid font: use default, sans, serif",
    );
}

#[test]
fn a_page_title_is_held_to_two_hundred_and_a_row_pages_to_two_thousand() {
    let w = World::new("doc-update-limits");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Rohan's device");
    let page = doc(&w, &s, None, "Plan");
    refusal(
        &w,
        &key,
        "doc_update",
        json!({ "id": page, "title": format!("  {}  ", "t".repeat(201)) }),
        "bad_request",
        "title is 201 characters; the limit is 200",
    );
    assert_eq!(
        w.ok(&key, BOT, "doc_update", json!({ "id": page, "title": format!("  {}  ", "t".repeat(200)) }))["title"],
        json!("t".repeat(200))
    );
    refusal(&w, &key, "doc_update", json!({ "id": page, "icon": 5 }), "bad_request", "icon must be text");
    refusal(&w, &key, "doc_update", json!({}), "bad_request", "id is required");
    let database = database(&w, &s, None);
    let row_id =
        w.ok(&key, BOT, "db_rows_add", json!({ "database": database, "rows": [{ "Name": "Row" }] }))["ids"][0].clone();
    let page_id = w.ok(&key, BOT, "db_row_files", json!({ "database": database, "row": row_id }))["pageId"].clone();
    refusal(
        &w,
        &key,
        "doc_update",
        json!({ "id": page_id, "title": "t".repeat(2001) }),
        "bad_request",
        "title is 2,001 characters; the limit is 2,000",
    );
    // Archiving a row's page archives its row. The page of an archived row is no page to docPlace,
    // so it comes back with its row, not by itself.
    assert_eq!(w.ok(&key, BOT, "doc_update", json!({ "id": page_id, "archived": true }))["archived"], true);
    assert_eq!(row(&w, Table::DatabaseRows, row_id.as_str().unwrap())["archived"], true);
    refusal(&w, &key, "doc_update", json!({ "id": page_id, "archived": false }), "not_found", "No such row page");
    w.ui(
        "databases:rowsUpdate",
        json!({ "databaseId": database, "edits": [{ "rowId": row_id, "values": {}, "archived": false }] }),
    );
    assert_eq!(row(&w, Table::Docs, page_id.as_str().unwrap())["archived"], false);
}

// TS: hub/convex/liveSessions.test.ts:188 (done and reopen share checkin's session routing).
#[test]
fn done_and_reopen_respect_live_session_routing() {
    let w = World::new("files-session-done-routing");
    let s = w.studio("KRNL");
    let (_, key, agent) = sessions(&w, &s);
    let session = w.first(Table::LiveSessions, &[("agentId", json!(agent)), ("cliSessionId", json!(A))]).unwrap();
    let make = |done: bool| {
        let mut notice = json!({ "workspaceId": s.ws, "recipientId": agent, "kind": "mention", "title": "Routed to A", "sessionId": session["_id"] });
        if done {
            notice["doneAt"] = json!(now_ms());
        }
        w.put(Table::Notifications, notice)
    };
    let open = make(false);
    let done = make(true);
    for (notice, mark) in [(&open, true), (&done, false)] {
        assert!(session_call(&w, &key, B, "done", json!({ "id": notice, "done": mark }))
            .unwrap_err()
            .contains("No such inbox item"));
        let bulk = session_ok(&w, &key, B, "done", json!({ "ids": [notice], "done": mark }));
        assert_eq!(bulk[if mark { "done" } else { "reopened" }], 0);
    }
    session_ok(&w, &key, A, "done", json!({ "id": open }));
    session_ok(&w, &key, A, "session_end", json!({}));
    let bulk = session_ok(&w, &key, B, "done", json!({ "ids": [done], "done": false }));
    assert_eq!(bulk["reopened"], 1);
}
