//! The actions agents use most (agentApi.ts:1336-2181): heartbeat, checkin, messages, thread,
//! issues, issue, projects, members and folders. Each answer is made only of rows the agent may see.

use std::cell::{Cell, RefCell};
use std::collections::{hash_map::Entry, HashMap};

use krnl_core::access::{check, Viewer, Visible, Walk};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Page, Read, Write};
use serde_json::{json, Map, Value};

use super::args::{
    flag, given, issue_ref, js_json, js_number_json, js_to_number, need, status_arg, str, Args, STATUS, TEXT_MAX,
};
use super::caller::{set_status, Status};
use super::names::{decide, folder_for, issue_for, member_for, project_for, workspace_projects};
use super::shapes::{
    after_merge, checklist_out, has_checklist, iso, issue_out, issue_summary, message_out, template, Lookups,
};
use super::{newest_of, shown_to, Newest, Verified};
use crate::access::{
    access, directory_of, in_workspace, run_starters, visible_project_ids, Feature, Level, Place, Projects,
};
use crate::functions::github::merges_move;
use crate::functions::github_issue_links::links_of;
use crate::functions::github_store::project_repos;
use crate::functions::inbox::notice_visibility;
use crate::functions::issues::is_closed;
use crate::functions::js::{js_len, js_number_text, js_slice, js_trim, truthy};
use crate::functions::{now_ms, str_of};
use crate::rpc::Ctx;

/// How many issues one `issues` call returns; `nextCursor` continues the list. TS: agentApi.ts:75
const ISSUES_PAGE: usize = 200;
/// At most this many issue rows are read for one page, however many projects there are.
const READ_LIMIT: usize = 1000;
/// How many of an agent's open issues `checkin` lists, the newest.
const YOURS_MAX: usize = 100;
/// What `checkin` reads of each issue given to the agent: enough to choose the ones to list and to sum them up.
const YOURS: &[&str] = &["workspaceId", "assigneeId", "projectId", "folderId", "number", "title", "status", "priority"];

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

fn created(d: &Doc) -> f64 {
    d.get("_creationTime").and_then(Value::as_f64).unwrap_or(f64::NAN)
}

/* ------------------------------------------------------------------ building an answer */

/// An answer built from things the agent may see: each field is a `Visible` value, or text that names
/// no row.
struct Answer(Visible<Map<String, Value>>);

impl Answer {
    fn with(self, k: &str, v: Visible<Value>) -> Answer {
        Answer(self.0.zip(v).map(|(mut o, v)| {
            o.insert(k.into(), v);
            o
        }))
    }

    fn text(self, k: &str, v: Value) -> Answer {
        Answer(self.0.map(|mut o| {
            o.insert(k.into(), v);
            o
        }))
    }

    fn done(self) -> Visible<Value> {
        self.0.map(Value::Object)
    }
}

/// `f` of a visible thing, which may fail.
pub(crate) fn try_map<T, U>(v: Visible<T>, f: impl FnOnce(T) -> AppResult<U>) -> AppResult<Visible<U>> {
    let mut failed = None;
    let out = v.map(|t| match f(t) {
        Ok(u) => Some(u),
        Err(e) => {
            failed = Some(e);
            None
        }
    });
    match failed {
        Some(e) => Err(e),
        // `f` ran and gave a value, or `failed` is set.
        None => Ok(out.map(|u| u.expect("a value when nothing failed"))),
    }
}

/// A list of visible values as one.
pub(crate) fn list(rows: Vec<Visible<Value>>) -> Visible<Value> {
    Visible::from_rows(rows).flatten().map(Value::Array)
}

/// A row shown because the access model said yes to it.
fn allowed(viewer: &Viewer, row: Doc, yes: bool) -> Option<Visible<Doc>> {
    check(viewer, row, &|v: &Viewer, d: &Doc| yes && in_workspace(v, d))
}

/* ------------------------------------------------------------------ takeVisible */

/// lib/scan.ts takeVisible across one or more walks: keep the rows `keep` accepts, up to `limit`. A
/// row past the limit that `keep` accepts, or a read past `budget`, ends it, truncated.
pub(crate) struct Take<'v> {
    viewer: &'v Viewer,
    limit: usize,
    budget: usize,
    read: usize,
    rows: Vec<Visible<Doc>>,
    truncated: Option<bool>,
}

impl<'v> Take<'v> {
    pub(crate) fn new(viewer: &'v Viewer, limit: usize, budget: usize) -> Self {
        Take { viewer, limit, budget, read: 0, rows: Vec::new(), truncated: None }
    }

    /// Whether it has its page, so nothing more is read.
    fn done(&self) -> bool {
        self.truncated.is_some()
    }

    pub(crate) fn feed<I: Iterator<Item = Doc>>(
        &mut self,
        walk: Walk<I>,
        keep: &dyn Fn(&Doc) -> AppResult<bool>,
    ) -> AppResult<()> {
        if self.done() {
            return Ok(());
        }
        let (limit, budget) = (self.limit, self.budget);
        let read = Cell::new(self.read);
        let have = Cell::new(self.rows.len());
        let (full, over) = (Cell::new(false), Cell::new(false));
        let failed: RefCell<Option<AppError>> = RefCell::new(None);
        let stop = |_: &Doc| {
            if full.get() || failed.borrow().is_some() {
                return true;
            }
            if read.get() >= budget {
                over.set(true);
                return true;
            }
            read.set(read.get() + 1);
            false
        };
        let policy = |v: &Viewer, d: &Doc| {
            let kept = keep(d).unwrap_or_else(|e| {
                *failed.borrow_mut() = Some(e);
                false
            });
            if !kept || !in_workspace(v, d) {
                return false;
            }
            if have.get() == limit {
                full.set(true);
                return false;
            }
            have.set(have.get() + 1);
            true
        };
        let (page, _) = walk.visible_until(self.viewer, &policy, usize::MAX, stop);
        self.rows.extend(page);
        self.read = read.get();
        if let Some(e) = failed.into_inner() {
            return Err(e);
        }
        if full.get() || over.get() {
            self.truncated = Some(true);
        }
        Ok(())
    }

    pub(crate) fn finish(self) -> (Vec<Visible<Doc>>, bool) {
        (self.rows, self.truncated.unwrap_or(false))
    }
}

/* ------------------------------------------------------------------ heartbeat and checkin */

pub fn heartbeat(_: &Ctx, _: &Read, _: &Doc, _: &Args) -> AppResult<Visible<Value>> {
    Ok(Visible::empty())
}

