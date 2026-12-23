//! Comments on a board's cards (KOB-107). TS: hub/convex/boardComments.ts.
//!
//! A thread starts with a comment that names its card by the card's id inside board.json, so it stays on
//! the card wherever the card goes. Replies name the comment that starts their thread. The agent API's
//! board_comments, board_comment and board_comment_delete call the helpers here (agentApi.ts:2763-2815).

use std::collections::HashMap;

use krnl_core::access::Visible;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::agent_api::shapes::plain;
use super::args::{args, id_arg};
use super::board_ops::{find_card, replay_board, Node};
use super::js::{js_len, js_number, js_slice, js_trim, truthy};
use super::notify::{acting_runs, notify, Notice};
use super::people::mention_ids;
use super::prosemirror::take_rows;
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{access, directory_of, is_admin, require_member, seen_member, viewer_for, Feature, Level, Place};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("boardComments:list", Run::Query(list)),
    ("boardComments:add", Run::Mutation(add)),
    ("boardComments:reply", Run::Mutation(reply)),
    ("boardComments:resolve", Run::Mutation(resolve)),
    ("boardComments:remove", Run::Mutation(remove)),
];

/// How many comments a board shows. Past this the oldest are left out, and the list says so.
pub(crate) const MAX_BOARD_COMMENTS: usize = 2000;
const MAX_BODY: usize = 10_000;
/// How many changes past the snapshot are read to name a card in an inbox item.
const MAX_OPS_TO_NAME: usize = 2000;
/// How many of a thread's comments are read to find who wrote in it.
const MAX_THREAD_READ: usize = 500;

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

fn number(d: &Doc, field: &str) -> f64 {
    d.get(field).and_then(Value::as_f64).unwrap_or(0.0)
}

fn bad(message: &str) -> AppError {
    AppError::app("bad_request", message)
}

