//! What an agent is told its page shows, on a pinned day.

use serde_json::{json, Value};

use super::*;
use crate::access::require_member;
use crate::functions::reviews_tests::Fixture;

const DAY: &str = "2026-12-25";

/// Vans, and what was spent on them.
fn vans(f: &Fixture) -> (Value, Value) {
    let vans = f.agent(
        "db_create",
        json!({ "name": "Vans", "properties": [{ "name": "Van", "type": "title" }, { "name": "MOT", "type": "date" }] }),
    )["id"]
        .clone();
    f.agent(
        "db_rows_add",
        json!({ "database": vans, "rows": [
            { "Van": "Red", "MOT": "2026-12-20" }, { "Van": "Blue", "MOT": "2026-12-25" }, { "Van": "Old", "MOT": "2026-08-01" },
        ] }),
    );
    let spent = f.agent(
        "db_create",
        json!({ "name": "Spending", "properties": [
            { "name": "What", "type": "title" },
            { "name": "Kind", "type": "select", "settings": { "options": ["Fuel", "Repair"] } },
            { "name": "Cost", "type": "number" },
            { "name": "On", "type": "date" },
            { "name": "For", "type": "relation", "settings": { "relation": { "databaseId": vans, "twoWay": false } } },
        ] }),
    )["id"]
        .clone();
    f.agent(
        "db_rows_add",
        json!({ "database": spent, "rows": [
            { "What": "Diesel", "Kind": "Fuel", "Cost": 60.456, "On": "2026-12-02", "For": ["Red"] },
            { "What": "Brakes", "Kind": "Repair", "Cost": 240, "On": "2026-12-09", "For": ["Blue"] },
            { "What": "Petrol", "Kind": "Fuel", "Cost": 40, "On": "2026-11-30", "For": ["Red"] },
            { "What": "Wash", "Cost": 5, "On": "2026-10-01" },
        ] }),
    );
    (vans, spent)
}

fn said(f: &Fixture, spec: Value) -> Value {
    let page = f.agent("ui_page_create", json!({ "spec": spec }));
    let spec = f.agent("ui_page_get", json!({ "page": page["id"] }))["spec"].clone();
    let ctx = Ctx::new(&f.w.app, &f.w.app.identity);
    let shown = |r: &Read| {
        let me = require_member(&ctx, r, &f.s.ws)?;
        shows_on(&ctx, r, &me, &spec, DAY)
    };
    f.w.app.store.read(|r| shown(r).map_err(anyhow::Error::from)).unwrap()
}