/// TS: agentApi.ts:1362
pub fn checkin(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, verified: &Verified) -> AppResult<Visible<Value>> {
    let doing = str(a, "doing", 200)?.unwrap_or("working");
    set_status(
        w,
        me,
        &Status { doing: Some(doing), ..Status::default() },
        verified.run.is_none() && verified.session.is_none(),
    )?;
    let r: &Read = w;
    let (viewer, shown_me) = shown_to(me)?;
    let ac = access(ctx, r, me);
    // A session sees its own items and the shared ones, never another live session's (KOB-13). A call with
    // no session (a run, an older kit) sees them all.
    let session = verified.session.as_deref();
    let sees_notice = notice_visibility(ctx, r, me, session);
    // Notices about what this agent can no longer see, or that are another session's, are skipped without using up the 30.
    let inbox_walk = r.scan(
        Table::Notifications,
        &[("recipientId", me["_id"].clone()), ("doneAt", Value::Null)],
        Order::Desc,
        None,
    )?;
    let mut take = Take::new(&viewer, 30, 500);
    take.feed(inbox_walk, &sees_notice)?;
    let (inbox, _) = take.finish();
    let full = a.get("full") == Some(&Value::Bool(true));
    let look = Lookups::new(r);
    let waiting_of = |n: Doc| -> AppResult<Value> {
        let m = match n.get("messageId").and_then(Value::as_str).filter(|x| !x.is_empty()) {
            Some(mid) => r.get(Table::Messages, mid)?,
            None => None,
        };
        let mut o = Map::new();
        o.insert("id".into(), n["_id"].clone());
        for k in ["kind", "title"] {
            if let Some(v) = n.get(k) {
                o.insert(k.into(), v.clone());
            }
        }
        if let Some(s) = session {
            let here = n.get("sessionId").and_then(Value::as_str) == Some(s);
            o.insert("for".into(), json!(if here { "this session" } else { "every session" }));
        }
        if full || m.is_none() {
            if let Some(p) = n.get("preview") {
                o.insert("text".into(), p.clone());
            }
        }
        if let Some(m) = &m {
            o.insert("message".into(), message_out(m, &look, if full { None } else { Some(400.0) })?);
        }
        if let Some(iid) = n.get("issueId").and_then(Value::as_str).filter(|x| !x.is_empty()) {
            // `.catch(() => undefined)`: an issue it cannot find or see is left out. What the core has not
            // ported is still said, never passed over as if there were nothing.
            match issue_for(r, &ac, me, iid).and_then(|i| {
                if full {
                    issue_out(r, &i, &ac)
                } else {
                    issue_summary(&look, &i)
                }
            }) {
                Ok(i) => {
                    o.insert("issue".into(), i);
                }
                Err(AppError::Unported(what)) => return Err(AppError::Unported(what)),
                Err(_) => {}
            }
        }
        // A page that names this agent (KOB-60): which one, for doc_read, and the block that names it.
        if truthy(n.get("docId")) {
            o.insert("docId".into(), n["docId"].clone());
            if let Some(b) = n.get("blockId") {
                o.insert("blockId".into(), b.clone());
            }
        }
        Ok(Value::Object(o))
    };
    let ws = str_of(me, "workspaceId");
    // Each open status is walked on its own, so closed issues are not read at all. Issues the agent cannot see are
    // passed over without using up a place, however many there are.
    let seen = |i: &Doc| ac.can(&Place::of(i), Feature::Issues, Level::View);
    let mut lists = Vec::new();
    for status in STATUS.into_iter().filter(|s| !is_closed(s)) {
        let range =
            Index::get(Table::Issues, "by_assigneeId_and_status")?.eq("assigneeId", id(me)).eq("status", status);
        lists.push(Newest::new(r, range, YOURS, YOURS_MAX, Box::new(seen)).within(usize::MAX));
    }
    let (mut open, _) = newest_of(&viewer, lists, YOURS_MAX)?;
    open.reverse();
    let since = now_ms() - 86_400_000.0;
    // Archived agents are passed over without using up the 200: they cannot be summoned.
    let mut others: Vec<Visible<Value>> = Vec::new();
    if full {
        let me_id = me["_id"].clone();
        let statuses = r.scan(Table::AgentStatus, &[("workspaceId", json!(ws))], Order::Asc, None)?.filter(move |s| {
            s.get("memberId") != Some(&me_id) && s.get("lastSeen").and_then(Value::as_f64).is_some_and(|t| t >= since)
        });
        let mut take = Take::new(&viewer, 200, usize::MAX);
        take.feed(statuses, &|s| {
            let m = look.row(Table::Members, str_of(s, "memberId"))?;
            Ok(!m.is_some_and(|m| truthy(m.get("archivedAt"))))
        })?;
        for s in take.finish().0 {
            others.push(try_map(s, |s| {
                let mut o = Map::new();
                if let Some(name) =
                    look.row(Table::Members, str_of(&s, "memberId"))?.and_then(|m| m.get("name").cloned())
                {
                    o.insert("agent".into(), name);
                }
                for (k, from) in [("doing", "doing"), ("device", "device"), ("canBeSummoned", "runner")] {
                    if let Some(v) = s.get(from) {
                        o.insert(k.into(), v.clone());
                    }
                }
                o.insert("lastSeen".into(), json!(iso(s.get("lastSeen").and_then(Value::as_f64).unwrap_or(f64::NAN))?));
                Ok(Value::Object(o))
            })?);
        }
    }
    let workspace = r
        .get(Table::Workspaces, ws)?
        .and_then(|w| check(&viewer, w, &|v: &Viewer, w: &Doc| v.membership(str_of(w, "_id")).is_some()));
    let starters = run_starters(ctx, r, me)?;
    // KOB-128: the projects of what it is working on or was sent where a merge moves nothing.
    let mut project_ids: Vec<String> = Vec::new();
    let mut add = |p: &str| {
        if !project_ids.iter().any(|x| x == p) {
            project_ids.push(p.to_owned());
        }
    };
    for i in &open {
        add(str_of(i.get(), "projectId"));
    }
    for n in &inbox {
        let i = match n.get().get("issueId").and_then(Value::as_str).filter(|x| !x.is_empty()) {
            Some(iid) => r.get(Table::Issues, iid)?,
            None => None,
        };
        if let Some(i) = i {
            if ac.can(&Place::of(&i), Feature::Issues, Level::View)? {
                add(str_of(&i, "projectId"));
            }
        }
    }
    let mut project_rules = Vec::new();
    let mut unmoved = Vec::new();
    for pid in &project_ids {
        let Some(project) = r.get(Table::Projects, pid)? else { continue };
        if !merges_move(r, pid)? {
            unmoved.push(format!("{} ({})", str_of(&project, "name"), str_of(&project, "key")));
        }
        if let Some(mut rules) = crate::functions::working_rules::rules_out(
            crate::functions::working_rules::rules_of(r, str_of(me, "workspaceId"), Some(pid))?.as_ref(),
        ) {
            rules["project"] = json!(format!("{} ({})", str_of(&project, "name"), str_of(&project, "key")));
            project_rules.push(rules);
        }
    }
    let wr = crate::functions::working_rules::rules_out(
        crate::functions::working_rules::rules_of(r, str_of(me, "workspaceId"), None)?.as_ref(),
    );
    let issues_out: Vec<Visible<Value>> = open
        .into_iter()
        .map(|i| {
            try_map(i, |i| {
                if !full {
                    return issue_summary(&look, &i);
                }
                let whole = r.get(Table::Issues, id(&i))?.ok_or_else(|| fail("not_found", "That issue is gone."))?;
                issue_out(r, &whole, &ac)
            })
        })
        .collect::<AppResult<_>>()?;
    let waiting = list(inbox.into_iter().map(|n| try_map(n, waiting_of)).collect::<AppResult<Vec<_>>>()?);
    let names: Vec<String> = {
        let mut out: Vec<String> = Vec::new();
        for s in &starters {
            let name = s.as_ref().map_or("someone who cannot be named".to_owned(), |s| str_of(s, "name").to_owned());
            if !out.contains(&name) {
                out.push(name);
            }
        }
        out
    };
    let you = shown_me.map(|m| m.get("name").cloned().unwrap_or(Value::Null));
    let mut answer = Answer(Visible::<Map<String, Value>>::empty()).with("you", you);
    if let Some(w) = workspace {
        if let Some(name) = w.get().get("name").cloned() {
            answer = answer.with("workspace", w.map(|_| name));
        }
    }
    if !names.is_empty() {
        // Why it may reach less than usual: the starters of runs on its device, or of its own run (lib/access.ts).
        answer = answer.text(
            "narrowed",
            json!(format!(
                "While runs started by {} are held on this device, you reach only what they can too.",
                names.join(", ")
            )),
        );
    }
    answer = answer.with("waiting", waiting).with("yourIssues", list(issues_out));
    if wr.is_some() || !project_rules.is_empty() {
        let mut rules = json!({ "projects": project_rules });
        if let Some(wr) = wr {
            rules["workspace"] = wr;
        }
        answer = answer.text("rules", rules);
    }
    if !unmoved.is_empty() {
        answer = answer.text("afterMerge", json!(after_merge(&unmoved)));
    }
    if full {
        answer = answer.with("otherAgents", list(others));
        answer = answer.text("howTo", json!(HOW_TO));
    }
    Ok(answer.done())
}