/// `CARD_ID`: /^[A-Za-z0-9_-]{1,64}$/.
fn card_id_ok(card_id: &str) -> bool {
    (1..=64).contains(&card_id.len()) && card_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

// TS: hub/convex/boardComments.ts:27 (commentableBoard)
/// A board `me` may reach at `need`. One they cannot see is answered as one that is not there.
pub(crate) fn commentable_board(ctx: &Ctx, r: &Read, me: &Doc, board: Option<Doc>, need: Level) -> AppResult<Doc> {
    let ac = access(ctx, r, me);
    let no_board = || AppError::app("not_found", "No such canvas");
    let board = board
        .filter(|b| !truthy(b.get("archived")) && str_of(b, "workspaceId") == str_of(me, "workspaceId"))
        .ok_or_else(no_board)?;
    if !ac.can(&Place::of(&board), Feature::Boards, Level::View)? {
        return Err(no_board());
    }
    if need != Level::View && !ac.can(&Place::of(&board), Feature::Boards, need)? {
        let message =
            if need == Level::Comment { "You cannot comment on this canvas" } else { "You cannot change this canvas" };
        return Err(AppError::app("forbidden", message));
    }
    Ok(board)
}

/// A stored row's field, null where it has none: an imported row is not checked against the schema and may
/// lack one, and indexing a `Doc` by a missing key panics.
fn field(d: &Doc, key: &str) -> Value {
    d.get(key).cloned().unwrap_or(Value::Null)
}

// TS: hub/convex/boardComments.ts:36 (bodyOf)
fn body_of(body: &str) -> AppResult<&str> {
    let text = js_trim(body);
    if text.is_empty() || js_len(text) > MAX_BODY {
        return Err(bad("Write a comment of 10,000 characters or less"));
    }
    Ok(text)
}

// TS: hub/convex/boardComments.ts:51 (boardThreads)
/// A board's threads, oldest first, each with its replies in order, as the app and the agent API read them:
/// `{ threads, truncated, canComment }`.
pub(crate) fn board_threads(ctx: &Ctx, r: &Read, me: &Doc, board: &Doc) -> AppResult<Value> {
    let ac = access(ctx, r, me);
    let place = Place::of(board);
    let can_edit = ac.can(&place, Feature::Boards, Level::Edit)?;
    let range = Index::get(Table::BoardComments, "by_boardId")?.eq("boardId", id(board));
    let mut rows = take_rows(r.walk(&range, Order::Desc, None)?, MAX_BOARD_COMMENTS + 1);
    let truncated = rows.len() > MAX_BOARD_COMMENTS;
    rows.truncate(MAX_BOARD_COMMENTS);
    rows.reverse();
    let mut names: HashMap<String, String> = HashMap::new();
    let mut name_of = |member_id: &str| -> AppResult<String> {
        if let Some(n) = names.get(member_id) {
            return Ok(n.clone());
        }
        let member = r.get(Table::Members, member_id)?;
        let name = member.as_ref().and_then(|m| m.get("name")).and_then(Value::as_str).unwrap_or("Former member");
        names.insert(member_id.to_owned(), name.to_owned());
        Ok(name.to_owned())
    };
    let mut threads: Vec<Value> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    for c in &rows {
        let comment = json!({
            "_id": field(c, "_id"),
            "body": field(c, "body"),
            "author": name_of(str_of(c, "by"))?,
            "at": field(c, "_creationTime"),
            "canRemove": str_of(c, "by") == id(me) || can_edit || is_admin(me),
        });
        if !truthy(c.get("threadId")) {
            let resolved_by = match c.get("resolvedBy") {
                by if truthy(by) => json!(name_of(str_of(c, "resolvedBy"))?),
                _ => Value::Null,
            };
            let thread = json!({
                "_id": field(c, "_id"),
                "cardId": field(c, "cardId"),
                "resolved": c.get("resolvedAt").is_some(),
                "resolvedBy": resolved_by,
                "comments": [comment],
            });
            match at.get(id(c)) {
                Some(&i) => threads[i] = thread,
                None => {
                    at.insert(id(c).to_owned(), threads.len());
                    threads.push(thread);
                }
            }
        } else if let Some(&i) = at.get(str_of(c, "threadId")) {
            threads[i]["comments"].as_array_mut().unwrap().push(comment);
        }
    }
    let can_comment = ac.can(&place, Feature::Boards, Level::Comment)?;
    Ok(json!({ "threads": threads, "truncated": truncated, "canComment": can_comment }))
}

// TS: hub/convex/boardComments.ts:89 (cardNameOf)
/// What a card is called in an inbox item: the first words on it, as the canvas names it (cardName).
// TS: hub/convex/boardComments.ts:89
fn card_name_of(w: &Write, board: &Doc, card_id: &str) -> AppResult<String> {
    let snapshot_at = number(board, "snapshotAt");
    let range = Index::get(Table::BoardOps, "by_boardId")?.eq("boardId", id(board)).gt("_creationTime", snapshot_at);
    let later = take_rows(w.walk(&range, Order::Asc, None)?, MAX_OPS_TO_NAME);
    let ops: Vec<String> = later.iter().map(|o| str_of(o, "op").to_owned()).collect();
    // A board too long to replay still gets its notice, without the card's words.
    Ok(card_words(str_of(board, "board"), &ops, card_id).unwrap_or_else(|| "Untitled card".to_owned()))
}

/// The words cardNameOf finds on a card, or None where it finds none or its `try` catches a throw.
fn card_words(snapshot: &str, ops: &[String], card_id: &str) -> Option<String> {
    let board = replay_board(snapshot, ops).ok()?;
    let found = find_card(&board, &Node::Scalar(json!(card_id))).ok()??;
    // Read from the replayed card itself: a round trip through serde_json's Value stops at 128 levels, and a
    // deep value anywhere on the card would lose its name.
    // No components (undefined or null) means no words; a string iterates as characters, none with words;
    // anything else is not iterable and throws.
    let Node::Array(parts) = board.at(&found.path).get("components") else {
        return None;
    };
    for part in parts {
        // `part.text` on null throws.
        if matches!(part, Node::Undefined | Node::Scalar(Value::Null)) {
            return None;
        }
        let words =
            [part.get("text"), part.get("title")].into_iter().find_map(|x| x.str().filter(|s| !js_trim(s).is_empty()));
        if let Some(words) = words {
            return Some(js_slice(js_trim(words).split('\n').next().unwrap_or(""), 60).to_owned());
        }
    }
    None
}

// TS: hub/convex/boardComments.ts:108 (tellPeople)
/// Tell people about a comment (KOB-156): whoever it @mentions, and on a reply everyone else who wrote in
/// the thread. Only people who can see the board hear of it, and `notify` leaves out the writer.
fn tell_people(ctx: &Ctx, w: &Write, me: &Doc, board: &Doc, comment: &Doc) -> AppResult<()> {
    let workspace_id = str_of(board, "workspaceId");
    let body = str_of(comment, "body");
    let mut names: HashMap<String, String> = HashMap::new();
    let mut mentioned: Vec<Doc> = Vec::new();
    let directory = directory_of(ctx, w, me)?;
    for raw in mention_ids(body) {
        let m = if is_id_of(&raw, Table::Members) { w.get(Table::Members, &raw)? } else { None };
        let Some(m) = m.filter(|m| str_of(m, "workspaceId") == workspace_id) else { continue };
        // Someone hidden from a guest stays an id in the text, named to no one and told nothing (chat.rs, mentions_in).
        let shown = match &directory {
            Some(directory) => directory.sees(ctx, w, &m)?,
            None => true,
        };
        if shown {
            names.insert(id(&m).to_owned(), str_of(&m, "name").to_owned());
            mentioned.push(m);
        }
    }
    // A Set in TS: each writer once, in the order first seen.
    let mut writers: Vec<String> = Vec::new();
    let mut wrote = |by: &str| {
        if !writers.iter().any(|x| x == by) {
            writers.push(by.to_owned());
        }
    };
    if truthy(comment.get("threadId")) {
        let thread_id = str_of(comment, "threadId");
        if let Some(start) = w.get(Table::BoardComments, thread_id)? {
            wrote(str_of(&start, "by"));
        }
        let range = Index::get(Table::BoardComments, "by_threadId")?.eq("threadId", thread_id);
        for r in take_rows(w.walk(&range, Order::Asc, None)?, MAX_THREAD_READ) {
            wrote(str_of(&r, "by"));
        }
    }
    let mut heard: Vec<(Doc, &'static str)> = mentioned.iter().map(|m| (m.clone(), "mention")).collect();
    for writer in &writers {
        if mentioned.iter().any(|m| id(m) == writer) {
            continue;
        }
        if let Some(to) = w.get(Table::Members, writer)? {
            heard.push((to, "comment"));
        }
    }
    let viewer = viewer_for(me);
    let place = Place::of(board);
    let mut title: Option<String> = None;
    for (to, kind) in heard {
        if id(&to) == id(me) || !access(ctx, w, &to).can(&place, Feature::Boards, Level::View)? {
            continue;
        }
        if title.is_none() {
            let card = card_name_of(w, board, str_of(comment, "cardId"))?;
            title = Some(format!("{}: {card}", str_of(board, "name")));
        }
        let notice = Notice {
            workspace_id: workspace_id.to_owned(),
            kind,
            actor_id: Some(id(me).to_owned()),
            actor_runs: acting_runs(ctx, w, me)?,
            title: title.clone().unwrap_or_default(),
            preview: Some(plain(body, &names)),
            board_id: Some(id(board).to_owned()),
            card_id: Some(str_of(comment, "cardId").to_owned()),
            board_comment_id: Some(id(comment).to_owned()),
            ..Notice::default()
        };
        notify(w, &viewer, id(&to), notice)?;
    }
    Ok(())
}

// TS: hub/convex/boardComments.ts:152 (dropNotices)
/// A removed comment takes its inbox items with it: their previews quote it.
fn drop_notices(w: &Write, comment_id: &str) -> AppResult<()> {
    loop {
        let range = Index::get(Table::Notifications, "by_boardCommentId")?.eq("boardCommentId", comment_id);
        let items = take_rows(w.walk(&range, Order::Asc, None)?, 200);
        if items.is_empty() {
            return Ok(());
        }
        for n in items {
            w.delete(Table::Notifications, id(&n))?;
        }
    }
}

fn written(w: &Write, comment_id: &str) -> AppResult<Doc> {
    w.get(Table::BoardComments, comment_id)?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("boardComments {comment_id} is gone after its insert")))
}

