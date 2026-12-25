//! What an app asks of its databases (`uiData:ask`). A block needs a few figures, a few groups or a few rows,
//! never the whole table, so it says which, and all of an app's questions are answered in one read: each database
//! is loaded once, every question about it is worked out over that one copy, and only the answers are sent.
//!
//! The rules (what a filter matches, how dates group, how a total adds up) are resolve.ts's, and answers.ts holds
//! the same engine for previews and tests. `ui_data_cases.json` is run by both, so the two cannot drift apart.
//!
//! A database the member cannot reach, or one that is gone, reads as null, and so does every answer from it. A
//! question that names a property the member cannot see has a null answer too: the app shows a repair card for it.

use std::borrow::Cow;
use std::cell::OnceCell;
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::rc::Rc;

use krnl_core::access::{check, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

use super::args::{args, id_arg, optional};
use super::database_computed::{compute_rows, properties};
use super::database_query::database_rows;
use super::database_relations::{project_database, relation_rows};
use super::database_shared::{computed, field, number_text};
use super::database_values::tz_db;
use super::databases::sort_labels;
use super::js::{civil_date, civil_days, date_parse};
use super::ui_pages::bound_database;
use super::ui_spec::{check_filter, result_type, AGGREGATIONS, DATES};
use super::{Functions, Run};
use crate::access::{access, in_workspace, require_member, viewer_for, Level};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[("uiData:ask", Run::Query(ask_rpc))];

/// The most one call may ask. An app has at most 200 blocks, and shows one tab of them at a time.
const MAX_ASKS: usize = 96;
const MAX_MEASURES: usize = 32;
const MAX_PROPERTIES: usize = 48;
const MAX_ROWS: usize = 500;
/// Groups one answer holds: a year of days, and a little over.
const MAX_DATES: usize = 400;
const MAX_GROUPS: usize = 100;
const GRAINS: &[&str] = &["day", "week", "month", "year", "weekday", "hour"];
/// The group of rows with nothing to group by, and the one of the groups too small to draw.
pub(super) const EMPTY: &str = "__empty";
pub(super) const OTHER: &str = "__other";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AskArgs {
    workspace_id: String,
    /// The viewer's day, YYYY-MM-DD, and time zone.
    today: String,
    #[serde(default, deserialize_with = "optional")]
    time_zone: Option<String>,
    asks: Vec<Ask>,
}

/// One question: of the rows a filter keeps, some figures, the same figures for each group, and some of the rows.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Ask {
    database_id: String,
    #[serde(default, deserialize_with = "optional")]
    filter: Option<Value>,
    #[serde(default)]
    measures: Vec<Measure>,
    #[serde(default, deserialize_with = "optional")]
    by: Option<By>,
    #[serde(default, deserialize_with = "optional")]
    rows: Option<Rows>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Measure {
    aggregation: String,
    /// `count` needs none: it counts rows.
    #[serde(default, deserialize_with = "optional")]
    property_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct By {
    property_id: String,
    /// How finely dates group. Anything else groups by its value.
    #[serde(default, deserialize_with = "optional")]
    grain: Option<String>,
    /// The groups to keep: the largest by the first measure, with the rest as one. Dates keep the latest `dates`.
    #[serde(default, deserialize_with = "optional")]
    most: Option<usize>,
    #[serde(default, deserialize_with = "optional")]
    dates: Option<usize>,
    /// Each group's first figure once more, for each value of another property.
    #[serde(default, deserialize_with = "optional")]
    split: Option<Split>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Split {
    property_id: String,
    #[serde(default, deserialize_with = "optional")]
    most: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Rows {
    property_ids: Vec<String>,
    #[serde(default)]
    sort: Vec<Sort>,
    limit: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Sort {
    property_id: String,
    direction: String,
}

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

impl Ask {
    fn check(&self) -> AppResult<()> {
        if let Some(issue) = self.filter.as_ref().and_then(check_filter) {
            return Err(bad(format!("{}: {}", issue.path, issue.message)));
        }
        if self.measures.len() > MAX_MEASURES {
            return Err(bad(format!("A question has at most {MAX_MEASURES} measures")));
        }
        for m in &self.measures {
            if !AGGREGATIONS.contains(&m.aggregation.as_str()) {
                return Err(bad(format!("Expected one of {}", AGGREGATIONS.join(", "))));
            }
            if m.property_id.is_none() && m.aggregation != "count" {
                return Err(bad("Only a count needs no property"));
            }
        }
        if let Some(by) = &self.by {
            if by.grain.as_ref().is_some_and(|g| !GRAINS.contains(&g.as_str())) {
                return Err(bad(format!("Expected one of {}", GRAINS.join(", "))));
            }
            let within = |n: Option<usize>, max| n.is_none_or(|n| (1..=max).contains(&n));
            let split = by.split.as_ref().and_then(|s| s.most);
            if !within(by.most, MAX_GROUPS) || !within(split, MAX_GROUPS) || !within(by.dates, MAX_DATES) {
                return Err(bad(format!("A question keeps 1 to {MAX_GROUPS} groups, or {MAX_DATES} dates")));
            }
        }
        if let Some(rows) = &self.rows {
            if rows.property_ids.len() > MAX_PROPERTIES || rows.sort.len() > MAX_PROPERTIES {
                return Err(bad(format!("Rows show at most {MAX_PROPERTIES} properties")));
            }
            if !(1..=MAX_ROWS).contains(&rows.limit) {
                return Err(bad(format!("Rows come at most {MAX_ROWS} at a time")));
            }
            if rows.sort.iter().any(|s| s.direction != "asc" && s.direction != "desc") {
                return Err(bad("Expected asc or desc"));
            }
        }
        Ok(())
    }

    /// Whether it asks for nothing but what the database and its properties are called.
    fn is_bare(&self) -> bool {
        self.filter.is_none() && self.measures.is_empty() && self.by.is_none() && self.rows.is_none()
    }

    /// Every property it names that has to be there. A figure, a column or a sort that is gone only drops out.
    fn needs(&self) -> Vec<&str> {
        fn filter<'f>(f: &'f Value, out: &mut Vec<&'f str>) {
            match f["filters"].as_array() {
                Some(list) => list.iter().for_each(|f| filter(f, out)),
                None => out.extend(f["propertyId"].as_str()),
            }
        }
        let mut out = vec![];
        if let Some(f) = &self.filter {
            filter(f, &mut out);
        }
        out.extend(self.by.as_ref().map(|b| b.property_id.as_str()));
        out
    }

    /// The rest of what it reads.
    fn reads(&self) -> impl Iterator<Item = &str> {
        let measured = self.measures.iter().filter_map(|m| m.property_id.as_deref());
        let split = self.by.iter().filter_map(|b| b.split.as_ref()).map(|s| s.property_id.as_str());
        measured.chain(split).chain(self.rows.iter().flat_map(|r| {
            r.property_ids.iter().map(String::as_str).chain(r.sort.iter().map(|s| s.property_id.as_str()))
        }))
    }
}

fn ask_rpc(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: AskArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, r, &a.workspace_id)?;
    if a.asks.len() > MAX_ASKS {
        return Err(bad(format!("An app asks at most {MAX_ASKS} questions at a time")));
    }
    a.asks.iter().try_for_each(Ask::check)?;
    let clock = Clock::new(&a.today, a.time_zone.as_deref())?;
    let found = answered(ctx, r, &me, &a.asks, &clock)?;
    Ok(found.map(|f| json!({ "databases": f.databases, "labels": f.labels, "answers": f.answers })))
}

/// The answers in the order asked, the databases they came from, and the titles of the linked rows in them.
pub(super) struct Answers {
    pub databases: Map<String, Value>,
    pub labels: Map<String, Value>,
    pub answers: Vec<Value>,
}

pub(super) fn answered(ctx: &Ctx, r: &Read, me: &Doc, asks: &[Ask], clock: &Clock) -> AppResult<Visible<Answers>> {
    let ac = access(ctx, r, me);
    let mut out = Answers { databases: Map::new(), labels: Map::new(), answers: vec![Value::Null; asks.len()] };
    let mut seen = vec![];
    let mut asked: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    for (i, ask) in asks.iter().enumerate() {
        asked.entry(&ask.database_id).or_default().push(i);
    }
    // One database at a time, so a call never holds more than one of them.
    for (id, places) in asked {
        let Some(found) = bound_database(&ac, r, me, id, Level::View)? else {
            out.databases.insert(id.to_owned(), Value::Null);
            continue;
        };
        let asks: Vec<&Ask> = places.iter().map(|i| &asks[*i]).collect();
        let (info, found_answers) = answer(ctx, r, me, &found, &asks, clock, &mut out.labels)?;
        out.databases.insert(id.to_owned(), info);
        for (place, answer) in places.into_iter().zip(found_answers) {
            out.answers[place] = answer;
        }
        seen.push(check(&viewer_for(me), found, &in_workspace).ok_or_else(AppError::forbidden)?);
    }
    Ok(Visible::from_rows(seen).flatten().map(|_| out))
}

/// Every answer about one database the member may view, and what the app needs to know of the database itself.
fn answer(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    found: &Doc,
    asks: &[&Ask],
    clock: &Clock,
    labels: &mut Map<String, Value>,
) -> AppResult<(Value, Vec<Value>)> {
    let database = Value::Object(found.clone());
    let (shown, _) = project_database(ctx, r, me, database.clone())?;
    let props = properties(&shown);
    let property = |id: &str| props.iter().find(|p| field(p, "id") == id);
    if asks.iter().all(|a| a.is_bare()) {
        let info = json!({ "name": shown["name"], "properties": props, "rows": null });
        return Ok((info, asks.iter().map(|_| json!({ "matched": 0, "values": [], "used": [] })).collect()));
    }
    let stored = database_rows(r, database["_id"].as_str().unwrap_or_default())?;
    let mut rows: Vec<Value> = stored.into_iter().filter(|row| field(row, "archived") == &json!(false)).collect();
    // Formulas and rollups are worked out only when a question reads one.
    let reads_computed = asks
        .iter()
        .flat_map(|a| a.needs().into_iter().chain(a.reads()))
        .any(|id| property(id).is_some_and(|p| computed(field(p, "type"))));
    if reads_computed {
        rows = compute_rows(r, Some((ctx, me)), &database, &rows)?;
    }
    let names = {
        let sorts: Vec<Value> = asks
            .iter()
            .flat_map(|a| a.rows.iter().flat_map(|r| &r.sort))
            .map(|s| json!({ "propertyId": s.property_id }))
            .collect();
        sort_labels(r, me, props, &json!({ "sorts": sorts }))?
    };
    let held = Held::new(props, &rows, &names, clock);
    let mut out = Vec::with_capacity(asks.len());
    for ask in asks {
        if ask.needs().iter().any(|id| property(id).is_none()) {
            out.push(Value::Null);
            continue;
        }
        let (mut answer, picked) = held.answer(ask);
        let linked = held.linked(ask, &answer);
        if !linked.is_empty() {
            name_links(ctx, r, me, &database, linked.iter().map(|i| rows[*i].clone()).collect(), labels)?;
        }
        if let Some(wanted) = &ask.rows {
            // Titles of linked rows, for those shown only.
            if wanted.property_ids.iter().any(|id| property(id).is_some_and(|p| field(p, "type") == "relation")) {
                name_links(ctx, r, me, &database, picked.iter().map(|i| rows[*i].clone()).collect(), labels)?;
            }
            let shown: Vec<Value> = picked.iter().map(|i| held.shown(*i, &wanted.property_ids)).collect();
            answer["rows"] = Value::Array(shown);
        }
        out.push(answer);
    }
    let info = json!({ "name": shown["name"], "properties": props, "rows": rows.len() });
    Ok((info, out))
}

/// Puts in the titles of the rows these are linked to, as far as the member may see them.
fn name_links(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    database: &Value,
    mut rows: Vec<Value>,
    labels: &mut Map<String, Value>,
) -> AppResult<()> {
    relation_rows(ctx, r, me, database, &mut rows)?;
    let relations = rows.iter().filter_map(|row| row["relations"].as_object()).flat_map(Map::values);
    for link in relations.flat_map(|r| r["rows"].as_array().into_iter().flatten()) {
        if let Some(id) = link["id"].as_str() {
            labels.insert(id.to_owned(), link["title"].clone());
        }
    }
    Ok(())
}

/// The viewer's day and time zone.
pub(super) struct Clock {
    pub today: i64,
    zone: jiff::tz::TimeZone,
}

impl Clock {
    pub fn new(today: &str, zone: Option<&str>) -> AppResult<Clock> {
        let name = zone.unwrap_or("UTC");
        Ok(Clock {
            today: day_number(today).ok_or_else(|| bad("today must be a day, YYYY-MM-DD"))?,
            zone: tz_db().get(name).map_err(|_| bad(format!("Unknown time zone {}", cut(name))))?,
        })
    }

    /// The day (counted from 1970) and the hour an instant falls on for the viewer.
    fn at(&self, ms: f64) -> Option<Moment> {
        let at = jiff::Timestamp::from_millisecond(ms as i64).ok()?.to_zoned(self.zone.clone());
        let day = civil_days(at.year().into(), at.month().into(), at.day().into());
        Some(Moment { day, hour: Some(at.hour() as u8) })
    }
}

fn cut(s: &str) -> String {
    s.chars().take(64).collect()
}

#[derive(Clone, Copy, PartialEq, Debug)]
struct Moment {
    day: i64,
    /// None for a day with no time.
    hour: Option<u8>,
}

/// `YYYY-MM-DD` at the start of a text, as days from 1970.
fn day_number(text: &str) -> Option<i64> {
    let b = text.as_bytes();
    let digits = |r: std::ops::Range<usize>| -> Option<i64> {
        b.get(r)?.iter().try_fold(0, |n, c| c.is_ascii_digit().then(|| n * 10 + i64::from(c - b'0')))
    };
    let (y, m, d) = (digits(0..4)?, digits(5..7)?, digits(8..10)?);
    (b[4] == b'-' && b[7] == b'-').then_some(())?;
    let day = civil_days(y, m, d);
    // 31 February is no day.
    (civil_date(day) == (y, m, d)).then_some(day)
}

pub(super) fn day_text(day: i64) -> String {
    let (y, m, d) = civil_date(day);
    format!("{y:04}-{m:02}-{d:02}")
}

/// When a cell is: an instant falls on the viewer's day, and a time with no zone on the day it says.
fn moment(v: &Value, clock: &Clock) -> Option<Moment> {
    let text = match v {
        Value::Number(n) => return clock.at(n.as_f64()?),
        Value::String(s) => s,
        Value::Object(o) => o.get("start")?.as_str()?,
        _ => return None,
    };
    let day = day_number(text)?;
    let rest = &text.as_bytes()[10..];
    if rest.first() != Some(&b'T') {
        return Some(Moment { day, hour: None });
    }
    let zoned = rest.ends_with(b"Z") || rest.iter().skip(1).any(|c| matches!(c, b'+' | b'-'));
    if zoned {
        let ms = date_parse(text);
        return if ms.is_nan() { None } else { clock.at(ms) };
    }
    let hour = text.get(11..13).and_then(|h| h.parse().ok()).filter(|h| *h < 24);
    Some(Moment { day, hour })
}

/// Whether a cell holds nothing.
fn nothing(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::String(s) => s.is_empty(),
        Value::Array(a) => a.is_empty(),
        _ => false,
    }
}

fn number(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite())
}

/// The text of a single value, and a date's start.
fn text_of(v: &Value) -> Cow<'_, str> {
    match v {
        Value::Null => Cow::Borrowed(""),
        Value::String(s) => Cow::Borrowed(s),
        Value::Bool(b) => Cow::Borrowed(if *b { "true" } else { "false" }),
        Value::Number(n) => Cow::Owned(number_text(n.as_f64().unwrap_or(f64::NAN))),
        Value::Array(a) => Cow::Owned(a.iter().map(text_of).collect::<Vec<_>>().join(",")),
        Value::Object(o) => o.get("start").map_or(Cow::Borrowed(""), text_of),
    }
}

