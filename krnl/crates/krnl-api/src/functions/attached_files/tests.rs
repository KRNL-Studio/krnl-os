//! Files attached in chat and on issues: uploaded through `/api/attachments` for a channel or an issue,
//! claimed by the message, comment or attach that carries them, read only by whoever may read what holds
//! them, taken off by their uploader, and gone with what holds them.

use std::sync::Arc;

use axum::body::{to_bytes, Body};
use axum::http::Request;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tower::ServiceExt;

use crate::functions::world::{person, World};
use crate::{App, Identity};
use krnl_core::Table;

async fn send(app: &Arc<App>, method: &str, path: &str, key: Option<&str>, bytes: &[u8]) -> (u16, Vec<u8>) {
    let path = path.find("/api/").map_or(path, |i| &path[i..]);
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("host", "127.0.0.1:0")
        .header("authorization", format!("Bearer {}", app.token));
    if let Some(key) = key {
        req = req.header("x-atlas-upload-key", key);
    }
    let res = crate::router(app.clone()).oneshot(req.body(Body::from(bytes.to_vec())).unwrap()).await.unwrap();
    let status = res.status().as_u16();
    (status, to_bytes(res.into_body(), 10 * 1024 * 1024).await.unwrap().to_vec())
}

fn parsed(got: (u16, Vec<u8>)) -> (u16, Value) {
    (got.0, serde_json::from_slice(&got.1).unwrap_or(Value::Null))
}

/// Upload `bytes` as the app's own person for `key` (`channelId`, `issueId`) `id`: the finished answer.
async fn upload_for(app: &Arc<App>, key: &str, id: &str, name: &str, bytes: &[u8]) -> (u16, Value) {
    let start = json!({ key: id, "name": name, "contentType": "image/png", "size": bytes.len(),
                        "sha256": hex::encode(Sha256::digest(bytes)) });
    let (status, session) =
        parsed(send(app, "POST", "/api/attachments/start", None, start.to_string().as_bytes()).await);
    if status != 200 {
        return (status, session);
    }
    let upload = session["uploadId"].as_str().unwrap();
    let key = session["uploadKey"].as_str().unwrap();
    let (status, _) = send(app, "PUT", &format!("/api/attachments/{upload}/chunk/0"), Some(key), bytes).await;
    assert_eq!(status, 200);
    parsed(send(app, "POST", &format!("/api/attachments/{upload}/finish"), Some(key), b"").await)
}

pub(crate) async fn upload(app: &Arc<App>, key: &str, id: &str, name: &str, bytes: &[u8]) -> String {
    let (status, done) = upload_for(app, key, id, name, bytes).await;
    assert_eq!(status, 200, "{done}");
    done["storageId"].as_str().unwrap().to_owned()
}

/// A second person whose grant gives them `perms` in the workspace.
fn member_with(w: &World, letters: &str, perms: Value) -> (Identity, String) {
    let who = person(letters);
    let user = w.put(Table::Users, json!({ "tokenIdentifier": who.token_identifier, "name": who.name }));
    let me = w.put(
        Table::Members,
        json!({ "workspaceId": w.ws, "kind": "human", "userId": user, "name": who.name, "role": "member" }),
    );
    w.put(Table::Grants, json!({ "workspaceId": w.ws, "memberId": me, "perms": perms }));
    (who, me)
}

fn all(level: &str) -> Value {
    json!({ "chat": level, "issues": level, "docs": level, "boards": level, "agents": level })
}

fn stored(w: &World, id: &str) -> bool {
    w.app.store.read(|r| Ok(r.get(Table::Storage, id)?.is_some())).unwrap()
}

fn readable(w: &World, who: &Identity, id: &str) -> bool {
    !w.ok(who, "filesAccess:read", json!({ "storageId": id })).is_null()
}

