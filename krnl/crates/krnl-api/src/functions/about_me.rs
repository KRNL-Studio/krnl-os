//! About me: one short page per account that every AI connected as that person reads first.
//!
//! The page belongs to the account, not to a membership, so the same person is not described twice in a
//! personal space and a team space. It is private until its person shares it with a workspace. Then the
//! members there can read it, and never write it.
//!
//! Each line knows who wrote it, who last said it was true, and when. A line's id names one version of
//! its text: a new text is a new id, so an AI changing a line it read too long ago is told to read again.
//! Every change keeps the line before and after it, which is both the history and the way back.

use krnl_core::access::{check, Role, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::agent_api::args::{need_max, optional_ref, Args};
use super::agent_api::names::{decide, member_for};
use super::agent_api::shapes::iso;
use super::args::{args, id_arg, no_args, optional};
use super::boot::workspace_args;
use super::js::{js_number, truthy};
use super::mcp_oauth::{client_label, Principal};
use super::paging::{page_desc, paginated, PageOpts};
use super::{fields, str_of, Functions, Run};
use crate::access::{
    current_members, in_workspace, member_of, require_account_user, require_member, seen_member, viewer_for,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("aboutMe:get", Run::Query(get)),
    ("aboutMe:ofMember", Run::Query(of_member)),
    ("aboutMe:shared", Run::Query(shared)),
    ("aboutMe:history", Run::Query(history)),
    ("aboutMe:change", Run::Mutation(change)),
    ("aboutMe:undo", Run::Mutation(undo)),
    ("aboutMe:decide", Run::Mutation(decide_suggestion)),
    ("aboutMe:setMode", Run::Mutation(set_mode)),
    ("aboutMe:share", Run::Mutation(share)),
    ("aboutMe:clearHistory", Run::Mutation(clear_history)),
];

/// The whole page, in Unicode characters. Every AI reads all of it, every time.
pub(crate) const LIMIT: usize = 6_000;
const LINE_LIMIT: usize = 500;
const LINES: usize = 100;
/// Suggestions waiting for the person at once.
const WAITING: usize = 20;
/// Changes kept, newest first.
const HISTORY: u64 = 500;
/// A line nobody has confirmed for this long looks old. It is never deleted for that.
const OLD_MS: i64 = 90 * 86_400_000;

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    /// AIs write freely.
    #[default]
    Write,
    /// AIs suggest and the person approves.
    Suggest,
    /// AIs only read.
    Read,
}

/// One line. `written_by` and `confirmed_by` name the AI, or nobody when it was the person.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Line {
    pub id: String,
    pub text: String,
    written_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    written_by: Option<String>,
    pub confirmed_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    confirmed_by: Option<String>,
}

