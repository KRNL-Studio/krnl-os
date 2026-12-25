//! Issues: a project's list and board, one issue with its family, activity, "Done when" list and earlier
//! descriptions, and making, changing, moving and triaging them. Ports of hub/convex/issues.ts with
//! lib/issueActivity.ts, lib/subIssues.ts, lib/scan.ts and shared/checklist.ts, plus the empty answers the issue pages
//! need from GitHub and dev mode.
//!
//! Who may read and change an issue is the access model's answer (crate::access): the project's perms, and nothing
//! at all inside a folder that shuts the caller out. Who hears of a change is told in their inbox (notify.rs): a
//! new assignee, whoever filed an issue when it is done, and those a comment mentions or is for. An agent given an
//! issue or mentioned in a comment is put to work too (lib/agentHooks.ts `onAgentAddressed`).
//!
//! The agent API makes and changes issues through the same member-level helpers as the app (`create_issue`,
//! `update_issue`, `move_issue_for`, `check_item`, `comment_on`, and `lands_in`, `triage_is_on`, `valid_priority_of`
//! and `shown` to check first), each taking the acting member, so an agent gets exactly the rules a person gets.

use std::cell::{Cell, RefCell};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};

use krnl_core::access::{check, Viewer, Visible, Walk};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, IndexRange, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::agent_api::shapes::plain;
use super::agent_hooks::{on_agent_addressed, on_agent_given_issues, Addressed};
use super::args::{args, id_arg, nullable, optional};
use super::duplicates::{likeliest, words_of};
use super::js::{js_len, js_number, js_number_text, js_slice, js_space, js_trim, truthy};
use super::notify::{acting_runs, notify, notify_routed, operator, signed, Notice};
use super::paging::{page_desc, paginated, PageOpts};
use super::people::{mention_ids, People};
use super::reviews::{assert_no_blocking_findings, review_rules_of};
use super::session_route::{session_for, About};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access, ask_page, assert_can_at, current_members, directory_of, in_workspace, is_admin, require_member,
    seen_member, viewer_for, visible_folder, visible_project_ids, Access, Feature, Level, Perms, Place,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("issues:list", Run::Query(list)),
    ("issues:mine", Run::Query(mine)),
    ("issues:openCounts", Run::Query(open_counts)),
    ("issues:get", Run::Query(get)),
    ("issues:keys", Run::Query(keys)),
    ("issues:children", Run::Query(children)),
    ("issues:parentChoices", Run::Query(parent_choices)),
    ("issues:duplicateChoices", Run::Query(duplicate_choices)),
    ("issues:assignable", Run::Query(assignable)),
    ("issues:activity", Run::Query(activity)),
    ("issues:descriptionHistory", Run::Query(description_history)),
    ("issues:create", Run::Mutation(create)),
    ("issues:update", Run::Mutation(update)),
    ("issues:move", Run::Mutation(move_issue)),
    ("issues:check", Run::Mutation(check_done_when)),
    ("issues:triage", Run::Mutation(triage)),
    ("issues:comment", Run::Mutation(comment)),
];

/// Every status an issue can have. What walks them all takes them from here, so a new one is never missed.
pub(crate) const STATUSES: [&str; 7] = ["triage", "backlog", "todo", "in_progress", "in_review", "done", "canceled"];
pub(crate) const PRIORITY_LABEL: [&str; 5] = ["No priority", "Urgent", "High", "Medium", "Low"];
/// Closed issues shown per column until the reader asks for more.
const CLOSED_PAGE: f64 = 200.0;
/// Closed issues counted per column; past this the count says "at least".
const CLOSED_COUNT_MAX: usize = 5000;
const OPEN_MAX: usize = 1000;
/// Open issues counted for a project's line in the list of projects, which says "99+" past 99.
const OPEN_COUNT_MAX: usize = 100;
/// Rows read per status before a listing stops looking, however few of them pass the filter.
const READ_MAX: usize = 5000;
/// Labels offered to filter by.
const LABEL_CHOICES: usize = 100;
pub(crate) const LABEL_MAX: usize = 30;
pub(crate) const LABELS_MAX: usize = 10;
/// The most sub-issues one issue can have.
const CHILDREN_MAX: usize = 100;
/// Open issues My issues shows.
const MINE_MAX: usize = 500;
/// Issues offered as a parent.
const PARENT_CHOICES: usize = 200;
/// Issues offered as the one a finding in Triage duplicates.
const DUPLICATE_CHOICES: usize = 200;
/// Members read per kind when offering whom to assign.
const ASSIGNABLE_READ: usize = 1000;
/// Earlier descriptions kept per issue.
const DESCRIPTIONS_KEPT: usize = 50;

fn status_label(s: &str) -> &'static str {
    match s {
        "triage" => "Triage",
        "backlog" => "Backlog",
        "todo" => "Todo",
        "in_progress" => "In progress",
        "in_review" => "In review",
        "done" => "Done",
        _ => "Canceled",
    }
}

pub(crate) fn is_closed(status: &str) -> bool {
    status == "done" || status == "canceled"
}

/// A status as the validator takes it (schema.ts issueStatus): anything else is refused before the function runs.
pub(crate) fn status_arg(s: &str) -> AppResult<&'static str> {
    STATUSES.into_iter().find(|x| *x == s).ok_or_else(|| AppError::BadArgs(format!("{s:?} is not an issue status")))
}

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

fn conflict(message: impl Into<String>) -> AppError {
    AppError::app("conflict", message)
}

/* ------------------------------------------------------------------ fields and values */

fn f64_of(d: &Doc, field: &str) -> Option<f64> {
    d.get(field).and_then(Value::as_f64)
}

/// A field that is set: present and not null.
fn opt_str<'d>(d: &'d Doc, field: &str) -> Option<&'d str> {
    d.get(field).and_then(Value::as_str)
}

fn is_set(d: &Doc, field: &str) -> bool {
    d.get(field).is_some_and(|v| !v.is_null())
}

fn removed(m: &Doc) -> bool {
    m.get("removed") == Some(&Value::Bool(true))
}

/// Labels as `localeCompare` orders them, near enough for labels (which are lower case): spaces, then punctuation and
/// symbols in the order ICU's root collation gives them, then digits, then letters.
fn locale_cmp(a: &str, b: &str) -> Ordering {
    const PUNCTUATION: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    let key = |c: char| match c {
        c if c.is_whitespace() => (0, 0, c),
        c if c.is_numeric() => (2, 0, c),
        c if c.is_alphabetic() => (3, 0, c),
        c => (1, PUNCTUATION.find(c).unwrap_or(PUNCTUATION.len()), c),
    };
    a.chars().map(key).cmp(b.chars().map(key))
}

fn labels_of(issue: &Doc) -> Vec<&str> {
    issue
        .get("labels")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

/// An issue's key in a project: `LAU-12`.
pub(crate) fn key_of(project: &Doc, issue: &Doc) -> String {
    format!(
        "{}-{}",
        str_of(project, "key"),
        f64_of(issue, "number").map(js_number_text).unwrap_or_else(|| "undefined".into())
    )
}

/// An issue's key, its project read for it (lib/subIssues.ts keyOf).
pub(crate) fn key_of_issue(r: &Read, issue: &Doc) -> AppResult<String> {
    let project = r.get(Table::Projects, str_of(issue, "projectId"))?;
    let mut key = key_of(project.as_ref().unwrap_or(&Doc::new()), issue);
    if project.is_none() {
        key.insert(0, '?');
    }
    Ok(key)
}

/* ------------------------------------------------------------------ who may do what */

/// `assertCanAt(ctx, me, issue, 'issues', need, noun)`: refused below `need` where the issue is filed, and not
/// there at all inside a folder that shuts the member out.
fn need_at(ctx: &Ctx, r: &Read, me: &Doc, issue: &Doc, need: Level, noun: &str) -> AppResult<()> {
    assert_can_at(ctx, r, me, &Place::of(issue), Feature::Issues, need, noun)
}

/// A project the caller may read issues in, with their membership, their perms there and their access
/// (issues.ts readableProject).
pub(super) struct Readable<'a> {
    viewer: Viewer,
    me: Visible<Doc>,
    pub(super) project: Visible<Doc>,
    perms: Perms,
    pub(super) ac: Access<'a>,
}

// TS: hub/convex/issues.ts:53
pub(super) fn readable_project<'a>(
    ctx: &'a Ctx<'a>,
    r: &'a Read<'a>,
    project_id: &str,
) -> AppResult<Option<Readable<'a>>> {
    let Some(project) = r.get(Table::Projects, project_id)? else { return Ok(None) };
    let Some((viewer, me)) = seen_member(ctx, r, str_of(&project, "workspaceId"))? else { return Ok(None) };
    let ac = access(ctx, r, me.get());
    let perms = ac.perms(Some(project_id))?;
    if perms.issues < Level::View {
        return Ok(None);
    }
    let Some(project) = check(&viewer, project, &in_workspace) else { return Ok(None) };
    Ok(Some(Readable { viewer, me, project, perms, ac }))
}

/// Where an issue the caller may see is, and its title (`Read::place`): enough for what hangs on it. Its project is
/// readable and its folder lets them in (`readableProject`, then `r.ac.open(issue.folderId)`, as get, children and the
/// rest ask it).
// TS: hub/convex/issues.ts:250
pub(super) fn readable_issue<'a>(
    ctx: &'a Ctx<'a>,
    r: &'a Read<'a>,
    issue_id: &str,
) -> AppResult<Option<(Readable<'a>, Visible<Doc>)>> {
    seen_issue(ctx, r, r.place(Table::Issues, issue_id)?)
}

/// The whole of an issue the caller may see.
fn whole_issue<'a>(
    ctx: &'a Ctx<'a>,
    r: &'a Read<'a>,
    issue_id: &str,
) -> AppResult<Option<(Readable<'a>, Visible<Doc>)>> {
    seen_issue(ctx, r, r.one(Table::Issues, issue_id)?)
}

fn seen_issue<'a>(
    ctx: &'a Ctx<'a>,
    r: &'a Read<'a>,
    issue: Option<Doc>,
) -> AppResult<Option<(Readable<'a>, Visible<Doc>)>> {
    let Some(issue) = issue else { return Ok(None) };
    let Some(p) = readable_project(ctx, r, str_of(&issue, "projectId"))? else { return Ok(None) };
    if !p.ac.open(opt_str(&issue, "folderId"))? {
        return Ok(None);
    }
    let Some(issue) = check(&p.viewer, issue, &in_workspace) else { return Ok(None) };
    Ok(Some((p, issue)))
}

/* ------------------------------------------------------------------ walking indexes */

fn index(table: Table, name: &str) -> AppResult<&'static Index> {
    Ok(Index::get(table, name)?)
}

/// A board column: a project's issues in one status, by rank.
fn column(project_id: &str, status: &str) -> AppResult<IndexRange> {
    Ok(index(Table::Issues, "by_projectId_and_status_and_rank")?.eq("projectId", project_id).eq("status", status))
}

/// Rows a change reads along an index for its own bookkeeping (a column's ranks, a parent's sub-issues): up to `n`
/// that `keep` takes. They go into no reply, so no viewer's access applies.
fn walk_for_change(
    r: &Read,
    range: &IndexRange,
    order: Order,
    n: usize,
    keep: impl Fn(&Doc) -> bool,
) -> AppResult<Vec<Doc>> {
    let anyone = Viewer { user_id: String::new(), memberships: HashMap::new() };
    let (rows, _) = r.walk(range, order, None)?.visible_page(&anyone, &|_: &Viewer, d: &Doc| keep(d), n);
    Ok(rows.into_iter().map(Visible::into_inner).collect())
}

/// What `collect_visible` found.
struct Collected {
    rows: Vec<Visible<Doc>>,
    /// More rows that pass may follow.
    truncated: bool,
    /// How many rows passed, counted up to `count_to`.
    total: usize,
    /// Counting stopped before the walk ended.
    capped: bool,
}

/// issues.ts collectVisible (and lib/scan.ts takeVisible, without `count_to`): walks in order, keeping up to `limit`
/// of the rows `keep` takes. With `count_to` it reads on past the limit to count them, up to that many. At most
/// `budget` rows are read, so a filter few rows pass cannot walk a whole column. `keep` sees exactly the rows today's
/// backend reaches, as it counts labels as it goes.
fn collect_visible<I: Iterator<Item = Doc>>(
    walk: Walk<I>,
    viewer: &Viewer,
    limit: usize,
    keep: &dyn Fn(&Viewer, &Doc) -> bool,
    count_to: Option<usize>,
    budget: usize,
) -> Collected {
    // Today's `countTo` is read as a truth: counting to 0 is not counting.
    let count_to = count_to.filter(|c| *c > 0);
    let read = Cell::new(0);
    let total = Cell::new(0);
    let out_of_budget = Cell::new(false);
    let past_end = |total: usize| total > limit && count_to.is_none_or(|c| total > c);
    let take = |v: &Viewer, d: &Doc| {
        if !keep(v, d) {
            return false;
        }
        total.set(total.get() + 1);
        total.get() <= limit
    };
    let stop = |_: &Doc| {
        if past_end(total.get()) {
            return true;
        }
        read.set(read.get() + 1);
        out_of_budget.set(read.get() > budget);
        out_of_budget.get()
    };
    let (rows, _) = walk.visible_until(viewer, &take, usize::MAX, stop);
    let total = total.get();
    if out_of_budget.get() {
        Collected { rows, truncated: true, total, capped: count_to.is_some() }
    } else if past_end(total) {
        Collected { rows, truncated: true, total: total - 1, capped: count_to.is_some() }
    } else {
        Collected { truncated: total > rows.len(), rows, total, capped: false }
    }
}

/// An answer that is a list, empty for a caller who may not see what it is about.
fn no_rows() -> Visible<Value> {
    Visible::<Vec<Value>>::empty().map(Value::Array)
}

/// An issue as its family shows it (issues.ts `family`): `{ _id, key, title, status }`.
fn family(issue: &Doc, key: String) -> Doc {
    let mut o = Doc::new();
    for k in ["_id", "status", "title"] {
        if let Some(v) = issue.get(k) {
            o.insert(k.into(), v.clone());
        }
    }
    o.insert("key".into(), json!(key));
    o
}

/* ------------------------------------------------------------------ the list */

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct FilterArgs {
    #[serde(default, deserialize_with = "optional")]
    labels: Option<Vec<String>>,
    #[serde(default, deserialize_with = "optional")]
    priorities: Option<Vec<f64>>,
    #[serde(default, deserialize_with = "optional")]
    statuses: Option<Vec<String>>,
}

/// A filter in its one plain form (shared/issueView.ts cleanFilter): lower-case labels, known priorities and
/// statuses, each once, in a fixed order.
struct Filter {
    labels: Vec<String>,
    priorities: Vec<i64>,
    statuses: Vec<&'static str>,
}

fn clean_filter(f: Option<FilterArgs>) -> AppResult<Filter> {
    let f = f.unwrap_or_default();
    // The validator takes only known statuses (v.array(issueStatus)), so an unknown one never reaches cleanFilter.
    for s in f.statuses.iter().flatten() {
        status_arg(s)?;
    }
    let mut labels: Vec<String> = Vec::new();
    for l in f.labels.unwrap_or_default() {
        let l = js_trim(&l).to_lowercase();
        if !l.is_empty() && js_len(&l) <= 64 && !labels.contains(&l) {
            labels.push(l);
        }
    }
    labels.sort();
    labels.truncate(20);
    let mut priorities: Vec<i64> = f
        .priorities
        .unwrap_or_default()
        .into_iter()
        .filter(|p| p.fract() == 0.0 && (0.0..5.0).contains(p))
        .map(|p| p as i64)
        .collect();
    priorities.sort_unstable();
    priorities.dedup();
    let asked = f.statuses.unwrap_or_default();
    let statuses = STATUSES.into_iter().filter(|s| asked.iter().any(|a| a == s)).collect();
    Ok(Filter { labels, priorities, statuses })
}

/// A stored priority as one of the known levels; anything else counts as none.
fn priority_level(issue: &Doc) -> i64 {
    match f64_of(issue, "priority") {
        Some(p) if p.fract() == 0.0 && (0.0..5.0).contains(&p) => p as i64,
        _ => 0,
    }
}

/// Whether an issue passes the filter: every part that is set must match, and within a part any value will do.
fn matches(issue: &Doc, f: &Filter) -> bool {
    if !f.statuses.is_empty() && !f.statuses.contains(&str_of(issue, "status")) {
        return false;
    }
    if !f.priorities.is_empty() && !f.priorities.contains(&priority_level(issue)) {
        return false;
    }
    if !f.labels.is_empty() && !labels_of(issue).iter().any(|l| f.labels.contains(&l.to_lowercase())) {
        return false;
    }
    true
}