/// One property's cells, in the rows' order, taken out once however many questions read them.
struct Column<'a> {
    cells: Vec<&'a Value>,
    is_date: bool,
    moments: OnceCell<Vec<Option<Moment>>>,
}

/// A database's rows, held for as long as its questions are answered.
struct Held<'a> {
    properties: &'a [Value],
    rows: &'a [Value],
    names: &'a Value,
    clock: &'a Clock,
    columns: std::cell::RefCell<HashMap<String, Rc<Column<'a>>>>,
}

type Test<'a> = Box<dyn Fn(usize) -> bool + 'a>;

impl<'a> Held<'a> {
    fn new(properties: &'a [Value], rows: &'a [Value], names: &'a Value, clock: &'a Clock) -> Held<'a> {
        Held { properties, rows, names, clock, columns: Default::default() }
    }

    fn property(&self, id: &str) -> Option<&'a Value> {
        self.properties.iter().find(|p| field(p, "id") == id)
    }

    fn column(&self, id: &str) -> Rc<Column<'a>> {
        if let Some(c) = self.columns.borrow().get(id) {
            return c.clone();
        }
        let is_date = self.property(id).is_some_and(|p| DATES.contains(&result_type(p)));
        let cells = self.rows.iter().map(|row| field(field(row, "values"), id)).collect();
        let column = Rc::new(Column { cells, is_date, moments: OnceCell::new() });
        self.columns.borrow_mut().insert(id.to_owned(), column.clone());
        column
    }

    fn moments<'c>(&self, c: &'c Column<'a>) -> &'c [Option<Moment>] {
        c.moments.get_or_init(|| c.cells.iter().map(|v| moment(v, self.clock)).collect())
    }

    /// What a filter asks of a row, by its place. resolve.ts `matchesFilter`.
    fn test<'t>(&'t self, f: &'t Value) -> Test<'t> {
        if let Some(list) = f["filters"].as_array() {
            let tests: Vec<Test> = list.iter().map(|f| self.test(f)).collect();
            return if f["op"] == "and" {
                Box::new(move |i| tests.iter().all(|t| t(i)))
            } else {
                Box::new(move |i| tests.iter().any(|t| t(i)))
            };
        }
        let column = self.column(f["propertyId"].as_str().unwrap_or_default());
        let target = &f["value"];
        let op = f["op"].as_str().unwrap_or_default();
        let today = self.clock.today;
        let on = move |column: Rc<Column<'a>>, is: Box<dyn Fn(i64) -> bool + 't>| -> Test<'t> {
            Box::new(move |i| column.is_date && self.moments(&column)[i].is_some_and(|m| is(m.day)))
        };
        let not = |yes: bool, test: Test<'t>| -> Test<'t> {
            if yes {
                test
            } else {
                Box::new(move |i| !test(i))
            }
        };
        match op {
            "empty" | "not_empty" => not(op == "empty", Box::new(move |i| nothing(column.cells[i]))),
            "is_checked" | "is_unchecked" => {
                not(op == "is_checked", Box::new(move |i| column.cells[i] == &Value::Bool(true)))
            }
            "equals" | "not_equals" => {
                let text = text_of(target);
                let day = moment(target, self.clock).map(|m| m.day);
                let same = move |i: usize| match column.cells[i] {
                    Value::Array(list) => list.iter().any(|v| v.as_str() == Some(&text)),
                    Value::Number(n) if target.is_number() => n.as_f64() == target.as_f64(),
                    Value::Bool(b) => target.as_bool() == Some(*b),
                    Value::Null => target.is_null(),
                    v => {
                        (!v.is_number() && !target.is_boolean() && !target.is_number() && text_of(v) == text)
                            || (column.is_date && day.is_some() && self.moments(&column)[i].map(|m| m.day) == day)
                    }
                };
                not(op == "equals", Box::new(same))
            }
            "contains" | "not_contains" => {
                let needle = text_of(target).to_lowercase();
                let has = move |i: usize| {
                    !needle.is_empty()
                        && match column.cells[i] {
                            Value::Array(list) => list.iter().any(|v| text_of(v).to_lowercase().contains(&needle)),
                            v => text_of(v).to_lowercase().contains(&needle),
                        }
                };
                not(op == "contains", Box::new(has))
            }
            "any_of" | "none_of" => {
                let wanted: HashSet<Cow<str>> = match target {
                    Value::Array(list) => list.iter().map(text_of).collect(),
                    Value::Null => HashSet::new(),
                    v => HashSet::from([text_of(v)]),
                };
                let has = move |i: usize| match column.cells[i] {
                    Value::Array(list) => list.iter().any(|v| wanted.contains(&text_of(v))),
                    Value::Null => false,
                    v => wanted.contains(&text_of(v)),
                };
                not(op == "any_of", Box::new(has))
            }
            "gt" | "gte" | "lt" | "lte" => {
                let holds = move |o: Ordering| match op {
                    "gt" => o.is_gt(),
                    "gte" => o.is_ge(),
                    "lt" => o.is_lt(),
                    _ => o.is_le(),
                };
                let day = moment(target, self.clock).map(|m| m.day);
                Box::new(move |i| match (number(column.cells[i]), number(target)) {
                    (Some(a), Some(b)) => a.partial_cmp(&b).is_some_and(holds),
                    _ => match (column.is_date.then(|| self.moments(&column)[i]).flatten(), day) {
                        (Some(m), Some(day)) => holds(m.day.cmp(&day)),
                        _ => false,
                    },
                })
            }
            "in_current_month" => {
                let (y, m, _) = civil_date(today);
                on(column, Box::new(move |d| matches!(civil_date(d), (a, b, _) if (a, b) == (y, m))))
            }
            "in_previous_month" => {
                let (y, m, _) = civil_date(civil_days(civil_date(today).0, civil_date(today).1, 1) - 1);
                on(column, Box::new(move |d| matches!(civil_date(d), (a, b, _) if (a, b) == (y, m))))
            }
            "within_past_days" => {
                // Today is one of them, so the past 7 days are a week.
                let from = today + 1 - (number(target).unwrap_or(0.0).max(1.0) as i64);
                on(column, Box::new(move |d| d <= today && d >= from))
            }
            "within_next_days" => {
                let to = today + number(target).unwrap_or(0.0) as i64;
                on(column, Box::new(move |d| d >= today && d <= to))
            }
            "before_today" => on(column, Box::new(move |d| d < today)),
            "on_or_before_today" => on(column, Box::new(move |d| d <= today)),
            "on_or_after_today" => on(column, Box::new(move |d| d >= today)),
            _ => Box::new(|_| false),
        }
    }

    /// The answer to one question, and the places of the rows it shows, in order.
    fn answer(&self, ask: &Ask) -> (Value, Vec<usize>) {
        let matched: Vec<usize> = match &ask.filter {
            Some(f) => {
                let test = self.test(f);
                (0..self.rows.len()).filter(|i| test(*i)).collect()
            }
            None => (0..self.rows.len()).collect(),
        };
        let measured = |places: &[usize]| -> (Vec<Value>, Vec<Value>) {
            ask.measures.iter().map(|m| self.measure(m, places)).map(|(v, used)| (v.json(), json!(used))).unzip()
        };
        let (values, used) = measured(&matched);
        let mut out = json!({ "matched": matched.len(), "values": values, "used": used });
        if let Some(by) = &ask.by {
            let count = Measure { aggregation: "count".into(), property_id: None };
            let first = ask.measures.first().unwrap_or(&count);
            let parts = by.split.as_ref().filter(|s| self.property(&s.property_id).is_some()).map(|s| {
                let by = By { property_id: s.property_id.clone(), grain: None, most: s.most, dates: None, split: None };
                self.groups(&by, &matched, first)
            });
            // Which parts a row is in, by its place, so each group goes through its own rows once.
            let mut within: Vec<Vec<u8>> = vec![];
            if let Some(parts) = &parts {
                out["splits"] = parts.iter().map(|(key, _)| key.as_str()).collect();
                within.resize(self.rows.len(), vec![]);
                for (n, (_, places)) in parts.iter().enumerate() {
                    places.iter().for_each(|i| within[*i].push(n as u8));
                }
            }
            let groups = self.groups(by, &matched, first).into_iter().map(|(key, places)| {
                let mut group = json!({ "key": key, "rows": places.len(), "values": measured(&places).0 });
                if let Some(parts) = &parts {
                    let mut shared = vec![vec![]; parts.len()];
                    for i in places {
                        within[i].iter().for_each(|n| shared[usize::from(*n)].push(i));
                    }
                    group["parts"] = shared.iter().map(|places| self.measure(first, places).0.json()).collect();
                }
                group
            });
            out["groups"] = groups.collect();
        }
        let picked = ask.rows.as_ref().map_or(vec![], |r| self.sorted(matched, &r.sort, r.limit));
        (out, picked)
    }

    /// Places of rows that link to those an answer's groups are named by, one for each, to find their titles with.
    fn linked(&self, ask: &Ask, answer: &Value) -> BTreeSet<usize> {
        let Some(by) = &ask.by else { return BTreeSet::new() };
        let groups = answer["groups"].as_array().into_iter().flatten().filter_map(|g| g["key"].as_str());
        let splits = answer["splits"].as_array().into_iter().flatten().filter_map(Value::as_str);
        let mut out = BTreeSet::new();
        let split = by.split.as_ref().map(|s| (&s.property_id, splits.collect::<HashSet<&str>>()));
        for (id, mut wanted) in [(&by.property_id, groups.collect::<HashSet<&str>>())].into_iter().chain(split) {
            if self.property(id).is_none_or(|p| field(p, "type") != "relation") {
                continue;
            }
            for (i, cell) in self.column(id).cells.iter().enumerate() {
                for link in cell.as_array().into_iter().flatten().filter_map(Value::as_str) {
                    if wanted.remove(link) {
                        out.insert(i);
                    }
                }
            }
        }
        out
    }

    /// One figure over some rows, and how many of them it was worked out from. resolve.ts `aggregate`.
    fn measure(&self, m: &Measure, places: &[usize]) -> (Figure, usize) {
        let Some(id) = &m.property_id else { return (Figure(Some(places.len() as f64)), places.len()) };
        if self.property(id).is_none() {
            return (Figure(None), 0);
        }
        let column = self.column(id);
        if m.aggregation == "count" {
            let n = places.iter().filter(|i| !nothing(column.cells[**i])).count();
            return (Figure(Some(n as f64)), n);
        }
        let numbers: Vec<f64> = places.iter().filter_map(|i| number(column.cells[*i])).collect();
        let figure = match m.aggregation.as_str() {
            "sum" => exact_sum(&numbers),
            _ if numbers.is_empty() => None,
            "avg" => average(&numbers),
            "min" => numbers.iter().copied().reduce(f64::min),
            _ => numbers.iter().copied().reduce(f64::max),
        };
        (Figure(figure), numbers.len())
    }

    /// The groups a property splits the rows into, by key, each row in every group it belongs to. Dates come oldest
    /// first and keep the latest. Anything else comes largest first, and what is past `most` is one group of the rest.
    fn groups(&self, by: &By, places: &[usize], measure: &Measure) -> Vec<(String, Vec<usize>)> {
        let column = self.column(&by.property_id);
        let mut groups: BTreeMap<Cow<str>, Vec<usize>> = BTreeMap::new();
        if column.is_date {
            let grain = by.grain.as_deref().unwrap_or("month");
            let moments = self.moments(&column);
            // Rows of the same day share a key, so each day is written out once.
            let mut keys: HashMap<Slot, String> = HashMap::new();
            for i in places {
                let key = match moments[*i] {
                    Some(m) if grain != "hour" || m.hour.is_some() => {
                        let at = (m.day, if grain == "hour" { m.hour } else { None });
                        keys.entry(at).or_insert_with(|| date_key(m, grain)).clone()
                    }
                    _ => EMPTY.to_owned(),
                };
                groups.entry(Cow::Owned(key)).or_default().push(*i);
            }
            let empty = groups.remove(EMPTY);
            let mut out: Vec<(String, Vec<usize>)> = groups.into_iter().map(|(k, v)| (k.into_owned(), v)).collect();
            if let (None, Some(most)) = (by.dates, by.most) {
                if out.len() + usize::from(empty.is_some()) > most {
                    let old = out.len().saturating_sub(most - 1);
                    let rest = out.drain(..old).map(|(_, places)| places).chain(empty).collect();
                    out.push(together(rest));
                    return out;
                }
            }
            out.drain(..out.len().saturating_sub(by.dates.unwrap_or(MAX_DATES)));
            out.extend(empty.map(|v| (EMPTY.to_owned(), v)));
            return out;
        }
        for i in places {
            match column.cells[*i] {
                v if nothing(v) => groups.entry(Cow::Borrowed(EMPTY)).or_default().push(*i),
                Value::Array(list) => {
                    for v in list {
                        groups.entry(text_of(v)).or_default().push(*i);
                    }
                }
                v => groups.entry(text_of(v)).or_default().push(*i),
            }
        }
        let most = by.most.unwrap_or(MAX_GROUPS);
        let mut ranked: Vec<(f64, String, Vec<usize>)> = groups
            .into_iter()
            .map(|(key, places)| {
                let size = self.measure(measure, &places).0 .0.unwrap_or(f64::NEG_INFINITY);
                (size, key.into_owned(), places)
            })
            .collect();
        // Rows with nothing to group by come last, whatever their size. Ties keep the keys' order.
        ranked.sort_by(|a, b| (a.1 == EMPTY).cmp(&(b.1 == EMPTY)).then_with(|| b.0.total_cmp(&a.0)));
        let mut out: Vec<(String, Vec<usize>)> = ranked.into_iter().map(|(_, key, places)| (key, places)).collect();
        if out.len() > most {
            let rest = out.drain(most - 1..).map(|(_, places)| places).collect();
            out.push(together(rest));
        }
        out
    }

    /// The first `limit` places in the order asked for. Empty cells come last either way. resolve.ts `sortRows`.
    fn sorted(&self, mut places: Vec<usize>, sort: &[Sort], limit: usize) -> Vec<usize> {
        let keys: Vec<(Vec<Option<SortKey>>, bool)> = sort
            .iter()
            .filter_map(|s| {
                self.property(&s.property_id)?;
                let column = self.column(&s.property_id);
                let names = self.names.get(&s.property_id).and_then(Value::as_object);
                let keys = (0..self.rows.len()).map(|i| self.sort_key(&column, names, i)).collect();
                Some((keys, s.direction == "desc"))
            })
            .collect();
        if !keys.is_empty() {
            places.sort_by(|a, b| {
                for (keys, desc) in &keys {
                    let order = match (&keys[*a], &keys[*b]) {
                        (None, None) => Ordering::Equal,
                        (None, Some(_)) => return Ordering::Greater,
                        (Some(_), None) => return Ordering::Less,
                        (Some(a), Some(b)) if *desc => b.cmp(a),
                        (Some(a), Some(b)) => a.cmp(b),
                    };
                    if order.is_ne() {
                        return order;
                    }
                }
                Ordering::Equal
            });
        }
        places.truncate(limit);
        places
    }

    fn sort_key(&self, column: &Column<'a>, names: Option<&Map<String, Value>>, i: usize) -> Option<SortKey> {
        let v = column.cells[i];
        if nothing(v) {
            return None;
        }
        if let Some(n) = number(v) {
            return Some(SortKey::Number(n));
        }
        if column.is_date {
            let m = self.moments(column)[i]?;
            return Some(SortKey::Day(m.day, text_of(v).into_owned()));
        }
        let name = |v: &Value| -> String {
            let text = text_of(v);
            names.and_then(|n| n.get(&*text)).and_then(Value::as_str).map_or_else(|| text.into_owned(), str::to_owned)
        };
        let text = match v {
            Value::Bool(b) => if *b { "Yes" } else { "No" }.to_owned(),
            Value::Array(list) => list.iter().map(name).collect::<Vec<_>>().join(", "),
            v => name(v),
        };
        Some(SortKey::Text(natural(&text)))
    }

    /// A row as an app shows it: its title, the cells asked for, and whether its status says it is done.
    fn shown(&self, i: usize, ids: &[String]) -> Value {
        let row = &self.rows[i];
        let values = field(row, "values");
        let cells: Map<String, Value> = ids
            .iter()
            .filter(|id| self.property(id).is_some())
            .map(|id| (id.clone(), field(values, id).clone()))
            .collect();
        let cell = |p: &Value| field(values, p["id"].as_str().unwrap_or_default());
        let title = self.properties.iter().find(|p| field(p, "type") == "title");
        let title = title.and_then(|p| cell(p).as_str()).unwrap_or_default();
        let done = self.properties.iter().filter(|p| field(p, "type") == "status").any(|p| {
            let options = p.pointer("/settings/options").and_then(Value::as_array);
            options.is_some_and(|all| all.iter().any(|o| field(o, "id") == cell(p) && field(o, "group") == "done"))
        });
        let mut out = json!({ "id": row["_id"], "title": title, "values": cells });
        if done {
            out["done"] = json!(true);
        }
        out
    }
}

