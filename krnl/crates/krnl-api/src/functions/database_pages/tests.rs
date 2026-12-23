//! Tests ported from hub/convex/databasePages.test.ts and the row comment case of
//! hub/convex/agentParity.test.ts, with a test for each refusal no TypeScript test reaches.

use krnl_core::{id::new_id, AppError};

use super::*;
use crate::functions::agent_api::tests::{message, Studio, World as Agents};
use crate::functions::world::{person, World};
use crate::Identity;

/// A person in the workspace with `docs` access and nothing else, as the TypeScript test inserts one.
fn member(w: &World, letters: &str, docs: &str) -> Identity {
    let who = person(letters);
    let user = w.put(Table::Users, json!({ "tokenIdentifier": who.token_identifier, "name": who.name }));
    let member = w.put(
        Table::Members,
        json!({ "workspaceId": w.ws, "userId": user, "name": who.name, "kind": "human", "role": "member" }),
    );
    w.put(
        Table::Grants,
        json!({ "workspaceId": w.ws, "memberId": member,
                "perms": { "docs": docs, "chat": "none", "issues": "none", "boards": "none", "agents": "none" } }),
    );
    who
}

fn database(w: &World, name: &str) -> Value {
    w.ok(&w.owner, "databases:create", json!({ "workspaceId": w.ws, "name": name }))
}

fn rows(w: &World, db: &Value, titles: &[&str]) -> Vec<Value> {
    let rows: Vec<Value> = titles.iter().map(|t| json!({ "title": t })).collect();
    w.ok(&w.owner, "databases:rowsAdd", json!({ "databaseId": db, "rows": rows }))["ids"].as_array().unwrap().clone()
}