// TS: hub/convex/boardComments.ts:164 (commentOnCard)
/// Start a thread on a card.
pub(crate) fn comment_on_card(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    board: &Doc,
    card_id: &str,
    body: &str,
) -> AppResult<String> {
    if !card_id_ok(card_id) {
        return Err(bad("cardId must be the id of a card on the canvas"));
    }
    commentable_board(ctx, w, me, Some(board.clone()), Level::Comment)?;
    let row = json!({
        "workspaceId": board["workspaceId"],
        "boardId": board["_id"],
        "cardId": card_id,
        "body": body_of(body)?,
        "by": me["_id"],
    });
    let comment_id = w.insert(Table::BoardComments, fields(row))?;
    tell_people(ctx, w, me, board, &written(w, &comment_id)?)?;
    Ok(comment_id)
}

// TS: hub/convex/boardComments.ts:185 (threadFor)
/// The comment that starts a thread, and its board, for `me` at `need`.
pub(crate) fn thread_for(ctx: &Ctx, r: &Read, me: &Doc, thread_id: &str, need: Level) -> AppResult<(Doc, Doc)> {
    let start = r
        .get(Table::BoardComments, thread_id)?
        .filter(|s| str_of(s, "workspaceId") == str_of(me, "workspaceId") && !truthy(s.get("threadId")))
        .ok_or_else(|| AppError::app("not_found", "No such comment thread"))?;
    let board = commentable_board(ctx, r, me, r.get(Table::Boards, str_of(&start, "boardId"))?, need)?;
    Ok((start, board))
}