/// Several groups as one. A row in two of them is still one row.
fn together(groups: Vec<Vec<usize>>) -> (String, Vec<usize>) {
    let places: BTreeSet<usize> = groups.into_iter().flatten().collect();
    (OTHER.to_owned(), places.into_iter().collect())
}

/// A day, and the hour when the groups are hours.
type Slot = (i64, Option<u8>);

/// The group a moment is in. Weeks are named by their Monday, and Monday is day 1.
fn date_key(m: Moment, grain: &str) -> String {
    // 1 January 1970 was a Thursday.
    let weekday = (m.day + 3).rem_euclid(7);
    match grain {
        "day" => day_text(m.day),
        "week" => day_text(m.day - weekday),
        "year" => day_text(m.day)[..4].to_owned(),
        "weekday" => (weekday + 1).to_string(),
        "hour" => format!("{:02}", m.hour.unwrap_or_default()),
        _ => day_text(m.day)[..7].to_owned(),
    }
}

/// A figure, or none when there is nothing to work out or it is past what a number holds.
struct Figure(Option<f64>);

impl Figure {
    fn json(self) -> Value {
        match self.0 {
            // A whole number reads as one, as JavaScript writes it.
            Some(n) if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 => json!(n as i64),
            Some(n) if n.is_finite() => json!(n),
            _ => Value::Null,
        }
    }
}