/// Whether an issue's parent waits in Triage, each parent read once. The findings an agent filed under one parent
/// wait inside it: the parent stands for them until it is triaged.
struct Parents<'r, 'c> {
    r: &'r Read<'c>,
    seen: RefCell<HashMap<String, bool>>,
    failed: RefCell<Option<AppError>>,
}

impl<'r, 'c> Parents<'r, 'c> {
    fn new(r: &'r Read<'c>) -> Self {
        Parents { r, seen: RefCell::default(), failed: RefCell::default() }
    }

    fn in_triage(&self, ac: &Access, issue: &Doc) -> bool {
        let Some(id) = opt_str(issue, "parentId") else { return false };
        if let Some(known) = self.seen.borrow().get(id) {
            return *known;
        }
        let waits = match self.parent(ac, issue, id) {
            Ok(parent) => parent.is_some_and(|p| str_of(&p, "status") == "triage"),
            Err(e) => {
                self.failed.borrow_mut().get_or_insert(e);
                false
            }
        };
        self.seen.borrow_mut().insert(id.to_owned(), waits);
        waits
    }

    /// The list hears every issue of its project, so a parent there needs no listening of its own.
    fn parent(&self, ac: &Access, issue: &Doc, id: &str) -> AppResult<Option<Doc>> {
        let here = |p: &Doc| p.get("projectId") == issue.get("projectId");
        let parent = match self.r.get_untracked(Table::Issues, id)?.filter(here) {
            Some(parent) => Some(parent),
            None => self.r.one(Table::Issues, id)?,
        };
        seen_parent(ac, issue, parent)
    }

    /// A read that failed on the way, as the query's error.
    fn done(self) -> AppResult<()> {
        match self.failed.into_inner() {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    project_id: String,
    #[serde(default, deserialize_with = "optional")]
    closed_limit: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    filter: Option<FilterArgs>,
}

/// Every issue in a project that I can see, by status and rank. Done and Canceled can grow without end, so they show
/// the most recently closed first, `closedLimit` of them, with how many there are. Triage is left out unless the
/// filter names it, and the answer says how many wait there.
pub fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ListArgs { project_id, closed_limit, filter } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    let filter = clean_filter(filter)?;
    let Some(p) = readable_project(ctx, r, &project_id)? else { return Ok(Visible::empty()) };
    let closed_shown = closed_limit.unwrap_or(CLOSED_PAGE).floor().clamp(1.0, CLOSED_COUNT_MAX as f64) as usize;
    let in_use: RefCell<HashMap<String, usize>> = RefCell::default();
    let parents = Parents::new(r);
    let mut people = People::new(r);
    let mut rows: Vec<Visible<Value>> = Vec::new();
    let mut truncated = false;
    let mut columns = json!({ "canceled": { "shown": 0, "total": 0 }, "done": { "shown": 0, "total": 0 } });
    let mut triage = 0;
    // Issues in a folder that shuts me out are passed over as the walk goes, before anything else is asked of them.
    // TS: hub/convex/issues.ts:156 and 167
    let opens = p.ac.opens()?;
    let here = |v: &Viewer, issue: &Doc| {
        in_workspace(v, issue) && str_of(issue, "projectId") == project_id && opens.open(opt_str(issue, "folderId"))
    };
    for status in STATUSES {
        let range = column(&project_id, status)?;
        if status == "triage" && !filter.statuses.contains(&"triage") {
            let waiting = |v: &Viewer, issue: &Doc| here(v, issue) && !parents.in_triage(&p.ac, issue);
            triage =
                collect_visible(r.walk(&range, Order::Asc, None)?, &p.viewer, 0, &waiting, Some(OPEN_MAX), READ_MAX)
                    .total;
            continue;
        }
        if !filter.statuses.is_empty() && !filter.statuses.contains(&status) {
            continue;
        }
        let closed = is_closed(status);
        let keep = |v: &Viewer, issue: &Doc| {
            if !here(v, issue) || (status == "triage" && parents.in_triage(&p.ac, issue)) {
                return false;
            }
            // Counted before the filter, so the choices of labels stay the same whichever is chosen.
            let mut seen: Vec<String> = Vec::new();
            for l in labels_of(issue) {
                let l = l.to_lowercase();
                if !seen.contains(&l) {
                    seen.push(l);
                }
            }
            let mut in_use = in_use.borrow_mut();
            for l in seen {
                *in_use.entry(l).or_default() += 1;
            }
            matches(issue, &filter)
        };
        // A card moved into a column goes to its end, so the highest ranks in a closed column are the latest closed.
        let walk = r.walk(&range, if closed { Order::Desc } else { Order::Asc }, None)?;
        let found = collect_visible(
            walk,
            &p.viewer,
            if closed { closed_shown } else { OPEN_MAX },
            &keep,
            closed.then_some(CLOSED_COUNT_MAX),
            READ_MAX,
        );
        if closed {
            let mut column = json!({ "shown": found.rows.len(), "total": found.total });
            if found.capped {
                column["capped"] = json!(true);
            }
            columns[status] = column;
        } else {
            truncated |= found.truncated;
        }
        for issue in found.rows {
            let assignee = people.person(opt_str(issue.get(), "assigneeId"))?;
            let key = key_of(p.project.get(), issue.get());
            let projected = listed_issue(r, &p.ac, issue.get())?;
            rows.push(issue.map(|_| {
                let mut row = Doc::new();
                if let Some(a) = assignee {
                    row.insert("assignee".into(), a);
                }
                row.insert("issue".into(), Value::Object(projected));
                row.insert("key".into(), json!(key));
                Value::Object(row)
            }));
        }
    }
    parents.done()?;
    let mut labels: Vec<(String, usize)> = in_use.into_inner().into_iter().collect();
    labels.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| locale_cmp(&a.0, &b.0)));
    labels.truncate(LABEL_CHOICES);
    let labels: Vec<Value> =
        labels.into_iter().map(|(label, count)| json!({ "count": count, "label": label })).collect();
    let level = p.perms.issues;
    let review = review_rules_of(r, str_of(p.project.get(), "workspaceId"), &project_id)?;
    Ok(Visible::from_rows(rows).flatten().zip(p.project).map(|(rows, _)| {
        json!({
            "canComment": level >= Level::Comment,
            "canEdit": level >= Level::Edit,
            "columns": columns,
            "labels": labels,
            "reviewRounds": review["maxRounds"],
            "rows": rows,
            "triage": triage,
            "truncated": truncated,
        })
    }))
}

/* ------------------------------------------------------------------ every project at once */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenCountsArgs {
    workspace_id: String,
}

/// How many issues are open in each project I can see, for the list of projects: what a project's own page calls open,
/// so not those still in Triage. A project with none is left out, and so is an archived one.
fn open_counts(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let OpenCountsArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else { return Ok(no_rows()) };
    let ac = access(ctx, r, me.get());
    let opens = ac.opens()?;
    let seen = visible_project_ids(ctx, r, me.get())?;
    let live =
        |v: &Viewer, p: &Doc| in_workspace(v, p) && str_of(p, "status") != "archived" && seen.has(str_of(p, "_id"));
    let (projects, _) = r
        .scan(Table::Projects, &[("workspaceId", json!(workspace_id))], Order::Asc, None)?
        .visible_page(&viewer, &live, usize::MAX);
    let mut rows = Vec::new();
    for project in projects {
        let id = str_of(project.get(), "_id").to_owned();
        if ac.perms(Some(&id))?.issues < Level::View {
            continue;
        }
        let here = |v: &Viewer, issue: &Doc| {
            in_workspace(v, issue) && str_of(issue, "projectId") == id && opens.open(opt_str(issue, "folderId"))
        };
        let mut open = 0;
        for status in STATUSES.into_iter().filter(|s| *s != "triage" && !is_closed(s)) {
            if open < OPEN_COUNT_MAX {
                let walk = r.walk(&column(&id, status)?, Order::Asc, None)?;
                open += collect_visible(walk, &viewer, 0, &here, Some(OPEN_COUNT_MAX - open), READ_MAX).total;
            }
        }
        if open > 0 {
            rows.push(project.map(|_| json!({ "open": open, "projectId": id })));
        }
    }
    Ok(Visible::from_rows(rows).flatten().map(Value::Array))
}

/* ------------------------------------------------------------------ my issues */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MineArgs {
    workspace_id: String,
}