#[tokio::test]
async fn a_message_carries_files_only_its_channels_readers_can_read() {
    let w = World::new("chat-files");
    let (reader, _) = member_with(&w, "priya", all("comment"));
    let (outsider, _) = member_with(
        &w,
        "omar",
        json!({ "chat": "none", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "edit" }),
    );

    let file = upload(&w.app, "channelId", &w.general, "screen.png", b"png bytes").await;
    // Uploaded, the file is claimed by nothing yet, so nobody reads it, its uploader included.
    assert!(!readable(&w, &w.owner, &file));

    // Files alone make a message.
    let sent = w.ok(
        &w.owner,
        "messages:deliver",
        json!({ "channelId": w.general, "body": "", "files": [{ "storageId": file, "name": "screen.png" }] }),
    );
    let message = w.ok(&w.owner, "messages:thread", json!({ "rootId": sent["id"] }))["root"]["message"].clone();
    assert_eq!(message["files"][0]["storageId"], json!(file));
    assert_eq!(message["files"][0]["name"], "screen.png");
    assert_eq!(message["files"][0]["size"], 9);

    // An agent reading the channel learns of the file, though the message has no words.
    let agent_sees = w
        .app
        .store
        .read(|r| {
            let m = r.get(Table::Messages, sent["id"].as_str().unwrap())?.unwrap();
            let look = crate::functions::agent_api::shapes::Lookups::new(r);
            Ok(crate::functions::agent_api::shapes::message_out(&m, &look, None).unwrap())
        })
        .unwrap();
    assert_eq!(agent_sees["text"], "");
    assert_eq!(agent_sees["files"], json!([{ "name": "screen.png", "size": 9, "storageId": file }]));

    assert!(readable(&w, &w.owner, &file));
    assert!(readable(&w, &reader, &file));
    assert!(!readable(&w, &outsider, &file));

    // The link the reader gets downloads the bytes.
    let url = w.ok(&w.owner, "filesAccess:read", json!({ "storageId": file }))["url"].as_str().unwrap().to_owned();
    assert_eq!(send(&w.app, "GET", &url, None, b"").await, (200, b"png bytes".to_vec()));

    // A file goes on one message only.
    let again = w.refused(
        &w.owner,
        "messages:deliver",
        json!({ "channelId": w.general, "body": "again", "files": [{ "storageId": file, "name": "x.png" }] }),
    );
    assert!(again.contains("another attachment"), "{again}");
}

#[tokio::test]
async fn only_the_uploader_claims_an_upload_and_only_while_it_is_recent() {
    let w = World::new("chat-files-claim");
    let (priya, _) = member_with(&w, "priya", all("edit"));
    let file = upload(&w.app, "channelId", &w.general, "a.png", b"mine").await;
    let theirs = w.refused(
        &priya,
        "messages:deliver",
        json!({ "channelId": w.general, "body": "look", "files": [{ "storageId": file, "name": "a.png" }] }),
    );
    assert!(theirs.contains("No valid recent upload"), "{theirs}");

    let old = upload(&w.app, "channelId", &w.general, "b.png", b"old").await;
    w.backdate(Table::Storage, &old, 2.0 * 60.0 * 60_000.0);
    let late = w.refused(
        &w.owner,
        "messages:deliver",
        json!({ "channelId": w.general, "body": "late", "files": [{ "storageId": old, "name": "b.png" }] }),
    );
    assert!(late.contains("No valid recent upload"), "{late}");

    // Nothing at all is still refused.
    let empty = w.refused(&w.owner, "messages:deliver", json!({ "channelId": w.general, "body": " ", "files": [] }));
    assert!(empty.contains("Say something first"), "{empty}");
}

#[tokio::test]
async fn an_upload_for_a_channel_needs_a_member_who_may_post_there() {
    let w = World::new("chat-files-start");
    let old = w.ok(&w.owner, "channels:create", json!({ "workspaceId": w.ws, "name": "old" }));
    let old = old.as_str().unwrap();
    w.ok(&w.owner, "channels:setArchived", json!({ "channelId": old, "archived": true }));
    let (status, refused) = upload_for(&w.app, "channelId", old, "a.png", b"x").await;
    assert_eq!(status, 400, "{refused}");
    assert!(refused.to_string().contains("archived"), "{refused}");
    // An id of another table under a key is refused before anything is reserved.
    let (status, _) = upload_for(&w.app, "issueId", &w.general, "a.png", b"x").await;
    assert_eq!(status, 400);
}