/// Neumaier's sum: plain addition loses the small parts of a long list of mixed sizes.
fn compensated(numbers: &[f64]) -> f64 {
    let (mut sum, mut carry) = (0.0f64, 0.0f64);
    for n in numbers {
        let t = sum + n;
        carry += if sum.abs() >= n.abs() { sum - t + n } else { n - t + sum };
        sum = t;
    }
    sum + carry
}

/// A total at 15 significant digits, the most a double always holds, so 0.1 + 0.2 is 0.3.
fn exact_sum(numbers: &[f64]) -> Option<f64> {
    if let [one] = numbers {
        return Some(*one);
    }
    let total = compensated(numbers);
    if !total.is_finite() {
        return None;
    }
    let whole = |n: &f64| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0;
    if total == 0.0 || (whole(&total) && numbers.iter().all(whole)) {
        return Some(total + 0.0);
    }
    format!("{total:.14e}").parse().ok()
}

fn average(numbers: &[f64]) -> Option<f64> {
    let total = compensated(numbers);
    if total.is_finite() {
        return Some(total / numbers.len() as f64);
    }
    // The total overflowed. A running mean never holds it.
    let mean = numbers.iter().enumerate().fold(0.0, |mean, (i, n)| mean + (n - mean) / (i as f64 + 1.0));
    mean.is_finite().then_some(mean)
}