/// The open issues given to the caller in a workspace, oldest first, that they can see where each is filed
/// (issues.ts mine): My issues in the sidebar.
// TS: hub/convex/issues.ts:201
pub fn mine(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let MineArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else { return Ok(no_rows()) };
    let ac = access(ctx, r, me.get());
    let range = index(Table::Issues, "by_workspaceId_and_assigneeId")?
        .eq("workspaceId", workspace_id.as_str())
        .eq("assigneeId", str_of(me.get(), "_id"));
    // Each project is read once.
    let projects: RefCell<HashMap<String, Option<Doc>>> = RefCell::default();
    let keep = |issue: &Doc| -> AppResult<bool> {
        if is_closed(str_of(issue, "status")) {
            return Ok(false);
        }
        let pid = str_of(issue, "projectId");
        if !projects.borrow().contains_key(pid) {
            let p = r.get(Table::Projects, pid)?;
            projects.borrow_mut().insert(pid.to_owned(), p);
        }
        let known = projects.borrow().get(pid).is_some_and(Option::is_some);
        // TS: hub/convex/issues.ts:215, `ac.can(issue, 'issues', 'view')`: its project's perms, inside its folder.
        Ok(known && ac.can(&Place::of(issue), Feature::Issues, Level::View)?)
    };
    let (rows, _) = ask_page(r.walk(&range, Order::Asc, None)?, &viewer, keep, MINE_MAX)?;
    let projects = projects.into_inner();
    let out = rows
        .into_iter()
        .map(|issue| {
            let p = projects
                .get(str_of(issue.get(), "projectId"))
                .and_then(Option::as_ref)
                .expect("kept issues have their project");
            let key = key_of(p, issue.get());
            let project = json!({ "_id": p["_id"], "name": p["name"], "color": p["color"] });
            let projected = listed_issue(r, &ac, issue.get())?;
            Ok(issue.map(|_| json!({ "issue": projected, "key": key, "project": project })))
        })
        .collect::<AppResult<Vec<_>>>()?;
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

/* ------------------------------------------------------------------ one issue */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssueArgs {
    issue_id: String,
}

/// `{ issueId: v.id('issues') }`, checked as the validator checks it.
fn issue_args(a: Value) -> AppResult<String> {
    let IssueArgs { issue_id } = args(a)?;
    id_arg(&issue_id, Table::Issues, "issueId")?;
    Ok(issue_id)
}

// TS: hub/convex/issues.ts:227
pub fn get(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let issue_id = issue_args(a)?;
    let Some((p, issue)) = whole_issue(ctx, r, &issue_id)? else { return Ok(Visible::empty()) };
    let project = p.project.get();
    let parent = opt_str(issue.get(), "parentId").map(|id| r.one(Table::Issues, id)).transpose()?.flatten();
    let parent = seen_parent(&p.ac, issue.get(), parent)?.and_then(|d| check(&p.viewer, d, &in_workspace));
    let parent: Visible<Option<Value>> = match parent {
        Some(parent) => {
            let key = key_of(project, parent.get());
            parent.map(|d| {
                Some(json!({ "_id": d.get("_id"), "key": key, "status": d.get("status"), "title": d.get("title") }))
            })
        }
        None => Visible::empty(),
    };
    // Who ticked each "Done when" item, by member id.
    let mut tickers: BTreeMap<String, String> = BTreeMap::new();
    for tick in issue.get().get("ticks").and_then(Value::as_array).into_iter().flatten() {
        let Some(by) = tick.get("by").and_then(Value::as_str) else { continue };
        if !tickers.contains_key(by) {
            let name = r.get(Table::Members, by)?.and_then(|m| opt_str(&m, "name").map(str::to_owned));
            tickers.insert(by.to_owned(), name.unwrap_or_else(|| "Someone".into()));
        }
    }
    let mut people = People::new(r);
    let assignee = people.person(opt_str(issue.get(), "assigneeId"))?;
    let creator = people.person(opt_str(issue.get(), "creatorId"))?;
    let key = key_of(project, issue.get());
    let level = p.perms.issues;
    let projected = project_issue_family(r, &p.ac, issue.get())?;
    Ok(issue.zip(p.me).zip(parent).map(|((_, _), parent)| {
        let mut o = Doc::new();
        if let Some(a) = assignee {
            o.insert("assignee".into(), a);
        }
        o.insert("canComment".into(), json!(level >= Level::Comment));
        o.insert("canEdit".into(), json!(level >= Level::Edit));
        // `claim`, the agent working on it (KOB-14), comes with the claims port: only agents claim issues.
        if let Some(c) = creator {
            o.insert("creator".into(), c);
        }
        o.insert("issue".into(), Value::Object(projected));
        o.insert("key".into(), json!(key));
        if let Some(parent) = parent {
            o.insert("parent".into(), parent);
        }
        o.insert("tickers".into(), json!(tickers));
        Value::Object(o)
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeysArgs {
    workspace_id: String,
    keys: Vec<String>,
}

/// Keys looked up per call: a chat message or a comment rarely names more.
const KEYS_MAX: usize = 50;

/// `WR-12` split into its project key and number, as `find_issue` reads one: letters and digits, a dash, digits.
/// A number with a leading zero (`WR-012`) is not a key as one is shown, so it names nothing.
fn key_parts(text: &str) -> Option<(&str, f64)> {
    let (key, number) = text.rsplit_once('-')?;
    let fits = (1..=10).contains(&key.len())
        && key.bytes().all(|b| b.is_ascii_alphanumeric())
        && (1..=9).contains(&number.len())
        && !number.starts_with('0')
        && number.bytes().all(|b| b.is_ascii_digit());
    fits.then(|| (key, number.parse().unwrap_or(f64::NAN)))
}

/// The issues that keys such as `WR-12` name in a workspace, for the links chat, comments and docs draw on them.
/// Only issues the caller may read come back; a key that names nothing, an issue they cannot see, or a key two
/// projects share is left out, so the answer never says whether a hidden issue exists. A key a project used to
/// have still finds its issue, as the agent API's `find_issue` does. Not in the TypeScript backend: the UI shows
/// plain text there.
pub fn keys(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let KeysArgs { workspace_id, keys } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let Some((_, me)) = seen_member(ctx, r, &workspace_id)? else { return Ok(no_rows()) };
    let projects = super::project_keys::workspace_projects(r, &workspace_id)?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for asked in keys.iter().take(KEYS_MAX) {
        let asked = asked.to_uppercase();
        if !seen.insert(asked.clone()) {
            continue;
        }
        let Some((key, number)) = key_parts(&asked) else { continue };
        let [project] = super::project_keys::projects_with_key(r, &projects, key)?[..] else { continue };
        let Some(issue) = super::agent_api::names::issue_at(r, str_of(project, "_id"), number)? else { continue };
        if str_of(&issue, "workspaceId") != workspace_id {
            continue;
        }
        let Some((p, issue)) = whole_issue(ctx, r, str_of(&issue, "_id"))? else { continue };
        let current = key_of(p.project.get(), issue.get());
        out.push(issue.zip(p.project).map(|(i, _)| {
            json!({
                "key": asked,
                "current": current,
                "issueId": i.get("_id"),
                "projectId": i.get("projectId"),
                "title": i.get("title"),
                "status": i.get("status"),
            })
        }));
    }
    Ok(Visible::from_rows(out).flatten().zip(me).map(|(rows, _)| Value::Array(rows)))
}

/// An issue's sub-issues the reader can see, in the order they were made.
// TS: hub/convex/issues.ts:269
pub fn children(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let issue_id = issue_args(a)?;
    let Some((p, _)) = readable_issue(ctx, r, &issue_id)? else { return Ok(no_rows()) };
    let range = index(Table::Issues, "by_parentId")?.eq("parentId", issue_id.as_str());
    // Sub-issues in a folder that shuts the reader out are passed over without using up the page.
    let child = |c: &Doc| p.ac.can(&Place::of(c), Feature::Issues, Level::View);
    let (rows, _) = ask_page(r.walk(&range, Order::Asc, None)?, &p.viewer, child, CHILDREN_MAX)?;
    let mut people = People::new(r);
    let mut out = Vec::with_capacity(rows.len());
    for c in rows {
        let assignee = people.person(opt_str(c.get(), "assigneeId"))?;
        let key = key_of(p.project.get(), c.get());
        out.push(c.map(|c| {
            let mut o = family(&c, key);
            if let Some(a) = assignee {
                o.insert("assignee".into(), a);
            }
            Value::Object(o)
        }));
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

/// The open issues of its project an issue could become a sub-issue of: not sub-issues themselves, and not itself.
/// Newest first.
// TS: hub/convex/issues.ts:292
pub fn parent_choices(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let issue_id = issue_args(a)?;
    let Some((p, issue)) = readable_issue(ctx, r, &issue_id)? else { return Ok(no_rows()) };
    let range = index(Table::Issues, "by_projectId_and_number")?.eq("projectId", str_of(issue.get(), "projectId"));
    let opens = p.ac.opens()?;
    let choice = |v: &Viewer, c: &Doc| {
        in_workspace(v, c)
            && str_of(c, "_id") != issue_id
            && !truthy(c.get("parentId"))
            && !is_closed(str_of(c, "status"))
            && opens.open(opt_str(c, "folderId"))
    };
    let found = collect_visible(r.walk(&range, Order::Desc, None)?, &p.viewer, PARENT_CHOICES, &choice, None, READ_MAX);
    let rows = found.rows.into_iter().map(|c| {
        let key = key_of(p.project.get(), c.get());
        c.map(|c| Value::Object(family(&c, key)))
    });
    Ok(Visible::from_rows(rows.collect()).flatten().map(Value::Array))
}

/// The open issues of its project that a finding in Triage could be a duplicate of, likeliest first by
/// title: not itself and not its own sub-issues. Each says whether it is likely the same issue.
// TS: hub/convex/issues.ts:945
pub fn duplicate_choices(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let issue_id = issue_args(a)?;
    let Some((p, issue)) = readable_issue(ctx, r, &issue_id)? else { return Ok(no_rows()) };
    let range = index(Table::Issues, "by_projectId_and_number")?.eq("projectId", str_of(issue.get(), "projectId"));
    let opens = p.ac.opens()?;
    let choice = |v: &Viewer, c: &Doc| {
        in_workspace(v, c)
            && str_of(c, "_id") != issue_id
            && opt_str(c, "parentId") != Some(issue_id.as_str())
            && !is_closed(str_of(c, "status"))
            && opens.open(opt_str(c, "folderId"))
    };
    let found =
        collect_visible(r.walk(&range, Order::Desc, None)?, &p.viewer, DUPLICATE_CHOICES, &choice, None, READ_MAX);
    let ranked = likeliest(&words_of(str_of(issue.get(), "title")), found.rows, |c| str_of(c.get(), "title"));
    let rows = ranked.into_iter().map(|(c, likely)| {
        let key = key_of(p.project.get(), c.get());
        c.map(|c| {
            let mut o = family(&c, key);
            o.insert("likely".into(), json!(likely));
            Value::Object(o)
        })
    });
    Ok(Visible::from_rows(rows.collect()).flatten().map(Value::Array))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AssignableArgs {
    project_id: String,
    #[serde(default, deserialize_with = "optional")]
    folder_id: Option<String>,
}

/// Who an issue filed here can be given to: the people, then the agents, who can see it (valid_assignee's rule).
// TS: hub/convex/issues.ts:426
pub fn assignable(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let AssignableArgs { project_id, folder_id } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    if let Some(f) = &folder_id {
        id_arg(f, Table::Folders, "folderId")?;
    }
    let Some(p) = readable_project(ctx, r, &project_id)? else { return Ok(no_rows()) };
    let folder = folder_id.as_deref();
    if !p.ac.open(folder)? {
        return Ok(no_rows());
    }
    // A guest is told only of whom the directory shows them (lib/directory.ts).
    let sees = directory_of(ctx, r, p.me.get())?;
    let project = p.project.get();
    // Whoever the caller may not see, and whoever cannot see issues filed here, is passed over without using up the
    // page, as `currentMembers` passes over removed and archived members.
    let can_see = |m: &Doc| -> AppResult<bool> {
        if let Some(sees) = &sees {
            if !sees.sees(ctx, r, m)? {
                return Ok(false);
            }
        }
        let theirs = access(ctx, r, m);
        Ok(theirs.perms(Some(&project_id))?.issues >= Level::View && theirs.open(folder)?)
    };
    let mut ids = Vec::new();
    for kind in ["human", "agent"] {
        let current = current_members(r, str_of(project, "workspaceId"), kind, false)?;
        let (rows, _) = ask_page(current, &p.viewer, can_see, ASSIGNABLE_READ)?;
        ids.extend(rows.into_iter().map(|m| m.map(|m| m.get("_id").cloned().unwrap_or_default())));
    }
    Ok(Visible::from_rows(ids).flatten().map(Value::Array))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ActivityArgs {
    issue_id: String,
    pagination_opts: PageOpts,
}

/// An issue's activity, newest first, a page at a time. The first page is what is current.
pub fn activity(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ActivityArgs { issue_id, pagination_opts } = args(a)?;
    id_arg(&issue_id, Table::Issues, "issueId")?;
    let Some((p, issue)) = readable_issue(ctx, r, &issue_id)? else {
        return Ok(Visible::empty().map(|_: Value| json!({ "continueCursor": "", "isDone": true, "page": [] })));
    };
    let failed = RefCell::new(None);
    let on_issue = |_: &Viewer, e: &Doc| match visible_family_activity(r, &p.ac, e) {
        Ok(visible) => visible,
        Err(error) => {
            failed.borrow_mut().get_or_insert(error);
            false
        }
    };
    let (entries, done, cursor) =
        page_desc(r, &p.viewer, Table::IssueActivity, &[("issueId", json!(issue_id))], &pagination_opts, &on_issue)?;
    if let Some(error) = failed.into_inner() {
        return Err(error);
    }
    let mut people = People::new(r);
    // A mention is named only for a member of the issue's workspace whom the reader's directory shows.
    let directory = directory_of(ctx, r, p.me.get())?;
    let workspace_id = str_of(p.project.get(), "workspaceId");
    let shown = |m: &Doc| -> AppResult<bool> {
        Ok(str_of(m, "workspaceId") == workspace_id
            && match &directory {
                Some(d) => d.sees(ctx, r, m)?,
                None => true,
            })
    };
    let mut page = Vec::with_capacity(entries.len());
    for entry in entries {
        let ids = mention_ids(str_of(entry.get(), "body"));
        let names = people.names_shown(ids.iter().map(String::as_str), &shown)?;
        let author = people.person(opt_str(entry.get(), "authorId"))?;
        page.push(entry.map(|mut entry| {
            entry.remove("relatedIssueId");
            entry.remove("bulkId");
            let mut item = Doc::new();
            if let Some(a) = author {
                item.insert("author".into(), a);
            }
            item.insert("entry".into(), Value::Object(entry));
            item.insert("names".into(), names);
            Value::Object(item)
        }));
    }
    Ok(issue.zip(Visible::from_rows(page).flatten()).map(|(_, page)| paginated(page, done, cursor)))
}

fn descriptions_of(issue_id: &str) -> AppResult<IndexRange> {
    Ok(index(Table::IssueDescriptions, "by_issueId_and_revision")?.eq("issueId", issue_id))
}

/// The descriptions an issue had before its current one, newest first.
pub fn description_history(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let issue_id = issue_args(a)?;
    let Some((p, _)) = readable_issue(ctx, r, &issue_id)? else { return Ok(no_rows()) };
    let of_issue = |_: &Viewer, d: &Doc| str_of(d, "issueId") == issue_id;
    let (rows, _) =
        r.walk(&descriptions_of(&issue_id)?, Order::Desc, None)?.visible_page(&p.viewer, &of_issue, DESCRIPTIONS_KEPT);
    let mut people = People::new(r);
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let author = people.person(opt_str(row.get(), "authorId"))?;
        out.push(row.map(|d| {
            let mut o = Doc::new();
            if let Some(a) = author {
                o.insert("author".into(), a);
            }
            for (to, from) in [("description", "description"), ("revision", "revision"), ("savedAt", "_creationTime")] {
                if let Some(v) = d.get(from) {
                    o.insert(to.into(), v.clone());
                }
            }
            Value::Object(o)
        }));
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

/* ------------------------------------------------------------------ making and changing */

/// A line on an issue's activity written by a member: `add_activity_by` with `By::Member`.
pub(crate) fn add_activity(w: &Write, issue_id: &str, author_id: &str, kind: &str, body: &str) -> AppResult<()> {
    add_activity_by(w, issue_id, By::Member(author_id), kind, body)
}

/// Who wrote a line on an issue's activity (lib/issueActivity.ts `ActivityLine`): a member (`authorId`), or with
/// no member GitHub (`github`, docs/github.md) or a linked service (`source`, docs/whats-true.md).
pub(crate) enum By<'a> {
    Member(&'a str),
    Bulk { author: &'a str, batch: &'a str },
    Relative { author: &'a str, issue: Option<&'a str> },
    GitHub { login: Option<&'a str>, url: &'a str },
    Service { name: &'a str, url: &'a str },
    IssueNumberSync,
}

/// The one way to write on an issue's activity (lib/issueActivity.ts addActivity). It also stamps the issue as
/// updated now and raises its revision, which a time cannot do for two lines in the same millisecond.
// TS: lib/issueActivity.ts:13-17
pub(crate) fn add_activity_by(w: &Write, issue_id: &str, by: By, kind: &str, body: &str) -> AppResult<()> {
    write_activity(w, issue_id, by, kind, body).map(|_| ())
}

fn write_activity(w: &Write, issue_id: &str, by: By, kind: &str, body: &str) -> AppResult<String> {
    let mut line = fields(json!({ "body": body, "issueId": issue_id, "kind": kind }));
    match by {
        By::Member(author_id) => line.insert("authorId".into(), json!(author_id)),
        By::Bulk { author, batch } => {
            line.insert("bulkId".into(), json!(batch));
            line.insert("authorId".into(), json!(author))
        }
        By::Relative { author, issue } => {
            if let Some(issue) = issue {
                line.insert("relatedIssueId".into(), json!(issue));
            }
            line.insert("authorId".into(), json!(author))
        }
        // A login GitHub did not send is no field at all, as Convex drops an undefined one.
        By::GitHub { login, url } => {
            let mut github = json!({ "url": url });
            if let Some(login) = login {
                github["login"] = json!(login);
            }
            line.insert("github".into(), github)
        }
        By::Service { name, url } => line.insert("source".into(), json!({ "name": name, "url": url })),
        By::IssueNumberSync => None,
    };
    // A change made through a person's connection names the app as well: "Claude via Rohan".
    if let Some((client, via)) = operator(w).filter(|_| line.contains_key("authorId")) {
        line.insert("mcpClient".into(), json!(client));
        line.insert("mcpVia".into(), json!(via));
    }
    let activity = w.insert(Table::IssueActivity, line)?;
    let revision = w.get(Table::Issues, issue_id)?.and_then(|i| f64_of(&i, "revision")).unwrap_or(0.0);
    w.patch(
        Table::Issues,
        issue_id,
        fields(json!({ "revision": js_number(revision + 1.0), "updatedAt": js_number(now_ms()) })),
    )?;
    Ok(activity)
}

/// Where a change GitHub made came from: the person on GitHub, and the pull request (TS `GitHubCause`).
pub(crate) struct GitHubCause<'a> {
    pub login: Option<&'a str>,
    pub url: &'a str,
    pub what: &'a str,
}

/// GitHub moves an issue (docs/github.md): a linked pull request opened or merged. Written on the activity as
/// GitHub's, with no member. The caller decides the move is forward only.
// TS: issues.ts:825-827
pub(crate) fn move_from_github(w: &Write, issue: &Doc, status: &str, cause: &GitHubCause) -> AppResult<()> {
    let by = By::GitHub { login: cause.login, url: cause.url };
    move_from_outside(w, issue, status, by, cause.what, "on GitHub")
}

/// A linked service moves an issue it opened (what's true?, docs/whats-true.md). Written on the activity as the
/// service's, with no member, and linked to the record that moved it.
// TS: issues.ts:831-833
pub(crate) fn move_from_service(
    w: &Write,
    issue: &Doc,
    status: &str,
    name: &str,
    url: &str,
    what: &str,
) -> AppResult<()> {
    move_from_outside(w, issue, status, By::Service { name, url }, what, &format!("in {name}"))
}

// TS: issues.ts:835-873
fn move_from_outside(w: &Write, issue: &Doc, status: &str, by: By, what: &str, place: &str) -> AppResult<()> {
    // A pull request event cannot stand in for the queue's independent review.
    if open_queue_job(issue) {
        return Ok(());
    }
    let was = str_of(issue, "status");
    if was == status {
        return Ok(());
    }
    let issue_id = str_of(issue, "_id");
    let project_id = str_of(issue, "projectId");
    let now = now_ms();
    w.patch(
        Table::Issues,
        issue_id,
        fields(json!({
            "status": status,
            "statusAt": js_number(now),
            "rank": js_number(next_rank(w, project_id, status)?),
            "completedAt": if status == "done" { js_number(now) } else { Value::Null },
        })),
    )?;
    recount_children(w, opt_str(issue, "parentId"))?;
    let body = format!("moved it from {} to {}: {what}", status_label(was), status_label(status));
    add_activity_by(w, issue_id, by, "change", &body)?;
    // Done, or In review because a merge left a "Done when" list to confirm: either way its creator hears.
    if status == "done" || status == "in_review" {
        // TS `(await ctx.db.get('projects', issue.projectId))!`: an issue's project is there.
        let project = w
            .get(Table::Projects, project_id)?
            .ok_or_else(|| anyhow::anyhow!("issue {issue_id} names project {project_id}, which is gone"))?;
        // It is the app's notice, from no one, so no caller's access routes it.
        let anyone = Viewer { user_id: String::new(), memberships: HashMap::new() };
        let notice = Notice {
            workspace_id: str_of(issue, "workspaceId").to_owned(),
            kind: "comment",
            title: format!("{} {}", key_of(&project, issue), str_of(issue, "title")),
            preview: Some(format!("{} {place}: {what}", status_label(status))),
            issue_id: Some(issue_id.to_owned()),
            ..Notice::default()
        };
        notify(w, &anyone, str_of(issue, "creatorId"), notice)?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "issues_outside_tests.rs"]
mod outside_tests;

/// A change its activity has no line for (moving a card within its column) still raises the revision, so an Undo
/// from before it no longer applies (lib/issueActivity.ts touchIssue).
fn touch_issue(w: &Write, issue_id: &str) -> AppResult<()> {
    if let Some(issue) = w.get(Table::Issues, issue_id)? {
        let revision = f64_of(&issue, "revision").unwrap_or(0.0);
        w.patch(Table::Issues, issue_id, fields(json!({ "revision": js_number(revision + 1.0) })))?;
    }
    Ok(())
}

fn rank_of(issue: &Doc) -> f64 {
    f64_of(issue, "rank").unwrap_or(0.0)
}

/// Where a card goes in a column: after its last one.
pub(crate) fn next_rank(r: &Read, project_id: &str, status: &str) -> AppResult<f64> {
    let last = walk_for_change(r, &column(project_id, status)?, Order::Desc, 1, |_| true)?;
    Ok(last.first().map_or(0.0, rank_of) + 1024.0)
}

/// An issue's sub-issues, at most CHILDREN_MAX of them, in the order they were made.
fn children_of(r: &Read, parent_id: &str) -> AppResult<Vec<Doc>> {
    walk_for_change(
        r,
        &index(Table::Issues, "by_parentId")?.eq("parentId", parent_id),
        Order::Asc,
        CHILDREN_MAX,
        |_| true,
    )
}

/// Keeps the description an edit replaces, and only the latest DESCRIPTIONS_KEPT of those per issue.
fn keep_description(w: &Write, issue: &Doc) -> AppResult<()> {
    let Some(description) = opt_str(issue, "description").filter(|d| !d.is_empty()) else { return Ok(()) };
    let issue_id = str_of(issue, "_id");
    let author = opt_str(issue, "descriptionBy").unwrap_or_else(|| str_of(issue, "creatorId"));
    let revision = issue.get("descriptionRevision").filter(|v| !v.is_null()).cloned().unwrap_or(json!(0));
    w.insert(
        Table::IssueDescriptions,
        fields(json!({ "authorId": author, "description": description, "issueId": issue_id, "revision": revision })),
    )?;
    let kept = walk_for_change(w, &descriptions_of(issue_id)?, Order::Desc, DESCRIPTIONS_KEPT + 5, |_| true)?;
    for old in kept.iter().skip(DESCRIPTIONS_KEPT) {
        w.delete(Table::IssueDescriptions, str_of(old, "_id"))?;
    }
    Ok(())
}

/// Counts a parent's sub-issues again: done of those not canceled. A parent left with none drops its count.
fn recount_children(w: &Write, parent_id: Option<&str>) -> AppResult<()> {
    let Some(id) = parent_id else { return Ok(()) };
    let Some(parent) = w.get(Table::Issues, id)? else { return Ok(()) };
    let all = children_of(w, id)?;
    let kids: Vec<&Doc> = all.iter().filter(|c| str_of(c, "status") != "canceled").collect();
    let children = if all.is_empty() {
        Value::Null
    } else {
        json!({ "done": kids.iter().filter(|c| str_of(c, "status") == "done").count(), "total": kids.len() })
    };
    let had = parent.get("children").cloned().unwrap_or(Value::Null);
    let n = |v: &Value, k: &str| v.get(k).and_then(Value::as_f64);
    if n(&children, "done") != n(&had, "done") || n(&children, "total") != n(&had, "total") {
        w.patch(Table::Issues, id, fields(json!({ "children": children })))?;
    }
    Ok(())
}

/// Where an issue's parent is, when they may see it.
// TS: hub/convex/lib/subIssues.ts:68
pub(crate) fn visible_parent(r: &Read, ac: &Access, issue: &Doc) -> AppResult<Option<Doc>> {
    let Some(parent_id) = opt_str(issue, "parentId") else { return Ok(None) };
    seen_parent(ac, issue, r.place(Table::Issues, parent_id)?)
}

fn seen_parent(ac: &Access, issue: &Doc, parent: Option<Doc>) -> AppResult<Option<Doc>> {
    let Some(parent) = parent else { return Ok(None) };
    Ok((parent.get("workspaceId") == issue.get("workspaceId")
        && ac.can(&Place::of(&parent), Feature::Issues, Level::View)?)
    .then_some(parent))
}

// TS: hub/convex/lib/subIssues.ts:73
pub(crate) fn visible_children(r: &Read, ac: &Access, issue: &Doc) -> AppResult<Vec<Doc>> {
    let mut out = Vec::new();
    for child in children_of(r, str_of(issue, "_id"))? {
        if child.get("workspaceId") == issue.get("workspaceId")
            && ac.can(&Place::of(&child), Feature::Issues, Level::View)?
        {
            out.push(child);
        }
    }
    Ok(out)
}

// TS: hub/convex/lib/subIssues.ts:80
pub(crate) fn child_totals(kids: &[Doc]) -> Option<(usize, usize)> {
    let total = kids.iter().filter(|c| str_of(c, "status") != "canceled").count();
    let done = kids.iter().filter(|c| str_of(c, "status") == "done").count();
    (!kids.is_empty()).then_some((done, total))
}

/// An issue as a row of a list. A description can be 50,000 characters, and only the issue's own page shows it: a row
/// says how far its "Done when" list is instead.
fn listed_issue(r: &Read, ac: &Access, issue: &Doc) -> AppResult<Doc> {
    let short = issue.iter().filter(|(field, _)| !matches!(field.as_str(), "description" | "ticks"));
    let mut shown = with_family(r, ac, issue, short.map(|(field, v)| (field.clone(), v.clone())).collect())?;
    let items = checklist_of(opt_str(issue, "description"));
    if !items.is_empty() {
        let ticks = issue.get("ticks").and_then(Value::as_array);
        let ticked = |item: &&String| ticks.is_some_and(|t| t.iter().any(|t| tick_text(t) == Some(item)));
        shown.insert("checklist".into(), json!({ "done": items.iter().filter(ticked).count(), "total": items.len() }));
    }
    Ok(shown)
}

// TS: hub/convex/lib/subIssues.ts:86
pub(crate) fn project_issue_family(r: &Read, ac: &Access, issue: &Doc) -> AppResult<Doc> {
    with_family(r, ac, issue, issue.clone())
}

/// `shown`, some or all of `issue`, with only the relatives the reader may see.
fn with_family(r: &Read, ac: &Access, issue: &Doc, mut shown: Doc) -> AppResult<Doc> {
    if visible_parent(r, ac, issue)?.is_none() {
        shown.remove("parentId");
    }
    if is_set(issue, "children") {
        if let Some((done, total)) = child_totals(&visible_children(r, ac, issue)?) {
            shown.insert("children".into(), json!({ "done": done, "total": total }));
        } else {
            shown.remove("children");
        }
    }
    Ok(shown)
}

// TS: hub/convex/lib/subIssues.ts:95
pub(crate) fn visible_family_activity(r: &Read, ac: &Access, entry: &Doc) -> AppResult<bool> {
    if str_of(entry, "kind") != "change" {
        return Ok(true);
    }
    let related = match opt_str(entry, "relatedIssueId") {
        Some(id) => r.place(Table::Issues, id)?,
        None => {
            let body = str_of(entry, "body");
            let reference = [
                "added sub-issue ",
                "removed sub-issue ",
                "made it a sub-issue of ",
                "took it out of ",
                "is no longer a sub-issue of ",
            ]
            .iter()
            .find_map(|prefix| body.strip_prefix(*prefix));
            let parts = reference
                .and_then(|reference| reference.split(": ").next())
                .and_then(|key| key.split_once('-'))
                .filter(|(key, number)| {
                    !key.is_empty()
                        && key.bytes().all(|b| b.is_ascii_alphanumeric())
                        && !number.is_empty()
                        && number.bytes().all(|b| b.is_ascii_digit())
                });
            let Some((key, number)) = parts else {
                return Ok(body != "took it out of its parent" || is_admin(ac.me()));
            };
            let projects = super::project_keys::workspace_projects(r, str_of(ac.me(), "workspaceId"))?;
            let matched = super::project_keys::projects_with_key(r, &projects, key)?;
            match (matched.as_slice(), number.parse::<f64>()) {
                ([project], Ok(number)) => super::agent_api::names::issue_at(r, str_of(project, "_id"), number)?
                    .filter(|issue| f64_of(issue, "_creationTime") <= f64_of(entry, "_creationTime")),
                _ => None,
            }
        }
    };
    match related {
        Some(related) => Ok(related.get("workspaceId") == ac.me().get("workspaceId")
            && ac.can(&Place::of(&related), Feature::Issues, Level::View)?),
        None => Ok(is_admin(ac.me())),
    }
}

// TS: hub/convex/lib/subIssues.ts:110
pub(crate) fn assert_may_leave_family(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    issue: &Doc,
) -> AppResult<(Option<Doc>, Vec<Doc>)> {
    let ac = access(ctx, r, me);
    let parent = opt_str(issue, "parentId").map(|id| r.get(Table::Issues, id)).transpose()?.flatten();
    let children = children_of(r, str_of(issue, "_id"))?;
    for relative in parent.iter().chain(&children) {
        if relative.get("workspaceId") != issue.get("workspaceId")
            || !ac.can(&Place::of(relative), Feature::Issues, Level::Edit)?
        {
            return Err(AppError::app("not_found", "No such issue"));
        }
    }
    Ok((parent, children))
}

/// Takes an issue out of its family. TS: hub/convex/lib/subIssues.ts:120
pub(crate) fn leave_family(ctx: &Ctx, w: &Write, issue: &Doc, me: &Doc, why: &str) -> AppResult<()> {
    let (parent, children) = assert_may_leave_family(ctx, w, me, issue)?;
    let key = key_of_issue(w, issue)?;
    let issue_id = str_of(issue, "_id");
    let by = str_of(me, "_id");
    if opt_str(issue, "parentId").is_some() {
        w.patch(Table::Issues, issue_id, fields(json!({ "parentId": null })))?;
        if let Some(parent) = parent {
            let parent_id = str_of(&parent, "_id");
            recount_children(w, Some(parent_id))?;
            add_activity_by(
                w,
                parent_id,
                By::Relative { author: by, issue: Some(issue_id) },
                "change",
                &format!("removed sub-issue {key}: {why}"),
            )?;
        }
    }
    for child in &children {
        let child_id = str_of(child, "_id");
        w.patch(Table::Issues, child_id, fields(json!({ "parentId": null })))?;
        add_activity_by(
            w,
            child_id,
            By::Relative { author: by, issue: Some(issue_id) },
            "change",
            &format!("is no longer a sub-issue of {key}: {why}"),
        )?;
    }
    if !children.is_empty() {
        w.patch(Table::Issues, issue_id, fields(json!({ "children": null })))?;
    }
    Ok(())
}

/// Refuses a parent that would make the family more than one level deep, or cross projects. `child` is the issue
/// being given the parent, or none for one not made yet.
fn assert_parent(r: &Read, parent: &Doc, child: Option<&Doc>, project_id: &str) -> AppResult<()> {
    let parent_key = key_of_issue(r, parent)?;
    if child.is_some_and(|c| str_of(c, "_id") == str_of(parent, "_id")) {
        return Err(bad("An issue cannot be its own sub-issue"));
    }
    if str_of(parent, "projectId") != project_id {
        return Err(bad(format!("{parent_key} is in another project. A sub-issue belongs to its parent's project")));
    }
    if is_set(parent, "parentId") {
        return Err(bad(format!("{parent_key} is a sub-issue itself. Sub-issues go one level deep")));
    }
    if let Some(c) = child {
        if !children_of(r, str_of(c, "_id"))?.is_empty() {
            return Err(bad(format!(
                "{} has sub-issues of its own. Sub-issues go one level deep",
                key_of_issue(r, c)?
            )));
        }
    }
    if children_of(r, str_of(parent, "_id"))?.len() >= CHILDREN_MAX {
        return Err(bad(format!("{parent_key} has {CHILDREN_MAX} sub-issues, the most an issue can have")));
    }
    Ok(())
}

/// The issue a new or changed one is to sit under, checked: the member can edit it, and the family stays one level
/// deep inside one project.
// TS: hub/convex/issues.ts:555
fn parent_for(ctx: &Ctx, r: &Read, me: &Doc, parent_id: &str, child: Option<&Doc>, project_id: &str) -> AppResult<Doc> {
    let parent = r.get(Table::Issues, parent_id)?.filter(|p| str_of(p, "workspaceId") == str_of(me, "workspaceId"));
    let parent = parent.ok_or_else(|| AppError::app("not_found", "No such parent issue"))?;
    need_at(ctx, r, me, &parent, Level::Edit, "parent issue")?;
    assert_parent(r, &parent, child, project_id)?;
    Ok(parent)
}

/// Requires confirmation to close a parent with visible open children. TS: hub/convex/lib/subIssues.ts:60
fn assert_may_close(ctx: &Ctx, r: &Read, me: &Doc, issue: &Doc, key: &str) -> AppResult<()> {
    let open: Vec<Doc> = visible_children(r, &access(ctx, r, me), issue)?
        .into_iter()
        .filter(|c| !is_closed(str_of(c, "status")))
        .collect();
    if open.is_empty() {
        return Ok(());
    }
    let mut keys = Vec::new();
    for c in open.iter().take(5) {
        keys.push(key_of_issue(r, c)?);
    }
    let count = if open.len() == 1 { "1 open sub-issue".to_owned() } else { format!("{} open sub-issues", open.len()) };
    let more = if open.len() > 5 { ", …" } else { "" };
    Err(conflict(format!(
        "{key} has {count} ({}{more}). Close them first, or confirm closing it with them open.",
        keys.join(", ")
    )))
}

/// Someone an issue can be given to: in the workspace, and able to see the issue where it is filed. Their own access
/// is asked, an agent's cut to its device's owner and its runs' starters (`permsFor`, `open`).
// TS: hub/convex/issues.ts:412
pub(crate) fn valid_assignee(
    ctx: &Ctx,
    r: &Read,
    project: &Doc,
    folder: Option<&str>,
    id: Option<&str>,
) -> AppResult<Option<Doc>> {
    let Some(id) = id.filter(|id| !id.is_empty()) else { return Ok(None) };
    let found = r
        .get(Table::Members, id)?
        .filter(|m| str_of(m, "workspaceId") == str_of(project, "workspaceId") && !removed(m));
    let m = found.ok_or_else(|| bad("That person is not in this workspace"))?;
    let name = str_of(&m, "name");
    if truthy(m.get("archivedAt")) {
        return Err(bad(format!("{name} is archived. Restore it on the Agents page to give it work.")));
    }
    let theirs = access(ctx, r, &m);
    if theirs.perms(Some(str_of(project, "_id")))?.issues < Level::View || !theirs.open(folder)? {
        let place = if folder.is_some_and(|f| !f.is_empty()) { " in that folder" } else { "" };
        return Err(bad(format!(
            "{name} cannot see issues in {}{place}. Give them access first.",
            str_of(project, "name")
        )));
    }
    Ok(Some(m))
}

/// Whether agents' issues wait for a person in this workspace: off unless an owner or admin turned it on
/// in Settings (KOB-162, off by default since KOB-174).
// TS: hub/convex/issues.ts:565 (triageIsOn)
pub(crate) fn triage_is_on(r: &Read, workspace_id: &str) -> AppResult<bool> {
    Ok(r.get(Table::Workspaces, workspace_id)?.and_then(|w| w.get("agentTriage").cloned()) == Some(Value::Bool(true)))
}

/// Where an issue someone files starts (KOB-126). An agent's finding waits in Triage for a person, as do findings
/// filed under a parent still in Triage. With Triage off nothing waits.
// TS: hub/convex/issues.ts:572 (landsIn)
pub(crate) fn lands_in<'a>(me: &Doc, asked: &'a str, assigned: bool, parent: Option<&Doc>, triage: bool) -> &'a str {
    if !triage || (asked != "backlog" && asked != "todo") {
        return asked;
    }
    if let Some(p) = parent {
        return if str_of(p, "status") == "triage" { "triage" } else { asked };
    }
    if str_of(me, "kind") == "agent" && !assigned {
        "triage"
    } else {
        asked
    }
}

/// `validPriority`: 0 (none) to 4 (low), whole numbers. Anything else is refused: bending 9 to 4 or 2.5 to 3
/// files an issue under a priority nobody chose. TS: issues.ts:644
pub(crate) fn valid_priority(p: f64) -> AppResult<i64> {
    if p.fract() != 0.0 || !(0.0..=4.0).contains(&p) {
        return Err(priority_refused(&js_number(p)));
    }
    Ok(p as i64)
}

/// `validPriority` of a value the agent API was sent, which may not be a number at all.
/// TS: issues.ts:644
pub(crate) fn valid_priority_of(p: &Value) -> AppResult<i64> {
    match p.as_f64() {
        Some(n) => valid_priority(n),
        None => Err(priority_refused(p)),
    }
}

fn priority_refused(p: &Value) -> AppError {
    bad(format!(
        "priority must be a whole number from 0 to 4 (0 none, 1 urgent, 2 high, 3 medium, 4 low); got {}",
        shown(p)
    ))
}

/// `shown`: a refused value, short enough to quote back in an error. A string is cut to 40 characters and
/// then written as JSON; anything else is written as `JSON.stringify` writes it and then cut to 40.
/// TS: issues.ts:640
pub(crate) fn shown(x: &Value) -> String {
    match x {
        Value::String(s) => Value::String(js_slice(s, 40).to_owned()).to_string(),
        other => js_slice(&js_json(other), 40).to_owned(),
    }
}

/// `JSON.stringify` of a value sent as an argument, with numbers as JavaScript writes them. An object's
/// fields come in name order, as serde_json keeps them, where JavaScript keeps the order they were sent in.
fn js_json(v: &Value) -> String {
    match v {
        Value::Number(n) => n.as_f64().map_or_else(|| n.to_string(), js_number_text),
        Value::Array(items) => format!("[{}]", items.iter().map(js_json).collect::<Vec<_>>().join(",")),
        Value::Object(o) => {
            let fields: Vec<String> =
                o.iter().map(|(k, x)| format!("{}:{}", Value::String(k.clone()), js_json(x))).collect();
            format!("{{{}}}", fields.join(","))
        }
        other => other.to_string(),
    }
}

fn valid_date(d: Option<&str>) -> AppResult<Option<&str>> {
    let Some(d) = d.filter(|d| !d.is_empty()) else { return Ok(None) };
    let b = d.as_bytes();
    let ok = b.len() == 10
        && b.iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() });
    if !ok {
        return Err(bad("Dates are YYYY-MM-DD"));
    }
    Ok(Some(d))
}

/// Labels are kept lower case and once each. One that is too long, or too many, is refused rather than cut.
fn clean_labels(labels: &[String]) -> AppResult<Vec<String>> {
    let mut clean: Vec<String> = Vec::new();
    for l in labels {
        let l = js_trim(l).to_lowercase();
        if !l.is_empty() && !clean.contains(&l) {
            clean.push(l);
        }
    }
    if let Some(long) = clean.iter().find(|l| js_len(l) > LABEL_MAX) {
        return Err(bad(format!("Labels can be at most {LABEL_MAX} characters: \"{long}\" has {}", js_len(long))));
    }
    if clean.len() > LABELS_MAX {
        return Err(bad(format!("An issue can have at most {LABELS_MAX} labels, not {}", clean.len())));
    }
    Ok(clean)
}

fn queue_state(issue: &Doc) -> Option<&str> {
    issue.get("workQueue").and_then(|q| q.get("state")).and_then(Value::as_str)
}

/// A work queue job that still controls its issue. Accepted and canceled jobs hand the issue back.
fn open_queue_job(issue: &Doc) -> bool {
    matches!(queue_state(issue), Some("queued" | "working" | "in_review"))
}

/// What an issue is filed with (TS `CreateIssueArgs`), as `issues:create` takes it.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateIssueArgs {
    pub(crate) project_id: String,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) folder_id: Option<String>,
    pub(crate) title: String,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) description: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) status: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) priority: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) assignee_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) due_date: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) labels: Option<Vec<String>>,
    /// Makes it a sub-issue of this issue, in the same project (KOB-127).
    #[serde(default, deserialize_with = "optional")]
    pub(crate) parent_id: Option<String>,
}

