//! Local calendar days and months. The strip counts visible events before grouping
//! headlines. Neither a hidden row nor an empty time slot can affect the limit.
use super::{
    agent_api::handoffs,
    args::{args, id_arg},
    chat,
    database_values::tz_db,
    issues, now_ms, str_of, Functions, Run,
};
use crate::access::{
    access, directory_of, in_workspace, seen_member, viewer_for, Access, Directory, Feature, Level, Place,
};
use crate::rpc::{Ctx, Reply};
use jiff::{civil::Date, tz::TimeZone, Timestamp};
use krnl_core::{
    access::{Viewer, Visible, Walk},
    AppError, AppResult, Table,
};
use krnl_store::{Doc, Index, Order, Read};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

mod moments;
use moments::{Actor, Moment};
#[cfg(test)]
mod tests;

pub const FUNCTIONS: Functions = &[("today:day", Run::Query(day)), ("today:month", Run::Query(month))];
const QUARTER: i64 = 900_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Args {
    workspace_id: String,
    date: String,
    time_zone: String,
}

#[derive(Clone, Copy)]
struct Window {
    start: i64,
    end: i64,
}

struct Calendar {
    zone: TimeZone,
    earliest: Date,
    today: Date,
}

fn bad_date() -> AppError {
    AppError::app("bad_request", "Choose a date in the last 400 days in YYYY-MM-DD format")
}

impl Calendar {
    fn new(zone: &str, now: i64) -> AppResult<Self> {
        let zone = tz_db()
            .get(zone)
            .ok()
            .filter(|tz| !tz.is_unknown())
            .ok_or_else(|| AppError::app("bad_request", "Choose an IANA time zone"))?;
        let today = Timestamp::from_millisecond(now).map_err(|_| bad_date())?.to_zoned(zone.clone()).date();
        let earliest = today.checked_sub(jiff::Span::new().days(399)).map_err(|_| bad_date())?;
        Ok(Self { zone, earliest, today })
    }

    fn midnight(&self, date: Date) -> AppResult<i64> {
        date.at(0, 0, 0, 0).to_zoned(self.zone.clone()).map(|z| z.timestamp().as_millisecond()).map_err(|_| bad_date())
    }
}