#[tokio::test]
async fn the_author_takes_a_file_off_and_its_bytes_go_and_a_deleted_message_takes_its_files() {
    let w = World::new("chat-files-remove");
    let (priya, _) = member_with(&w, "priya", all("edit"));
    let one = upload(&w.app, "channelId", &w.general, "one.png", b"1").await;
    let two = upload(&w.app, "channelId", &w.general, "two.png", b"2").await;
    let sent = w.ok(
        &w.owner,
        "messages:deliver",
        json!({ "channelId": w.general, "body": "", "files": [
            { "storageId": one, "name": "one.png" }, { "storageId": two, "name": "two.png" }] }),
    );
    let id = sent["id"].as_str().unwrap();
    let not_hers = w.refused(&priya, "attachments:removeFromMessage", json!({ "messageId": id, "storageId": one }));
    assert!(not_hers.contains("your own messages"), "{not_hers}");

    w.ok(&w.owner, "attachments:removeFromMessage", json!({ "messageId": id, "storageId": one }));
    assert!(!stored(&w, &one));
    let root = w.ok(&w.owner, "messages:thread", json!({ "rootId": id }));
    assert_eq!(root["root"]["message"]["files"].as_array().unwrap().len(), 1);

    // The last file of a message with no words takes the message with it.
    w.ok(&w.owner, "attachments:removeFromMessage", json!({ "messageId": id, "storageId": two }));
    assert!(!stored(&w, &two));
    assert!(w.ok(&w.owner, "messages:thread", json!({ "rootId": id })).is_null());

    // Deleting a message deletes its files.
    let three = upload(&w.app, "channelId", &w.general, "three.png", b"3").await;
    let sent = w.ok(
        &w.owner,
        "messages:deliver",
        json!({ "channelId": w.general, "body": "with a file", "files": [{ "storageId": three, "name": "three.png" }] }),
    );
    w.ok(&w.owner, "messages:remove", json!({ "id": sent["id"] }));
    assert!(!stored(&w, &three));

    // A root deleted under its replies keeps its place, but not its files.
    let four = upload(&w.app, "channelId", &w.general, "four.png", b"4").await;
    let root = w.ok(
        &w.owner,
        "messages:deliver",
        json!({ "channelId": w.general, "body": "root", "files": [{ "storageId": four, "name": "four.png" }] }),
    );
    w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "reply", "parentId": root["id"] }));
    w.ok(&w.owner, "messages:remove", json!({ "id": root["id"] }));
    assert!(!stored(&w, &four));
    let kept = w.ok(&w.owner, "messages:thread", json!({ "rootId": root["id"] }));
    assert!(kept["root"]["message"].get("files").is_none(), "{kept}");
}

#[tokio::test]
async fn a_file_in_a_folders_channel_is_read_only_by_who_is_let_into_the_folder() {
    let w = World::new("chat-files-folder");
    // Sam may read and write chat anywhere he is let in, but not in HR.
    let (sam, _) = member_with(&w, "sam", all("edit"));
    let vale = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
    let vale = vale.get("id").unwrap_or(&vale).as_str().unwrap().to_owned();
    let hr = w.ok(&w.owner, "folders:create", json!({ "projectId": vale, "name": "HR" }));
    w.ok(&w.owner, "folders:setAccess", json!({ "folderId": hr, "members": [w.me] }));
    let pay = w.ok(
        &w.owner,
        "channels:create",
        json!({ "workspaceId": w.ws, "projectId": vale, "folderId": hr, "name": "pay" }),
    );
    let pay = pay.as_str().unwrap().to_owned();

    let file = upload(&w.app, "channelId", &pay, "salaries.png", b"salaries").await;
    let sent = w.ok(
        &w.owner,
        "messages:deliver",
        json!({ "channelId": pay, "body": "", "files": [{ "storageId": file, "name": "salaries.png" }] }),
    );
    assert!(readable(&w, &w.owner, &file));
    assert!(!readable(&w, &sam, &file));
    // Nor can he take it off: for him the message is not there.
    let refused =
        w.refused(&sam, "attachments:removeFromMessage", json!({ "messageId": sent["id"], "storageId": file }));
    assert!(refused.contains("gone"), "{refused}");
    assert!(stored(&w, &file));
}

