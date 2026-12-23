//! The inbox: what needs me, newest first, each item with the source it came from. A port of
//! hub/convex/inbox.ts, with the rules it shares with the page from hub/shared/inbox.ts.
//!
//! Each question has its own row. Other items share a row by source key, as in the Inbox.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeSet, HashMap, HashSet};

use krnl_core::access::{Viewer, Visible, Walk};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::agent_api::Newest;
use super::args::{args, id_arg, optional};
use super::js::{js_number, truthy};
use super::{fields, now_ms, str_of, Functions, Job, Jobs, Run};
use crate::access::{access, in_workspace, require_member, seen_member, take, viewer_for, Access};
use crate::rpc::{Ctx, Reply};
use crate::App;

pub const FUNCTIONS: Functions = &[
    ("inbox:list", Run::Query(list)),
    ("inbox:snoozed", Run::Query(snoozed)),
    ("inbox:badgeCounts", Run::Query(badge_counts)),
    ("inbox:unreadCount", Run::Query(unread_count)),
    ("inbox:waitingCount", Run::Query(waiting_count)),
    ("inbox:markRead", Run::Mutation(mark_read)),
    ("inbox:setDone", Run::Mutation(set_done)),
    ("inbox:markManyDone", Run::Mutation(mark_many_done)),
    ("inbox:reopenMany", Run::Mutation(reopen_many)),
    ("inbox:markManyRead", Run::Mutation(mark_many_read)),
    ("inbox:restoreDone", Run::Mutation(restore_done)),
    ("inbox:snooze", Run::Mutation(snooze)),
    ("inbox:unsnooze", Run::Mutation(unsnooze)),
];

/// The most open items one listing returns (shared/inbox.ts `OPEN_LIMIT`).
pub const OPEN_LIMIT: usize = 300;
/// How many ids one bulk call takes (shared/inbox.ts `BULK_LIMIT`).
pub const BULK_LIMIT: usize = 200;
/// A question nobody has touched for this long moves to Older (shared/inbox.ts `STALE_AFTER_MS`).
pub const STALE_AFTER_MS: f64 = 7.0 * 24.0 * 60.0 * 60_000.0;
/// The furthest ahead an item can be snoozed (shared/inbox.ts `SNOOZE_LIMIT_MS`).
pub const SNOOZE_LIMIT_MS: f64 = 366.0 * 24.0 * 60.0 * 60_000.0;
/// How many rows a listing reads while it looks for ones it can show.
const BUDGET: usize = 2000;
/// How long after moving items to Done they can still be moved back in one go.
const UNDO_MS: f64 = 10.0 * 60_000.0;
const RESPONSE: &str = "New response to ";

const INDEX: &str = "by_recipientId_and_doneAt";
/// What an unread mention is told by, and what says whether its reader may still see it.
const MENTION_COLUMNS: [&str; 13] = [
    "workspaceId",
    "recipientId",
    "doneAt",
    "kind",
    "readAt",
    "snoozedUntil",
    "issueId",
    "issueIds",
    "channelId",
    "messageId",
    "docId",
    "runId",
    "boardId",
];

fn number(d: &Doc, field: &str) -> Option<f64> {
    d.get(field).and_then(Value::as_f64)
}

fn text<'d>(d: &'d Doc, field: &str) -> Option<&'d str> {
    d.get(field).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// The name of the form a notice is a response to, or None. Responses from before the
/// form_response kind are kind 'comment' on a page with nothing else to point at.
/// TS: shared/inbox.ts:27
pub fn form_of(n: &Doc) -> Option<String> {
    let title = str_of(n, "title");
    let kind = str_of(n, "kind");
    if kind == "form_response" {
        return Some(title.strip_prefix(RESPONSE).unwrap_or(title).to_owned());
    }
    let old = kind == "comment"
        && truthy(n.get("docId"))
        && !truthy(n.get("issueId"))
        && !truthy(n.get("messageId"))
        && !truthy(n.get("channelId"))
        && !truthy(n.get("runId"))
        && title.starts_with(RESPONSE);
    old.then(|| title[RESPONSE.len()..].to_owned())
}