/// What `create_issue` answers: the new issue's id, and its key (`LAU-12`).
pub(crate) struct Created {
    pub(crate) id: String,
    pub(crate) key: String,
}

pub fn create(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: CreateIssueArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    for (id, table, field) in [
        (&a.folder_id, Table::Folders, "folderId"),
        (&a.assignee_id, Table::Members, "assigneeId"),
        (&a.parent_id, Table::Issues, "parentId"),
    ] {
        if let Some(id) = id {
            id_arg(id, table, field)?;
        }
    }
    if let Some(s) = &a.status {
        status_arg(s)?;
    }
    let project =
        w.get(Table::Projects, &a.project_id)?.ok_or_else(|| AppError::app("not_found", "No such project"))?;
    let me = require_member(ctx, w, str_of(&project, "workspaceId"))?;
    let Created { id, key } = create_issue(ctx, w, &me, &a)?;
    Ok(json!({ "id": id, "key": key }))
}

/// Files an issue as a member (issues.ts createIssue), from the app or by an agent over the API. Its number is the
/// next this device may give in the project. The project's `nextIssueNumber` stays past it.
// TS: hub/convex/issues.ts:579 (createIssue)
pub(crate) fn create_issue(ctx: &Ctx, w: &Write, me: &Doc, a: &CreateIssueArgs) -> AppResult<Created> {
    let asked = a.status.as_deref().map(status_arg).transpose()?;
    let found =
        w.get(Table::Projects, &a.project_id)?.filter(|p| str_of(p, "workspaceId") == str_of(me, "workspaceId"));
    let project = found.ok_or_else(|| AppError::app("not_found", "No such project"))?;
    let workspace_id = str_of(&project, "workspaceId").to_owned();
    let project_id = str_of(&project, "_id").to_owned();
    // TS: hub/convex/issues.ts:582. A folder named must be one the caller can see, in this project, before the
    // caller's edit access is asked where the issue would go.
    if let Some(f) = &a.folder_id {
        visible_folder(&access(ctx, w, me), f, Some(&project_id))?;
    }
    let place = Place { project_id: Some(project_id.clone()), folder_id: a.folder_id.clone(), ..Place::default() };
    assert_can_at(ctx, w, me, &place, Feature::Issues, Level::Edit, "item")?;
    if str_of(&project, "status") == "archived" {
        return Err(bad(format!("{} is archived. Restore it to create issues in it.", str_of(&project, "name"))));
    }
    let title = js_slice(js_trim(&a.title), 300);
    if title.is_empty() {
        return Err(bad("Give the issue a title"));
    }
    let assignee = valid_assignee(ctx, w, &project, a.folder_id.as_deref(), a.assignee_id.as_deref())?;
    let parent = match &a.parent_id {
        Some(id) => Some(parent_for(ctx, w, me, id, None, &project_id)?),
        None => None,
    };
    let status =
        lands_in(me, asked.unwrap_or("todo"), assignee.is_some(), parent.as_ref(), triage_is_on(w, &workspace_id)?);
    let priority = valid_priority(a.priority.unwrap_or(0.0))?;
    let due = valid_date(a.due_date.as_deref())?;
    let labels = clean_labels(a.labels.as_deref().unwrap_or_default())?;

    let (number, assignment) = w.allocate_issue_number(&project_id)?;
    if f64_of(&project, "nextIssueNumber").is_none_or(|next| next < (number + 1) as f64) {
        w.patch(Table::Projects, &project_id, fields(json!({ "nextIssueNumber": number + 1 })))?;
    }
    let mut doc: BTreeMap<&str, Value> = BTreeMap::new();
    if let Some(m) = &assignee {
        doc.insert("assigneeId", json!(str_of(m, "_id")));
    }
    if status == "done" {
        doc.insert("completedAt", js_number(now_ms()));
    }
    doc.insert("creatorId", json!(str_of(me, "_id")));
    if let Some((client, via)) = operator(w) {
        doc.insert("mcpClient", json!(client));
        doc.insert("mcpVia", json!(via));
    }
    if let Some(d) = &a.description {
        // TS: hub/convex/issues.ts:597 slices first; hub/server/engine/runtime.ts:101-105 strips NULs on write.
        doc.insert("description", json!(js_slice(d, 50000).replace('\0', "")));
    }
    if let Some(d) = due {
        doc.insert("dueDate", json!(d));
    }
    if let Some(f) = &a.folder_id {
        doc.insert("folderId", json!(f));
    }
    doc.insert("labels", json!(labels));
    doc.insert("number", json!(number));
    if let Some(p) = &parent {
        doc.insert("parentId", json!(str_of(p, "_id")));
    }
    doc.insert("priority", json!(priority));
    doc.insert("projectId", json!(project_id));
    doc.insert("rank", js_number(next_rank(w, &project_id, status)?));
    doc.insert("status", json!(status));
    doc.insert("title", json!(title));
    doc.insert("workspaceId", json!(workspace_id));
    let id = w.insert(Table::Issues, doc.into_iter().map(|(k, v)| (k.to_owned(), v)).chain(assignment).collect())?;
    let key = format!("{}-{number}", str_of(&project, "key"));
    if let Some(p) = &parent {
        let parent_id = str_of(p, "_id");
        recount_children(w, Some(parent_id))?;
        add_activity_by(
            w,
            parent_id,
            By::Relative { author: str_of(me, "_id"), issue: Some(&id) },
            "change",
            &format!("added sub-issue {key}"),
        )?;
    }
    if let Some(m) = &assignee {
        let issue = w.get(Table::Issues, &id)?.expect("the inserted issue exists");
        tell_assignee(ctx, w, me, &issue, &key, m, true)?;
    }
    Ok(Created { id, key })
}