impl Window {
    fn new(date: &str, zone: &str, now: i64) -> AppResult<Self> {
        let date = date.parse::<Date>().ok().filter(|d| d.to_string() == date).ok_or_else(bad_date)?;
        let calendar = Calendar::new(zone, now)?;
        if date > calendar.today || date < calendar.earliest {
            return Err(bad_date());
        }
        let start = calendar.midnight(date)?;
        let end = calendar.midnight(date.tomorrow().map_err(|_| bad_date())?)?;
        if end <= start {
            return Err(bad_date());
        }
        Ok(Self { start, end })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MonthArgs {
    workspace_id: String,
    month: String,
    time_zone: String,
}

fn month(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    query_month(ctx, r, a, now_ms() as i64)
}

fn query_month(ctx: &Ctx, r: &Read, a: Value, now: i64) -> Reply {
    let a: MonthArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    let (_, me) = seen_member(ctx, r, &a.workspace_id)?
        .ok_or_else(|| AppError::app("forbidden", "You are not in this workspace"))?;
    let calendar = Calendar::new(&a.time_zone, now)?;
    let bad = || AppError::app("bad_request", "Choose a month in the last 400 days in YYYY-MM format");
    let first = format!("{}-01", a.month);
    let first = first.parse::<Date>().ok().filter(|d| d.to_string() == first).ok_or_else(bad)?;
    let mut date = first.max(calendar.earliest);
    let last = first.last_of_month().min(calendar.today);
    if date > last {
        return Err(bad());
    }
    let start = calendar.midnight(date)?;
    let end = calendar.midnight(last.tomorrow().map_err(|_| bad())?)?;
    let (counts, _) = scan(ctx, r, me.get(), Window { start, end }, false)?;
    // Split at local midnights. A clock change can add or remove quarters.
    let mut days = Vec::new();
    let mut at = start;
    while date <= last {
        let tomorrow = date.tomorrow().map_err(|_| bad())?;
        let next = calendar.midnight(tomorrow)?;
        let offset = |time| ((time - start) / QUARTER) as usize;
        let values = &counts[offset(at)..offset(next)];
        if values.iter().any(|&n| n != 0) {
            days.push(json!({"date":date.to_string(),"startsAt":at,"counts":values}));
        }
        at = next;
        date = tomorrow;
    }
    Ok(me.map(|_| json!({"month":a.month,"timeZone":a.time_zone,"days":days})))
}

fn day(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    query(ctx, r, a, now_ms() as i64)
}

fn query(ctx: &Ctx, r: &Read, a: Value, now: i64) -> Reply {
    let a: Args = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    let (_, me) = seen_member(ctx, r, &a.workspace_id)?
        .ok_or_else(|| AppError::app("forbidden", "You are not in this workspace"))?;
    let window = Window::new(&a.date, &a.time_zone, now)?;
    let result = collect(ctx, r, me.get(), window)?;
    Ok(me.map(|_| {
        json!({"date":a.date,"timeZone":a.time_zone,"startsAt":result.start,"endsAt":result.end,
        "buckets":result.buckets,"moments":result.moments,"moreMoments":result.more})
    }))
}

struct Day {
    start: i64,
    end: i64,
    buckets: Vec<Value>,
    moments: Vec<Value>,
    more: bool,
}

struct Strip<'a> {
    r: &'a Read<'a>,
    ctx: &'a Ctx<'a>,
    ac: Access<'a>,
    viewer: Viewer,
    directory: Option<Directory>,
    actors: HashMap<String, Option<Actor>>,
    window: Window,
    counts: Vec<usize>,
    highlights: bool,
    moments: Vec<Moment>,
}

fn collect(ctx: &Ctx, r: &Read, me: &Doc, window: Window) -> AppResult<Day> {
    let Window { start, end } = window;
    let (counts, events) = scan(ctx, r, me, window, true)?;
    let buckets =
        counts.into_iter().enumerate().map(|(i, count)| json!({"at":start+i as i64*QUARTER,"count":count})).collect();
    let (moments, more) = moments::headlines(events);
    Ok(Day { start, end, buckets, moments, more })
}

// Both views pass through the same visibility checks. Only the open day needs actors and headlines.
fn scan(ctx: &Ctx, r: &Read, me: &Doc, window: Window, highlights: bool) -> AppResult<(Vec<usize>, Vec<Moment>)> {
    r.prepare_day()?;
    let mut strip = Strip {
        r,
        ctx,
        ac: access(ctx, r, me),
        viewer: viewer_for(me),
        directory: if highlights { directory_of(ctx, r, me)? } else { None },
        highlights,
        actors: HashMap::new(),
        counts: vec![0; ((window.end - window.start + QUARTER - 1) / QUARTER) as usize],
        window,
        moments: Vec::new(),
    };
    strip.issues()?;
    strip.documents()?;
    strip.runs()?;
    strip.handoffs()?;
    strip.messages()?;
    strip.other_work()?;
    r.hear_day_at(strip.ws());
    Ok((strip.counts, strip.moments))
}

fn stamp(d: &Doc, key: &str) -> Option<i64> {
    d.get(key)?.as_f64().map(|v| v as i64)
}
fn created(d: &Doc) -> i64 {
    stamp(d, "_creationTime").expect("stored creation time")
}

impl Strip<'_> {
    fn ws(&self) -> &str {
        str_of(self.ac.me(), "workspaceId")
    }

    /// Record a visible event. Return whether to build its headline.
    fn count(&mut self, at: i64) -> bool {
        if !(self.window.start..self.window.end).contains(&at) {
            return false;
        }
        self.counts[((at - self.window.start) / QUARTER) as usize] += 1;
        self.highlights
    }

