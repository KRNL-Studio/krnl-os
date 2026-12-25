//! What a page shows now, in words, for the agent that wrote it. An agent cannot see the page, so without this it
//! learns of an empty list, a chart of one bar or a headline that never fits from the person who asked for it.
//!
//! It asks what the page asks (resolve.ts and cover.ts), with the numbers left as they are: how they are written
//! is for the page and the person reading it. Days are counted in UTC, since an agent has no zone of its own.

use std::collections::BTreeMap;

use krnl_core::{AppError, AppResult};
use krnl_store::{Doc, Read};
use serde_json::{json, Map, Value};

use super::database_shared::number_text;
use super::js::{civil_date, civil_days, to_iso_string};
use super::now_ms;
use super::ui_data::{answered, day_text, Ask, Clock, EMPTY, OTHER};
use crate::rpc::Ctx;

/// The most blocks told of, and the names and groups said of each.
const MAX_TOLD: usize = 60;
const MAX_NAMES: usize = 3;
const MAX_GROUPS: usize = 6;
/// Days back a calendar still shows a date, and how far on when the block does not say (resolve.ts).
const OVERDUE_DAYS: i64 = 30;
const WINDOW_DAYS: i64 = 60;
const WEEKDAYS: [&str; 7] = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

pub(super) fn shows(ctx: &Ctx, r: &Read, me: &Doc, spec: &Value) -> AppResult<Value> {
    let now = to_iso_string(now_ms()).unwrap_or_default();
    shows_on(ctx, r, me, spec, &now[..10])
}

fn shows_on(ctx: &Ctx, r: &Read, me: &Doc, spec: &Value, day: &str) -> AppResult<Value> {
    let clock = Clock::new(day, None)?;
    let figures = spec["cover"]["figures"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut asks: Vec<Value> = figures.iter().map(|f| figure_ask(f, clock.today)).collect();
    let mut blocks = vec![];
    within(&spec["root"], "", None, &mut |name, block| {
        if let Some(ask) = block_ask(block, clock.today) {
            blocks.push((name, block));
            asks.push(ask);
        }
    });
    let left = blocks.len().saturating_sub(MAX_TOLD);
    blocks.truncate(MAX_TOLD);
    asks.truncate(figures.len() + blocks.len());
    let asks: Vec<Ask> =
        serde_json::from_value(Value::Array(asks)).map_err(|e| AppError::Internal(anyhow::anyhow!(e)))?;
    let found = answered(ctx, r, me, &asks, &clock)?.into_inner();
    let said = |of: &Value, answer: &Value| -> Said {
        Said { properties: found.databases[text(of, "databaseId")]["properties"].clone(), answer: answer.clone() }
    };
    let (of_figures, of_blocks) = found.answers.split_at(figures.len());
    let mut out = json!({ "day": day });
    if spec["cover"].is_object() {
        let known = figures
            .iter()
            .zip(of_figures)
            .filter_map(|(f, answer)| Some((text(f, "name").to_owned(), figure(f, &said(f, answer), &found.labels)?)));
        out["cover"] = json!(headline(&spec["cover"], &known.collect()));
    }
    let mut told: Vec<String> = blocks
        .iter()
        .zip(of_blocks)
        .map(|((name, block), answer)| format!("{name}: {}", said(block, answer).of(block, &found.labels)))
        .collect();
    if left > 0 {
        told.push(format!("and {left} more blocks"));
    }
    out["blocks"] = json!(told);
    Ok(out)
}

fn text<'v>(v: &'v Value, key: &str) -> &'v str {
    v[key].as_str().unwrap_or_default()
}