/// R1's settlement effect, called by the signed workspace authority after catch-up.
/// A full page asks the host to submit another command with a new request ID.
#[allow(dead_code, reason = "registered by the H2 authority host")]
pub(crate) fn settle_issue_numbers(w: &Write, workspace: &str, project_id: &str) -> AppResult<usize> {
    let Some(project) = crate::access::live_project(w, project_id)?.filter(|p| str_of(p, "workspaceId") == workspace)
    else {
        return Err(AppError::app("not_found", "No such project"));
    };
    const PAGE: usize = 64;
    let mut losers = w.issue_numbers_to_settle(&project)?;
    losers.truncate(PAGE);
    let project_key = str_of(&project, "key").to_ascii_uppercase();
    let mut next = None;
    for change in &losers {
        let (number, mut patch) = if let Some(number) = change.restore {
            (number, fields(json!({(krnl_store::ISSUE_NUMBER_ASSIGNMENT): change.original})))
        } else {
            let result = w.replacement_issue_number(project_id, next.is_none())?;
            next = Some(result.0 + 1);
            result
        };
        let old = change.number;
        let id = &change.id;
        let key = format!("{project_key}-{old}");
        patch.insert(super::keys::issue_number_alias_field(&key), Value::Bool(true));
        let original = change
            .assignment
            .as_ref()
            .and_then(|assignment| assignment.get("key"))
            .and_then(Value::as_str)
            .filter(|key| !key.is_empty() && key.bytes().all(|b| b.is_ascii_alphanumeric()))
            .map_or_else(|| key.clone(), |prefix| format!("{}-{old}", prefix.to_ascii_uppercase()));
        patch.insert(super::keys::issue_number_alias_field(&original), Value::Bool(true));
        if let Some(issued) = &change.original {
            patch.insert(krnl_store::ISSUE_NUMBER_ISSUED.into(), issued.clone());
        }
        patch.insert("number".into(), json!(number));
        w.patch(Table::Issues, id, patch)?;
        // Keep the old number indexed. The resolver applies the original claim before using
        // an unambiguous redirect, and then the caller applies normal issue access checks.
        if change.bare || change.assignment.is_some() {
            w.insert(
                Table::IssueMoves,
                fields(json!({
                    "workspaceId": workspace, "projectId": project_id, "number": old, "issueId":id, "key":original,
                    (krnl_store::ISSUE_NUMBER_ASSIGNMENT): change.assignment,
                    (krnl_store::ISSUE_NUMBER_REDIRECT): change.bare,
                })),
            )?;
        }
        add_activity_by(
            w,
            id,
            By::IssueNumberSync,
            "change",
            &format!("renumbered from {key} while offline ({original}~{id})"),
        )?;
    }
    if let Some(next) = next {
        w.patch(Table::Projects, project_id, fields(json!({"nextIssueNumber": next})))?;
    }
    Ok(losers.len())
}

/// Tells a member an issue is theirs now (issues.ts tellAssignee). notify tells no one of their own change. With
/// `runs` false (an Undo), an agent given its issue back is told in its inbox and starts no run nobody asked for.
// TS: hub/convex/issues.ts:527 (tellAssignee)
fn tell_assignee(ctx: &Ctx, w: &Write, me: &Doc, issue: &Doc, key: &str, assignee: &Doc, runs: bool) -> AppResult<()> {
    let me_id = str_of(me, "_id");
    let assignee_id = str_of(assignee, "_id");
    let whom = if assignee_id == me_id { "themselves" } else { "you" };
    let notice = Notice {
        workspace_id: str_of(issue, "workspaceId").to_owned(),
        kind: "assigned",
        actor_id: Some(me_id.to_owned()),
        actor_runs: acting_runs(ctx, w, me)?,
        title: format!("{key} {}", str_of(issue, "title")),
        preview: Some(format!("{} assigned this to {whom}", signed(w, me))),
        issue_id: Some(str_of(issue, "_id").to_owned()),
        ..Notice::default()
    };
    if !runs || !super::run_requests::needs_owner(ctx, w, assignee, me)? {
        notify(w, &viewer_for(me), assignee_id, notice)?;
    }
    if runs && str_of(assignee, "kind") == "agent" && assignee_id != me_id && !open_queue_job(issue) {
        let addressed = Addressed {
            agent: Some(assignee),
            by: Some(me),
            issue_id: Some(str_of(issue, "_id")),
            ..Addressed::default()
        };
        on_agent_addressed(ctx, w, addressed)?;
    }
    Ok(())
}

/// What a change to many issues at once tells people. `tell_all` sends it when the change is done: one item each,
/// rather than one an issue (KOB-52).
// TS: hub/convex/issues.ts:449 (Told)
#[derive(Default)]
pub(crate) struct Told {
    /// Keep a bulk action together after its temporary Undo job expires.
    pub(crate) bulk_id: Option<String>,
    /// Each issue given to someone, as it is after the change, with its key.
    pub(crate) assigned: Vec<Given>,
    /// Each issue marked done, as it is after the change, with its key.
    pub(crate) done: Vec<Finished>,
}

pub(crate) struct Given {
    pub(crate) assignee: Doc,
    pub(crate) issue: Doc,
    pub(crate) key: String,
}

pub(crate) struct Finished {
    pub(crate) issue: Doc,
    pub(crate) key: String,
}

/// `items` by `key`, each group in the order it came, the groups in the order each first came.
// TS: hub/convex/issues.ts:455 (grouped)
fn grouped<'t, T>(items: impl IntoIterator<Item = &'t T>, key: impl Fn(&T) -> String) -> Vec<Vec<&'t T>> {
    let mut out: Vec<(String, Vec<&T>)> = Vec::new();
    for t in items {
        let k = key(t);
        match out.iter_mut().find(|(at, _)| *at == k) {
            Some((_, these)) => these.push(t),
            None => out.push((k, vec![t])),
        }
    }
    out.into_iter().map(|(_, these)| these).collect()
}

/// How many issues one item names by key; the rest are counted.
// TS: hub/convex/issues.ts:462
const KEYS_NAMED: usize = 10;

/// Keys to quote in one item: the first ten, and how many more.
// TS: hub/convex/issues.ts:465 (keysText)
fn keys_text<'k>(keys: impl Iterator<Item = &'k str>) -> String {
    let keys: Vec<&str> = keys.collect();
    if keys.len() > KEYS_NAMED {
        format!("{} and {} more", keys[..KEYS_NAMED].join(", "), keys.len() - KEYS_NAMED)
    } else {
        keys.join(", ")
    }
}

/// The issues an item names by key, so the inbox shows it only to someone who can still see each (access.rs,
/// seesNotice).
// TS: hub/convex/issues.ts:472 (named)
fn named<'i>(issues: impl Iterator<Item = &'i Doc>) -> Vec<String> {
    issues.take(KEYS_NAMED).map(|i| str_of(i, "_id").to_owned()).collect()
}

/// How many runs `tell_all` starts: one for each place an agent's newly given issues are in (onAgentGivenIssues).
// TS: hub/convex/issues.ts:475 (runsToStart)
pub(crate) fn runs_to_start(me: &Doc, told: &Told) -> usize {
    let me_id = str_of(me, "_id");
    let places: HashSet<String> = told
        .assigned
        .iter()
        .filter(|t| str_of(&t.assignee, "kind") == "agent" && str_of(&t.assignee, "_id") != me_id)
        .filter(|t| !open_queue_job(&t.issue))
        .map(|t| {
            let folder = opt_str(&t.issue, "folderId").unwrap_or("");
            format!("{}/{}/{folder}", str_of(&t.assignee, "_id"), str_of(&t.issue, "projectId"))
        })
        .collect();
    places.len()
}

/// Each person given issues hears once, and an agent given several gets one run for them (onAgentGivenIssues).
/// Whoever filed issues now done hears once. One issue is told as it is when changed alone. With `runs` false (an
/// Undo), an agent given its issues back is told in its inbox and starts no run nobody asked for.
// TS: hub/convex/issues.ts:483 (tellAll)
pub(crate) fn tell_all(ctx: &Ctx, w: &Write, me: &Doc, told: &Told, runs: bool) -> AppResult<()> {
    let me_id = str_of(me, "_id");
    let me_name = signed(w, me);
    for given in grouped(&told.assigned, |t| str_of(&t.assignee, "_id").to_owned()) {
        let assignee = &given[0].assignee;
        let assignee_id = str_of(assignee, "_id");
        if let [one] = given.as_slice() {
            tell_assignee(ctx, w, me, &one.issue, &one.key, assignee, runs)?;
            continue;
        }
        let whom = if assignee_id == me_id { "themselves" } else { "you" };
        let notice = Notice {
            workspace_id: str_of(me, "workspaceId").to_owned(),
            kind: "assigned",
            actor_id: Some(me_id.to_owned()),
            actor_runs: acting_runs(ctx, w, me)?,
            title: format!("{} issues", given.len()),
            preview: Some(format!("{me_name} assigned {whom} {}", keys_text(given.iter().map(|t| t.key.as_str())))),
            issue_ids: Some(named(given.iter().map(|t| &t.issue))),
            ..Notice::default()
        };
        if !runs || !super::run_requests::needs_owner(ctx, w, assignee, me)? {
            notify(w, &viewer_for(me), assignee_id, notice)?;
        }
        if runs && str_of(assignee, "kind") == "agent" && assignee_id != me_id {
            let issues: Vec<Doc> = given.iter().map(|t| t.issue.clone()).filter(|i| !open_queue_job(i)).collect();
            on_agent_given_issues(ctx, w, assignee, me, &issues)?;
        }
    }
    let theirs_done = told.done.iter().filter(|t| str_of(&t.issue, "creatorId") != me_id);
    for all in grouped(theirs_done, |t| str_of(&t.issue, "creatorId").to_owned()) {
        let creator_id = str_of(&all[0].issue, "creatorId");
        let Some(creator) = w.get(Table::Members, creator_id)?.filter(|m| !removed(m)) else { continue };
        // Only the issues they can still see are counted: a count must not tell of one they cannot.
        let theirs = access(ctx, w, &creator);
        let mut finished = Vec::new();
        for t in all {
            if theirs.can(&Place::of(&t.issue), Feature::Issues, Level::View)? {
                finished.push(t);
            }
        }
        let notice = match finished.as_slice() {
            [] => continue,
            [one] => Notice {
                title: format!("{} {}", one.key, str_of(&one.issue, "title")),
                preview: Some(format!("{me_name} marked it done")),
                issue_id: Some(str_of(&one.issue, "_id").to_owned()),
                ..Notice::default()
            },
            many => Notice {
                title: format!("{} of your issues are done", many.len()),
                preview: Some(format!("{me_name} marked {} done", keys_text(many.iter().map(|t| t.key.as_str())))),
                issue_ids: Some(named(many.iter().map(|t| &t.issue))),
                ..Notice::default()
            },
        };
        let notice = Notice {
            workspace_id: str_of(me, "workspaceId").to_owned(),
            kind: "comment",
            actor_id: Some(me_id.to_owned()),
            actor_runs: acting_runs(ctx, w, me)?,
            ..notice
        };
        notify(w, &viewer_for(me), creator_id, notice)?;
    }
    Ok(())
}