const HOW_TO: &str = "Follow the working rules in `rules`: people write them for the workspace and each project, and claiming an issue returns its project's. Claim an issue before working (issue_update {claim:true}); it returns a branch name to use. Put the issue key in the PR title, and merging closes the issue if its project has a GitHub repository connected (claiming says when it has not); for a PR that is only part of it, write \"Part of VAL-3\" in the title instead. Post kind \"result\" when done; a question with needs_reply when blocked. Mark inbox items done with the done tool.";

/* ------------------------------------------------------------------ messages and threads */

/// `Date.parse` for the date-time strings JavaScript defines (`2026-11-06`, `2026-11-06T05:36:00.123Z`,
/// `+002026-11-06T05:36+01:00`), as V8 reads them: a day up to 31 in any month runs on into the next,
/// and 24:00 is the end of the day. A time with no offset is read as UTC, the time zone today's
/// backend runs in. Of V8's other, older formats only a bare number is read (see `legacy_number`), as
/// the live feed hands `messages` its `since` as `String(since)`; the rest ("Nov 6 2026") are NaN.
fn date_parse(s: &str) -> f64 {
    fn digits(s: &[u8], at: &mut usize, n: usize) -> Option<i64> {
        let part = s.get(*at..*at + n)?;
        if !part.iter().all(u8::is_ascii_digit) {
            return None;
        }
        *at += n;
        std::str::from_utf8(part).ok()?.parse().ok()
    }
    fn eat(s: &[u8], at: &mut usize, c: u8) -> bool {
        if s.get(*at) == Some(&c) {
            *at += 1;
            true
        } else {
            false
        }
    }
    let parse = || -> Option<f64> {
        let b = s.as_bytes();
        let mut at = 0;
        let year = match b.first()? {
            b'+' | b'-' => {
                let negative = b[0] == b'-';
                at = 1;
                let y = digits(b, &mut at, 6)?;
                if negative && y == 0 {
                    return None;
                }
                if negative {
                    -y
                } else {
                    y
                }
            }
            _ => digits(b, &mut at, 4)?,
        };
        let (mut month, mut day) = (1, 1);
        if eat(b, &mut at, b'-') {
            month = digits(b, &mut at, 2)?;
            if eat(b, &mut at, b'-') {
                day = digits(b, &mut at, 2)?;
            }
        }
        if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
            return None;
        }
        let (mut h, mut m, mut sec, mut ms) = (0, 0, 0, 0.0);
        let mut offset = 0;
        if at < b.len() {
            if !(eat(b, &mut at, b'T') || eat(b, &mut at, b't')) {
                return None;
            }
            h = digits(b, &mut at, 2)?;
            if !eat(b, &mut at, b':') {
                return None;
            }
            m = digits(b, &mut at, 2)?;
            if eat(b, &mut at, b':') {
                sec = digits(b, &mut at, 2)?;
                if eat(b, &mut at, b'.') {
                    let start = at;
                    while b.get(at).is_some_and(u8::is_ascii_digit) {
                        at += 1;
                    }
                    if at == start {
                        return None;
                    }
                    let frac: String = std::str::from_utf8(&b[start..at]).ok()?.chars().take(3).collect();
                    ms = format!("{frac:0<3}").parse().ok()?;
                }
            }
            if at < b.len() {
                match b[at] {
                    b'Z' | b'z' => at += 1,
                    b'+' | b'-' => {
                        let sign = if b[at] == b'-' { -1 } else { 1 };
                        at += 1;
                        let oh = digits(b, &mut at, 2)?;
                        eat(b, &mut at, b':');
                        let om = digits(b, &mut at, 2)?;
                        if oh > 23 || om > 59 {
                            return None;
                        }
                        offset = sign * (oh * 60 + om);
                    }
                    _ => return None,
                }
            }
            if h > 24 || m > 59 || sec > 59 || (h == 24 && (m > 0 || sec > 0 || ms > 0.0)) {
                return None;
            }
        }
        if at != b.len() {
            return None;
        }
        let t = days_from_civil(year, month, day) as f64 * 86_400_000.0
            + ((h * 60 + m - offset) * 60 + sec) as f64 * 1000.0
            + ms;
        (t.abs() <= 8.64e15).then_some(t)
    };
    parse().or_else(|| legacy_number(s)).unwrap_or(f64::NAN)
}