/// Runs `f` on every block, with where it stands: its tab, then its title, or its section's, or what it is.
fn within<'v>(block: &'v Value, tab: &str, section: Option<&'v str>, f: &mut impl FnMut(String, &'v Value)) {
    let title = block["title"].as_str();
    let name = title.or(section).unwrap_or_else(|| text(block, "type"));
    f(if tab.is_empty() { name.to_owned() } else { format!("{tab} / {name}") }, block);
    for inner in block["children"].as_array().into_iter().flatten() {
        within(inner, tab, title.or(section), f);
    }
    for t in block["tabs"].as_array().into_iter().flatten() {
        let label = text(t, "label");
        let tab = if tab.is_empty() { label.to_owned() } else { format!("{tab} / {label}") };
        t["children"].as_array().into_iter().flatten().for_each(|inner| within(inner, &tab, None, f));
    }
}

/// The days `over` looks at. This week, month and year run to their end (stretch.ts `stretchOf`).
fn stretch(over: &Value, today: i64) -> (i64, i64) {
    let last = over["last"].as_i64().unwrap_or(1);
    let (year, month, _) = civil_date(today);
    let first = |months: i64| civil_days(months.div_euclid(12), months.rem_euclid(12) + 1, 1);
    let this = year * 12 + month - 1;
    match text(over, "unit") {
        "day" => (today + 1 - last, today),
        "week" => {
            // 1 January 1970 was a Thursday.
            let monday = today - (today + 3).rem_euclid(7);
            (monday + 7 * (1 - last), monday + 6)
        }
        "year" => (first((year + 1 - last) * 12), first((year + 1) * 12) - 1),
        _ => (first(this + 1 - last), first(this + 1) - 1),
    }
}

/// What a figure or a block reads: its database, and its own filter with the days it looks at.
fn reads(of: &Value, more: Vec<Value>) -> Map<String, Value> {
    let mut ask = Map::from_iter([("databaseId".to_owned(), of["databaseId"].clone())]);
    let filters: Vec<Value> = of.get("filter").cloned().into_iter().chain(more).collect();
    if !filters.is_empty() {
        ask.insert("filter".into(), json!({ "op": "and", "filters": filters }));
    }
    ask
}

fn days(property: &Value, (from, to): (i64, i64)) -> Vec<Value> {
    let on = |op: &str, day: i64| json!({ "propertyId": property, "op": op, "value": day_text(day) });
    vec![on("gte", from), on("lte", to)]
}

fn during(of: &Value, today: i64) -> Map<String, Value> {
    reads(of, of.get("over").map_or(vec![], |over| days(&over["propertyId"], stretch(over, today))))
}

fn measure(of: &Value, property: &str) -> Value {
    let mut m = json!({ "aggregation": of["aggregation"].as_str().unwrap_or("count") });
    if let Some(id) = of.get(property) {
        m["propertyId"] = id.clone();
    }
    json!([m])
}

fn rows(of: &Value, shown: &[&Value], limit: usize) -> Value {
    json!({ "propertyIds": shown, "sort": of.get("sort").cloned().unwrap_or(json!([])), "limit": limit })
}

fn figure_ask(f: &Value, today: i64) -> Value {
    let mut ask = during(f, today);
    match f.get("showPropertyId") {
        Some(id) => ask.insert("rows".into(), rows(f, &[id], 1)),
        None => ask.insert("measures".into(), measure(f, "propertyId")),
    };
    ask.into()
}

/// None for a block with nothing to say: a layout, a button, the row of today, a widget.
fn block_ask(b: &Value, today: i64) -> Option<Value> {
    let filled = |id: &Value| vec![json!({ "propertyId": id, "op": "not_empty" })];
    let mut ask = during(b, today);
    match text(b, "type") {
        "kpi_card" => _ = ask.insert("measures".into(), measure(b, "propertyId")),
        "chart_block" => {
            let by = &b["groupByPropertyId"];
            let over = b.get("over").filter(|o| &o["propertyId"] == by).map(|o| stretch(o, today));
            let usual = match over.map_or(i64::MAX, |(from, to)| to - from) {
                ..31 => "day",
                31..230 => "week",
                _ => "month",
            };
            let grain = b["grain"].as_str().unwrap_or(usual);
            ask.insert("measures".into(), measure(b, "valuePropertyId"));
            ask.insert("by".into(), json!({ "propertyId": by, "grain": grain }));
        }
        "board_view" => _ = ask.insert("by".into(), json!({ "propertyId": b["groupByPropertyId"] })),
        "data_table" | "list_view" | "gallery_view" => _ = ask.insert("rows".into(), rows(b, &[], MAX_NAMES)),
        "calendar_view" => {
            let date = &b["datePropertyId"];
            let to = today + b["windowDays"].as_i64().unwrap_or(WINDOW_DAYS);
            ask = reads(b, days(date, (today - OVERDUE_DAYS, to)));
            let sorted = json!({ "sort": [{ "propertyId": date, "direction": "asc" }] });
            ask.insert("rows".into(), rows(&sorted, &[date], MAX_NAMES));
        }
        "time_view" => ask = reads(b, filled(&b["datePropertyId"])),
        "factors_block" => ask = reads(b, filled(&b["propertyId"])),
        _ => return None,
    }
    Some(ask.into())
}