    fn project_allowed(&self, row: &Doc) -> bool {
        str_of(self.ac.me(), "role") != "guest" || row.get("projectId").is_some_and(Value::is_string)
    }

    fn can(&self, row: &Doc, feature: Feature) -> AppResult<bool> {
        if !in_workspace(&self.viewer, row) || !self.project_allowed(row) {
            return Ok(false);
        }
        let place = if feature == Feature::Docs { self.ac.list_place(row, None)? } else { Place::of(row) };
        self.ac.can(&place, feature, Level::View)
    }

    fn new_rows(&self, table: Table, fields: &[&str]) -> AppResult<Vec<Doc>> {
        let range = Index::get(table, "by_workspaceId")?
            .eq("workspaceId", self.ws())
            .gte("_creationTime", self.window.start)
            .lt("_creationTime", self.window.end);
        Ok(self
            .r
            .walk_projected(&range, Order::Desc, fields)?
            .visible_rows(&self.viewer, &in_workspace)
            .map(|v| v.into_inner())
            .collect())
    }

    fn events(&self, table: Table) -> AppResult<Walk<impl Iterator<Item = Doc> + use<>>> {
        Ok(self.r.day_events(table, self.ws(), self.window.start, self.window.end)?)
    }

    fn issues(&mut self) -> AppResult<()> {
        let viewer = self.viewer.clone();
        let mut issues = HashMap::new();
        let fields = ["workspaceId", "projectId", "folderId", "title", "creatorId", "mcpClient", "mcpVia"];
        for issue in self.new_rows(Table::Issues, &fields)? {
            let id = str_of(&issue, "_id").to_owned();
            let visible = self.can(&issue, Feature::Issues)?;
            if visible && self.count(created(&issue)) {
                if let Some(actor) = self.signed(&issue, "creatorId")? {
                    self.moments.push(Moment::new(&issue, created(&issue), "issueCreated", actor, "issue", &issue));
                }
            }
            issues.insert(id, visible.then_some(issue));
        }
        let Window { start, end } = self.window;
        let (older, events) = self.r.day_issue_activity(self.ws(), start, end, &|id| issues.contains_key(id))?;
        for issue in older.visible_rows(&viewer, &in_workspace).map(Visible::into_inner) {
            let visible = self.can(&issue, Feature::Issues)?;
            issues.insert(str_of(&issue, "_id").to_owned(), visible.then_some(issue));
        }
        for event in events.visible_rows(&viewer, &in_workspace) {
            let e = event.get();
            let Some(Some(issue)) = issues.get(str_of(e, "issueId")) else { continue };
            if !issues::visible_family_activity(self.r, &self.ac, e)? {
                continue;
            }
            if !self.count(created(e)) {
                continue;
            }
            let Some(kind) = moments::issue_kind(e) else { continue };
            let Some(actor) = self.issue_actor(e)? else { continue };
            self.moments.push(Moment::new(e, created(e), kind, actor, "issue", issue));
        }
        Ok(())
    }