/// Whether a snooze is still running at `now`. TS: shared/inbox.ts:39
pub fn is_snoozed(n: &Doc, now: f64) -> bool {
    number(n, "snoozedUntil").is_some_and(|u| u > now)
}

/// When an item last had life in it: it arrived, or it came back from a snooze. A snooze that has
/// run out but has not been woken yet counts. TS: shared/inbox.ts:43
fn last_active(n: &Doc, now: f64) -> f64 {
    let back = number(n, "snoozedUntil").filter(|u| *u <= now).unwrap_or(0.0);
    number(n, "_creationTime").unwrap_or(0.0).max(number(n, "returnedAt").unwrap_or(0.0)).max(back)
}

/// Whether a question has waited too long with nothing happening. TS: shared/inbox.ts:50
pub fn is_older(n: &Doc, now: f64) -> bool {
    str_of(n, "kind") == "question" && now - last_active(n, now) > STALE_AFTER_MS
}

/// Documents many items share (people, channels, issues), read once per call. Of an issue, a channel or a message only
/// its place: the Inbox names a great many, and asked again after every change to any. TS: inbox.ts:56
#[derive(Default)]
struct Lookups {
    memo: RefCell<HashMap<String, Option<Doc>>>,
}

impl Lookups {
    fn get(&self, r: &Read, table: Table, id: &str) -> AppResult<Option<Doc>> {
        if let Some(d) = self.memo.borrow().get(id) {
            return Ok(d.clone());
        }
        let d = match table {
            Table::Issues | Table::Channels | Table::Messages => r.place(table, id)?,
            _ => r.get(table, id)?,
        };
        self.memo.borrow_mut().insert(id.to_owned(), d.clone());
        Ok(d)
    }

    fn of(&self, r: &Read, table: Table, n: &Doc, field: &str) -> AppResult<Option<Doc>> {
        match text(n, field) {
            Some(id) => self.get(r, table, id),
            None => Ok(None),
        }
    }
}

/// What an item is and where it came from, for the list and the badge both: a form first, then an
/// issue, a board, an agent, a thread, a channel, a doc. A question never shares a row with other
/// kinds. TS: inbox.ts:81
fn describe(r: &Read, look: &Lookups, n: &Doc) -> AppResult<Doc> {
    let actor = look.of(r, Table::Members, n, "actorId")?;
    let issue = look.of(r, Table::Issues, n, "issueId")?;
    let channel = look.of(r, Table::Channels, n, "channelId")?;
    let message = look.of(r, Table::Messages, n, "messageId")?;
    let doc = look.of(r, Table::Docs, n, "docId")?;
    let board = look.of(r, Table::Boards, n, "boardId")?;
    let via = match (&channel, &message) {
        (None, Some(m)) => look.of(r, Table::Channels, m, "channelId")?,
        _ => channel.clone(),
    };

    let id = str_of(n, "_id");
    let title = str_of(n, "title");
    let (mut key, kind, name) = if let Some(form) = form_of(n) {
        (format!("form:{form}"), "form", form)
    } else if let Some(issue_id) = text(n, "issueId") {
        let name = issue.as_ref().map(|i| str_of(i, "title")).unwrap_or(title);
        (format!("issue:{issue_id}"), "issue", name.to_owned())
    } else if let Some(board_id) = text(n, "boardId") {
        // `${n.cardId}` in TS: an item with no card says so.
        let card = n.get("cardId").and_then(Value::as_str).unwrap_or("undefined");
        (format!("board:{board_id}:{card}"), "board", title.to_owned())
    } else if let Some(a) = actor.as_ref().filter(|a| str_of(a, "kind") == "agent") {
        (format!("agent:{}", str_of(a, "_id")), "agent", str_of(a, "name").to_owned())
    } else if let Some(parent) = message.as_ref().and_then(|m| text(m, "parentId")) {
        let place = via.as_ref().map(|c| str_of(c, "name")).unwrap_or("chat");
        (format!("thread:{parent}"), "thread", format!("Thread in #{place}"))
    } else if let Some(c) = &via {
        (format!("channel:{}", str_of(c, "_id")), "channel", format!("#{}", str_of(c, "name")))
    } else if let Some(doc_id) = text(n, "docId") {
        let name = doc.as_ref().map(|d| str_of(d, "title")).unwrap_or(title);
        (format!("doc:{doc_id}"), "doc", name.to_owned())
    } else {
        (format!("item:{id}"), "item", title.to_owned())
    };
    if str_of(n, "kind") == "question" {
        key.push_str(":question");
    }

    let project_id = if let Some(i) = &issue {
        i.get("projectId").cloned()
    } else if let Some(c) = &channel {
        c.get("projectId").cloned()
    } else if let Some(d) = &doc {
        d.get("projectId").cloned()
    } else if let Some(b) = &board {
        b.get("projectId").cloned()
    } else if let Some(first) = n.get("issueIds").and_then(Value::as_array).and_then(|a| a.first()) {
        // A notice for several issues (KOB-52) opens where the first is.
        match first.as_str() {
            Some(i) => look.get(r, Table::Issues, i)?.and_then(|i| i.get("projectId").cloned()),
            None => None,
        }
    } else {
        None
    };

    let mut item = fields(json!({ "n": n, "source": { "key": key, "kind": kind, "name": name } }));
    if let Some(a) = &actor {
        item.insert("actor".into(), json!({ "name": a.get("name"), "kind": a.get("kind") }));
    }
    if let Some(p) = project_id {
        item.insert("projectId".into(), p);
    }
    if let Some(m) = &message {
        let thread = m.get("parentId").or_else(|| m.get("_id"));
        item.insert("threadId".into(), thread.cloned().unwrap_or(Value::Null));
    }
    Ok(item)
}