/// An answer, and the columns of the database it came from.
struct Said {
    properties: Value,
    answer: Value,
}

impl Said {
    fn property(&self, id: &Value) -> &Value {
        self.properties.as_array().into_iter().flatten().find(|p| &p["id"] == id).unwrap_or(&Value::Null)
    }

    fn of(&self, b: &Value, labels: &Map<String, Value>) -> String {
        let a = &self.answer;
        let Some(matched) = a["matched"].as_u64() else { return "cannot be shown".into() };
        let count = if matched == 1 { "1 row".to_owned() } else { format!("{matched} rows") };
        if matched == 0 {
            return "no rows".into();
        }
        if let Some(value) = a["values"].get(0).filter(|_| a.get("groups").is_none()) {
            return match value.as_f64() {
                Some(n) => format!("{} from {count}", short(n)),
                None => format!("no numbers in {count}"),
            };
        }
        if let Some(groups) = a["groups"].as_array() {
            return self.groups(b, groups, labels);
        }
        let Some(rows) = a["rows"].as_array() else { return count };
        let date = b.get("datePropertyId");
        let names = rows.iter().map(|row| {
            let title = Some(text(row, "title")).filter(|t| !t.is_empty()).unwrap_or("Untitled");
            match date {
                Some(id) => {
                    format!("{title} ({})", cell(self.property(id), &row["values"][text(b, "datePropertyId")], labels))
                }
                None => title.to_owned(),
            }
        });
        format!("{count}: {}", some(names.collect(), matched as usize, "more"))
    }

    fn groups(&self, b: &Value, groups: &[Value], labels: &Map<String, Value>) -> String {
        let property = self.property(&b["groupByPropertyId"]);
        let weekday = b["grain"] == "weekday";
        let one = |g: &Value| {
            let key = &g["key"];
            let name = match key.as_str().unwrap_or_default() {
                EMPTY => "none".to_owned(),
                OTHER => "the rest".to_owned(),
                k if weekday => {
                    k.parse().ok().and_then(|n: usize| WEEKDAYS.get(n.wrapping_sub(1))).map_or(k, |d| d).to_owned()
                }
                "true" if property["type"] == "checkbox" => "yes".to_owned(),
                "false" if property["type"] == "checkbox" => "no".to_owned(),
                _ => cell(property, key, labels),
            };
            let value = g["values"].get(0).unwrap_or(&g["rows"]);
            format!("{name} {}", value.as_f64().map_or("nothing".to_owned(), short))
        };
        // Dates come oldest first, and it is the latest that say how things are.
        let dated = !weekday && b["type"] == "chart_block" && b["grain"] != "hour" && is_date(property);
        if dated {
            let latest = &groups[groups.len().saturating_sub(MAX_GROUPS)..];
            return some(latest.iter().map(one).collect(), groups.len(), "before");
        }
        some(groups.iter().take(MAX_GROUPS).map(one).collect(), groups.len(), "more")
    }
}

fn is_date(property: &Value) -> bool {
    super::ui_spec::DATES.contains(&super::ui_spec::result_type(property))
}