#[tokio::test]
async fn deleting_a_channel_for_good_deletes_the_files_its_messages_carry() {
    let w = World::new("chat-files-channel-gone");
    let chan = w.ok(&w.owner, "channels:create", json!({ "workspaceId": w.ws, "name": "launch" }));
    let chan = chan.as_str().unwrap().to_owned();
    let root_file = upload(&w.app, "channelId", &chan, "root.png", b"root").await;
    let reply_file = upload(&w.app, "channelId", &chan, "reply.pdf", b"reply").await;
    let root = w.ok(
        &w.owner,
        "messages:deliver",
        json!({ "channelId": chan, "body": "plan", "files": [{ "storageId": root_file, "name": "root.png" }] }),
    );
    w.ok(
        &w.owner,
        "messages:deliver",
        json!({ "channelId": chan, "body": "", "parentId": root["id"],
                "files": [{ "storageId": reply_file, "name": "reply.pdf" }] }),
    );
    let claims = |w: &World| {
        w.app
            .store
            .read(|r| Ok(r.conn().query_row("select count(*) from messageMedia", [], |r| r.get::<_, i64>(0))?))
            .unwrap()
    };
    assert_eq!(claims(&w), 2);

    w.ok(
        &w.owner,
        "deleteForever:remove",
        json!({ "target": { "kind": "channel", "id": chan }, "confirm": "#launch" }),
    );
    assert!(!stored(&w, &root_file));
    assert!(!stored(&w, &reply_file));
    assert_eq!(claims(&w), 0);
}

#[tokio::test]
async fn a_workspace_export_carries_a_messages_files() {
    let w = World::new("chat-files-export");
    let file = upload(&w.app, "channelId", &w.general, "plan.pdf", b"plan").await;
    w.ok(
        &w.owner,
        "messages:deliver",
        json!({ "channelId": w.general, "body": "the plan", "files": [{ "storageId": file, "name": "plan.pdf" }] }),
    );
    for staged in [false, true] {
        let page = w.ok(
            &w.owner,
            "exports:page",
            json!({ "workspaceId": w.ws, "table": "messages", "cursor": null, "stageMessages": staged }),
        );
        assert_eq!(page["attachments"], json!([{ "storageId": file, "name": "plan.pdf" }]), "{page}");
    }
    let links = w.ok(&w.owner, "exports:fileLinks", json!({ "workspaceId": w.ws, "storageIds": [file] }));
    assert!(links[0]["url"].is_string(), "{links}");
}