/// A change to an issue (TS `UpdateIssueArgs`), as `issues:update` takes it: the issue, and each field to change.
/// `None` leaves a field as it is; for the assignee, due date and parent, `Some(None)` clears it.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UpdateIssueArgs {
    pub(crate) issue_id: String,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) title: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) description: Option<String>,
    /// The description revision the writer read. A save over a newer description is refused.
    #[serde(default, deserialize_with = "optional")]
    pub(crate) description_revision: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) status: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) priority: Option<f64>,
    #[serde(default, deserialize_with = "nullable")]
    pub(crate) assignee_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub(crate) due_date: Option<Option<String>>,
    #[serde(default, deserialize_with = "optional")]
    pub(crate) labels: Option<Vec<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub(crate) parent_id: Option<Option<String>>,
    /// Closes a parent whose sub-issues are still open. Without it, that is refused.
    #[serde(default, deserialize_with = "optional")]
    pub(crate) close_with_open_children: Option<bool>,
    /// The agent session making the change, for its claim. Only the agent API sets it; a caller's
    /// arguments never do.
    #[serde(skip)]
    pub(crate) session_id: Option<String>,
    #[serde(skip)]
    pub(crate) run_id: Option<String>,
}

pub fn update(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: UpdateIssueArgs = args(a)?;
    id_arg(&a.issue_id, Table::Issues, "issueId")?;
    for (id, table, field) in
        [(&a.assignee_id, Table::Members, "assigneeId"), (&a.parent_id, Table::Issues, "parentId")]
    {
        if let Some(Some(id)) = id {
            id_arg(id, table, field)?;
        }
    }
    if let Some(s) = &a.status {
        status_arg(s)?;
    }
    let issue = w.get(Table::Issues, &a.issue_id)?.ok_or_else(|| AppError::app("not_found", "No such issue"))?;
    let me = require_member(ctx, w, str_of(&issue, "workspaceId"))?;
    update_issue(ctx, w, &me, &a, false, None)?;
    Ok(Value::Null)
}

/// A change of status alone, as a drag on the board and a triage decision make it.
fn status_change(issue_id: &str, status: &str, close_with_open_children: bool) -> UpdateIssueArgs {
    UpdateIssueArgs {
        issue_id: issue_id.to_owned(),
        status: Some(status.to_owned()),
        close_with_open_children: close_with_open_children.then_some(true),
        ..UpdateIssueArgs::default()
    }
}

/// Changes an issue as a member (issues.ts updateIssue), from the app or by an agent over the API. Each visible
/// change is a line on its activity; `status_note` says what the line for a status change says instead of "moved it
/// from … to …". `from_queue` is the work queue's own move (workQueue.ts): it may move a queued issue, and close one
/// whatever its sub-issues say. Who hears of it is told now.
pub(crate) fn update_issue(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: &UpdateIssueArgs,
    from_queue: bool,
    status_note: Option<String>,
) -> AppResult<()> {
    update_issue_told(ctx, w, me, a, from_queue, status_note, None)
}

/// `update_issue`, saying who to tell in `told` when it is given, for a change to many issues that tells them once
/// at the end (`tell_all`).
// TS: hub/convex/issues.ts:687
pub(crate) fn update_issue_told(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: &UpdateIssueArgs,
    from_queue: bool,
    status_note: Option<String>,
    told: Option<&mut Told>,
) -> AppResult<()> {
    let to_status = a.status.as_deref().map(status_arg).transpose()?;
    let found = w.get(Table::Issues, &a.issue_id)?.filter(|i| str_of(i, "workspaceId") == str_of(me, "workspaceId"));
    let issue = found.ok_or_else(|| AppError::app("not_found", "No such issue"))?;
    need_at(ctx, w, me, &issue, Level::Edit, "issue")?;
    // The access model gives no perms in a project that is gone, so it is here.
    let project = w.get(Table::Projects, str_of(&issue, "projectId"))?.unwrap_or_default();
    let project_id = str_of(&project, "_id");
    let issue_id = str_of(&issue, "_id");
    let me_id = str_of(me, "_id");
    let was = str_of(&issue, "status");

    let new_status = to_status.filter(|s| *s != was);
    let reassigns = a.assignee_id.as_ref().is_some_and(|to| to.as_deref() != opt_str(&issue, "assigneeId"));
    if open_queue_job(&issue) && !from_queue && (new_status.is_some() || reassigns) {
        return Err(conflict("Use Work queue to claim, review or cancel this issue"));
    }
    // A live claim lets only its holder or a person move the issue. TS: hub/convex/issues.ts:701
    if new_status.is_some() || reassigns {
        if let Some(claim) = issue.get("claim").filter(|c| truthy(Some(*c))) {
            crate::functions::claims::assert_may_move(w, me, claim, a.run_id.as_deref(), a.session_id.as_deref())?;
        }
    }
    let rescopes = a.title.as_ref().is_some_and(|t| t != str_of(&issue, "title"))
        || a.description.as_ref().is_some_and(|d| d != str_of(&issue, "description"));
    if (open_queue_job(&issue) || queue_state(&issue) == Some("accepted")) && rescopes {
        return Err(conflict(if open_queue_job(&issue) {
            "Queued scope is fixed. Cancel this job and create a new issue to change it"
        } else {
            "Reviewed scope is fixed. Create a new issue to change it"
        }));
    }
    let key = key_of(&project, &issue);
    // A finding leaves Triage by a person's decision (KOB-126). The agent that filed it may start work on it or
    // withdraw it, but not accept it; other agents wait. With Triage off, what waits there is anyone's to take.
    // TS: hub/convex/issues.ts:709
    if was == "triage"
        && str_of(me, "kind") == "agent"
        && to_status.is_some_and(|s| s != "triage")
        && triage_is_on(w, str_of(me, "workspaceId"))?
    {
        let accepting = matches!(to_status, Some("backlog" | "todo"));
        if str_of(&issue, "creatorId") != me_id || accepting {
            let own = if accepting {
                ""
            } else {
                " To file work you will do yourself, assign it to yourself as you file it."
            };
            return Err(conflict(format!(
                "{key} is waiting for triage: a person accepts it, closes it as a duplicate or declines it first.{own}"
            )));
        }
    }
    // TS: hub/convex/issues.ts:717
    if to_status == Some("done") && was != "done" {
        assert_no_blocking_findings(me, &issue, &key)?;
    }
    // The work queue closes what its review accepted, whatever the sub-issues say.
    if new_status.is_some_and(is_closed)
        && !is_closed(was)
        && !from_queue
        && !a.close_with_open_children.unwrap_or(false)
    {
        assert_may_close(ctx, w, me, &issue, &key)?;
    }

    let mut patch = Doc::new();
    let mut changes: Vec<String> = Vec::new();
    if let Some(t) = &a.title {
        let t = js_slice(js_trim(t), 300);
        if t.is_empty() {
            return Err(bad("An issue needs a title"));
        }
        if t != str_of(&issue, "title") {
            patch.insert("title".into(), json!(t));
            changes.push(format!("renamed it to “{t}”"));
        }
    }
    if let Some(d) = &a.description {
        let d = js_slice(d, 50000);
        if d != str_of(&issue, "description") {
            let revision = f64_of(&issue, "descriptionRevision").unwrap_or(0.0);
            if a.description_revision.is_some_and(|r| r != revision) {
                return Err(conflict("The description changed since you opened it. Copy your text, reload, and add it to the new version."));
            }
            keep_description(w, &issue)?;
            patch.insert("description".into(), json!(d));
            patch.insert("descriptionRevision".into(), js_number(revision + 1.0));
            patch.insert("descriptionBy".into(), json!(me_id));
            changes.push("edited the description".into());
            // A tick stays with its item's words, so it goes when the edit takes the item away.
            let items = checklist_of(Some(d));
            let ticks = ticks_of(&issue);
            let kept: Vec<Value> =
                ticks.iter().filter(|t| tick_text(t).is_some_and(|t| items.iter().any(|i| i == t))).cloned().collect();
            if kept.len() != ticks.len() {
                patch.insert("ticks".into(), if kept.is_empty() { Value::Null } else { Value::Array(kept) });
            }
        }
    }
    if let Some(s) = new_status {
        let now = now_ms();
        patch.insert("status".into(), json!(s));
        patch.insert("statusAt".into(), js_number(now));
        patch.insert("rank".into(), js_number(next_rank(w, project_id, s)?));
        patch.insert("completedAt".into(), if s == "done" { js_number(now) } else { Value::Null });
        changes.push(status_note.unwrap_or_else(|| {
            if was == "triage" && (s == "backlog" || s == "todo") {
                format!("accepted it into {}", status_label(s))
            } else {
                format!("moved it from {} to {}", status_label(was), status_label(s))
            }
        }));
    }
    if let Some(p) = a.priority {
        let p = valid_priority(p)?;
        if Some(p as f64) != f64_of(&issue, "priority") {
            patch.insert("priority".into(), json!(p));
            changes.push(format!("set priority to {}", PRIORITY_LABEL[p as usize]));
        }
    }
    let mut new_assignee = None;
    if reassigns {
        let to = a.assignee_id.as_ref().and_then(|to| to.as_deref());
        new_assignee = valid_assignee(ctx, w, &project, opt_str(&issue, "folderId"), to)?;
        let assignee_id = new_assignee.as_ref().map(|m| json!(str_of(m, "_id"))).unwrap_or(Value::Null);
        patch.insert("assigneeId".into(), assignee_id);
        changes.push(match &new_assignee {
            Some(m) => format!("assigned it to {}", str_of(m, "name")),
            None => "unassigned it".into(),
        });
    }
    if let Some(due) = &a.due_date {
        if due.as_deref() != opt_str(&issue, "dueDate") {
            let due = valid_date(due.as_deref())?;
            patch.insert("dueDate".into(), due.map(|d| json!(d)).unwrap_or(Value::Null));
            changes.push(match due {
                Some(d) => format!("set the due date to {d}"),
                None => "removed the due date".into(),
            });
        }
    }
    if let Some(labels) = &a.labels {
        let next = clean_labels(labels)?;
        let now = labels_of(&issue);
        if next.len() != now.len() || next.iter().zip(&now).any(|(a, b)| a != b) {
            changes.push(if next.is_empty() {
                "removed the labels".into()
            } else {
                format!("set labels to {}", next.join(", "))
            });
            patch.insert("labels".into(), json!(next));
        }
    }
    let old_parent = match opt_str(&issue, "parentId") {
        Some(id) => w.get(Table::Issues, id)?,
        None => None,
    };
    let mut new_parent = None;
    let reparents = a.parent_id.as_ref().is_some_and(|to| to.as_deref() != opt_str(&issue, "parentId"));
    if reparents {
        // Leaving a parent writes on it too, so it takes edit access there as well (kob-515). TS: issues.ts:781
        if let Some(old) = &old_parent {
            need_at(ctx, w, me, old, Level::Edit, "parent issue")?;
        }
        new_parent = match a.parent_id.as_ref().and_then(|to| to.as_deref()).filter(|id| !id.is_empty()) {
            Some(id) => Some(parent_for(ctx, w, me, id, Some(&issue), project_id)?),
            None => None,
        };
        patch.insert("parentId".into(), new_parent.as_ref().map(|p| json!(str_of(p, "_id"))).unwrap_or(Value::Null));
    }
    if patch.is_empty() {
        return Ok(());
    }
    // Finishing it, handing it back or giving it to someone else ends the claim. Review keeps it.
    if let Some(claim) = issue.get("claim").filter(|c| !c.is_null()) {
        let handed_on = new_status.is_some_and(|s| s != "in_progress" && s != "in_review");
        if handed_on || (reassigns && patch.get("assigneeId") != claim.get("memberId")) {
            patch.insert("claim".into(), Value::Null);
        }
    }
    w.patch(Table::Issues, issue_id, patch)?;
    for c in &changes {
        let by = match told.as_ref().and_then(|t| t.bulk_id.as_deref()) {
            Some(batch) => By::Bulk { author: me_id, batch },
            None => By::Member(me_id),
        };
        add_activity_by(w, issue_id, by, "change", c)?;
    }
    if reparents {
        let body = match (&new_parent, &old_parent) {
            (Some(p), _) => format!("made it a sub-issue of {}", key_of_issue(w, p)?),
            (None, Some(old)) => format!("took it out of {}", key_of_issue(w, old)?),
            (None, None) => "took it out of its parent".into(),
        };
        let relative = new_parent.as_ref().or(old_parent.as_ref()).map(|p| str_of(p, "_id"));
        add_activity_by(w, issue_id, By::Relative { author: me_id, issue: relative }, "change", &body)?;
        let by = || By::Relative { author: me_id, issue: Some(issue_id) };
        if let Some(old) = &old_parent {
            add_activity_by(w, str_of(old, "_id"), by(), "change", &format!("removed sub-issue {key}"))?;
        }
        if let Some(p) = &new_parent {
            add_activity_by(w, str_of(p, "_id"), by(), "change", &format!("added sub-issue {key}"))?;
        }
        recount_children(w, new_parent.as_ref().map(|p| str_of(p, "_id")))?;
    }
    if reparents || new_status.is_some() {
        recount_children(w, opt_str(&issue, "parentId"))?;
    }
    // TS: hub/convex/issues.ts:799
    let updated = w.get(Table::Issues, issue_id)?.expect("the patched issue exists");
    if let Some(told) = told {
        if let Some(assignee) = new_assignee {
            told.assigned.push(Given { assignee, issue: updated.clone(), key: key.clone() });
        }
        if new_status == Some("done") {
            told.done.push(Finished { issue: updated, key });
        }
        return Ok(());
    }
    if let Some(m) = &new_assignee {
        tell_assignee(ctx, w, me, &updated, &key, m, true)?;
    }
    // Whoever filed it hears when it is finished.
    let creator_id = str_of(&issue, "creatorId");
    if new_status == Some("done") && creator_id != me_id {
        let notice = Notice {
            workspace_id: str_of(&issue, "workspaceId").to_owned(),
            kind: "comment",
            actor_id: Some(me_id.to_owned()),
            actor_runs: acting_runs(ctx, w, me)?,
            title: format!("{key} {}", str_of(&updated, "title")),
            preview: Some(format!("{} marked it done", signed(w, me))),
            issue_id: Some(issue_id.to_owned()),
            ..Notice::default()
        };
        notify(w, &viewer_for(me), creator_id, notice)?;
    }
    Ok(())
}

/* ------------------------------------------------------------------ the board */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveArgs {
    issue_id: String,
    status: String,
    /// The card that ends up just above.
    #[serde(default, deserialize_with = "optional")]
    before: Option<String>,
    /// The card that ends up just below.
    #[serde(default, deserialize_with = "optional")]
    after: Option<String>,
}

/// A card a drop is placed beside must still be in the column dropped into. Someone may have moved it meanwhile.
fn beside(r: &Read, ac: &Access, issue: &Doc, id: &str, status: &str) -> AppResult<Doc> {
    if id == str_of(issue, "_id") {
        return Err(bad("A card cannot be placed beside itself"));
    }
    match r.get(Table::Issues, id)? {
        Some(card)
            if str_of(&card, "projectId") == str_of(issue, "projectId")
                && str_of(&card, "status") == status
                && ac.can(&Place::of(&card), Feature::Issues, Level::View)? =>
        {
            Ok(card)
        }
        _ => Err(conflict("That card has moved. Refresh the board and try again")),
    }
}

/// The card right next to `card` in its whole column, filtered or not: the next one down, or up.
fn neighbour(r: &Read, issue: &Doc, card: &Doc, down: bool) -> AppResult<Option<Doc>> {
    let column = column(str_of(card, "projectId"), str_of(card, "status"))?;
    let rank = card.get("rank").cloned().unwrap_or_default();
    let (range, order) =
        if down { (column.gt("rank", rank), Order::Asc) } else { (column.lt("rank", rank), Order::Desc) };
    let id = str_of(issue, "_id");
    Ok(walk_for_change(r, &range, order, 1, |c| str_of(c, "_id") != id)?.pop())
}

/// Spreads the cards immediately beside a drop until there is room, keeping their relative order.
fn reorder(w: &Write, issue: &Doc, status: &str, above: Option<&Doc>) -> AppResult<()> {
    let id = str_of(issue, "_id");
    let mut pending = id.to_owned();
    let mut upper = above.map(rank_of);
    let mut ranks = Vec::new();
    let mut range = column(str_of(issue, "projectId"), status)?;
    if let Some(rank) = upper {
        range = range.gt("rank", js_number(rank));
    }
    let anyone = Viewer { user_id: String::new(), memberships: HashMap::new() };
    let found = w.walk(&range, Order::Asc, None)?.filter(|card| {
        if str_of(card, "_id") == id {
            return false;
        }
        let lower = rank_of(card);
        let rank = upper.map_or(lower - 1024.0, |u| (u + lower) / 2.0);
        if upper.is_none_or(|u| u < rank) && rank < lower {
            ranks.push((pending.clone(), rank));
            return true;
        }
        ranks.push((std::mem::replace(&mut pending, str_of(card, "_id").to_owned()), lower));
        upper = Some(lower);
        false
    });
    found.visible_take(&anyone, &|_: &Viewer, _: &Doc| true, 1);
    if ranks.last().is_none_or(|(id, _)| *id != pending) {
        let upper = upper.unwrap_or(0.0);
        ranks.push((pending, upper + 1024.0_f64.max(upper.abs() * f64::EPSILON)));
    }
    for (id, rank) in ranks {
        w.patch(Table::Issues, &id, fields(json!({ "rank": js_number(rank) })))?;
    }
    Ok(())
}