/// "Fern, Ivy and 3 more".
fn some(said: Vec<String>, all: usize, word: &str) -> String {
    match all.saturating_sub(said.len()) {
        0 => said.join(", "),
        left => format!("{} and {left} {word}", said.join(", ")),
    }
}

fn short(n: f64) -> String {
    number_text((n * 100.0).round() / 100.0)
}

/// A cell in words: an option by its name, a linked row by its title, a date by its start.
fn cell(property: &Value, v: &Value, labels: &Map<String, Value>) -> String {
    match v {
        Value::Array(list) => list.iter().map(|v| cell(property, v, labels)).collect::<Vec<_>>().join(", "),
        Value::Object(o) => o.get("start").map_or(String::new(), |v| cell(property, v, labels)),
        Value::Number(n) => n.as_f64().map_or(String::new(), short),
        Value::Bool(b) => if *b { "yes" } else { "no" }.into(),
        Value::String(s) => {
            let options = property["settings"]["options"].as_array();
            let option = options.into_iter().flatten().find(|o| &o["id"] == v).and_then(|o| o["name"].as_str());
            option.or_else(|| labels.get(s).and_then(Value::as_str)).unwrap_or(s).to_owned()
        }
        Value::Null => String::new(),
    }
}

/// A figure of the cover, as a number to compare and as words. None when there is nothing to say (cover.ts).
fn figure(f: &Value, said: &Said, labels: &Map<String, Value>) -> Option<(f64, String)> {
    if let Some(id) = f.get("showPropertyId") {
        let row = said.answer["rows"].get(0)?;
        let property = said.property(id);
        let words = match property["type"].as_str()? {
            "title" => text(row, "title").to_owned(),
            _ => cell(property, &row["values"][id.as_str()?], labels),
        };
        return Some((1.0, words));
    }
    // Adding up nothing is 0. The average of nothing is no number at all.
    let adds = ["sum", "count"].contains(&f["aggregation"].as_str().unwrap_or("count"));
    let value = said.answer["values"].get(0)?.as_f64().or(adds.then_some(0.0))?;
    let left = f["leftOf"].as_f64().map_or(value, |of| of - value);
    Some((left, short(left)))
}

/// The first thing the cover has to say that is so.
fn headline(cover: &Value, known: &BTreeMap<String, (f64, String)>) -> String {
    let so = |says: &Value| -> bool {
        let (Some(by), Some(op), Some(value)) = (says["figure"].as_str(), says["op"].as_str(), says["value"].as_f64())
        else {
            return true;
        };
        known.get(by).is_some_and(|(now, _)| match op {
            "equals" => *now == value,
            "not_equals" => *now != value,
            "gt" => *now > value,
            "gte" => *now >= value,
            "lt" => *now < value,
            _ => *now <= value,
        })
    };
    let mut says = cover["says"].as_array().into_iter().flatten().filter(|s| so(s));
    let said = says.find_map(|s| Some((filled(text(s, "say"), known)?, s["line"].as_str())));
    match said {
        Some((say, line)) => match line.and_then(|l| filled(l, known)) {
            Some(line) => format!("{say} | {line}"),
            None => say,
        },
        None => "None of its lines is so now, so it shows the title alone".into(),
    }
}

/// The words with their figures in them, or None when one of those has nothing to say.
fn filled(words: &str, known: &BTreeMap<String, (f64, String)>) -> Option<String> {
    let mut out = String::new();
    let mut rest = words;
    while let Some((before, after)) = rest.split_once('{') {
        let Some((inside, after)) = after.split_once('}') else { break };
        let mut parts = inside.split('|');
        let (value, words) = known.get(parts.next()?).filter(|(_, words)| !words.is_empty())?;
        out.push_str(before);
        // The word that goes with it, for 1 and for any other.
        out.push_str(match (parts.next(), parts.next()) {
            (Some(one), Some(more)) => {
                if *value == 1.0 {
                    one
                } else {
                    more
                }
            }
            _ => words,
        });
        rest = after;
    }
    Some(out + rest)
}

#[cfg(test)]
#[path = "ui_shows_tests.rs"]
mod tests;