// TS: hub/convex/boardComments.ts:193 (replyInThread)
/// Reply in a thread. A reply to a resolved thread opens it again: there is more to say.
pub(crate) fn reply_in_thread(ctx: &Ctx, w: &Write, me: &Doc, thread_id: &str, body: &str) -> AppResult<String> {
    let (start, board) = thread_for(ctx, w, me, thread_id, Level::Comment)?;
    let row = json!({
        "workspaceId": field(&start, "workspaceId"),
        "boardId": field(&start, "boardId"),
        "cardId": field(&start, "cardId"),
        "threadId": field(&start, "_id"),
        "body": body_of(body)?,
        "by": me["_id"],
    });
    let comment_id = w.insert(Table::BoardComments, fields(row))?;
    if start.get("resolvedAt").is_some() {
        w.patch(Table::BoardComments, id(&start), fields(json!({ "resolvedAt": null, "resolvedBy": null })))?;
    }
    tell_people(ctx, w, me, &board, &written(w, &comment_id)?)?;
    Ok(comment_id)
}

// TS: hub/convex/boardComments.ts:209 (resolveThread)
pub(crate) fn resolve_thread(ctx: &Ctx, w: &Write, me: &Doc, thread_id: &str, resolved: bool) -> AppResult<()> {
    let (start, _) = thread_for(ctx, w, me, thread_id, Level::Comment)?;
    if resolved == start.get("resolvedAt").is_some() {
        return Ok(());
    }
    let patch = if resolved {
        json!({ "resolvedAt": js_number(now_ms()), "resolvedBy": me["_id"] })
    } else {
        json!({ "resolvedAt": null, "resolvedBy": null })
    };
    w.patch(Table::BoardComments, id(&start), fields(patch))?;
    Ok(())
}