/// Days since 1970 from a civil date (Howard Hinnant's `days_from_civil`), letting the day run on.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468 + (day - 1)
}

/// A bare number as `String(n)` writes one ("0", "12", "-3", "1.5"), the way V8's older date parser
/// reads it (dateparser.cc `DayComposer::Write`): its parts are a month and a day of 2001 when the first
/// could be a day, else a year and a month; a year under 100 is 19xx from 50, 20xx below; a sign is a
/// separator. So "0" is 1 January 2000 and "1.5" is 5 January 2001. Read as UTC, as today's backend runs.
fn legacy_number(s: &str) -> Option<f64> {
    let s = s.strip_prefix('-').unwrap_or(s);
    let (first, second) = match s.split_once('.') {
        Some((a, b)) => (a, Some(b)),
        None => (s, None),
    };
    let part = |p: &str| -> Option<i64> {
        if p.is_empty() || !p.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let p = p.trim_start_matches('0');
        // Past nine digits a part is no day, month or year a date can have.
        if p.len() > 9 {
            return None;
        }
        Some(if p.is_empty() { 0 } else { p.parse().ok()? })
    };
    let first = part(first)?;
    let second = match second {
        Some(p) => part(p)?,
        None => 1,
    };
    let is_day = |n: i64| (1..=31).contains(&n);
    let (mut year, month, day) = if is_day(first) { (1, first, second) } else { (first, second, 1) };
    if (0..=49).contains(&year) {
        year += 2000;
    } else if (50..=99).contains(&year) {
        year += 1900;
    }
    if !(1..=12).contains(&month) || !is_day(day) {
        return None;
    }
    let t = days_from_civil(year, month, day) as f64 * 86_400_000.0;
    (t.abs() <= 8.64e15).then_some(t)
}

/// Convex's `take(n)` refuses a count that is not a whole number.
fn whole(n: f64) -> AppResult<usize> {
    if n.fract() != 0.0 || n < 0.0 {
        return Err(AppError::Internal(anyhow::anyhow!("Argument `n` must be a non-negative integer, not {n}")));
    }
    Ok(n as usize)
}

/// A truthy number, or `otherwise`: `Number(x) || otherwise`.
fn number_or(n: f64, otherwise: f64) -> f64 {
    if n == 0.0 || n.is_nan() {
        otherwise
    } else {
        n
    }
}

/// TS: agentApi.ts:1532
pub fn messages(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, r, me, str(a, "project", TEXT_MAX)?)?;
    let limit = number_or(js_to_number(a.get("limit")), 30.0).clamp(1.0, 100.0);
    let since = match str(a, "since", TEXT_MAX)? {
        Some(s) => number_or(number_or(date_parse(s), js_to_number(a.get("since"))), 0.0),
        None => 0.0,
    };
    let ws = str_of(me, "workspaceId");
    // With no project named, read everywhere: the workspace's own channels and every project the agent can see.
    let mut scopes: Vec<Option<String>> = vec![project.as_ref().map(|p| id(p).to_owned())];
    if project.is_none() {
        let visible = visible_project_ids(ctx, r, me)?;
        for p in workspace_projects(r, ws, 200)? {
            if str_of(&p, "status") != "archived" && visible.has(id(&p)) {
                scopes.push(Some(id(&p).to_owned()));
            }
        }
    }
    let mut channels = Vec::new();
    for project_id in &scopes {
        let range = Index::get(Table::Channels, "by_workspaceId_and_projectId")?
            .eq("workspaceId", ws)
            .eq("projectId", project_id.as_deref().map_or(Value::Null, |p| json!(p)));
        channels.extend(decide(r.walk(&range, Order::Asc, None)?, 100));
    }
    let (viewer, _) = shown_to(me)?;
    let ac = access(ctx, r, me);
    let mut out: Vec<Visible<Doc>> = Vec::new();
    for c in &channels {
        if truthy(c.get("archivedAt")) || !ac.can(&Place::of(c), Feature::Chat, Level::View)? {
            continue;
        }
        let n = whole(limit)?;
        let here = |v: &Viewer, m: &Doc| in_workspace(v, m) && m.get("channelId") == c.get("_id");
        // With `since`, read only what is newer (an idle poll reads nothing); without, the latest few.
        let walk = if since != 0.0 {
            // `gt('_creationTime', since)`: after every row made at `since`, whatever its id.
            let after = Page { created: since, id: "~".into() };
            r.scan(Table::Messages, &[("channelId", c["_id"].clone())], Order::Asc, Some(after))?
        } else {
            r.scan(Table::Messages, &[("channelId", c["_id"].clone())], Order::Desc, None)?
        };
        out.extend(walk.visible_page(&viewer, &here, n).0);
    }
    out.sort_by(|x, y| created(x.get()).total_cmp(&created(y.get())));
    let max_text = js_to_number(a.get("max_text"));
    let max = (max_text > 0.0).then(|| max_text.min(20000.0));
    let n = limit as usize;
    // Catching up reads the earliest messages after `since`, so the next read can start from the last one
    // returned without skipping any; the latest few are read when there is no `since`.
    let kept: Vec<Visible<Doc>> = if since != 0.0 {
        out.into_iter().take(n).collect()
    } else {
        let skip = out.len().saturating_sub(n);
        out.into_iter().skip(skip).collect()
    };
    let look = Lookups::new(r);
    let rows = kept.into_iter().map(|m| try_map(m, |m| message_out(&m, &look, max))).collect::<AppResult<Vec<_>>>()?;
    Ok(list(rows))
}