/// lib/scan.ts takeVisible with a budget: up to `limit` rows `keep` accepts, reading at most
/// `budget`. Refused rows never use up the page. `keep` asks the access model, which can fail:
/// then the call fails with it, and no row is shown on a check that did not finish.
fn take_visible(
    walk: Walk<impl Iterator<Item = Doc>>,
    viewer: &Viewer,
    limit: usize,
    budget: usize,
    keep: impl Fn(&Doc) -> AppResult<bool>,
) -> AppResult<Vec<Visible<Doc>>> {
    let read = Cell::new(0usize);
    let failed: RefCell<Option<AppError>> = RefCell::new(None);
    // The walk ends once `budget` rows are read, or at the first check that fails, as a thrown error
    // ends `takeVisible`. A full page still checks the rows after it until one passes, as today's does.
    let walk = walk.take_while(|_| {
        let n = read.get();
        read.set(n + 1);
        failed.borrow().is_none() && n < budget
    });
    let (rows, _) = walk.visible_page(
        viewer,
        &|v: &Viewer, d: &Doc| {
            in_workspace(v, d)
                && keep(d).unwrap_or_else(|e| {
                    *failed.borrow_mut() = Some(e);
                    false
                })
        },
        limit,
    );
    match failed.into_inner() {
        Some(e) => Err(e),
        None => Ok(rows),
    }
}

/// Items of `walk`, newest first, that the caller can still see and `also` accepts. Items about
/// what is now in a folder they cannot reach are skipped as the walk goes. TS: inbox.ts:120
fn visible(
    ac: &Access,
    viewer: &Viewer,
    walk: Walk<impl Iterator<Item = Doc>>,
    limit: usize,
    also: impl Fn(&Doc) -> bool,
) -> AppResult<Vec<Visible<Doc>>> {
    take_visible(walk, viewer, limit, BUDGET, |n| Ok(also(n) && ac.sees_notice(n)?))
}