impl Line {
    pub fn old(&self, now: f64) -> bool {
        now as i64 - self.confirmed_at > OLD_MS
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Page {
    lines: Vec<Line>,
    /// The number the next line's id takes. Ids are never given out twice.
    next: u64,
    mode: Mode,
    shared_with: Vec<String>,
}

impl Page {
    fn used(&self) -> usize {
        self.lines.iter().map(|l| l.text.chars().count()).sum()
    }

    fn at(&self, id: &str) -> Option<usize> {
        self.lines.iter().position(|l| l.id == id)
    }

    fn new_id(&mut self) -> String {
        self.next += 1;
        format!("a{}", self.next)
    }

    /// Put `after` where `before` was. With no `before` it goes in at `index`, and with no `after` the
    /// line goes. Nothing changes unless the page still is as this change expects.
    fn apply(&mut self, before: Option<&Line>, after: Option<&Line>, index: usize) -> AppResult<()> {
        let was = self.used();
        match before {
            Some(before) => {
                let at = self.at(&before.id).filter(|&at| self.lines[at].text == before.text);
                let at = at.ok_or_else(|| gone(&before.id))?;
                match after {
                    Some(after) => self.lines[at] = after.clone(),
                    None => drop(self.lines.remove(at)),
                }
            }
            None => {
                let Some(after) = after else { return Ok(()) };
                if self.at(&after.id).is_some() {
                    return Err(bad("That line is already back on the page"));
                }
                self.lines.insert(index.min(self.lines.len()), after.clone());
            }
        }
        // What only shortens the page is always allowed.
        if self.used() > LIMIT && self.used() > was {
            return Err(bad(format!(
                "About me is full: this would make it {} characters and the limit is {LIMIT}. Remove, shorten or merge lines first.",
                self.used()
            )));
        }
        if self.lines.len() > LINES && before.is_none() {
            return Err(bad(format!("About me is full: the limit is {LINES} lines. Remove or merge lines first.")));
        }
        Ok(())
    }
}

fn gone(id: &str) -> AppError {
    bad(format!("Line {id} was changed or removed. Read About me again."))
}

/// One change, done or waiting. A suggested line has no id until it is approved.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Change {
    kind: Kind,
    state: State,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    before: Option<Line>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    after: Option<Line>,
    index: usize,
    at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    by: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Add,
    Replace,
    Remove,
    Confirm,
    Undo,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum State {
    Done,
    Waiting,
    Declined,
}

impl Change {
    /// Whether the page still is as this change left it, so it can go back.
    fn undoable(&self, page: &Page) -> bool {
        // Taking back one confirmation must not take back a later one.
        let confirmed = self.before.as_ref().zip(self.after.as_ref()).filter(|(was, is)| was.id == is.id);
        self.state == State::Done
            && confirmed.is_none_or(|(_, is)| page.lines.contains(is))
            && page.clone().apply(self.after.as_ref(), self.before.as_ref(), self.index).is_ok()
    }
}

fn row<T: serde::de::DeserializeOwned>(d: &Doc) -> AppResult<T> {
    serde_json::from_value(Value::Object(d.clone())).map_err(|e| AppError::Internal(e.into()))
}

fn stored(v: &impl Serialize) -> AppResult<Doc> {
    serde_json::to_value(v).map(fields).map_err(|e| AppError::Internal(e.into()))
}

/* ------------------------------------------------------------------ reading */

/// Who may read a page: its person and, in each workspace they share it with, everyone but guests.
fn may_read(v: &Viewer, page: &Doc) -> bool {
    let owner = str_of(page, "userId");
    let shared = page.get("sharedWith").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str);
    (!owner.is_empty() && owner == v.user_id) || shared.filter_map(|ws| v.membership(ws)).any(|m| m.role > Role::Guest)
}

fn own_row(v: &Viewer, d: &Doc) -> bool {
    !v.user_id.is_empty() && str_of(d, "userId") == v.user_id
}

/// A person's page as it is stored. Someone who has none has an empty one.
fn stored_page(r: &Read, user_id: &str) -> AppResult<Doc> {
    let range = Index::get(Table::AboutPages, "by_userId")?.eq("userId", user_id);
    Ok(decide(r.walk(&range, Order::Asc, None)?, 1).pop().unwrap_or_else(|| fields(json!({ "userId": user_id }))))
}

fn account(user: &Doc) -> Viewer {
    super::history::owner(str_of(user, "_id"))
}

/// What a brief says of the person: the lines, how many suggestions wait, and what an AI may do here.
pub(crate) struct Brief {
    pub lines: Vec<Line>,
    pub waiting: usize,
    pub note: Option<&'static str>,
}

pub(crate) fn for_brief(r: &Read, me: &Doc) -> AppResult<Visible<Brief>> {
    let user_id = str_of(me, "userId");
    let Some(page) = check(&viewer_for(me), stored_page(r, user_id)?, &own_row) else {
        return Ok(Visible::<()>::empty().map(|()| Brief { lines: vec![], waiting: 0, note: None }));
    };
    let waiting = waiting(r, user_id)?.len();
    let doc = row::<Page>(page.get())?;
    Ok(page.map(|_| Brief {
        waiting,
        note: match doc.mode {
            Mode::Write => None,
            Mode::Suggest => Some("What you save here waits for their approval."),
            Mode::Read => Some("They keep this page themselves, so do not try to change it."),
        },
        lines: doc.lines,
    }))
}

fn waiting(r: &Read, user_id: &str) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::AboutChanges, "by_userId_and_state")?
        .eq("userId", user_id)
        .eq("state", json!(State::Waiting));
    Ok(decide(r.walk(&range, Order::Asc, None)?, WAITING))
}