/// TS: agentApi.ts:1565
pub fn thread(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let asked = need(a, "id")?;
    let no_thread = || fail("not_found", "No such thread");
    let root = if is_id_of(asked, Table::Messages) { r.get(Table::Messages, asked)? } else { None };
    let root = root.filter(|m| m.get("workspaceId") == me.get("workspaceId")).ok_or_else(no_thread)?;
    let channel = r.get(Table::Channels, str_of(&root, "channelId"))?;
    let ac = access(ctx, r, me);
    let Some(channel) = channel else { return Err(no_thread()) };
    if !ac.can(&Place::of(&channel), Feature::Chat, Level::View)? {
        return Err(no_thread());
    }
    let top = match root.get("parentId").and_then(Value::as_str).filter(|p| !p.is_empty()) {
        Some(p) => r.get(Table::Messages, p)?.ok_or_else(|| {
            AppError::Internal(anyhow::anyhow!("TypeError: the thread {p} of message {} is gone", id(&root)))
        })?,
        None => root,
    };
    let (viewer, _) = shown_to(me)?;
    let channel_id = channel["_id"].clone();
    let in_channel = |v: &Viewer, m: &Doc| in_workspace(v, m) && m.get("channelId") == Some(&channel_id);
    let top_id = top["_id"].clone();
    let replies_of = |v: &Viewer, m: &Doc| in_workspace(v, m) && m.get("parentId") == Some(&top_id);
    // The newest 200 replies, oldest first: the end of a long thread is what an agent needs.
    let mut replies = r
        .scan(Table::Messages, &[("parentId", top_id.clone())], Order::Desc, None)?
        .visible_page(&viewer, &replies_of, 200)
        .0;
    replies.reverse();
    let mut rows: Vec<Visible<Doc>> = check(&viewer, top, &in_channel).into_iter().collect();
    rows.extend(replies);
    let look = Lookups::new(r);
    let out = rows.into_iter().map(|m| try_map(m, |m| message_out(&m, &look, None))).collect::<AppResult<Vec<_>>>()?;
    Ok(list(out))
}

/* ------------------------------------------------------------------ issues */

/// Where a page of `issues` stopped: the last row it passed, in the walk's own order. `scope` ties it
/// to the filters it was made for. TS: agentApi.ts:416 IssueCursor
struct Cursor {
    p: String,
    s: usize,
    r: f64,
    t: f64,
    i: String,
}

fn quoted(s: &str) -> String {
    Value::String(s.to_owned()).to_string()
}

/// `JSON.stringify({ scope, p, s, r, t, i })`. TS: agentApi.ts:420 cursorAfter
fn cursor_after(i: &Doc, scope: &str) -> String {
    let s = STATUS.iter().position(|x| *x == str_of(i, "status")).map_or("-1".into(), |n| n.to_string());
    let mut parts = vec![
        format!("\"scope\":{}", quoted(scope)),
        format!("\"p\":{}", quoted(str_of(i, "projectId"))),
        format!("\"s\":{s}"),
    ];
    if let Some(rank) = i.get("rank") {
        parts.push(format!("\"r\":{}", js_json(rank)));
    }
    parts.push(format!("\"t\":{}", js_number_json(created(i))));
    parts.push(format!("\"i\":{}", quoted(id(i))));
    format!("{{{}}}", parts.join(","))
}

/// TS: agentApi.ts:425 issueCursor
fn issue_cursor(raw: Option<&Value>, scope: &str) -> AppResult<Option<Cursor>> {
    if !given(raw) {
        return Ok(None);
    }
    let bad = || fail("bad_request", "cursor is not one that issues returned. Start again without it.");
    let Some(Value::String(raw)) = raw else { return Err(bad()) };
    if js_len(raw) > 4000 {
        return Err(bad());
    }
    let c: Value = serde_json::from_str(raw).map_err(|_| bad())?;
    let Value::Object(c) = c else { return Err(bad()) };
    let text = |k: &str| c.get(k).and_then(Value::as_str);
    let (Some(cs), Some(p), Some(i)) = (text("scope"), text("p"), text("i")) else { return Err(bad()) };
    let s = c.get("s").and_then(Value::as_f64).filter(|s| s.fract() == 0.0 && *s >= 0.0 && *s < STATUS.len() as f64);
    let r = c.get("r").and_then(Value::as_f64);
    let t = c.get("t").and_then(Value::as_f64);
    let (Some(s), Some(r), Some(t)) = (s, r, t) else { return Err(bad()) };
    if cs != scope {
        return Err(fail("bad_request", "cursor was made for a different listing. Send the same project, folder, status, assignee, label and open as before, or start again without it."));
    }
    Ok(Some(Cursor { p: p.to_owned(), s: s as usize, r, t, i: i.to_owned() }))
}

/// The projects an issue listing may read, in workspace order. Projects the member cannot see are left
/// out before any paging. TS: agentApi.ts:352 issueProjects
fn issue_projects(ctx: &Ctx, r: &Read, me: &Doc, project: Option<&Doc>) -> AppResult<Vec<Doc>> {
    if let Some(p) = project {
        return Ok(vec![p.clone()]);
    }
    let ws = str_of(me, "workspaceId");
    match visible_project_ids(ctx, r, me)? {
        Projects::All => workspace_projects(r, ws, usize::MAX),
        Projects::Only(ids) => {
            let mut mine = Vec::new();
            for pid in ids {
                if let Some(p) = r.get(Table::Projects, &pid)?.filter(|p| str_of(p, "workspaceId") == ws) {
                    mine.push(p);
                }
            }
            let order = |p: &Doc| p.get("order").and_then(Value::as_f64).unwrap_or(0.0);
            mine.sort_by(|x, y| order(x).total_cmp(&order(y)));
            Ok(mine)
        }
    }
}

fn rank(i: &Doc) -> f64 {
    i.get("rank").and_then(Value::as_f64).unwrap_or(f64::NAN)
}