fn index() -> AppResult<&'static Index> {
    Ok(Index::get(Table::Notifications, INDEX)?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkspaceArgs {
    workspace_id: String,
}

pub(crate) fn workspace_args(a: Value) -> AppResult<String> {
    let WorkspaceArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    Ok(workspace_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    done: Option<bool>,
}

fn none_listed() -> Reply {
    Ok(Visible::empty().map(|_: Value| json!([])))
}

/// Keep the list and both badge counts on the same page. Read items and older questions still take a place.
pub(crate) fn open_page(r: &Read, ac: &Access, viewer: &Viewer, mine: Value, now: f64) -> AppResult<Vec<Visible<Doc>>> {
    let range = index()?.eq("recipientId", mine).eq("doneAt", Value::Null);
    visible(ac, viewer, r.walk(&range, Order::Desc, None)?, OPEN_LIMIT, |n| !is_snoozed(n, now))
}

/// Whether an unread mention is near the top of this member's Inbox.
pub(crate) fn has_unread_mention(r: &Read, ac: &Access, mine: Value, now: f64) -> AppResult<bool> {
    let range = index()?.eq("recipientId", mine).eq("doneAt", Value::Null);
    let unread = |d: &Doc| {
        Ok(str_of(d, "kind") == "mention" && !truthy(d.get("readAt")) && !is_snoozed(d, now) && ac.sees_notice(d)?)
    };
    let mut open = Newest::new(r, range, &MENTION_COLUMNS, 4, Box::new(unread)).within(32);
    Ok(open.next(1)?.is_some())
}

/// What needs me: open items first, newest first, each with its source. Done items on request.
/// A snoozed item is not here until its time has passed. TS: inbox.ts:128
pub fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ListArgs { workspace_id, done } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else { return none_listed() };
    let now = now_ms();
    let look = Lookups::default();
    let ac = access(ctx, r, me.get());
    let mine = me.get()["_id"].clone();
    let done = done.unwrap_or(false);
    let rows = if done {
        let range = index()?.eq("recipientId", mine).gt("doneAt", 0);
        visible(&ac, &viewer, r.walk(&range, Order::Desc, None)?, 100, |_| true)?
    } else {
        open_page(r, &ac, &viewer, mine, now)?
    };
    let mut out = Vec::with_capacity(rows.len());
    for n in rows {
        let mut item = describe(r, &look, n.get())?;
        item.insert("older".into(), json!(!done && is_older(n.get(), now)));
        out.push(n.map(|_| Value::Object(item)));
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

/// What I have put off, soonest first. TS: inbox.ts:155
pub fn snoozed(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else { return none_listed() };
    let now = now_ms();
    let ac = access(ctx, r, me.get());
    let range = index()?.eq("recipientId", me.get()["_id"].clone()).eq("doneAt", Value::Null);
    let mut rows = visible(&ac, &viewer, r.walk(&range, Order::Desc, None)?, OPEN_LIMIT, |n| is_snoozed(n, now))?;
    rows.sort_by(|a, b| {
        let at = |n: &Visible<Doc>| number(n.get(), "snoozedUntil").unwrap_or(0.0);
        at(a).total_cmp(&at(b))
    });
    let look = Lookups::default();
    let mut out = Vec::with_capacity(rows.len());
    for n in rows {
        let mut item = describe(r, &look, n.get())?;
        item.insert("older".into(), json!(false));
        out.push(n.map(|_| Value::Object(item)));
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

#[derive(Default)]
struct Counts {
    unread_other: usize,
    waiting: usize,
    unread_questions: usize,
}

/// Use the same page as the open list. Count each question once, even after it has been read.
fn counts(ctx: &Ctx, r: &Read, a: Value) -> AppResult<Visible<Counts>> {
    let workspace_id = workspace_args(a)?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else {
        return Ok(Visible::empty());
    };
    let now = now_ms();
    let look = Lookups::default();
    let ac = access(ctx, r, me.get());
    let rows = open_page(r, &ac, &viewer, me.get()["_id"].clone(), now)?;
    let mut sources = BTreeSet::new();
    let mut counts =
        Counts { waiting: super::run_requests::waiting(ctx, r, me.get(), "ownerId")?.len(), ..Counts::default() };
    counts.waiting += super::approvals::waiting(r, me.get())?.len();
    for row in &rows {
        let n = row.get();
        if is_older(n, now) {
            continue;
        }
        let unread = !truthy(n.get("readAt"));
        if str_of(n, "kind") == "question" {
            counts.waiting += 1;
            counts.unread_questions += usize::from(unread);
        } else if unread {
            let item = describe(r, &look, n)?;
            sources.insert(item["source"]["key"].as_str().unwrap_or_default().to_owned());
        }
    }
    counts.unread_other = sources.len();
    Ok(Visible::from_rows(rows).map(|_| counts))
}

/// The sidebar needs disjoint counts from one read so an unread question never counts twice.
fn badge_counts(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    Ok(counts(ctx, r, a)?.map(|c| json!({"unreadOther": c.unread_other, "waiting": c.waiting})))
}

/// Both numbers for one person, for a workspace that goes to sleep (hosted/provisioning/sleep.rs).
pub(crate) fn waiting_for(ctx: &Ctx, r: &Read, workspace: &str) -> AppResult<(i64, i64)> {
    let count = counts(ctx, r, json!({ "workspaceId": workspace }))?.into_inner();
    Ok((count.unread_other as i64, count.waiting as i64))
}

/// Whether something in this member's Inbox is about what `arg` of a call names: `rootId` and `parentId` are a
/// chat thread, `threadId` one on a board. This is not whether they may see it, which the call itself asks.
pub(crate) fn is_about(ctx: &Ctx, r: &Read, me: &Doc, arg: &str, id: &str) -> AppResult<bool> {
    let field = match arg {
        "rootId" | "parentId" => "messageId",
        "threadId" => "boardId",
        "channelId" | "issueId" | "boardId" => arg,
        _ => return Ok(false),
    };
    let thread = (arg == "threadId").then(|| r.get(Table::BoardComments, id)).transpose()?.flatten();
    let id = thread.as_ref().map_or(id, |comment| str_of(comment, "boardId"));
    if arg == "issueId" {
        let asked = super::run_requests::waiting(ctx, r, me, "ownerId")?;
        if asked.iter().any(|q| str_of(q, "issueId") == id) {
            return Ok(true);
        }
    }
    let mine = || Ok::<_, AppError>(index()?.eq("recipientId", me["_id"].clone()));
    let open = take(r.walk(&mine()?.eq("doneAt", Value::Null), Order::Desc, None)?, BUDGET, |_| true);
    let done = take(r.walk(&mine()?.gt("doneAt", 0), Order::Desc, None)?, BUDGET, |_| true);
    for n in open.into_iter().chain(done) {
        let several = n.get("issueIds").and_then(Value::as_array).filter(|_| arg == "issueId");
        if text(&n, field) == Some(id) || several.is_some_and(|ids| ids.iter().any(|i| i == id)) {
            return Ok(true);
        }
        let of = match field {
            "messageId" => "parentId",
            "channelId" => "channelId",
            _ => continue,
        };
        let Some(message) = text(&n, "messageId") else { continue };
        if r.get(Table::Messages, message)?.is_some_and(|m| text(&m, of) == Some(id)) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn unread_count(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    Ok(counts(ctx, r, a)?.map(|c| json!(c.unread_other + c.unread_questions)))
}

pub fn waiting_count(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    Ok(counts(ctx, r, a)?.map(|c| json!(c.waiting)))
}

// TS: hub/convex/inbox.ts:190 (noticeVisibility).
pub(crate) fn notice_visibility<'a>(
    ctx: &'a Ctx<'a>,
    r: &'a Read<'a>,
    me: &Doc,
    session: Option<&'a str>,
) -> impl Fn(&Doc) -> AppResult<bool> + 'a {
    let ac = access(ctx, r, me);
    let elsewhere: RefCell<HashMap<String, bool>> = RefCell::default();
    move |n| {
        if let Some(other) = text(n, "sessionId").filter(|other| session.is_some_and(|mine| mine != *other)) {
            let cached = elsewhere.borrow().get(other).copied();
            let held = match cached {
                Some(held) => held,
                None => {
                    let held = super::session_route::live(r, str_of(ac.me(), "_id"), Some(other))?.is_some();
                    elsewhere.borrow_mut().insert(other.to_owned(), held);
                    held
                }
            };
            if held {
                return Ok(false);
            }
        }
        ac.sees_notice(n)
    }
}

/// The caller's own item, or a refusal. TS: inbox.ts:188
fn mine(ctx: &Ctx, w: &Write, id: &str) -> AppResult<Doc> {
    let Some(n) = w.get(Table::Notifications, id)? else {
        return Err(AppError::app("not_found", "Already gone"));
    };
    let me = require_member(ctx, w, str_of(&n, "workspaceId"))?;
    if str_of(&n, "recipientId") != str_of(&me, "_id") {
        return Err(AppError::app("forbidden", "Not yours"));
    }
    if !notice_visibility(ctx, w, &me, None)(&n)? {
        return Err(AppError::app("not_found", "Already gone"));
    }
    Ok(n)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdArgs {
    id: String,
}

pub fn mark_read(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let IdArgs { id } = args(a)?;
    id_arg(&id, Table::Notifications, "id")?;
    let n = mine(ctx, w, &id)?;
    if !truthy(n.get("readAt")) {
        w.patch(Table::Notifications, &id, fields(json!({ "readAt": js_number(now_ms()) })))?;
    }
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DoneArgs {
    id: String,
    done: bool,
}

pub fn set_done(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let DoneArgs { id, done } = args(a)?;
    id_arg(&id, Table::Notifications, "id")?;
    mine(ctx, w, &id)?;
    let now = js_number(now_ms());
    let patch =
        if done { json!({ "doneAt": now, "readAt": now, "snoozedUntil": null }) } else { json!({ "doneAt": null }) };
    w.patch(Table::Notifications, &id, fields(patch))?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ManyArgs {
    workspace_id: String,
    ids: Vec<String>,
}

fn many_args(a: Value) -> AppResult<(String, Vec<String>)> {
    let ManyArgs { workspace_id, ids } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    for id in &ids {
        id_arg(id, Table::Notifications, "ids")?;
    }
    Ok((workspace_id, ids))
}

fn bulk_limit(ids: &[String]) -> AppResult<()> {
    if ids.len() > BULK_LIMIT {
        return Err(AppError::app("bad_request", format!("At most {BULK_LIMIT} items at once")));
    }
    Ok(())
}

/// The ids once each, in the order first given (`new Set(ids)`).
fn once(ids: &[String]) -> Vec<&str> {
    let mut seen = HashSet::new();
    ids.iter().map(String::as_str).filter(|id| seen.insert(*id)).collect()
}

/// Move up to 200 of the caller's items to Done at once. Returns the stamp to undo it by.
/// TS: inbox.ts:228
pub fn mark_many_done(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let (workspace_id, ids) = many_args(a)?;
    let me = require_member(ctx, w, &workspace_id)?;
    Ok(mark_many_done_for(ctx, w, &me, &ids, None)?.0)
}

/// markManyDone for the app and the agent API's done: the stamp to undo it by, and how many moved.
/// TS: inbox.ts:235
pub(crate) fn mark_many_done_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    ids: &[String],
    session: Option<&str>,
) -> AppResult<(Value, usize)> {
    bulk_limit(ids)?;
    let at = js_number(now_ms());
    let sees_notice = notice_visibility(ctx, w, me, session);
    let mut moved = 0;
    for id in ids {
        let Some(n) = w.get(Table::Notifications, id)? else { continue };
        if str_of(&n, "recipientId") == str_of(me, "_id") && !truthy(n.get("doneAt")) && sees_notice(&n)? {
            // An unread item is read at the same moment, so restoreDone can tell which to make
            // unread again. A snooze it was under ends.
            let read = n.get("readAt").cloned().unwrap_or_else(|| at.clone());
            w.patch(Table::Notifications, id, fields(json!({ "doneAt": at, "readAt": read, "snoozedUntil": null })))?;
            moved += 1;
        }
    }
    Ok((at, moved))
}

/// Move up to 200 of the caller's items from Done back to open (KOB-52). TS: inbox.ts:251
pub fn reopen_many(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let (workspace_id, ids) = many_args(a)?;
    let me = require_member(ctx, w, &workspace_id)?;
    Ok(json!(reopen_many_for(ctx, w, &me, &ids, None)?))
}

/// reopenMany for the app and the agent API's done with done: false. TS: inbox.ts:258
pub(crate) fn reopen_many_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    ids: &[String],
    session: Option<&str>,
) -> AppResult<usize> {
    bulk_limit(ids)?;
    let sees_notice = notice_visibility(ctx, w, me, session);
    let mut moved = 0;
    for id in once(ids) {
        let Some(n) = w.get(Table::Notifications, id)? else { continue };
        if str_of(&n, "recipientId") == str_of(me, "_id") && truthy(n.get("doneAt")) && sees_notice(&n)? {
            w.patch(Table::Notifications, id, fields(json!({ "doneAt": null })))?;
            moved += 1;
        }
    }
    Ok(moved)
}

/// Mark up to 200 of the caller's items read at once. TS: inbox.ts:272
pub fn mark_many_read(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let (workspace_id, ids) = many_args(a)?;
    let me = require_member(ctx, w, &workspace_id)?;
    bulk_limit(&ids)?;
    let now = js_number(now_ms());
    for id in &ids {
        let Some(n) = w.get(Table::Notifications, id)? else { continue };
        if str_of(&n, "recipientId") == str_of(&me, "_id") && !truthy(n.get("readAt")) {
            w.patch(Table::Notifications, id, fields(json!({ "readAt": now })))?;
        }
    }
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreArgs {
    workspace_id: String,
    at: f64,
}

/// Undo markManyDone: the caller's items stamped `at` back to open, the ones that were unread
/// unread again. Up to 200 a call; true when more remain. TS: inbox.ts:290
pub fn restore_done(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RestoreArgs { workspace_id, at } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, &workspace_id)?;
    if now_ms() - at > UNDO_MS {
        return Err(AppError::app("bad_request", "Too late to undo. Move items back from the Done tab."));
    }
    let range = index()?.eq("recipientId", me["_id"].clone()).eq("doneAt", js_number(at));
    let sees_notice = notice_visibility(ctx, w, &me, None);
    let viewer = viewer_for(&me);
    let failed = RefCell::new(None);
    let walk = w.walk(&range, Order::Asc, None)?.take_while(|_| failed.borrow().is_none());
    let (page, more) = walk.visible_page(
        &viewer,
        &|v: &Viewer, n: &Doc| {
            in_workspace(v, n)
                && sees_notice(n).unwrap_or_else(|e| {
                    *failed.borrow_mut() = Some(e);
                    false
                })
        },
        BULK_LIMIT,
    );
    if let Some(err) = failed.into_inner() {
        return Err(err);
    }
    for n in page {
        let n = n.into_inner();
        let patch = if number(&n, "readAt") == Some(at) {
            json!({ "doneAt": null, "readAt": null })
        } else {
            json!({ "doneAt": null })
        };
        w.patch(Table::Notifications, str_of(&n, "_id"), fields(patch))?;
    }
    Ok(json!(more))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SnoozeArgs {
    workspace_id: String,
    ids: Vec<String>,
    until: f64,
}

/// Put up to 200 of the caller's open items away until `until`. They come back by themselves,
/// unread. Returns how many were snoozed. TS: inbox.ts:320
pub fn snooze(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let SnoozeArgs { workspace_id, ids, until } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    for id in &ids {
        id_arg(id, Table::Notifications, "ids")?;
    }
    let me = require_member(ctx, w, &workspace_id)?;
    bulk_limit(&ids)?;
    let now = now_ms();
    if until <= now {
        return Err(AppError::app("bad_request", "Snooze until a time in the future"));
    }
    if until - now > SNOOZE_LIMIT_MS {
        return Err(AppError::app("bad_request", "Snooze for a year at most"));
    }
    let mut asleep = Vec::new();
    for id in once(&ids) {
        let Some(n) = w.get(Table::Notifications, id)? else { continue };
        if str_of(&n, "recipientId") != str_of(&me, "_id") || truthy(n.get("doneAt")) {
            continue;
        }
        w.patch(
            Table::Notifications,
            id,
            fields(json!({ "snoozedUntil": js_number(until), "returnedAt": null, "readAt": null })),
        )?;
        asleep.push(id.to_owned());
    }
    if !asleep.is_empty() {
        crate::scheduler::run_at(w, until, "inbox:wake", json!({ "ids": asleep }))?;
    }
    Ok(json!(asleep.len()))
}

/// Bring up to 200 snoozed items back now. Like `wake`, it counts as a return. TS: inbox.ts:342
pub fn unsnooze(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let (workspace_id, ids) = many_args(a)?;
    let me = require_member(ctx, w, &workspace_id)?;
    bulk_limit(&ids)?;
    let now = js_number(now_ms());
    for id in once(&ids) {
        let Some(n) = w.get(Table::Notifications, id)? else { continue };
        if str_of(&n, "recipientId") == str_of(&me, "_id") && n.contains_key("snoozedUntil") {
            w.patch(Table::Notifications, id, fields(json!({ "snoozedUntil": null, "returnedAt": now })))?;
        }
    }
    Ok(Value::Null)
}

/// The functions only the scheduler runs.
pub(crate) const JOBS: Jobs = &[("inbox:wake", Job::Mutation(wake_job))];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WakeArgs {
    ids: Vec<String>,
}

/// `inbox:wake` as the scheduler runs it, with the arguments `snooze` gave it. TS: inbox.ts:359
fn wake_job(_app: &App, w: &Write, a: Value) -> AppResult<Value> {
    let WakeArgs { ids } = args(a)?;
    for id in &ids {
        id_arg(id, Table::Notifications, "ids")?;
    }
    wake(w, &ids)
}

/// End the snooze of items whose time has come (scheduled by `snooze`). An item snoozed again for
/// later, brought back early or finished meanwhile is left as it is. TS: inbox.ts:359
pub(crate) fn wake(w: &Write, ids: &[String]) -> AppResult<Value> {
    let now = now_ms();
    for id in ids {
        let Some(n) = w.get(Table::Notifications, id)? else { continue };
        if number(&n, "snoozedUntil").is_some_and(|u| u <= now) {
            let back = n["snoozedUntil"].clone();
            w.patch(Table::Notifications, id, fields(json!({ "snoozedUntil": null, "returnedAt": back })))?;
        }
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod write_tests {
    use super::*;
    use crate::functions::agent_api::tests::{message, World};

    // TS: hub/convex/inbox.test.ts:555 (done and undo leave inaccessible notices alone).
    #[test]
    fn done_and_undo_leave_inaccessible_notices_alone() {
        let w = World::new("inbox-undo-access");
        let s = w.studio("KRNL");
        let project = w.project(&s, "Project");
        let issue = w.issue(&s, json!({ "projectId": project, "title": "Source" }));
        let at = now_ms();
        let (hidden, open, visible) = w
            .app
            .store
            .write(|tx| {
                let insert = |done: bool, hidden: bool| {
                    let mut notice = fields(json!({
                        "workspaceId": s.ws, "recipientId": s.owner, "kind": "mention", "title": "Notice",
                    }));
                    if hidden {
                        notice.insert("issueId".into(), issue["id"].clone());
                    }
                    if done {
                        notice.insert("doneAt".into(), json!(at));
                        notice.insert("readAt".into(), json!(at));
                    }
                    tx.insert(Table::Notifications, notice)
                };
                let hidden = insert(true, true)?;
                let open = insert(false, true)?;
                for _ in 0..BULK_LIMIT {
                    insert(true, true)?;
                }
                let visible = insert(true, false)?;
                tx.delete(Table::Issues, issue["id"].as_str().unwrap())?;
                Ok((hidden, open, visible))
            })
            .unwrap();

        for (id, done) in [(&open, true), (&hidden, false)] {
            let err = w.ui_as(&w.app.identity, "inbox:setDone", json!({ "id": id, "done": done })).unwrap_err();
            assert_eq!(message(err), "Already gone");
        }
        assert_eq!(w.ui("inbox:restoreDone", json!({ "workspaceId": s.ws, "at": at })), false);
        let row = |id| w.app.store.read(|r| r.get(Table::Notifications, id)).unwrap().unwrap();
        assert_eq!(row(&hidden)["doneAt"], at);
        assert!(!row(&open).contains_key("doneAt"));
        assert!(!row(&visible).contains_key("doneAt"));
    }
}