/// "Claude via Rohan", or "Rohan" when no AI was involved, as hand-offs name their writers.
fn who(client: Option<&str>, person: &str) -> String {
    client.map_or_else(|| person.to_owned(), |client| format!("{client} via {person}"))
}

fn line_out(l: &Line, person: &str, now: f64, when: &dyn Fn(i64) -> AppResult<Value>) -> AppResult<Value> {
    Ok(json!({
        "id": l.id, "text": l.text, "old": l.old(now),
        "writtenBy": who(l.written_by.as_deref(), person), "writtenAt": when(l.written_at)?,
        "confirmedBy": who(l.confirmed_by.as_deref(), person), "confirmedAt": when(l.confirmed_at)?,
    }))
}

fn lines_out(p: &Page, person: &str, now: f64, when: &dyn Fn(i64) -> AppResult<Value>) -> AppResult<Vec<Value>> {
    p.lines.iter().map(|l| line_out(l, person, now, when)).collect()
}

fn change_out(d: &Doc, page: &Page, person: &str, when: &dyn Fn(i64) -> AppResult<Value>) -> AppResult<Value> {
    let c = row::<Change>(d)?;
    let mut out = json!({
        "id": d["_id"], "kind": c.kind, "state": c.state, "by": who(c.by.as_deref(), person), "at": when(c.at)?,
        "canUndo": c.undoable(page),
    });
    for (k, line) in [("before", &c.before), ("after", &c.after)] {
        if let Some(line) = line {
            out[k] = json!(line.text);
        }
    }
    Ok(out)
}

fn ms(at: i64) -> AppResult<Value> {
    Ok(json!(at))
}

fn day(at: i64) -> AppResult<Value> {
    Ok(json!(iso(at as f64)?))
}

fn get(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    no_args(a)?;
    let user = require_account_user(ctx, r)?;
    let user_id = str_of(&user, "_id");
    let person = str_of(&user, "name");
    let page = check(&account(&user), stored_page(r, user_id)?, &own_row)
        .ok_or_else(|| AppError::app("unauthenticated", "Sign in first"))?;
    let doc = row::<Page>(page.get())?;
    // A workspace the person has since left, or that has gone, no longer sees the page.
    let mut shared = vec![];
    for ws in &doc.shared_with {
        if member_of(ctx, r, ws)?.is_some() {
            shared.push(ws);
        }
    }
    let out = json!({
        "lines": lines_out(&doc, person, ctx.app.now_ms(), &ms)?,
        "used": doc.used(), "limit": LIMIT, "lineLimit": LINE_LIMIT, "mode": doc.mode, "sharedWith": shared,
        "waiting": waiting(r, user_id)?.iter().map(|d| change_out(d, &doc, person, &ms)).collect::<AppResult<Vec<_>>>()?,
    });
    Ok(page.map(|_| out))
}

/// A teammate's page, when they share it with this workspace. Anything else is nothing: no such person,
/// an agent, a page kept private and an empty page all look the same.
fn shared_page(r: &Read, me: &Doc, target: &Doc) -> AppResult<Option<Visible<(Page, String)>>> {
    let ws = str_of(me, "workspaceId");
    let user_id = str_of(target, "userId");
    if str_of(me, "kind") != "human"
        || str_of(target, "workspaceId") != ws
        || truthy(target.get("removed"))
        || user_id.is_empty()
        || r.get(Table::Users, user_id)?.is_none_or(|u| truthy(u.get("deletion")))
    {
        return Ok(None);
    }
    let Some(row) = check(&viewer_for(me), stored_page(r, user_id)?, &may_read) else { return Ok(None) };
    let page = self::row::<Page>(row.get())?;
    if page.lines.is_empty() {
        return Ok(None);
    }
    Ok(Some(row.map(|_| (page, str_of(target, "name").to_owned()))))
}