// TS: hub/convex/databasePages.test.ts:6 "row pages grant comments separately from edits and preserve
// title/archival history through docs APIs". Nothing left out.
#[test]
fn row_pages_grant_comments_separately_from_edits_and_keep_title_and_archive_history() {
    let w = World::new("row-pages");
    let commenter = member(&w, "commenter", "comment");
    let viewer = member(&w, "viewer", "view");
    let owner = w.owner.clone();
    let db = database(&w, "Leads");
    let ids = rows(&w, &db, &["Acme"]);
    let row = ids[0].clone();
    let page = w.ok(&viewer, "databases:ensurePage", json!({ "databaseId": db, "rowId": row }));
    assert_eq!(w.ok(&viewer, "docs:get", json!({ "docId": page }))["canEdit"], false);
    assert_eq!(
        w.refused(&viewer, "databasePages:comment", json!({ "databaseId": db, "rowId": row, "body": "No" })),
        "You need comment access to docs here"
    );
    let comment =
        w.ok(&commenter, "databasePages:comment", json!({ "databaseId": db, "rowId": row, "body": "Quoted ₹20,000" }));
    let read = w.ok(&viewer, "databasePages:comments", json!({ "databaseId": db, "rowId": row }));
    assert_eq!(read["page"][0]["body"], "Quoted ₹20,000");
    w.refused(&viewer, "databasePages:removeComment", json!({ "commentId": comment }));
    assert_eq!(w.ok(&commenter, "databasePages:removeComment", json!({ "commentId": comment })), Value::Null);
    w.refused(&commenter, "docs:update", json!({ "docId": page, "title": "Denied" }));
    assert!(w.refused(&owner, "knowledge:move", json!({ "docId": page, "parentId": null })).contains("database"));
    w.ok(&owner, "docs:update", json!({ "docId": page, "title": "Acme Ltd" }));
    assert_eq!(w.ok(&owner, "databases:row", json!({ "databaseId": db, "rowId": row }))["values"]["title"], "Acme Ltd");
    let archive = w.ok(
        &owner,
        "databases:rowsUpdate",
        json!({ "databaseId": db, "edits": [{ "rowId": row, "values": {}, "archived": true }] }),
    );
    w.ok(
        &owner,
        "databases:undo",
        json!({ "databaseId": db, "batchId": archive["batchId"], "undoId": "restore-archive" }),
    );
    assert_eq!(w.ok(&owner, "docs:get", json!({ "docId": page }))["doc"]["archived"], false);
    assert!(!w.ok(&owner, "prosemirror:getSnapshot", json!({ "id": page })).is_null());
    let project = w.ok(&owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Private" }));
    let folder = w.ok(&owner, "folders:create", json!({ "projectId": project, "name": "Restricted" }));
    let private_db = w.ok(
        &owner,
        "databases:create",
        json!({ "workspaceId": w.ws, "projectId": project, "folderId": folder, "name": "Private leads" }),
    );
    let private_row = rows(&w, &private_db, &["Private"])[0].clone();
    let private_page = w.ok(&owner, "databases:ensurePage", json!({ "databaseId": private_db, "rowId": private_row }));
    w.ok(&owner, "folders:setAccess", json!({ "folderId": folder, "members": [] }));
    assert_eq!(w.ok(&viewer, "docs:get", json!({ "docId": private_page })), Value::Null);
    w.refused(&viewer, "prosemirror:getSnapshot", json!({ "id": private_page }));
    w.refused(
        &commenter,
        "databasePages:comment",
        json!({ "databaseId": private_db, "rowId": private_row, "body": "Denied" }),
    );
    let other = database(&w, "Other");
    assert_eq!(
        w.refused(&owner, "databasePages:comments", json!({ "databaseId": other, "rowId": row })),
        "No such row"
    );
    w.refused(&owner, "databasePages:removeComment", json!({ "commentId": ids[0] }));
}

#[test]
fn a_comment_on_a_database_that_is_not_there_is_refused() {
    let w = World::new("row-pages-no-database");
    let row = new_id(Table::DatabaseRows);
    let gone = new_id(Table::Databases);
    for (path, more) in [("databasePages:comments", json!({})), ("databasePages:comment", json!({ "body": "Hi" }))] {
        let mut a = json!({ "databaseId": gone, "rowId": row });
        a.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        assert_eq!(w.refused(&w.owner, path, a), "No such database");
    }
}

#[test]
fn someone_outside_the_workspace_reads_no_comments() {
    let w = World::new("row-pages-outsider");
    let db = database(&w, "Leads");
    let row = rows(&w, &db, &["Acme"])[0].clone();
    let comment = w.ok(&w.owner, "databasePages:comment", json!({ "databaseId": db, "rowId": row, "body": "Mine" }));
    let stranger = person("stranger");
    w.ok(&stranger, "users:ensure", json!({}));
    w.refused(&stranger, "databasePages:comments", json!({ "databaseId": db, "rowId": row }));
    w.refused(&stranger, "databasePages:removeComment", json!({ "commentId": comment }));
}

#[test]
fn an_empty_or_long_comment_is_refused_and_one_is_kept_trimmed() {
    let w = World::new("row-pages-body");
    let db = database(&w, "Leads");
    let row = rows(&w, &db, &["Acme"])[0].clone();
    for body in ["   ".to_owned(), "x".repeat(10_001)] {
        assert_eq!(
            w.refused(&w.owner, "databasePages:comment", json!({ "databaseId": db, "rowId": row, "body": body })),
            "Write a comment of 10,000 characters or less"
        );
    }
    let id = w.ok(&w.owner, "databasePages:comment", json!({ "databaseId": db, "rowId": row, "body": "  Call  " }));
    let read = w.ok(&w.owner, "databasePages:comments", json!({ "databaseId": db, "rowId": row }));
    assert_eq!(read["page"].as_array().unwrap().len(), 1);
    let c = &read["page"][0];
    assert_eq!(
        (&c["_id"], &c["body"], &c["author"], &c["canRemove"], &c["by"], &c["databaseId"]),
        (&id, &json!("Call"), &json!("Rohan"), &json!(true), &json!(w.me), &db)
    );
    assert_eq!((&read["isDone"], &read["continueCursor"]), (&json!(true), &json!("_end_cursor")));
}

#[test]
fn an_archived_row_takes_and_gives_up_no_comments() {
    let w = World::new("row-pages-archived");
    let db = database(&w, "Leads");
    let row = rows(&w, &db, &["Acme"])[0].clone();
    let comment = w.ok(&w.owner, "databasePages:comment", json!({ "databaseId": db, "rowId": row, "body": "Kept" }));
    w.ok(
        &w.owner,
        "databases:rowsUpdate",
        json!({ "databaseId": db, "edits": [{ "rowId": row, "values": {}, "archived": true }] }),
    );
    let on_row = json!({ "databaseId": db, "rowId": row, "body": "Late" });
    assert_eq!(w.refused(&w.owner, "databasePages:comment", on_row), "No such row");
    assert_eq!(w.refused(&w.owner, "databasePages:removeComment", json!({ "commentId": comment })), "No such row");
    assert_eq!(
        w.refused(
            &w.owner,
            "databasePages:comments",
            json!({ "databaseId": db, "rowId": new_id(Table::DatabaseRows) })
        ),
        "No such row"
    );
}

#[test]
fn a_comment_that_is_not_there_or_whose_database_went_is_refused() {
    let w = World::new("row-pages-gone");
    assert_eq!(
        w.refused(&w.owner, "databasePages:removeComment", json!({ "commentId": new_id(Table::DatabaseComments) })),
        "No such comment"
    );
    let orphan = w.put(
        Table::DatabaseComments,
        json!({ "workspaceId": w.ws, "databaseId": new_id(Table::Databases), "rowId": new_id(Table::DatabaseRows),
                "body": "Left", "by": w.me }),
    );
    assert_eq!(w.refused(&w.owner, "databasePages:removeComment", json!({ "commentId": orphan })), "No such comment");
}

#[test]
fn only_its_author_an_admin_or_an_editor_removes_a_comment() {
    let w = World::new("row-pages-remove");
    let commenter = member(&w, "commenter", "comment");
    let editor = member(&w, "editor", "edit");
    let db = database(&w, "Leads");
    let row = rows(&w, &db, &["Acme"])[0].clone();
    let say = |who: &Identity, body: &str| {
        w.ok(who, "databasePages:comment", json!({ "databaseId": db, "rowId": row, "body": body }))
    };
    let owners = say(&w.owner, "Owner's");
    let theirs = say(&commenter, "Commenter's");
    let read = w.ok(&commenter, "databasePages:comments", json!({ "databaseId": db, "rowId": row }));
    let can: Vec<(&Value, &Value)> =
        read["page"].as_array().unwrap().iter().map(|c| (&c["body"], &c["canRemove"])).collect();
    assert_eq!(can, vec![(&json!("Commenter's"), &json!(true)), (&json!("Owner's"), &json!(false))]);
    assert_eq!(
        w.refused(&commenter, "databasePages:removeComment", json!({ "commentId": owners })),
        "You can only remove your own comment"
    );
    w.ok(&editor, "databasePages:removeComment", json!({ "commentId": owners }));
    w.ok(&w.owner, "databasePages:removeComment", json!({ "commentId": theirs }));
    let read = w.ok(&w.owner, "databasePages:comments", json!({ "databaseId": db, "rowId": row }));
    assert_eq!(read["page"], json!([]));
}

#[test]
fn a_removed_author_is_named_former_member() {
    let w = World::new("row-pages-former");
    let db = database(&w, "Leads");
    let row = rows(&w, &db, &["Acme"])[0].clone();
    w.put(
        Table::DatabaseComments,
        json!({ "workspaceId": w.ws, "databaseId": db, "rowId": row, "body": "Old", "by": new_id(Table::Members) }),
    );
    let read = w.ok(&w.owner, "databasePages:comments", json!({ "databaseId": db, "rowId": row }));
    assert_eq!((&read["page"][0]["author"], &read["page"][0]["canRemove"]), (&json!("Former member"), &json!(true)));
}

/// docPlace refuses a row page whose row is gone before updateDoc reads the row, so updateDoc's own
/// "No such row" is not reached from either the app or the agent API.
#[test]
fn a_row_page_whose_row_went_cannot_be_changed() {
    let w = World::new("row-pages-row-gone");
    let db = database(&w, "Leads");
    let row = rows(&w, &db, &["Acme"])[0].clone();
    let page = w.ok(&w.owner, "databases:ensurePage", json!({ "databaseId": db, "rowId": row }));
    w.app.store.write(|tx| tx.delete(Table::DatabaseRows, row.as_str().unwrap()).map(|_| ())).unwrap();
    for change in [json!({ "title": "Renamed" }), json!({ "icon": "📒" })] {
        let mut a = json!({ "docId": page });
        a.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
        assert_eq!(w.refused(&w.owner, "docs:update", a), "No such row page");
    }
}

fn refusal(w: &Agents, key: &str, agent: &str, action: &str, args: Value) -> String {
    match w.call(key, agent, action, args) {
        Err(e @ AppError::App { .. }) => message(e),
        other => panic!("{action}: expected a refusal, got {other:?}"),
    }
}

/// The agent workspace of agentParity.test.ts: Rohan's, with a device key that speaks as codex@test.
fn agents(name: &str) -> (Agents, Studio, String) {
    let w = Agents::new(name);
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Rohan's device");
    (w, s, key)
}

const CODEX: &str = "codex@test";
const CLAUDE: &str = "claude@test";

fn perms(docs: &str) -> Value {
    json!({ "chat": "edit", "issues": "edit", "docs": docs, "boards": "edit", "agents": "edit" })
}

// TS: hub/convex/agentParity.test.ts:256 "an agent reads, writes and deletes comments on a database row, as a
// person with the same access may". Nothing left out.
#[test]
fn an_agent_reads_writes_and_deletes_comments_on_a_database_row() {
    let (w, s, key) = agents("row-comments-agent");
    let database = w.ui("databases:create", json!({ "workspaceId": s.ws, "name": "Launches" }));
    let row = w.ok(&key, CODEX, "db_rows_add", json!({ "database": database, "rows": [{ "Name": "Spring launch" }] }))
        ["ids"][0]
        .clone();
    let theirs = w.ui("databasePages:comment", json!({ "databaseId": database, "rowId": row, "body": "Needs a date" }));
    let mine = w.ok(
        &key,
        CODEX,
        "db_row_comment",
        json!({ "database": database, "row": row, "text": "  The date is 3 March  " }),
    )["id"]
        .clone();
    let read = w.ok(&key, CODEX, "db_row_comments", json!({ "database": database, "row": row }));
    let seen: Vec<Value> =
        read["comments"].as_array().unwrap().iter().map(|c| json!([c["author"], c["text"], c["canRemove"]])).collect();
    assert_eq!(seen, vec![json!(["codex@test", "The date is 3 March", true]), json!(["Rohan", "Needs a date", true])]);
    assert_eq!(read["nextCursor"], Value::Null);
    assert_eq!(read["comments"][0]["id"], mine);
    assert!(read["comments"][0]["at"].is_number());
    assert!(refusal(&w, &key, CODEX, "db_row_comment", json!({ "database": database, "row": row, "text": "   " }))
        .contains("10,000 characters or less"));

    // Commenting needs comment access; removing someone else's comment needs edit access.
    let codex = w.member(&s, CODEX);
    w.set_access(&codex, None, perms("comment"));
    assert!(refusal(&w, &key, CODEX, "db_row_comment_delete", json!({ "id": theirs })).contains("only remove your own"));
    assert_eq!(w.ok(&key, CODEX, "db_row_comment_delete", json!({ "id": mine })), json!({ "ok": true }));
    w.set_access(&codex, None, perms("view"));
    assert!(refusal(&w, &key, CODEX, "db_row_comment", json!({ "database": database, "row": row, "text": "Again" }))
        .contains("comment access to docs"));
    let texts: Vec<Value> = w.ok(&key, CODEX, "db_row_comments", json!({ "database": database, "row": row }))
        ["comments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["text"].clone())
        .collect();
    assert_eq!(texts, vec![json!("Needs a date")]);
    assert_eq!(w.ok(&key, CLAUDE, "db_row_comment_delete", json!({ "id": theirs })), json!({ "ok": true }));

    let elsewhere = w.studio("Private");
    let (_, other_key) = w.key(&elsewhere, "Priya's device");
    let hidden_db = w.ui("databases:create", json!({ "workspaceId": elsewhere.ws, "name": "Private" }));
    let hidden_row = w.ok(
        &other_key,
        "codex@priya",
        "db_rows_add",
        json!({ "database": hidden_db, "rows": [{ "Name": "Secret" }] }),
    )["ids"][0]
        .clone();
    let hidden =
        w.ui("databasePages:comment", json!({ "databaseId": hidden_db, "rowId": hidden_row, "body": "Private" }));
    let on_hidden = json!({ "database": hidden_db, "row": hidden_row });
    assert_eq!(refusal(&w, &key, CLAUDE, "db_row_comments", on_hidden.clone()), "No such database");
    let mut write = on_hidden;
    write["text"] = json!("Hi");
    assert_eq!(refusal(&w, &key, CLAUDE, "db_row_comment", write), "No such database");
    assert_eq!(refusal(&w, &key, CLAUDE, "db_row_comment_delete", json!({ "id": hidden })), "No such comment");
    assert_eq!(
        refusal(&w, &key, CLAUDE, "db_row_comment", json!({ "database": database, "row": hidden_row, "text": "Hi" })),
        "No such row"
    );
}

#[test]
fn an_agent_names_the_database_row_and_comment_it_means() {
    let (w, s, key) = agents("row-comments-refs");
    let database = w.ui("databases:create", json!({ "workspaceId": s.ws, "name": "Launches" }));
    let row = w.ok(&key, CODEX, "db_rows_add", json!({ "database": database, "rows": [{ "Name": "One" }] }))["ids"][0]
        .clone();
    for (action, args, expected) in [
        ("db_row_comment", json!({ "row": row, "text": "Hi" }), "database is required"),
        ("db_row_comment", json!({ "database": "not-an-id", "row": row, "text": "Hi" }), "No such database"),
        ("db_row_comment", json!({ "database": row, "row": row, "text": "Hi" }), "No such database"),
        ("db_row_comment", json!({ "database": database, "text": "Hi" }), "row is required"),
        ("db_row_comment", json!({ "database": database, "row": "not-an-id", "text": "Hi" }), "No such row"),
        ("db_row_comment", json!({ "database": database, "row": row }), "text is required"),
        (
            "db_row_comment",
            json!({ "database": database, "row": row, "text": "x".repeat(10_001) }),
            "text is 10,001 characters; the limit is 10,000",
        ),
        ("db_row_comments", json!({ "database": database, "row": row, "cursor": 5 }), "cursor must be text"),
        ("db_row_comment_delete", json!({}), "id is required"),
        ("db_row_comment_delete", json!({ "id": "not-an-id" }), "No such comment"),
        ("db_row_comment_delete", json!({ "id": row }), "No such comment"),
        ("db_row_comment_delete", json!({ "id": new_id(Table::DatabaseComments) }), "No such comment"),
    ] {
        assert_eq!(refusal(&w, &key, CODEX, action, args), expected, "{action}");
    }
}

#[test]
fn an_agent_reads_comments_fifty_at_a_time() {
    let (w, s, key) = agents("row-comments-pages");
    let database = w.ui("databases:create", json!({ "workspaceId": s.ws, "name": "Launches" }));
    let row = w.ok(&key, CODEX, "db_rows_add", json!({ "database": database, "rows": [{ "Name": "One" }] }))["ids"][0]
        .clone();
    for n in 0..51 {
        w.ok(&key, CODEX, "db_row_comment", json!({ "database": database, "row": row, "text": format!("Note {n}") }));
    }
    let first = w.ok(&key, CODEX, "db_row_comments", json!({ "database": database, "row": row }));
    assert_eq!(first["comments"].as_array().unwrap().len(), 50);
    assert_eq!(first["comments"][0]["text"], "Note 50");
    let cursor = first["nextCursor"].as_str().expect("a cursor to the next page").to_owned();
    let rest = w.ok(&key, CODEX, "db_row_comments", json!({ "database": database, "row": row, "cursor": cursor }));
    assert_eq!(
        rest["comments"].as_array().unwrap().iter().map(|c| c["text"].clone()).collect::<Vec<_>>(),
        vec![json!("Note 0")]
    );
    assert_eq!(rest["nextCursor"], Value::Null);
}