/// Drag on the board: into a column, between two cards.
pub fn move_issue(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let MoveArgs { issue_id, status, before, after } = args(a)?;
    id_arg(&issue_id, Table::Issues, "issueId")?;
    let status = status_arg(&status)?;
    for (id, field) in [(&before, "before"), (&after, "after")] {
        if let Some(id) = id {
            id_arg(id, Table::Issues, field)?;
        }
    }
    let issue = w.get(Table::Issues, &issue_id)?.ok_or_else(|| AppError::app("not_found", "No such issue"))?;
    let me = require_member(ctx, w, str_of(&issue, "workspaceId"))?;
    move_issue_for(ctx, w, &me, &issue, status, before.as_deref(), after.as_deref())?;
    Ok(Value::Null)
}

/// Puts an issue in a column (issues.ts moveIssueFor), just below the card `before` or just above the card `after`,
/// as a drag on the board does. The app and the agent API both move cards with it.
// TS: hub/convex/issues.ts:1088 (moveIssueFor)
pub(crate) fn move_issue_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    issue: &Doc,
    status: &str,
    before: Option<&str>,
    after: Option<&str>,
) -> AppResult<()> {
    let issue_id = str_of(issue, "_id");
    // TS: hub/convex/issues.ts:1097
    need_at(ctx, w, me, issue, Level::Edit, "issue")?;
    let ac = access(ctx, w, me);
    let above = before.map(|id| beside(w, &ac, issue, id, status)).transpose()?;
    let below = after.map(|id| beside(w, &ac, issue, id, status)).transpose()?;
    let stays = status == str_of(issue, "status");
    // TS: hub/convex/issues.ts (moveIssueFor). A hidden card in the gap does not turn a no-op into a write.
    let at = rank_of(issue);
    let gap = above.as_ref().map(|card| (rank_of(card), at)).or_else(|| below.as_ref().map(|card| (at, rank_of(card))));
    if let Some((low, high)) = gap.filter(|(low, high)| stays && low < high) {
        let range = column(str_of(issue, "projectId"), status)?.gt("rank", js_number(low)).lt("rank", js_number(high));
        let failed = std::cell::RefCell::new(None);
        let walk = w.walk(&range, Order::Asc, None)?.take_while(|_| failed.borrow().is_none());
        let blocker = walk.visible_take(
            &viewer_for(me),
            &|_: &Viewer, card: &Doc| {
                ac.can(&Place::of(card), Feature::Issues, Level::View).unwrap_or_else(|err| {
                    *failed.borrow_mut() = Some(err);
                    false
                })
            },
            1,
        );
        if let Some(err) = failed.into_inner() {
            return Err(err);
        }
        if blocker.is_empty() {
            return Ok(());
        }
    }
    if !stays {
        update_issue(ctx, w, me, &status_change(issue_id, status, false), false, None)?;
    }
    // A filtered board shows only some cards, so the cards dropped between may have hidden ones between them. The card
    // goes right after the one above (or right before the one below), between it and its real neighbour, so it never
    // lands on a hidden card's rank.
    let (upper, lower) = match (above, below) {
        (Some(above), _) => {
            let next = neighbour(w, issue, &above, true)?;
            (Some(above), next)
        }
        (None, Some(below)) => (neighbour(w, issue, &below, false)?, Some(below)),
        (None, None) => return Ok(()),
    };
    let fits = |rank: f64| {
        upper.as_ref().is_none_or(|u| rank_of(u) < rank) && lower.as_ref().is_none_or(|l| rank < rank_of(l))
    };
    let rank = match (&upper, &lower) {
        (Some(u), Some(l)) => (rank_of(u) + rank_of(l)) / 2.0,
        (Some(u), None) => rank_of(u) + 1024.0,
        (None, l) => l.as_ref().map_or(0.0, rank_of) - 1024.0,
    };
    // Halving runs out of floating-point room after about 40 drops into one gap. Then nearby ranks are spread out.
    if fits(rank) {
        w.patch(Table::Issues, issue_id, fields(json!({ "rank": js_number(rank) })))?;
    } else {
        reorder(w, issue, status, upper.as_ref())?;
    }
    touch_issue(w, issue_id)?;
    Ok(())
}

/* ------------------------------------------------------------------ "Done when" */

/// One item's text as ticks keep it: spaces run together, nothing at either end (shared/checklist.ts itemKey).
fn item_key(text: &str) -> String {
    text.split(js_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ")
}

/// The item's words without Markdown's bold, italics and code marks (plainItem).
fn plain_item(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        if rest.starts_with("**") || rest.starts_with("__") {
            rest = &rest[2..];
        } else {
            if c != '`' {
                out.push(c);
            }
            rest = &rest[c.len_utf8()..];
        }
    }
    out
}

fn skip_space(s: &str) -> &str {
    s.trim_start_matches(js_space)
}

/// Up to `n` of `marks` (one byte each) at the start of `s`, skipped.
fn skip_up_to<'s>(s: &'s str, marks: &[char], n: usize) -> &'s str {
    &s[s.chars().take(n).take_while(|c| marks.contains(c)).count()..]
}

/// "Done when", "**Done when:**", "## Done when", "_Done when_:" and the like, alone on its line (`HEADING`).
fn is_heading(line: &str) -> bool {
    let mut s = skip_space(line);
    let hashes = s.chars().take_while(|c| *c == '#').count();
    if hashes > 6 {
        return false;
    }
    if hashes > 0 {
        s = skip_space(&s[hashes..]);
    }
    s = skip_space(skip_up_to(s, &['*', '_'], 2));
    if !s.get(..9).is_some_and(|w| w.eq_ignore_ascii_case("done when")) {
        return false;
    }
    s = skip_space(&s[9..]);
    s = skip_space(s.strip_prefix(':').unwrap_or(s));
    s = skip_space(skip_up_to(s, &['*', '_'], 2));
    s = skip_space(s.strip_prefix(':').unwrap_or(s));
    s.is_empty()
}

/// A bullet's text (`BULLET`): `- x`, `* x`, `+ x`, `1. x` or `1) x`, with or without a `[ ]` box. Its text runs to
/// the end of the line, which JavaScript's `.` does not take past a line break.
fn bullet_text(line: &str) -> Option<&str> {
    let s = skip_space(line);
    let s = match s.strip_prefix(['-', '*', '+']) {
        Some(rest) => rest,
        None => {
            let digits = s.bytes().take_while(u8::is_ascii_digit).count();
            if digits == 0 {
                return None;
            }
            s[digits..].strip_prefix(['.', ')'])?
        }
    };
    let text = skip_space(s);
    if text.len() == s.len() {
        return None;
    }
    let boxed = ["[ ]", "[x]", "[X]"]
        .iter()
        .find_map(|b| text.strip_prefix(b))
        .map(|rest| (rest, skip_space(rest)))
        .filter(|(rest, after)| after.len() < rest.len());
    let text = boxed.map_or(text, |(_, after)| after);
    (!text.contains(['\n', '\r', '\u{2028}', '\u{2029}'])).then_some(text)
}

/// The most items one description gives.
const CHECKLIST_MAX: usize = 50;
const ITEM_MAX: usize = 300;

/// The items of the first "Done when" list in a description, nested ones too, in order (shared/checklist.ts
/// checklistOf). Only their text: how deep each sits is for the page.
fn checklist_of(description: Option<&str>) -> Vec<String> {
    let Some(description) = description.filter(|d| !d.is_empty()) else { return Vec::new() };
    let lines: Vec<&str> = description.split('\n').collect();
    let Some(start) = lines.iter().position(|l| is_heading(l)) else { return Vec::new() };
    let mut items: Vec<String> = Vec::new();
    let mut blank = false;
    for line in &lines[start + 1..] {
        if js_trim(line).is_empty() {
            blank = true;
            continue;
        }
        if let Some(text) = bullet_text(line) {
            let text = js_slice(&item_key(text), ITEM_MAX).to_owned();
            if !text.is_empty() {
                items.push(text);
            }
            blank = false;
            if items.len() >= CHECKLIST_MAX {
                break;
            }
            continue;
        }
        // An indented line carries on the item above it. Anything else ends the list, as does a gap before plain text.
        if !blank && line.chars().take_while(|c| js_space(*c)).count() >= 2 {
            if let Some(last) = items.last_mut() {
                *last = js_slice(&item_key(&format!("{last} {line}")), ITEM_MAX).to_owned();
                continue;
            }
        }
        if !items.is_empty() || !blank {
            break;
        }
    }
    items
}

fn ticks_of(issue: &Doc) -> Vec<Value> {
    issue.get("ticks").and_then(Value::as_array).cloned().unwrap_or_default()
}