    fn documents(&mut self) -> AppResult<()> {
        let viewer = self.viewer.clone();
        let mut docs = HashMap::new();
        let pages = self.r.day_pages(self.ws(), self.window.start, self.window.end)?;
        for doc in pages.visible_rows(&viewer, &in_workspace).map(Visible::into_inner) {
            let visible = self.can(&doc, Feature::Docs)?;
            if visible && self.count(created(&doc)) {
                if let Some(actor) = self.actor(str_of(&doc, "createdBy"))? {
                    self.moments.push(Moment::new(&doc, created(&doc), "docCreated", actor, "doc", &doc));
                }
            }
            docs.insert(str_of(&doc, "_id").to_owned(), visible.then_some(doc));
        }
        // The initial snapshot repeats creation. An edit revision represents a
        // saved session, even if the editor sent hundreds of individual steps.
        for revision in self.events(Table::DocRevisions)?.visible_rows(&viewer, &in_workspace) {
            let rev = revision.get();
            if str_of(rev, "kind") == "created" {
                continue;
            }
            let id = str_of(rev, "docId");
            if !docs.contains_key(id) {
                let doc = match self.r.page_head(id)? {
                    Some((d, _)) if self.can(&d, Feature::Docs)? => Some(d),
                    _ => None,
                };
                docs.insert(id.to_owned(), doc);
            }
            let Some(doc) = &docs[id] else { continue };
            let Some(at) = stamp(rev, "createdAt") else { continue };
            if !self.count(at) {
                continue;
            }
            let kind = match str_of(rev, "kind") {
                "edit" | "restore" => "docEdited",
                "status" if str_of(rev, "reason").ends_with(" → approved") => "docApproved",
                _ => continue,
            };
            if let Some(actor) = self.actor(str_of(rev, "createdBy"))? {
                self.moments.push(Moment::new(rev, at, kind, actor, "doc", doc));
            }
        }
        Ok(())
    }

    fn runs(&mut self) -> AppResult<()> {
        let viewer = self.viewer.clone();
        // An accepted request creates a run with the sender and level in the
        // same transaction. The request itself is then removed.
        for status in ["queued", "running", "done", "failed", "cancelled"] {
            let range = Index::get(Table::Runs, "by_workspaceId_and_status")?
                .eq("workspaceId", self.ws())
                .eq("status", status)
                .gte("_creationTime", self.window.start)
                .lt("_creationTime", self.window.end);
            let fields = ["workspaceId", "projectId", "issueId", "channelId", "parentRunId", "sentBy", "approvedLevel"];
            for row in self.r.walk_projected(&range, Order::Desc, &fields)?.visible_rows(&viewer, &in_workspace) {
                let run = row.get();
                if !self.project_allowed(run) || !self.ac.run_visible(run)? {
                    continue;
                }
                if self.count(created(run)) && run.contains_key("approvedLevel") {
                    if let Some(actor) = self.actor(str_of(run, "sentBy"))? {
                        self.moments.push(Moment::new(run, created(run), "runApproved", actor, "run", run));
                    }
                }
            }
        }
        for row in self.events(Table::Runs)?.visible_rows(&viewer, &in_workspace) {
            let run = row.get();
            let Some(at) = stamp(run, "endedAt") else { continue };
            if !self.project_allowed(run) || !self.ac.run_visible(run)? {
                continue;
            }
            if !self.count(at) {
                continue;
            }
            let kind = match str_of(run, "status") {
                "done" => "runFinished",
                "failed" => "runFailed",
                _ => continue,
            };
            if let Some(actor) = self.actor(str_of(run, "agentId"))? {
                self.moments.push(Moment::new(run, at, kind, actor, "run", run));
            }
        }
        Ok(())
    }

    fn handoffs(&mut self) -> AppResult<()> {
        if str_of(self.ac.me(), "kind") != "human" || self.ctx.credential.is_some() {
            return Ok(());
        }
        let viewer = self.viewer.clone();
        let member = str_of(self.ac.me(), "_id").to_owned();
        // The private queue retains at most 20 open and 20 closed notes. An
        // older note can close today. Check all linked destinations again, of the notes from this day only: each
        // link is a page or an issue to read.
        let range = Index::get(Table::Handoffs, "by_memberId")?.eq("memberId", member.clone());
        for row in self.r.walk(&range, Order::Desc, None)?.visible_rows(&viewer, &in_workspace) {
            let note = row.get();
            let today = |field| stamp(note, field).is_some_and(|at| (self.window.start..self.window.end).contains(&at));
            if !today("_creationTime") && !today("closedAt") {
                continue;
            }
            if !self.project_allowed(note) || handoffs::destinations(self.r, &self.ac, note)?.is_none() {
                continue;
            }
            for (field, by, kind) in
                [("_creationTime", "writtenBy", "handoffSent"), ("closedAt", "closedBy", "handoffClosed")]
            {
                let Some(at) = stamp(note, field) else { continue };
                let name = str_of(note, by);
                if self.count(at) && !name.is_empty() {
                    let actor = Actor { kind: "member", id: member.clone(), name: name.into(), app: None };
                    self.moments.push(Moment::new(note, at, kind, actor, "handoff", note));
                }
            }
        }
        Ok(())
    }