#[tokio::test]
async fn an_issue_takes_files_on_its_description_and_comments_for_its_readers_only() {
    let w = World::new("issue-files");
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
    let issue = w.ok(&w.owner, "issues:create", json!({ "projectId": project, "title": "Login fails" }));
    let id = issue["id"].as_str().unwrap();
    let (priya, _) = member_with(&w, "priya", all("comment"));
    let (omar, _) = member_with(
        &w,
        "omar",
        json!({ "chat": "edit", "issues": "none", "docs": "edit", "boards": "edit", "agents": "edit" }),
    );

    let shot = upload(&w.app, "issueId", id, "shot.png", b"shot").await;
    w.ok(
        &w.owner,
        "attachments:attachToIssue",
        json!({ "issueId": id, "files": [{ "storageId": shot, "name": "shot.png" }] }),
    );
    let log = upload(&w.app, "issueId", id, "log.txt", b"log").await;
    w.ok(
        &w.owner,
        "issues:comment",
        json!({ "issueId": id, "body": "", "files": [{ "storageId": log, "name": "log.txt" }] }),
    );

    let files = w.ok(&w.owner, "attachments:issueFiles", json!({ "issueId": id }));
    let files = files.as_array().unwrap();
    assert_eq!(files.len(), 2);
    assert_eq!(files[0]["name"], "shot.png");
    assert!(files[0].get("activityId").is_none());
    let comment = files[1]["activityId"].as_str().unwrap();
    let activity = w.ok(
        &w.owner,
        "issues:activity",
        json!({ "issueId": id, "paginationOpts": { "numItems": 10, "cursor": null } }),
    );
    let entries = activity["page"].as_array().unwrap();
    assert!(entries.iter().any(|e| e["entry"]["_id"] == json!(comment) && e["entry"]["kind"] == "comment"));
    assert!(entries.iter().any(|e| e["entry"]["body"] == "attached shot.png"));

    assert!(readable(&w, &priya, &shot) && readable(&w, &priya, &log));
    assert!(!readable(&w, &omar, &shot) && !readable(&w, &omar, &log));
    assert_eq!(w.ok(&omar, "attachments:issueFiles", json!({ "issueId": id })), json!([]));
    // An attached file is not a dev mode pin's screenshot.
    let pins = w.ok(&w.owner, "devmode:issuePins", json!({ "issueId": id }));
    assert_eq!(pins["shots"], json!([]), "{pins}");

    // Only an editor attaches to the description; the person who attached a file, or an admin, removes it.
    let theirs = upload(&w.app, "issueId", id, "x.png", b"x").await;
    let refused = w.refused(
        &priya,
        "attachments:attachToIssue",
        json!({ "issueId": id, "files": [{ "storageId": theirs, "name": "x.png" }] }),
    );
    assert!(refused.contains("cannot edit"), "{refused}");
    let refused = w.refused(&priya, "attachments:removeFromIssue", json!({ "issueId": id, "storageId": shot }));
    assert!(refused.contains("Only the person who attached"), "{refused}");
    w.ok(&w.owner, "attachments:removeFromIssue", json!({ "issueId": id, "storageId": shot }));
    assert!(!stored(&w, &shot));

    // Deleting the issue for good deletes its files.
    w.ok(&w.owner, "deleteForever:remove", json!({ "target": { "kind": "issue", "id": id }, "confirm": issue["key"] }));
    assert!(!stored(&w, &log));
}

#[test]
fn the_limits_say_this_core_takes_attachments() {
    let w = World::new("attachment-limits");
    let limits = w.ok(&w.owner, "attachments:limits", json!({}));
    assert_eq!(limits["maxBytes"].as_f64(), Some(100.0 * 1024.0 * 1024.0));
    assert_eq!(limits["filesAtOnce"], 10);
}

/// A plain reply with no tag has no words at all when it is a file, so the run's task names the file.
#[tokio::test]
async fn a_reply_of_files_alone_names_them_to_the_ai_it_goes_to() {
    let w = World::new("chat-files-to-an-ai");
    let owner = w.app.store.read(|r| r.first(Table::Members, &[("role", json!("owner"))])).unwrap().unwrap();
    let key = w.put(
        Table::ApiKeys,
        json!({ "workspaceId": w.ws, "label": "Mac", "tokenHash": "hash", "hint": "hash", "perms": all("edit"),
                "createdBy": owner["_id"], "revoked": false }),
    );
    let codex = w.put(
        Table::Members,
        json!({ "workspaceId": w.ws, "kind": "agent", "name": "codex@mac", "role": "member",
                "agent": { "runtime": "local", "keyId": key, "createdBy": owner["_id"] } }),
    );
    w.put(Table::Grants, json!({ "workspaceId": w.ws, "memberId": codex, "perms": all("edit") }));
    w.put(
        Table::AgentStatus,
        json!({ "workspaceId": w.ws, "memberId": codex, "doing": "idle", "runner": true, "lastSeen": 1 }),
    );
    let root = w.put(
        Table::Messages,
        json!({ "workspaceId": w.ws, "channelId": w.general, "authorId": codex, "body": "Send me a picture",
                "kind": "note", "mentions": [] }),
    );
    let file = upload(&w.app, "channelId", &w.general, "screen.png", b"png bytes").await;
    let sent = w.ok(
        &w.owner,
        "messages:deliver",
        json!({ "channelId": w.general, "parentId": root, "body": "", "answerBy": codex,
                "files": [{ "storageId": file, "name": "screen.png" }] }),
    );
    assert_eq!(sent["started"], json!([codex]));
    let run = w.app.store.read(|r| r.first(Table::Runs, &[("agentId", json!(codex))])).unwrap().unwrap();
    let prompt = run["prompt"].as_str().unwrap();
    assert!(prompt.contains("\n\n(No words, only files: screen.png)\n\n"), "{prompt}");
}