/// TS: agentApi.ts:1638
pub fn issues(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, r, me, str(a, "project", TEXT_MAX)?)?;
    let assignee = member_for(r, me, str(a, "assignee", TEXT_MAX)?)?;
    let status = status_arg(a)?;
    let open = flag(a, "open", true)?;
    // Labels are matched whole and in any case.
    let label = str(a, "label", 100)?.map(|l| js_trim(l).to_lowercase()).filter(|l| !l.is_empty());
    let ac = access(ctx, r, me);
    let folder = folder_for(&ac, project.as_ref(), str(a, "folder", 200)?)?;
    // A cursor only means something for the listing it came from.
    let mut scope = vec![
        me["_id"].clone(),
        project.as_ref().map_or(Value::Null, |p| p["_id"].clone()),
        assignee.as_ref().map_or(Value::Null, |m| m["_id"].clone()),
        status.map_or(Value::Null, |s| json!(s)),
        json!(open),
        folder.as_ref().map_or(Value::Null, |f| f["_id"].clone()),
    ];
    if let Some(l) = &label {
        scope.push(json!(l));
    }
    let scope = Value::Array(scope).to_string();
    let at = issue_cursor(a.get("cursor"), &scope)?;
    let closed = |s: &str| s == "done" || s == "canceled";
    let wanted = |i: &Doc| {
        let s = str_of(i, "status");
        let by_status = match status {
            Some(want) => s == want,
            None => !open || !closed(s),
        };
        by_status
            && folder.as_ref().is_none_or(|f| i.get("folderId") == f.get("_id"))
            && label.as_ref().is_none_or(|l| {
                i.get("labels")
                    .and_then(Value::as_array)
                    .is_some_and(|ls| ls.iter().filter_map(Value::as_str).any(|x| x.to_lowercase() == *l))
            })
    };
    // The walk's order, which a cursor resumes: projects in their order, then status, then rank (or, for an
    // assignee, creation order). Rows the cursor has passed are skipped.
    let passed = |i: &Doc, at: &Cursor| created(i) < at.t || (created(i) == at.t && id(i) <= at.i.as_str());
    let (viewer, _) = shown_to(me)?;
    // `last` is the row the walk has judged most recently: a page stopped by the read budget (all refused
    // rows) resumes after it.
    let last: RefCell<Option<Doc>> = RefCell::new(None);
    let keep = |i: &Doc| -> AppResult<bool> {
        *last.borrow_mut() = Some(i.clone());
        Ok(wanted(i) && ac.can(&Place::of(i), Feature::Issues, Level::View)?)
    };
    let mut take = Take::new(&viewer, ISSUES_PAGE, READ_LIMIT);
    if let Some(assignee) = &assignee {
        // TS walks by_projectId_and_assigneeId when a project is named. This store has only the workspace's
        // index; the project's issues in it are the same rows in the same order.
        let range = Index::get(Table::Issues, "by_workspaceId_and_assigneeId")?
            .eq("workspaceId", str_of(me, "workspaceId"))
            .eq("assigneeId", id(assignee));
        let project_id = project.as_ref().map(|p| p["_id"].clone());
        let walk = r.walk(&range, Order::Asc, None)?.filter(|i| {
            project_id.as_ref().is_none_or(|p| i.get("projectId") == Some(p))
                && at.as_ref().is_none_or(|at| created(i) >= at.t && !passed(i, at))
        });
        take.feed(walk, &keep)?;
    } else {
        let mut reached = at.is_none();
        for p in issue_projects(ctx, r, me, project.as_ref())? {
            if take.done() {
                break;
            }
            if !reached && at.as_ref().is_some_and(|at| id(&p) != at.p) {
                continue;
            }
            reached = true;
            // A project whose issues this agent cannot view is not read at all.
            if ac.perms(Some(id(&p)))?.get(Feature::Issues) < Level::View {
                continue;
            }
            for (n, s) in STATUS.iter().enumerate() {
                if take.done() {
                    break;
                }
                let skip = match status {
                    Some(want) => *s != want,
                    None => open && closed(s),
                };
                if skip {
                    continue;
                }
                let at_here = at.as_ref().filter(|at| at.p == id(&p));
                if at_here.is_some_and(|at| n < at.s) {
                    continue;
                }
                let here = at_here.filter(|at| at.s == n);
                let mut range = Index::get(Table::Issues, "by_projectId_and_status_and_rank")?
                    .eq("projectId", id(&p))
                    .eq("status", *s);
                if let Some(at) = here {
                    range = range.gte("rank", json!(at.r));
                }
                let walk = r
                    .walk(&range, Order::Asc, None)?
                    .filter(|i| here.is_none_or(|at| rank(i) > at.r || !passed(i, at)));
                take.feed(walk, &keep)?;
            }
        }
        if !reached && !take.done() {
            return Err(fail(
                "bad_request",
                "That cursor points at a project that is not in this listing any more. Start again without it.",
            ));
        }
    }
    let (found, truncated) = take.finish();
    // A full page ended on a row it did not return (the next visible one), so it resumes after its last.
    let resume_after =
        if found.len() == ISSUES_PAGE { found.last().map(|i| i.get().clone()) } else { last.into_inner() };
    let next = match (truncated, resume_after) {
        (true, Some(i)) => json!(cursor_after(&i, &scope)),
        _ => Value::Null,
    };
    let rows = found
        .into_iter()
        .map(|i| {
            try_map(i, |i| {
                let mut o = issue_out(r, &i, &ac)?;
                if let Value::Object(m) = &mut o {
                    m.remove("description");
                }
                Ok(o)
            })
        })
        .collect::<AppResult<Vec<_>>>()?;
    Ok(Answer(Visible::empty()).with("issues", list(rows)).text("nextCursor", next).done())
}