    fn messages(&mut self) -> AppResult<()> {
        let mut channels = HashMap::new();
        let rows = self.r.day_messages(self.ws(), self.window.start, self.window.end, chat::DELETED_BODY)?;
        let viewer = self.viewer.clone();
        let ws = self.ws().to_owned();
        let allowed = |v: &Viewer, _: &(String, i64)| v.membership(&ws).is_some();
        for row in rows.visible_rows(&viewer, &allowed) {
            let (id, at) = row.into_inner();
            if !channels.contains_key(&id) {
                let visible = match self.r.get(Table::Channels, &id)? {
                    Some(c) => self.can(&c, Feature::Chat)?,
                    None => false,
                };
                channels.insert(id.clone(), visible);
            }
            if channels[&id] {
                self.count(at);
            }
        }
        Ok(())
    }

    fn other_work(&mut self) -> AppResult<()> {
        let viewer = self.viewer.clone();
        let mut boards = HashMap::new();
        let mut tables = HashMap::new();
        for board in self.new_rows(Table::Boards, &["workspaceId", "projectId", "folderId", "archived"])? {
            if self.can(&board, Feature::Boards)? && board.get("archived") != Some(&Value::Bool(true)) {
                self.count(created(&board));
            }
        }
        for table in [Table::BoardOps, Table::BoardComments] {
            for event in self.events(table)?.visible_rows(&viewer, &in_workspace) {
                let id = str_of(event.get(), "boardId");
                if !boards.contains_key(id) {
                    let visible = match self.r.get(Table::Boards, id)? {
                        Some(b) => b.get("archived") != Some(&Value::Bool(true)) && self.can(&b, Feature::Boards)?,
                        None => false,
                    };
                    boards.insert(id.to_owned(), visible);
                }
                if boards[id] {
                    self.count(created(event.get()));
                }
            }
        }
        for change in self
            .r
            .day_table_changes(self.ws(), self.window.start, self.window.end, QUARTER)?
            .visible_rows(&viewer, &in_workspace)
        {
            if self.table_visible(&mut tables, change.get())? {
                self.count(created(change.get()));
            }
        }
        for comment in self.events(Table::DatabaseComments)?.visible_rows(&viewer, &in_workspace) {
            let e = comment.get();
            let Some(row) = self.r.get(Table::DatabaseRows, str_of(e, "rowId"))? else { continue };
            if in_workspace(&viewer, &row)
                && e.get("databaseId").is_some_and(Value::is_string)
                && row.get("databaseId") == e.get("databaseId")
                && row.get("archived") != Some(&Value::Bool(true))
                && self.table_visible(&mut tables, e)?
            {
                self.count(created(e));
            }
        }
        Ok(())
    }

    /// Whether this person may see the table an event is about, and the one it links to.
    fn table_visible(&self, known: &mut HashMap<String, bool>, event: &Doc) -> AppResult<bool> {
        for id in ["databaseId", "relationDatabaseId"].into_iter().filter_map(|k| event.get(k).and_then(Value::as_str))
        {
            if !known.contains_key(id) {
                let visible = match self.r.get(Table::Databases, id)? {
                    Some(db) => db.get("archived") != Some(&Value::Bool(true)) && self.can(&db, Feature::Docs)?,
                    None => false,
                };
                known.insert(id.to_owned(), visible);
            }
            if !known[id] {
                return Ok(false);
            }
        }
        Ok(true)
    }
}