/// What a teammate gets: the lines and how fresh they are. Not the settings, the history or the authors.
fn shared_out(page: &Page, name: &str, now: f64, when: &dyn Fn(i64) -> AppResult<Value>) -> AppResult<Value> {
    let lines = page
        .lines
        .iter()
        .map(|l| Ok(json!({ "text": l.text, "confirmedAt": when(l.confirmed_at)?, "old": l.old(now) })))
        .collect::<AppResult<Vec<_>>>()?;
    Ok(json!({ "name": name, "lines": lines }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MemberArgs {
    member_id: String,
}

fn of_member(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: MemberArgs = args(a)?;
    id_arg(&a.member_id, Table::Members, "memberId")?;
    let Some(target) = r.get(Table::Members, &a.member_id)? else { return Ok(Visible::empty()) };
    let Some((_, me)) = seen_member(ctx, r, str_of(&target, "workspaceId"))? else { return Ok(Visible::empty()) };
    let Some(page) = shared_page(r, me.get(), &target)? else { return Ok(Visible::empty()) };
    let out = shared_out(&page.get().0, &page.get().1, ctx.app.now_ms(), &ms)?;
    Ok(page.map(|_| out))
}

/// The teammates whose page the caller may read in this workspace, by name. Their own page is not among them.
fn shared(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ws = workspace_args(a)?;
    let nobody = || Visible::empty().map(|_: Value| json!([]));
    let Some((viewer, me)) = seen_member(ctx, r, &ws)? else { return Ok(nobody()) };
    let me = me.get();
    let mut out = vec![];
    for person in current_members(r, &ws, "human", false)?.visible_take(&viewer, &in_workspace, usize::MAX) {
        let person = person.get();
        if person["_id"] == me["_id"] {
            continue;
        }
        if let Some(page) = shared_page(r, me, person)? {
            out.push(page.map(|(_, name)| json!({ "memberId": person["_id"], "name": name })));
        }
    }
    out.sort_by_cached_key(|p| str_of(p.get().as_object().expect("made above"), "name").to_lowercase());
    Ok(Visible::from_rows(out).flatten().map(Value::from))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HistoryArgs {
    pagination_opts: PageOpts,
}

fn history(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: HistoryArgs = args(a)?;
    let user = require_account_user(ctx, r)?;
    let page = row::<Page>(&stored_page(r, str_of(&user, "_id"))?)?;
    let settled = |v: &Viewer, d: &Doc| own_row(v, d) && d.get("state") != Some(&json!(State::Waiting));
    let mine = [("userId", user["_id"].clone())];
    let (rows, done, cursor) = page_desc(r, &account(&user), Table::AboutChanges, &mine, &a.pagination_opts, &settled)?;
    let mut out = vec![];
    for d in rows {
        let change = change_out(d.get(), &page, str_of(&user, "name"), &ms)?;
        out.push(d.map(|_| change));
    }
    Ok(Visible::from_rows(out).flatten().map(|page| paginated(page, done, cursor)))
}

/// An account's own page and history, for its export.
pub(crate) fn rows(r: &Read, user: &Doc, table: Table) -> AppResult<Vec<Doc>> {
    let range = Index::get(table, "by_userId")?.eq("userId", str_of(user, "_id"));
    Ok(decide(r.walk(&range, Order::Asc, None)?, usize::MAX))
}

/* ------------------------------------------------------------------ changing */

/// One line of text: no line breaks or control characters, and no bullet of its own.
fn clean(text: &str) -> AppResult<String> {
    let text: String = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let text = ["- ", "* ", "• "].iter().find_map(|b| text.strip_prefix(b)).unwrap_or(&text).to_owned();
    if text.is_empty() {
        return Err(bad("text is required"));
    }
    let n = text.chars().count();
    if n > LINE_LIMIT {
        return Err(bad(format!("That line is {n} characters; the limit is {LINE_LIMIT}. Keep one fact to a line.")));
    }
    Ok(text)
}

fn same(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Ask {
    Add,
    Replace,
    Remove,
    Confirm,
}

/// What an ask would do to the page as it is now. The new line has no id yet.
fn plan(
    page: &Page,
    ask: Ask,
    line: Option<&str>,
    text: Option<&str>,
    by: Option<&str>,
    now: i64,
) -> AppResult<Change> {
    let by = by.map(str::to_owned);
    let fresh = |text: String| Line {
        id: String::new(),
        text,
        written_at: now,
        written_by: by.clone(),
        confirmed_at: now,
        confirmed_by: by.clone(),
    };
    let found = || {
        let id = line.ok_or_else(|| bad("line is required: the id of the line, like a3"))?;
        page.at(id).ok_or_else(|| gone(id))
    };
    let confirm = |at: usize| {
        let mut after = page.lines[at].clone();
        (after.confirmed_at, after.confirmed_by) = (now, by.clone());
        (Kind::Confirm, Some(at), Some(after))
    };
    let text = |needed: bool| match text {
        Some(text) => clean(text).map(Some),
        None if needed => Err(bad("text is required")),
        None => Ok(None),
    };
    let (kind, at, after) = match ask {
        Ask::Add => {
            let text = text(true)?.expect("text was required");
            // Told the same thing twice, the page says it once and knows it still holds.
            match page.lines.iter().position(|l| same(&l.text, &text)) {
                Some(at) => confirm(at),
                None => (Kind::Add, None, Some(fresh(text))),
            }
        }
        Ask::Replace => {
            let (at, text) = (found()?, text(true)?.expect("text was required"));
            if page.lines[at].text == text {
                confirm(at)
            } else {
                (Kind::Replace, Some(at), Some(fresh(text)))
            }
        }
        Ask::Remove => (Kind::Remove, Some(found()?), None),
        Ask::Confirm => confirm(found()?),
    };
    Ok(Change {
        kind,
        state: State::Done,
        before: at.map(|at| page.lines[at].clone()),
        after,
        index: at.unwrap_or(page.lines.len()),
        at: now,
        by,
    })
}

/// The page to change, and the row it is kept in, if there is one yet.
fn open(w: &Write, user_id: &str) -> AppResult<(Page, Option<String>)> {
    let doc = stored_page(w, user_id)?;
    Ok((row(&doc)?, doc.get("_id").and_then(Value::as_str).map(str::to_owned)))
}

fn save(w: &Write, user_id: &str, id: Option<String>, page: &Page, now: i64) -> AppResult<()> {
    let mut doc = stored(page)?;
    doc.extend(fields(json!({ "userId": user_id, "updatedAt": now })));
    match id {
        Some(id) => drop(w.patch(Table::AboutPages, &id, doc)?),
        None => drop(w.insert(Table::AboutPages, doc)?),
    }
    Ok(())
}

fn keep(w: &Write, user_id: &str, change: &Change) -> AppResult<String> {
    let mut doc = stored(change)?;
    doc.insert("userId".into(), json!(user_id));
    let id = w.insert(Table::AboutChanges, doc)?;
    let kept = w.count(Table::AboutChanges, &[("userId", json!(user_id))])?;
    if kept > HISTORY {
        let range = Index::get(Table::AboutChanges, "by_userId")?.eq("userId", user_id);
        let settled = w.walk(&range, Order::Asc, None)?.filter(|d| d.get("state") != Some(&json!(State::Waiting)));
        for old in decide(settled, (kept - HISTORY) as usize) {
            w.delete(Table::AboutChanges, str_of(&old, "_id"))?;
        }
    }
    Ok(id)
}

/// Make a planned change: give its new line an id, change the page, and record it.
fn make(w: &Write, user_id: &str, mut change: Change, now: i64) -> AppResult<(Page, Change)> {
    let (mut page, id) = open(w, user_id)?;
    if let Some(after) = change.after.as_mut().filter(|l| l.id.is_empty()) {
        after.id = page.new_id();
    }
    page.apply(change.before.as_ref(), change.after.as_ref(), change.index)?;
    save(w, user_id, id, &page, now)?;
    Ok((page, change))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChangeArgs {
    change: Ask,
    #[serde(default, deserialize_with = "optional")]
    line: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    text: Option<String>,
}

/// The person's own change. No setting holds them back.
fn change(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: ChangeArgs = args(a)?;
    let user = require_account_user(ctx, w)?;
    let (user_id, now) = (str_of(&user, "_id"), ctx.app.now_ms() as i64);
    let planned = plan(&open(w, user_id)?.0, a.change, a.line.as_deref(), a.text.as_deref(), None, now)?;
    let (_, made) = make(w, user_id, planned, now)?;
    keep(w, user_id, &made)?;
    Ok(json!({ "line": made.after.map(|l| l.id) }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChangeIdArgs {
    id: String,
}

/// A change of the caller's own page. Someone else's is answered as one that does not exist.
fn own_change(w: &Write, user_id: &str, id: &str, state: State) -> AppResult<Change> {
    id_arg(id, Table::AboutChanges, "id")?;
    let found = w.get(Table::AboutChanges, id)?.filter(|d| str_of(d, "userId") == user_id);
    let change = found.map(|d| row::<Change>(&d)).transpose()?.filter(|c| c.state == state);
    change.ok_or_else(|| AppError::app("not_found", "No such change"))
}

fn undo(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: ChangeIdArgs = args(a)?;
    let user = require_account_user(ctx, w)?;
    let (user_id, now) = (str_of(&user, "_id"), ctx.app.now_ms() as i64);
    let was = own_change(w, user_id, &a.id, State::Done)?;
    if !was.undoable(&open(w, user_id)?.0) {
        return Err(AppError::app("conflict", "The page has changed since, so this cannot be undone on its own"));
    }
    let back = Change { kind: Kind::Undo, before: was.after, after: was.before, at: now, by: None, ..was };
    let (_, made) = make(w, user_id, back, now)?;
    keep(w, user_id, &made)?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DecideArgs {
    id: String,
    approve: bool,
}

/// The person approves or declines what an AI suggested.
fn decide_suggestion(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: DecideArgs = args(a)?;
    let user = require_account_user(ctx, w)?;
    let (user_id, now) = (str_of(&user, "_id"), ctx.app.now_ms() as i64);
    let mut change = own_change(w, user_id, &a.id, State::Waiting)?;
    if a.approve {
        // Approving a line is the person saying it is true.
        if let Some(after) = change.after.as_mut() {
            (after.confirmed_at, after.confirmed_by) = (now, None);
        }
        if change.before.is_none() {
            change.index = open(w, user_id)?.0.lines.len();
        }
        change = make(w, user_id, change, now)?.1;
    }
    change.state = if a.approve { State::Done } else { State::Declined };
    change.at = now;
    w.patch(Table::AboutChanges, &a.id, stored(&change)?)?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ModeArgs {
    mode: Mode,
}

fn set_mode(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: ModeArgs = args(a)?;
    let user = require_account_user(ctx, w)?;
    let (mut page, id) = open(w, str_of(&user, "_id"))?;
    page.mode = a.mode;
    save(w, str_of(&user, "_id"), id, &page, ctx.app.now_ms() as i64)?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareArgs {
    workspace_id: String,
    shared: bool,
}

fn share(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: ShareArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    let user = require_account_user(ctx, w)?;
    // Someone who has left a workspace can still stop sharing with it.
    if a.shared {
        require_member(ctx, w, &a.workspace_id)?;
    }
    let (mut page, id) = open(w, str_of(&user, "_id"))?;
    page.shared_with.retain(|ws| *ws != a.workspace_id);
    if a.shared {
        page.shared_with.push(a.workspace_id);
    }
    save(w, str_of(&user, "_id"), id, &page, ctx.app.now_ms() as i64)?;
    Ok(Value::Null)
}

/// Sharing ends with the membership, so someone let back in later starts private again.
pub(crate) fn stop_sharing(w: &Write, member: &Doc) -> AppResult<()> {
    let (user_id, ws) = (str_of(member, "userId"), str_of(member, "workspaceId"));
    if user_id.is_empty() {
        return Ok(());
    }
    let (mut page, id) = open(w, user_id)?;
    if page.shared_with.iter().any(|s| s == ws) {
        page.shared_with.retain(|s| s != ws);
        let shared = json!({ "sharedWith": page.shared_with });
        w.patch(Table::AboutPages, &id.expect("a shared page is stored"), fields(shared))?;
    }
    Ok(())
}

/// Forget every past change, for something that should never have been written down. The page stays.
fn clear_history(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    no_args(a)?;
    let user = require_account_user(ctx, w)?;
    let mut cleared = 0;
    for old in rows(w, &user, Table::AboutChanges)? {
        if old.get("state") != Some(&json!(State::Waiting)) {
            w.delete(Table::AboutChanges, str_of(&old, "_id"))?;
            cleared += 1;
        }
    }
    Ok(js_number(f64::from(cleared)))
}

/* ------------------------------------------------------------------ the tools */

/// `about_me`: the person's own page, or one a teammate shares with this workspace.
pub(crate) fn tool_read(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> Reply {
    let now = ctx.app.now_ms();
    if let Some(named) = optional_ref(a, "member", 200)?.filter(|n| !["me", "self"].contains(n)) {
        let hidden = || bad(format!("Nobody called \"{named}\" shares an About me page with this workspace"));
        // The refusal must not say whether the person exists, so it is the same for every reason.
        let target = match member_for(r, me, Some(named)) {
            Ok(target) => target.ok_or_else(hidden)?,
            Err(AppError::App { .. }) => return Err(hidden()),
            Err(e) => return Err(e),
        };
        let page = shared_page(r, me, &target)?.ok_or_else(hidden)?;
        let out = shared_out(&page.get().0, &page.get().1, now, &day)?;
        return Ok(page.map(|_| out));
    }
    let person = str_of(me, "name");
    let page = check(&viewer_for(me), stored_page(r, str_of(me, "userId"))?, &own_row)
        .ok_or_else(|| bad("Only a person has an About me page"))?;
    let doc = row::<Page>(page.get())?;
    let mut waits = vec![];
    for d in waiting(r, str_of(me, "userId"))? {
        let mut c = change_out(&d, &doc, person, &day)?;
        for k in ["canUndo", "state"] {
            c.as_object_mut().expect("a change is an object").remove(k);
        }
        waits.push(c);
    }
    let out = json!({
        "lines": lines_out(&doc, person, now, &day)?, "used": doc.used(), "limit": LIMIT,
        "changes": match doc.mode {
            Mode::Write => "saved at once",
            Mode::Suggest => "wait for the person's approval",
            Mode::Read => "only the person can make them",
        },
        "waiting": waits,
    });
    Ok(page.map(|_| out))
}

/// `about_me_write`: an AI changes one line, as the person's setting allows.
pub(crate) fn tool_write(ctx: &Ctx, w: &Write, p: &Principal, a: &Args) -> Reply {
    let me = &p.member;
    let (user_id, now) = (str_of(me, "userId"), ctx.app.now_ms() as i64);
    let own = check(&viewer_for(me), stored_page(w, user_id)?, &own_row)
        .ok_or_else(|| bad("Only a person has an About me page"))?;
    let page = row::<Page>(own.get())?;
    let ask = match need_max(a, "change", 20)? {
        "add" => Ask::Add,
        "replace" => Ask::Replace,
        "remove" => Ask::Remove,
        "confirm" => Ask::Confirm,
        other => return Err(bad(format!("change must be add, replace, remove or confirm; got \"{other}\""))),
    };
    if page.mode == Mode::Read {
        return Err(bad("This person keeps About me themselves. AIs can read it but not change it."));
    }
    let client = client_label(w, &p.client_id)?;
    let text = a.get("text").and_then(Value::as_str);
    let mut planned = plan(&page, ask, optional_ref(a, "line", 20)?, text, Some(&client), now)?;
    if page.mode == Mode::Suggest {
        // Say now what the person would only find out on approving.
        page.clone().apply(planned.before.as_ref(), planned.after.as_ref(), planned.index)?;
        planned.state = State::Waiting;
        let open = waiting(w, user_id)?;
        let text = |l: &Option<Line>| l.as_ref().map(|l| (l.id.clone(), l.text.clone()));
        let mut already = false;
        for d in &open {
            let c = row::<Change>(d)?;
            already |= c.kind == planned.kind
                && text(&c.before) == text(&planned.before)
                && text(&c.after) == text(&planned.after);
        }
        if !already {
            if open.len() == WAITING {
                return Err(bad(format!(
                    "{WAITING} suggestions already wait for this person. Ask them to look first."
                )));
            }
            keep(w, user_id, &planned)?;
        }
        return Ok(own.map(|_| json!({ "saved": false, "waiting": "The person approves changes to About me. This one waits for them in KRNL OS." })));
    }
    let (page, made) = make(w, user_id, planned, now)?;
    keep(w, user_id, &made)?;
    let used = page.used();
    Ok(own.map(|_| {
        let mut out = json!({ "saved": true, "change": made.kind, "used": used, "limit": LIMIT });
        if let Some(line) = made.after {
            out["line"] = json!(line.id);
            out["text"] = json!(line.text);
        }
        out
    }))
}

#[cfg(test)]
mod tests;