#[test]
fn an_agent_is_told_what_its_page_shows() {
    let f = Fixture::new("ui-shows");
    let (vans, spent) = vans(&f);
    let month = json!({ "propertyId": "On", "unit": "month" });
    let due = json!({ "propertyId": "MOT", "op": "on_or_before_today" });
    let spec = json!({
        "title": "Vans",
        "cover": {
            "colour": "#3366aa", "drawing": "leaf",
            "says": [
                { "say": "{gone} lost", "figure": "due", "op": "gt", "value": 0 },
                { "say": "{due} {due|van is|vans are} due", "line": "{next} first, with {left} left.", "figure": "due", "op": "gt", "value": 1 },
                { "say": "All well" },
            ],
            "figures": [
                { "name": "due", "databaseId": vans, "aggregation": "count", "filter": due },
                { "name": "next", "databaseId": vans, "showPropertyId": "Van", "sort": [{ "propertyId": "MOT", "direction": "asc" }] },
                { "name": "left", "databaseId": spent, "aggregation": "sum", "propertyId": "Cost", "over": month, "leftOf": 500 },
                { "name": "gone", "databaseId": spent, "aggregation": "avg", "propertyId": "Cost", "filter": { "propertyId": "What", "op": "equals", "value": "nothing" } },
            ],
        },
        "root": { "type": "tabs", "tabs": [
            { "label": "Now", "children": [
                { "type": "kpi_card", "title": "Spent", "databaseId": spent, "aggregation": "sum", "propertyId": "Cost", "over": month },
                { "type": "calendar_view", "title": "Due", "databaseId": vans, "datePropertyId": "MOT", "titlePropertyId": "Van" },
                { "type": "list_view", "databaseId": spent, "propertyIds": ["Cost"], "sort": [{ "propertyId": "Cost", "direction": "desc" }] },
                { "type": "action_button", "label": "Add", "action": { "type": "db_row_create", "databaseId": spent } },
            ] },
            { "label": "Spending", "children": [
                { "type": "section", "title": "By van", "children": [
                    { "type": "chart_block", "databaseId": spent, "chartType": "bar", "groupByPropertyId": "For", "aggregation": "sum", "valuePropertyId": "Cost", "splitByPropertyId": "Kind" },
                ] },
                { "type": "chart_block", "title": "By month", "databaseId": spent, "chartType": "bar", "groupByPropertyId": "On", "aggregation": "count" },
                { "type": "board_view", "title": "Kinds", "databaseId": spent, "groupByPropertyId": "Kind", "cardPropertyIds": [] },
                { "type": "kpi_card", "title": "Lost", "databaseId": spent, "aggregation": "count", "filter": { "propertyId": "Cost", "op": "gt", "value": 999 } },
            ] },
        ] },
    });
    assert_eq!(
        said(&f, spec),
        json!({
            "day": DAY,
            "cover": "3 vans are due | Old first, with 199.54 left.",
            "blocks": [
                "Now / Spent: 300.46 from 2 rows",
                "Now / Due: 2 rows: Red (2026-12-20), Blue (2026-12-25)",
                "Now / list_view: 4 rows: Brakes, Diesel, Petrol and 1 more",
                "Spending / By van: Blue 240, Red 100.46, none 5",
                "Spending / By month: 2026-10 1, 2026-11 1, 2026-12 2",
                "Spending / Kinds: Fuel 2, Repair 1, none 1",
                "Spending / Lost: no rows",
            ],
        })
    );
}

/// The reply to a new page, a change and a read all have it, on the day it is.
#[test]
fn every_answer_about_a_page_says_what_it_shows() {
    let f = Fixture::new("ui-shows-replies");
    let (vans, _) = vans(&f);
    let list = |title: &str| {
        json!({ "title": "Vans", "root": { "type": "stack", "children": [
            { "type": "data_table", "title": title, "databaseId": vans, "propertyIds": ["Van"] },
        ] } })
    };
    let made = f.agent("ui_page_create", json!({ "spec": list("All") }));
    assert_eq!(made["shows"]["blocks"], json!(["All: 3 rows: Red, Blue, Old"]));
    assert_eq!(made["shows"].get("cover"), None);
    let changed = f.agent(
        "ui_page_update",
        json!({ "page": made["id"], "expected_version": made["version"], "spec": list("Every van") }),
    );
    assert_eq!(changed["shows"]["blocks"], json!(["Every van: 3 rows: Red, Blue, Old"]));
    let read = f.agent("ui_page_get", json!({ "page": made["id"] }));
    assert_eq!(read["shows"], changed["shows"]);
}

#[test]
fn a_stretch_is_the_days_the_page_looks_at() {
    // Friday 25 December 2026. The browser's own are in stretch.test.ts.
    let today = civil_days(2026, 12, 25);
    let of = |over: Value| {
        let (from, to) = stretch(&over, today);
        (day_text(from), day_text(to))
    };
    let days = |from: &str, to: &str| (from.to_owned(), to.to_owned());
    assert_eq!(of(json!({ "last": 7, "unit": "day" })), days("2026-12-19", "2026-12-25"));
    assert_eq!(of(json!({ "unit": "week" })), days("2026-12-21", "2026-12-27"));
    assert_eq!(of(json!({ "last": 2, "unit": "week" })), days("2026-12-14", "2026-12-27"));
    assert_eq!(of(json!({ "unit": "month" })), days("2026-12-01", "2026-12-31"));
    assert_eq!(of(json!({ "last": 14, "unit": "month" })), days("2025-11-01", "2026-12-31"));
    assert_eq!(of(json!({ "last": 2, "unit": "year" })), days("2025-01-01", "2026-12-31"));
}