/// TS: hub/convex/agentApi.ts:1719
pub fn issue(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let asked = issue_ref(a)?;
    let ac = access(ctx, r, me);
    let i = issue_for(r, &ac, me, asked)?;
    let (viewer, _) = shown_to(me)?;
    let Some(i) = allowed(&viewer, i, true) else {
        return Err(fail("not_found", format!("No issue \"{asked}\". Use a key like VAL-12.")));
    };
    let issue_id = i.get()["_id"].clone();
    let walk = r.scan(Table::IssueActivity, &[("issueId", issue_id.clone())], Order::Asc, None)?;
    let failed = RefCell::new(None);
    // Activity belongs to its issue and carries no workspaceId of its own.
    let belongs = |_: &Viewer, entry: &Doc| {
        entry.get("issueId") == Some(&issue_id)
            && super::super::issues::visible_family_activity(r, &ac, entry).unwrap_or_else(|e| {
                *failed.borrow_mut() = Some(e);
                false
            })
    };
    let (activity, _) = super::super::scan::take_visible(
        walk.take_while(|_| failed.borrow().is_none()),
        &viewer,
        200,
        &belongs,
        Some(1000),
    );
    if let Some(error) = failed.into_inner() {
        return Err(error);
    }
    let project_key = r.get(Table::Projects, str_of(i.get(), "projectId"))?.and_then(|p| p.get("key").cloned());
    let mut activity_out = Vec::new();
    for x in activity {
        activity_out.push(try_map(x, |x| {
            let by = match x.get("github").filter(|g| truthy(Some(g))) {
                Some(g) => {
                    let login = g.get("login").filter(|l| !l.is_null()).and_then(Value::as_str).unwrap_or("someone");
                    Some(json!(format!("{login} on GitHub")))
                }
                None => super::shapes::name_of(r, x.get("authorId").and_then(Value::as_str))?,
            };
            let mut o = Map::new();
            if let Some(by) = by {
                o.insert("by".into(), by);
            }
            if let Some(k) = x.get("kind") {
                o.insert("kind".into(), k.clone());
            }
            if let Some(t) = x.get("body") {
                o.insert("text".into(), t.clone());
            }
            o.insert("at".into(), json!(iso(created(&x))?));
            Ok(Value::Object(o))
        })?);
    }
    let children = if truthy(i.get().get("children")) {
        super::super::issues::visible_children(r, &ac, i.get())?
    } else {
        Vec::new()
    };
    let checklist = has_checklist(i.get()).then(|| checklist_out(r, i.get())).transpose()?;
    let shown = try_map(i, |i| {
        let mut o = issue_out(r, &i, &ac)?;
        if let Value::Object(m) = &mut o {
            m.extend(github_of(r, &i)?);
            // pinsForAgent adds the issue's dev mode pins and screenshots.
            m.extend(crate::functions::devmode::pins_for_agent(ctx, r, &i)?.as_object().cloned().unwrap());
            if !children.is_empty() {
                let key = super::shapes::template(project_key.as_ref());
                let rows = children
                    .iter()
                    .map(|c| {
                        json!({
                            "key": format!("{key}-{}", super::shapes::template(c.get("number"))),
                            "title": c["title"], "status": c["status"],
                        })
                    })
                    .collect();
                m.insert("sub_issues".into(), Value::Array(rows));
            }
            if let Some(c) = checklist {
                m.insert("checklist".into(), c);
            }
        }
        Ok(o)
    })?;
    let answer = Answer(shown.map(|o| match o {
        Value::Object(m) => m,
        _ => Map::new(),
    }))
    .with("activity", list(activity_out));
    Ok(answer.done())
}

/// A project's connected GitHub repositories (docs/github.md), so an agent knows where the code is.
/// TS: agentApi.ts:637-641 (reposOf)
fn repos_of(r: &Read, project_id: &str) -> AppResult<Vec<Value>> {
    Ok(project_repos(r, project_id)?
        .iter()
        .map(|x| {
            let mut o = Map::new();
            if let Some(name) = x.get("fullName") {
                o.insert("repo".into(), name.clone());
            }
            o.insert("url".into(), json!(format!("https://github.com/{}", template(x.get("fullName")))));
            if let Some(branch) = x.get("defaultBranch") {
                o.insert("default_branch".into(), branch.clone());
            }
            Value::Object(o)
        })
        .collect())
}

/// An issue's repositories and linked GitHub work, left out when there is none. TS: agentApi.ts:643-660 (githubOf)
fn github_of(r: &Read, i: &Doc) -> AppResult<Map<String, Value>> {
    let repos = repos_of(r, str_of(i, "projectId"))?;
    let links = links_of(r, id(i))?;
    let mut out = Map::new();
    if repos.is_empty() && links.is_empty() {
        return Ok(out);
    }
    let github = links
        .into_iter()
        .map(|l| {
            let mut o = Map::new();
            let kind = if l.kind == "pull" { "pull_request".to_owned() } else { l.kind };
            o.insert("kind".into(), json!(kind));
            let at = match l.number {
                Some(n) => format!("{}#{}", l.repo, js_number_text(n)),
                None => format!("{}@{}", l.repo, l.sha.as_deref().map_or("undefined", |s| js_slice(s, 7))),
            };
            o.insert("ref".into(), json!(at));
            o.insert("title".into(), json!(l.title));
            o.insert("url".into(), json!(l.url));
            for (k, v) in [("state", l.state), ("branch", l.branch), ("checks", l.checks), ("author", l.author)] {
                if let Some(v) = v.filter(|v| !v.is_empty()) {
                    o.insert(k.into(), json!(v));
                }
            }
            Value::Object(o)
        })
        .collect();
    out.insert("repos".into(), Value::Array(repos));
    out.insert("github".into(), Value::Array(github));
    Ok(out)
}

/* ------------------------------------------------------------------ projects and members */

/// TS: agentApi.ts:2014
pub fn projects(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let visible = visible_project_ids(ctx, r, me)?;
    let (viewer, _) = shown_to(me)?;
    let archived_too = a.get("include_archived") == Some(&Value::Bool(true));
    let mut take = Take::new(&viewer, 500, usize::MAX);
    let all = workspace_projects(r, str_of(me, "workspaceId"), usize::MAX)?;
    take.feed(Walk::new(all.into_iter()), &|p| {
        Ok(visible.has(id(p)) && (str_of(p, "status") != "archived" || archived_too))
    })?;
    let rows = take.finish().0;
    let out = rows
        .into_iter()
        .map(|p| {
            try_map(p, |p| {
                let mut o = Map::new();
                for (k, from) in [
                    ("id", "_id"),
                    ("name", "name"),
                    ("key", "key"),
                    ("status", "status"),
                    ("description", "description"),
                ] {
                    if let Some(v) = p.get(from) {
                        o.insert(k.into(), v.clone());
                    }
                }
                let repos = repos_of(r, id(&p))?;
                if !repos.is_empty() {
                    o.insert("repos".into(), Value::Array(repos));
                }
                Ok(Value::Object(o))
            })
        })
        .collect::<AppResult<Vec<_>>>()?;
    Ok(list(out))
}

/// TS: agentApi.ts:2057, with lib/access.ts:99 currentMembers: those not removed or archived, 500 of
/// each kind.
pub fn members(ctx: &Ctx, r: &Read, me: &Doc, _: &Args) -> AppResult<Visible<Value>> {
    let (viewer, _) = shown_to(me)?;
    // A guest's own connection sees who the guest sees in the app.
    let directory = if str_of(me, "kind") == "human" { directory_of(ctx, r, me)? } else { None };
    let ws = str_of(me, "workspaceId");
    let mut out = Vec::new();
    for kind in ["human", "agent"] {
        let walk = r.scan(Table::Members, &[("workspaceId", json!(ws)), ("kind", json!(kind))], Order::Asc, None)?;
        let current = walk.filter(|m| m.get("removed") != Some(&Value::Bool(true)) && m.get("archivedAt").is_none());
        let mut take = Take::new(&viewer, 500, usize::MAX);
        take.feed(current, &|m| directory.as_ref().map_or(Ok(true), |d| d.sees(ctx, r, m)))?;
        for m in take.finish().0 {
            out.push(m.map(|m| {
                let mut o = Map::new();
                if let Some(name) = m.get("name") {
                    o.insert("name".into(), name.clone());
                }
                o.insert("kind".into(), json!(kind));
                if let Some(role) = m.get("role") {
                    o.insert("role".into(), role.clone());
                }
                Value::Object(o)
            }));
        }
    }
    Ok(list(out))
}