enum SortKey {
    Number(f64),
    Day(i64, String),
    Text(Vec<Piece>),
}

impl SortKey {
    fn cmp(&self, other: &SortKey) -> Ordering {
        let rank = |k: &SortKey| match k {
            SortKey::Number(_) => 0,
            SortKey::Day(..) => 1,
            SortKey::Text(_) => 2,
        };
        match (self, other) {
            (SortKey::Number(a), SortKey::Number(b)) => a.partial_cmp(b).unwrap_or(Ordering::Equal),
            (SortKey::Day(a, x), SortKey::Day(b, y)) => a.cmp(b).then_with(|| x.cmp(y)),
            (SortKey::Text(a), SortKey::Text(b)) => a.cmp(b),
            (a, b) => rank(a).cmp(&rank(b)),
        }
    }
}

/// A text's order as a person reads it: letters whatever their case or accent, and 2 before 10.
#[derive(PartialEq, Eq, PartialOrd, Ord, Debug)]
enum Piece {
    Mark(char),
    Number(u128),
    Letter(char),
}

fn natural(text: &str) -> Vec<Piece> {
    let mut out = vec![];
    let plain = text.nfd().filter(|c| !is_combining_mark(*c));
    let mut chars = plain.flat_map(char::to_lowercase).peekable();
    while let Some(c) = chars.next() {
        if let Some(first) = c.to_digit(10) {
            let mut n = u128::from(first);
            while let Some(d) = chars.peek().and_then(|c| c.to_digit(10)) {
                n = n.saturating_mul(10).saturating_add(d.into());
                chars.next();
            }
            out.push(Piece::Number(n));
        } else if c.is_alphabetic() {
            out.push(Piece::Letter(c));
        } else {
            out.push(Piece::Mark(c));
        }
    }
    out
}

#[cfg(test)]
#[path = "ui_data_tests.rs"]
mod tests;