fn tick_text(tick: &Value) -> Option<&str> {
    tick.get("text").and_then(Value::as_str)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckArgs {
    issue_id: String,
    index: f64,
    text: String,
    done: bool,
    #[serde(default, rename = "ref", deserialize_with = "optional")]
    reference: Option<String>,
}

/// One item to tick or untick (the `a` of issues.ts checkItem): its place in the list, its words as the ticker saw
/// them, whether it is done, and what proves it, such as a pull request.
pub(crate) struct CheckItemArgs {
    pub(crate) index: f64,
    pub(crate) text: String,
    pub(crate) done: bool,
    pub(crate) reference: Option<String>,
}

/// `issues:check`: ticks or unticks one item of an issue's "Done when" list.
pub fn check_done_when(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let CheckArgs { issue_id, index, text, done, reference } = args(a)?;
    id_arg(&issue_id, Table::Issues, "issueId")?;
    let issue = w.get(Table::Issues, &issue_id)?.ok_or_else(|| AppError::app("not_found", "No such issue"))?;
    let me = require_member(ctx, w, str_of(&issue, "workspaceId"))?;
    check_item(ctx, w, &me, &issue_id, &CheckItemArgs { index, text, done, reference })?;
    Ok(Value::Null)
}

/// Ticks or unticks one item of an issue's "Done when" list as a member (issues.ts checkItem), from the app or by an
/// agent over the API. `text` is the item as the ticker saw it, so a description edited meanwhile is caught rather
/// than the wrong item ticked.
// TS: hub/convex/issues.ts:312 (checkItem)
pub(crate) fn check_item(ctx: &Ctx, w: &Write, me: &Doc, issue_id: &str, a: &CheckItemArgs) -> AppResult<()> {
    let found = w.get(Table::Issues, issue_id)?.filter(|i| str_of(i, "workspaceId") == str_of(me, "workspaceId"));
    let issue = found.ok_or_else(|| AppError::app("not_found", "No such issue"))?;
    // TS: hub/convex/issues.ts:320
    need_at(ctx, w, me, &issue, Level::Edit, "issue")?;
    let items = checklist_of(opt_str(&issue, "description"));
    if items.is_empty() {
        return Err(bad("This issue has no \"Done when\" list to tick"));
    }
    let at = (a.index >= 0.0 && a.index.fract() == 0.0).then_some(a.index as usize);
    let changed = || {
        conflict(format!(
            "The \"Done when\" list changed since you read it. It has {} items now; read the issue again.",
            items.len()
        ))
    };
    let item = at.and_then(|i| items.get(i)).filter(|i| **i == item_key(&a.text)).ok_or_else(changed)?.as_str();
    let ticks = ticks_of(&issue);
    let tick = ticks.iter().find(|t| tick_text(t) == Some(item));
    // Ticking a ticked item again only adds what proves it, such as a pull request.
    let given = a.reference.as_deref().map(|r| js_slice(js_trim(r), 300)).filter(|r| !r.is_empty());
    let reference = given.or_else(|| tick.and_then(|t| t.get("ref")).and_then(Value::as_str));
    let unchanged = match tick {
        Some(t) => a.done && t.get("ref").and_then(Value::as_str) == reference,
        None => !a.done,
    };
    if unchanged {
        return Ok(());
    }
    let shown = reference.filter(|r| !r.is_empty());
    let mut next: Vec<Value> = ticks.iter().filter(|t| tick_text(t) != Some(item)).cloned().collect();
    if a.done {
        let mut t = json!({ "at": js_number(now_ms()), "by": str_of(me, "_id"), "text": item });
        if let Some(r) = shown {
            t["ref"] = json!(r);
        }
        next.push(t);
    }
    w.patch(
        Table::Issues,
        issue_id,
        fields(json!({ "ticks": if next.is_empty() { Value::Null } else { Value::Array(next) } })),
    )?;
    let words = plain_item(item);
    let quoted =
        if js_len(&words) > 120 { format!("“{}…”", js_slice(&words, 119)) } else { format!("“{words}”") };
    let body = match (a.done, shown) {
        (true, Some(r)) => format!("ticked {quoted} ({r})"),
        (true, None) => format!("ticked {quoted}"),
        (false, _) => format!("unticked {quoted}"),
    };
    add_activity(w, issue_id, str_of(me, "_id"), "change", &body)?;
    Ok(())
}

/* ------------------------------------------------------------------ triage */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TriageArgs {
    issue_id: String,
    decision: String,
    #[serde(default, deserialize_with = "optional")]
    status: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    duplicate_of: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    reason: Option<String>,
}

/// A person's decision on an issue waiting in Triage (issues.ts triageIssue): accept it into Backlog or Todo, close
/// it as a duplicate of another issue, or decline it with a reason. A parent's findings still in Triage are accepted
/// or declined with it. Each decision is on the activity.
pub fn triage(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: TriageArgs = args(a)?;
    id_arg(&a.issue_id, Table::Issues, "issueId")?;
    if !matches!(a.decision.as_str(), "accept" | "duplicate" | "decline") {
        return Err(AppError::BadArgs(format!("{:?} is not a triage decision", a.decision)));
    }
    let accept_into = match a.status.as_deref() {
        None => "todo",
        Some(s @ ("backlog" | "todo")) => status_arg(s)?,
        Some(s) => return Err(AppError::BadArgs(format!("{s:?} is not where triage accepts an issue into"))),
    };
    if let Some(id) = &a.duplicate_of {
        id_arg(id, Table::Issues, "duplicateOf")?;
    }
    let issue = w.get(Table::Issues, &a.issue_id)?.ok_or_else(|| AppError::app("not_found", "No such issue"))?;
    let me = require_member(ctx, w, str_of(&issue, "workspaceId"))?;
    if a.decision == "duplicate" && a.duplicate_of.is_none() {
        return Err(bad("Name the issue it duplicates"));
    }
    // TS: hub/convex/issues.ts:978
    need_at(ctx, w, &me, &issue, Level::Edit, "issue")?;
    let key = key_of_issue(w, &issue)?;
    if str_of(&me, "kind") == "agent" {
        return Err(AppError::app(
            "forbidden",
            format!("A person triages {key}: agents file issues, and people decide which to take on."),
        ));
    }
    let status = str_of(&issue, "status");
    if status != "triage" {
        return Err(conflict(format!("{key} is not waiting for triage. It is {}.", status_label(status))));
    }
    let issue_id = a.issue_id.as_str();
    let waiting: Vec<Doc> = children_of(w, issue_id)?.into_iter().filter(|c| str_of(c, "status") == "triage").collect();
    match (a.decision.as_str(), a.duplicate_of.as_deref()) {
        ("accept", _) => {
            let note = format!("accepted it into {} with {key}", status_label(accept_into));
            for c in &waiting {
                update_issue(
                    ctx,
                    w,
                    &me,
                    &status_change(str_of(c, "_id"), accept_into, false),
                    false,
                    Some(note.clone()),
                )?;
            }
            update_issue(ctx, w, &me, &status_change(issue_id, accept_into, false), false, None)?;
        }
        ("decline", _) => {
            let reason = js_slice(js_trim(a.reason.as_deref().unwrap_or_default()), 500);
            if reason.is_empty() {
                return Err(bad("Say why it is declined, so whoever filed it knows"));
            }
            for c in &waiting {
                update_issue(
                    ctx,
                    w,
                    &me,
                    &status_change(str_of(c, "_id"), "canceled", false),
                    false,
                    Some(format!("declined it with {key}: {reason}")),
                )?;
            }
            let note = Some(format!("declined it: {reason}"));
            update_issue(ctx, w, &me, &status_change(issue_id, "canceled", true), false, note)?;
        }
        (_, duplicate_of) => {
            let found = w
                .get(Table::Issues, duplicate_of.unwrap_or_default())?
                .filter(|o| str_of(o, "workspaceId") == str_of(&me, "workspaceId"));
            let original =
                found.ok_or_else(|| AppError::app("not_found", "No such issue to close it as a duplicate of"))?;
            // TS: hub/convex/issues.ts:998
            need_at(ctx, w, &me, &original, Level::View, "issue")?;
            let original_id = str_of(&original, "_id");
            if original_id == issue_id {
                return Err(bad("An issue cannot be a duplicate of itself"));
            }
            let original_key = key_of_issue(w, &original)?;
            if !waiting.is_empty() {
                return Err(conflict(format!(
                    "{key} has findings of its own waiting for triage. Decline it, or triage them first."
                )));
            }
            update_issue(
                ctx,
                w,
                &me,
                &status_change(issue_id, "canceled", true),
                false,
                Some(format!("closed it as a duplicate of {original_key}")),
            )?;
            w.patch(Table::Issues, issue_id, fields(json!({ "duplicateOf": original_id })))?;
            add_activity(
                w,
                original_id,
                str_of(&me, "_id"),
                "change",
                &format!("closed {key} as a duplicate of this"),
            )?;
        }
    }
    Ok(Value::Null)
}

/* ------------------------------------------------------------------ comments */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommentArgs {
    issue_id: String,
    body: String,
    /// Uploads the comment carries (the core's own: today's backend takes no files on issues).
    #[serde(default, deserialize_with = "optional")]
    files: Option<Vec<super::attached_files::FileArg>>,
}

pub fn comment(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let CommentArgs { issue_id, body, files } = args(a)?;
    id_arg(&issue_id, Table::Issues, "issueId")?;
    let issue = w.get(Table::Issues, &issue_id)?.ok_or_else(|| AppError::app("not_found", "No such issue"))?;
    let me = require_member(ctx, w, str_of(&issue, "workspaceId"))?;
    let files = files.unwrap_or_default();
    super::attached_files::check_files(&files)?;
    comment_with_files(ctx, w, &me, &issue_id, &body, &files)?;
    Ok(Value::Null)
}

/// A comment on an issue's activity as a member (issues.ts commentOn), from the app or by an agent over the API.
// TS: hub/convex/issues.ts:1119 (commentOn)
pub(crate) fn comment_on(ctx: &Ctx, w: &Write, me: &Doc, issue_id: &str, body: &str) -> AppResult<()> {
    comment_with_files(ctx, w, me, issue_id, body, &[])
}

fn comment_with_files(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    issue_id: &str,
    body: &str,
    files: &[super::attached_files::FileArg],
) -> AppResult<()> {
    let found = w.get(Table::Issues, issue_id)?.filter(|i| str_of(i, "workspaceId") == str_of(me, "workspaceId"));
    let issue = found.ok_or_else(|| AppError::app("not_found", "No such issue"))?;
    // TS: hub/convex/issues.ts:1122
    need_at(ctx, w, me, &issue, Level::Comment, "issue")?;
    let text = js_slice(js_trim(body), 20000);
    if text.is_empty() && files.is_empty() {
        return Err(bad("Write something first"));
    }
    let activity = write_activity(w, issue_id, By::Member(str_of(me, "_id")), "comment", text)?;
    if !files.is_empty() {
        super::attached_files::attach_to_issue_as(w, me, &issue, Some(&activity), files)?;
    }
    if text.is_empty() {
        return Ok(());
    }
    // The project is read as TS reads it, after the comment. TS: hub/convex/issues.ts:1126
    let project = w.get(Table::Projects, str_of(&issue, "projectId"))?.unwrap_or_default();
    let key = key_of(&project, &issue);
    let workspace_id = str_of(&issue, "workspaceId");
    let mut names = HashMap::new();
    let mut mentioned = Vec::new();
    let directory = directory_of(ctx, w, me)?;
    for raw in mention_ids(text) {
        let Some(m) = (if is_id_of(&raw, Table::Members) { w.get(Table::Members, &raw)? } else { None }) else {
            continue;
        };
        // Someone hidden from a guest stays an id in the text, named to no one and told nothing (chat.rs, mentions_in).
        let shown = str_of(&m, "workspaceId") == workspace_id
            && match &directory {
                Some(directory) => directory.sees(ctx, w, &m)?,
                None => true,
            };
        if shown {
            names.insert(str_of(&m, "_id").to_owned(), str_of(&m, "name").to_owned());
            // An archived agent keeps its name in the comment and is told nothing (KOB-3).
            if !truthy(m.get("archivedAt")) {
                mentioned.push(m);
            }
        }
    }
    let mut preview = plain(text, &names);
    if operator(w).is_some() {
        preview = format!("{}: {preview}", signed(w, me));
    }
    let viewer = viewer_for(me);
    let actor_runs = acting_runs(ctx, w, me)?;
    let notice = |kind: &'static str| Notice {
        workspace_id: workspace_id.to_owned(),
        kind,
        actor_id: Some(str_of(me, "_id").to_owned()),
        actor_runs: actor_runs.clone(),
        title: format!("{key} {}", str_of(&issue, "title")),
        preview: Some(preview.clone()),
        issue_id: Some(issue_id.to_owned()),
        ..Notice::default()
    };
    let mut told = HashSet::new();
    for m in &mentioned {
        told.insert(str_of(m, "_id").to_owned());
        let agent = str_of(m, "kind") == "agent";
        let session = if agent {
            session_for(w, &viewer, str_of(m, "_id"), About { issue_id: Some(issue_id), ..Default::default() })?
        } else {
            None
        };
        if agent {
            let addressed = Addressed {
                agent: Some(m),
                by: Some(me),
                issue_id: Some(issue_id),
                comment: Some(text),
                activity_id: Some(&activity),
                session: session.as_deref(),
                ..Addressed::default()
            };
            if on_agent_addressed(ctx, w, addressed)? {
                continue;
            }
        }
        notify_routed(w, &viewer, str_of(m, "_id"), notice("mention"), Some(session))?;
    }
    for to in [opt_str(&issue, "assigneeId"), opt_str(&issue, "creatorId")].into_iter().flatten() {
        if !told.insert(to.to_owned()) {
            continue;
        }
        notify(w, &viewer, to, notice("comment"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What `validPriority` and `shown` say of values the agent API may send, as today's code says it.
    #[test]
    fn a_priority_that_is_not_a_whole_number_from_0_to_4_is_refused_quoting_it() {
        let refused = |p: Value| match valid_priority_of(&p) {
            Err(AppError::App { code: "bad_request", message }) => message.rsplit("; got ").next().unwrap().to_owned(),
            other => panic!("{p}: {other:?}"),
        };
        assert_eq!(valid_priority_of(&json!(3)).unwrap(), 3);
        assert_eq!(valid_priority_of(&json!(0.0)).unwrap(), 0);
        assert_eq!(refused(json!(2.5)), "2.5");
        assert_eq!(refused(json!(9)), "9");
        assert_eq!(refused(json!("high")), r#""high""#);
        assert_eq!(refused(json!("x".repeat(50))), format!("\"{}\"", "x".repeat(40)));
        assert_eq!(refused(json!(true)), "true");
        assert_eq!(refused(Value::Null), "null");
        assert_eq!(refused(json!([1.0, "a"])), r#"[1,"a"]"#);
        assert_eq!(refused(json!({ "p": 2 })), r#"{"p":2}"#);
        assert_eq!(refused(json!(["y".repeat(50)])), format!("[\"{}", "y".repeat(38)));
    }

    /// The work queue's own moves (`fromQueue`, issues.ts:692): only they move a queued issue, and they close one
    /// whatever its sub-issues say.
    #[test]
    fn only_the_work_queue_moves_a_queued_issue_and_closes_it_with_open_sub_issues() {
        let w = crate::functions::world::World::new("from-queue");
        let p = w.put(
            Table::Projects,
            json!({ "workspaceId": w.ws, "name": "Launch", "key": "LAU", "color": "#111", "status": "active",
                    "nextIssueNumber": 3, "order": 1 }),
        );
        let issue = |number: i64, extra: Value| {
            let mut row = json!({ "workspaceId": w.ws, "projectId": p, "number": number, "title": "Fix login",
                                  "status": "todo", "priority": 0, "creatorId": w.me, "labels": [], "rank": 1024 * number });
            row.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            w.put(Table::Issues, row)
        };
        let queued = issue(1, json!({ "workQueue": { "state": "queued" } }));
        issue(2, json!({ "parentId": queued }));
        let me = w.app.store.read(|r| r.get(Table::Members, &w.me)).unwrap().unwrap();
        let ctx = Ctx::new(&w.app, &w.owner);
        let change = |status: &str, from_queue: bool| {
            let a = status_change(&queued, status, false);
            w.app.store.write(|t| Ok(update_issue(&ctx, t, &me, &a, from_queue, None))).unwrap()
        };
        let refused = |r: AppResult<()>| match r {
            Err(AppError::App { code: "conflict", message }) => message,
            other => panic!("{other:?}"),
        };
        assert_eq!(refused(change("in_progress", false)), "Use Work queue to claim, review or cancel this issue");
        change("in_progress", true).unwrap();
        change("done", true).unwrap();
        let row = w.app.store.read(|r| r.get(Table::Issues, &queued)).unwrap().unwrap();
        assert_eq!(row["status"], json!("done"));
        // Anyone else is held to the open sub-issue.
        w.patch(Table::Issues, &queued, json!({ "status": "in_progress", "workQueue": null }));
        assert!(refused(change("done", false)).contains("1 open sub-issue"));
    }

    #[test]
    fn labels_order_as_locale_compare() {
        let mut l = vec!["b", "a_b", "a1", "ab", "a-b"];
        l.sort_by(|a, b| locale_cmp(a, b));
        assert_eq!(l, vec!["a_b", "a-b", "a1", "ab", "b"]);
    }

    /// Descriptions whose lists today's backend was asked to tick, and the items it found.
    #[test]
    fn done_when_lists_read_as_todays_backend_reads_them() {
        let items = |d: &str| checklist_of(Some(d));
        let long = "w".repeat(130);
        assert_eq!(items("Intro\n\n## Done when:\n- **First** thing\n  carried on\n- [x] Second `code`\n\n  1. Nested one\nAfter"), vec!["**First** thing carried on", "Second `code`", "Nested one"]);
        // `.` stops at a carriage return, so a list written with Windows line ends has no items.
        assert!(items("Done when\r\n- one\r\n- two\r\n").is_empty());
        assert_eq!(
            items("**Done when**\n\n\t- tabbed [ ] x\n1) numbered\n- \n-   [X]   boxed   item  \nplain stops\n- after"),
            vec!["tabbed [ ] x", "numbered", "boxed item"]
        );
        assert_eq!(items("Done when:\n\nnot a list\n- one"), vec!["one"]);
        assert_eq!(items(&format!("# DONE WHEN :\n* {long}")), vec![long.clone()]);
        for heading in ["_Done when_:", "  ###### done when", "**Done when:**", "Done when::", "done when *:"] {
            assert_eq!(items(&format!("{heading}\n- x")), vec!["x"], "{heading}");
        }
        for not_heading in
            ["####### Done when", "***Done when", "Done whenever", "Done  when", "Done when, then", "- Done when"]
        {
            assert!(items(&format!("{not_heading}\n- x")).is_empty(), "{not_heading}");
        }
        assert_eq!(items("Done when\n-x\n- [x]y\n+ ok"), Vec::<String>::new());
        assert_eq!(items("Done when\n+ ok\n- [x]y\n12. twelve"), vec!["ok", "[x]y", "twelve"]);
        assert_eq!(items("Done when\n- a\n\tb\n \tc\n d"), vec!["a"]);
        assert_eq!(items("Done when\n- [ ]\n- [x] \n- [ ]x"), vec!["[ ]", "[ ]x"]);
        assert!(items("Done when\n- a\u{2028}b\n- c").is_empty());
        assert_eq!(items("Done when\u{a0}\n-\u{a0}x\n\u{3000}- y"), vec!["x", "y"]);
        assert_eq!(
            items(&format!("Done when\n{}", (0..60).map(|i| format!("- {i}\n")).collect::<String>())).len(),
            CHECKLIST_MAX
        );
        assert_eq!(js_len(&items(&format!("Done when\n- {}", "y ".repeat(200)))[0]), ITEM_MAX);
        assert!(items("").is_empty() && checklist_of(None).is_empty());
    }

    #[test]
    fn items_are_keyed_and_shown_as_todays_backend_does() {
        assert_eq!(item_key("  a \u{feff} b\t\nc "), "a b c");
        assert_eq!(item_key("a\u{85}b"), "a\u{85}b");
        assert_eq!(plain_item("**bold** __under__ `code` ***three*** _one_"), "bold under code *three* _one_");
    }

    /// issues.ts collectVisible, as written there, over a list. `count_to` is JavaScript's `countTo`, where 0 is false.
    fn todays_loop(
        rows: &[usize],
        limit: usize,
        keep: &dyn Fn(usize) -> bool,
        count_to: Option<usize>,
        budget: usize,
    ) -> (Vec<usize>, bool, usize, bool) {
        let counting = count_to.is_some_and(|c| c != 0);
        let mut out = Vec::new();
        let (mut total, mut read) = (0, 0);
        for &row in rows {
            let r = read;
            read += 1;
            if r >= budget {
                return (out, true, total, counting);
            }
            if !keep(row) {
                continue;
            }
            total += 1;
            if out.len() < limit {
                out.push(row);
            } else if !counting || count_to.is_some_and(|c| total > c) {
                return (out, true, total - 1, counting);
            }
        }
        let truncated = total > out.len();
        (out, truncated, total, false)
    }

    /// The same rows, the same counts, and `keep` asked of exactly the same rows (labels are counted there).
    #[test]
    fn collecting_stops_where_todays_loop_stops() {
        let me = Viewer { user_id: "u".into(), memberships: HashMap::new() };
        let doc = |n: usize| json!({ "n": n }).as_object().unwrap().clone();
        let patterns: [&dyn Fn(usize) -> bool; 4] = [&|_| true, &|n| n % 2 == 1, &|_| false, &|n| n % 3 != 0];
        for size in 0..9 {
            let rows: Vec<usize> = (0..size).collect();
            for limit in 0..5 {
                for count_to in [None, Some(0), Some(2), Some(4), Some(7)] {
                    for budget in [0, 1, 3, 5, 8, usize::MAX] {
                        for pass in patterns {
                            let asked_today = RefCell::new(Vec::new());
                            let want = todays_loop(
                                &rows,
                                limit,
                                &|n| {
                                    asked_today.borrow_mut().push(n);
                                    pass(n)
                                },
                                count_to,
                                budget,
                            );
                            let asked = RefCell::new(Vec::new());
                            let keep = |_: &Viewer, d: &Doc| {
                                let n = d["n"].as_u64().unwrap() as usize;
                                asked.borrow_mut().push(n);
                                pass(n)
                            };
                            let got = collect_visible(
                                Walk::new(rows.iter().map(|n| doc(*n))),
                                &me,
                                limit,
                                &keep,
                                count_to,
                                budget,
                            );
                            let got_rows: Vec<usize> =
                                got.rows.iter().map(|d| d.get()["n"].as_u64().unwrap() as usize).collect();
                            let case = format!("size {size} limit {limit} count_to {count_to:?} budget {budget}");
                            assert_eq!((got_rows, got.truncated, got.total, got.capped), want, "{case}");
                            assert_eq!(asked.into_inner(), asked_today.into_inner(), "{case}");
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod review_tests {
    use super::*;

    // TS: reviews.ts:128 assertNoBlockingFindings
    #[test]
    fn an_agent_cannot_mark_done_what_its_latest_review_round_blocked() {
        let doc = |v: Value| -> Doc { v.as_object().unwrap().clone().into_iter().collect() };
        let (agent, person) = (doc(json!({ "kind": "agent" })), doc(json!({ "kind": "human" })));
        let blocked = doc(json!({ "review": { "round": 1, "blocking": 2, "verdict": "changes" } }));
        let refused = assert_no_blocking_findings(&agent, &blocked, "KOB-1").unwrap_err();
        assert_eq!(
            refused.to_string(),
            AppError::app("conflict", "KOB-1's latest review round left 2 blocking findings. Fix them and record a round that approves, or ask a person to mark it done.").to_string()
        );
        let one = doc(json!({ "review": { "round": 1, "blocking": 1 } }));
        assert!(assert_no_blocking_findings(&agent, &one, "KOB-1")
            .unwrap_err()
            .to_string()
            .contains("left 1 blocking finding."));
        assert!(assert_no_blocking_findings(&person, &blocked, "KOB-1").is_ok());
        let approved = doc(json!({ "review": { "round": 2, "blocking": 0 } }));
        assert!(assert_no_blocking_findings(&agent, &approved, "KOB-1").is_ok());
        assert!(assert_no_blocking_findings(&agent, &doc(json!({})), "KOB-1").is_ok());
    }
}