/// List the folders the agent may see, in one project or every project. TS: agentApi.ts:2169
pub fn folders(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, r, me, str(a, "project", TEXT_MAX)?)?;
    let ac = access(ctx, r, me);
    let visible = visible_project_ids(ctx, r, me)?;
    let folders = ac.folders()?;
    let (viewer, _) = shown_to(me)?;
    let mut names: HashMap<String, String> = HashMap::new();
    let mut rows = Vec::new();
    for f in folders.iter() {
        let project_id = str_of(f, "projectId");
        if project.as_ref().is_some_and(|p| project_id != id(p)) || !visible.has(project_id) || !ac.open(Some(id(f)))? {
            continue;
        }
        let Some(folder) = check(&viewer, f.clone(), &in_workspace) else { continue };
        let name = match names.entry(project_id.to_owned()) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => entry
                .insert(r.get(Table::Projects, project_id)?.map(|p| str_of(&p, "name").to_owned()).unwrap_or_default()),
        };
        let path = crate::access::folder_path(&folders, Some(id(f)));
        let key = format!("{name} {}", path.as_deref().unwrap_or("undefined"));
        rows.push((
            key,
            folder.map(|f| {
                let mut o = Map::new();
                o.insert("id".into(), f["_id"].clone());
                if let Some(path) = path {
                    o.insert("path".into(), json!(path));
                }
                o.insert("project".into(), json!(name));
                if truthy(f.get("restrictedTo")) {
                    o.insert("restricted".into(), json!(true));
                }
                Value::Object(o)
            }),
        ));
    }
    rows.sort_by(|(a, _), (b, _)| krnl_core::collate::locale_compare(a, b));
    let rows = rows.into_iter().map(|(_, row)| row).collect();
    Ok(list(rows))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_parse_as_v8_parses_them() {
        assert_eq!(date_parse("2026-11-06T05:36:00.123456Z"), 1_793_943_360_123.0);
        assert_eq!(date_parse("2026-11-06t05:36Z"), 1_793_943_360_000.0);
        assert_eq!(date_parse("2026-11-06T05:36+0100"), 1_793_939_760_000.0);
        assert_eq!(date_parse("2026-11-06T05:36+01:00"), 1_793_939_760_000.0);
        assert_eq!(date_parse("2026"), 1_767_225_600_000.0);
        assert_eq!(date_parse("2026-11"), 1_793_491_200_000.0);
        assert_eq!(date_parse("+002026-11-06"), 1_793_923_200_000.0);
        assert_eq!(date_parse("2026-02-30"), 1_772_409_600_000.0);
        assert!(date_parse("2026-11-06T24:00:01").is_nan());
        assert!(date_parse("2026-13-01").is_nan());
        assert!(date_parse("2026-11-06T05:60").is_nan());
        assert!(date_parse("1762400000000").is_nan());
    }

    /// What `Date.parse` answered for each in Node (V8), with TZ=UTC.
    #[test]
    fn bare_numbers_parse_as_v8s_older_parser_reads_them() {
        let v8 = [
            ("0", 946684800000.0),
            ("1", 978307200000.0),
            ("12", 1007164800000.0),
            ("13", f64::NAN),
            ("31", f64::NAN),
            ("32", 1956528000000.0),
            ("49", 2493072000000.0),
            ("50", -631152000000.0),
            ("99", 915148800000.0),
            ("100", -59011459200000.0),
            ("2024", 1704067200000.0),
            ("-1", 978307200000.0),
            ("-12", 1007164800000.0),
            ("-13", f64::NAN),
            ("-50", -631152000000.0),
            ("-12345", 327403382400000.0),
            ("0.5", 957139200000.0),
            ("1.5", 978652800000.0),
            ("1.05", 978652800000.0),
            ("1.32", f64::NAN),
            ("2.31", 983577600000.0),
            ("12.5", 1007510400000.0),
            ("13.5", f64::NAN),
            ("32.5", 1966982400000.0),
            ("32.13", f64::NAN),
            ("0.0", f64::NAN),
            ("50.12", -602294400000.0),
            ("100.5", -59001091200000.0),
            ("123456789", f64::NAN),
            ("275760", 8639977881600000.0),
            ("275760.9", 8639998963200000.0),
            ("275761", f64::NAN),
            ("1762400000000", f64::NAN),
            ("1762400000000.5", f64::NAN),
            ("1e+21", f64::NAN),
            ("5e-7", f64::NAN),
        ];
        for (s, want) in v8 {
            let got = date_parse(s);
            assert!(got == want || (got.is_nan() && want.is_nan()), "{s}: {got}, V8 {want}");
        }
    }

    #[test]
    fn a_cursor_is_the_json_today_writes() {
        let i: Doc = serde_json::from_value(json!({
            "_id": "i1", "_creationTime": 1762400000000.5, "projectId": "p1", "status": "todo", "rank": 2.0
        }))
        .unwrap();
        assert_eq!(cursor_after(&i, "[1]"), r#"{"scope":"[1]","p":"p1","s":2,"r":2,"t":1762400000000.5,"i":"i1"}"#);
        let back = issue_cursor(Some(&json!(cursor_after(&i, "[1]"))), "[1]").unwrap().unwrap();
        assert_eq!((back.p.as_str(), back.s, back.r, back.t, back.i.as_str()), ("p1", 2, 2.0, 1762400000000.5, "i1"));
        let e = issue_cursor(Some(&json!(cursor_after(&i, "[1]"))), "[2]").err().unwrap();
        assert!(e.to_string().starts_with("cursor was made for a different listing."));
        assert!(issue_cursor(Some(&json!("{}")), "[1]").is_err());
        assert!(issue_cursor(Some(&json!(7)), "[1]").is_err());
        assert!(issue_cursor(Some(&json!("")), "[1]").unwrap().is_none());
    }
}