// TS: hub/convex/boardComments.ts:226 (removeBoardComment)
/// Remove a comment: its writer's, or anyone's for an editor of the board or an admin. The first comment of
/// a thread takes its replies with it.
pub(crate) fn remove_board_comment(ctx: &Ctx, w: &Write, me: &Doc, comment_id: &str) -> AppResult<()> {
    let c = w
        .get(Table::BoardComments, comment_id)?
        .filter(|c| str_of(c, "workspaceId") == str_of(me, "workspaceId"))
        .ok_or_else(|| AppError::app("not_found", "No such comment"))?;
    let board = commentable_board(ctx, w, me, w.get(Table::Boards, str_of(&c, "boardId"))?, Level::Comment)?;
    if str_of(&c, "by") != id(me)
        && !is_admin(me)
        && !access(ctx, w, me).can(&Place::of(&board), Feature::Boards, Level::Edit)?
    {
        return Err(AppError::app("forbidden", "You can only remove your own comment"));
    }
    if !truthy(c.get("threadId")) {
        loop {
            let range = Index::get(Table::BoardComments, "by_threadId")?.eq("threadId", id(&c));
            let replies = take_rows(w.walk(&range, Order::Asc, None)?, 200);
            if replies.is_empty() {
                break;
            }
            for r in replies {
                drop_notices(w, id(&r))?;
                w.delete(Table::BoardComments, id(&r))?;
            }
        }
    }
    drop_notices(w, id(&c))?;
    w.delete(Table::BoardComments, id(&c))?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    board_id: String,
}

// TS: hub/convex/boardComments.ts:265 (list)
fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ListArgs { board_id } = args(a)?;
    id_arg(&board_id, Table::Boards, "boardId")?;
    let Some(board) = r.get(Table::Boards, &board_id)? else { return Ok(Visible::empty()) };
    let Some((_, me)) = seen_member(ctx, r, str_of(&board, "workspaceId"))? else { return Ok(Visible::empty()) };
    if truthy(board.get("archived"))
        || !access(ctx, r, me.get()).can(&Place::of(&board), Feature::Boards, Level::View)?
    {
        return Ok(Visible::empty());
    }
    let threads = board_threads(ctx, r, me.get(), &board)?;
    Ok(me.map(|_| threads))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AddArgs {
    board_id: String,
    card_id: String,
    body: String,
}

// TS: hub/convex/boardComments.ts:277 (add)
fn add(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let AddArgs { board_id, card_id, body } = args(a)?;
    id_arg(&board_id, Table::Boards, "boardId")?;
    let board = w.get(Table::Boards, &board_id)?.ok_or_else(|| AppError::app("not_found", "No such canvas"))?;
    let me = require_member(ctx, w, str_of(&board, "workspaceId"))?;
    Ok(json!(comment_on_card(ctx, w, &me, &board, &card_id, &body)?))
}

// TS: hub/convex/boardComments.ts:288 (callerFor)
/// The member a thread's or comment's caller is, in the workspace the comment is in.
fn caller_for(ctx: &Ctx, r: &Read, comment_id: &str) -> AppResult<Doc> {
    let c = r.get(Table::BoardComments, comment_id)?.ok_or_else(|| AppError::app("not_found", "No such comment"))?;
    require_member(ctx, r, str_of(&c, "workspaceId"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReplyArgs {
    thread_id: String,
    body: String,
}

// TS: hub/convex/boardComments.ts:294 (reply)
fn reply(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ReplyArgs { thread_id, body } = args(a)?;
    id_arg(&thread_id, Table::BoardComments, "threadId")?;
    let me = caller_for(ctx, w, &thread_id)?;
    Ok(json!(reply_in_thread(ctx, w, &me, &thread_id, &body)?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResolveArgs {
    thread_id: String,
    resolved: bool,
}

// TS: hub/convex/boardComments.ts:300 (resolve)
fn resolve(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ResolveArgs { thread_id, resolved } = args(a)?;
    id_arg(&thread_id, Table::BoardComments, "threadId")?;
    let me = caller_for(ctx, w, &thread_id)?;
    resolve_thread(ctx, w, &me, &thread_id, resolved)?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveArgs {
    comment_id: String,
}

// TS: hub/convex/boardComments.ts:309 (remove)
fn remove(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RemoveArgs { comment_id } = args(a)?;
    id_arg(&comment_id, Table::BoardComments, "commentId")?;
    let me = caller_for(ctx, w, &comment_id)?;
    remove_board_comment(ctx, w, &me, &comment_id)?;
    Ok(Value::Null)
}

#[cfg(test)]
mod tests;
