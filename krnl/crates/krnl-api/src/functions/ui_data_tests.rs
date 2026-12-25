//! `uiData:ask`: the shared cases that answers.ts runs too, and what a member may ask.

use serde_json::{json, Value};

use super::super::agent_api::tests::{Studio, World};
use super::*;

/// Every number as a float, since JSON writes one number in more than one way.
fn floats(v: &Value) -> Value {
    match v {
        Value::Number(n) => json!(n.as_f64()),
        Value::Array(a) => a.iter().map(floats).collect(),
        Value::Object(o) => o.iter().map(|(k, v)| (k.clone(), floats(v))).collect::<Map<_, _>>().into(),
        v => v.clone(),
    }
}

/// The answers TypeScript gives to the same questions (hub/src/components/intelligent-ui/__tests__/answers.test.ts).
#[test]
fn answers_match_the_ones_a_preview_works_out() {
    let file: Value = serde_json::from_str(include_str!("ui_data_cases.json")).unwrap();
    let props = file["properties"].as_array().unwrap();
    let rows: Vec<Value> =
        file["rows"].as_array().unwrap().iter().map(|r| json!({ "_id": r["id"], "values": r["values"] })).collect();
    let clock = Clock::new(file["today"].as_str().unwrap(), file["timeZone"].as_str()).unwrap();
    let names = &file["names"];
    let held = Held::new(props, &rows, names, &clock);
    let mut wrong = 0;
    for case in file["cases"].as_array().unwrap() {
        let mut asked = case["ask"].clone();
        asked["databaseId"] = json!("db");
        let ask: Ask = serde_json::from_value(asked).unwrap();
        ask.check().unwrap();
        let (mut answer, picked) = held.answer(&ask);
        if ask.rows.is_some() {
            answer["rows"] = picked.iter().map(|i| rows[*i]["_id"].clone()).collect();
        }
        if floats(&answer) != floats(&case["answer"]) {
            wrong += 1;
            if wrong <= 10 {
                eprintln!("{}:\n  expected {}\n  got      {answer}", case["ask"], case["answer"]);
            }
        }
    }
    assert_eq!(wrong, 0, "answers that differ");
}

#[test]
fn days_and_hours_are_the_viewers() {
    let clock = Clock::new("2026-12-25", Some("Asia/Kolkata")).unwrap();
    let day = |s| day_number(s).unwrap();
    // 20:00 in London is 01:30 the next day in Delhi.
    assert_eq!(moment(&json!("2026-12-24T20:00:00Z"), &clock), Some(Moment { day: day("2026-12-25"), hour: Some(1) }));
    assert_eq!(
        moment(&json!({ "start": "2026-12-24T20:00" }), &clock),
        Some(Moment { day: day("2026-12-24"), hour: Some(20) })
    );
    assert_eq!(moment(&json!("2026-12-24"), &clock), Some(Moment { day: day("2026-12-24"), hour: None }));
    assert_eq!(moment(&json!("2026-02-31"), &clock), None);
    assert_eq!(moment(&json!("soon"), &clock), None);
    assert_eq!(date_key(moment(&json!("2026-12-25"), &clock).unwrap(), "week"), "2026-12-21");
    assert_eq!(date_key(moment(&json!("2026-12-25"), &clock).unwrap(), "weekday"), "5");
    assert!(Clock::new("today", None).is_err());
    assert!(Clock::new("2026-12-25", Some("Mars/Base")).is_err());
}

#[test]
fn text_sorts_as_a_person_reads_it() {
    let mut names = ["Day 10", "day 2", "Émile", "zoe", "Adam", "-"];
    names.sort_by_key(|n| natural(n));
    assert_eq!(names, ["-", "Adam", "day 2", "Day 10", "Émile", "zoe"]);
}

fn sleep(w: &World, s: &Studio) -> String {
    let db = w.ui(
        "databases:create",
        json!({ "workspaceId": s.ws, "name": "Sleep", "properties": [
            { "id": "p_night", "name": "Night", "type": "title" },
            { "id": "p_day", "name": "Day", "type": "date" },
            { "id": "p_hours", "name": "Hours", "type": "number" },
        ] }),
    );
    let db = db.as_str().unwrap().to_owned();
    for (day, hours) in [("2026-12-23", 7.5), ("2026-12-24", 6.0), ("2026-11-02", 8.0)] {
        let values = json!({ "p_night": day, "p_day": { "start": day }, "p_hours": hours });
        w.ui("databases:rowsAdd", json!({ "databaseId": db, "rows": [values] }));
    }
    db
}

fn ask(s: &Studio, asks: Value) -> Value {
    json!({ "workspaceId": s.ws, "today": "2026-12-25", "timeZone": "Asia/Kolkata", "asks": asks })
}

#[test]
fn an_app_gets_its_answers_in_one_call_and_only_what_it_asked_for() {
    let w = World::new("ui-data-ask");
    let s = w.studio("KRNL");
    let db = sleep(&w, &s);
    let gone = krnl_core::new_id(Table::Databases);
    let out = w.ui(
        "uiData:ask",
        ask(&s, json!([
            { "databaseId": db, "filter": { "propertyId": "p_day", "op": "in_current_month" },
              "measures": [{ "aggregation": "avg", "propertyId": "p_hours" }, { "aggregation": "count" }] },
            { "databaseId": db, "measures": [{ "aggregation": "sum", "propertyId": "p_hours" }], "by": { "propertyId": "p_day", "grain": "month" } },
            { "databaseId": db, "rows": { "propertyIds": ["p_hours", "p_gone"], "sort": [{ "propertyId": "p_hours", "direction": "desc" }], "limit": 1 } },
            { "databaseId": db, "filter": { "propertyId": "p_gone", "op": "empty" } },
            { "databaseId": db, "measures": [{ "aggregation": "sum", "propertyId": "p_gone" }] },
            { "databaseId": gone, "rows": { "propertyIds": [], "limit": 5 } },
        ])),
    );
    let answers = &out["answers"];
    assert_eq!(answers[0], json!({ "matched": 2, "values": [6.75, 2], "used": [2, 2] }));
    assert_eq!(
        answers[1]["groups"],
        json!([{ "key": "2026-11", "rows": 1, "values": [8] }, { "key": "2026-12", "rows": 2, "values": [13.5] }])
    );
    let row = &answers[2]["rows"][0];
    assert_eq!((&row["title"], &row["values"]), (&json!("2026-11-02"), &json!({ "p_hours": 8 })));
    assert_eq!(answers[2]["rows"].as_array().unwrap().len(), 1);
    assert_eq!((&answers[3], &answers[5]), (&Value::Null, &Value::Null));
    assert_eq!(answers[4], json!({ "matched": 3, "values": [null], "used": [0] }));
    assert_eq!(out["databases"][&gone], Value::Null);
    let info = &out["databases"][&db];
    assert_eq!((&info["name"], &info["rows"]), (&json!("Sleep"), &json!(3)));
}

/// A chart can have a bar for each linked row, so the page has to know what those are called.
#[test]
fn groups_of_linked_rows_come_with_their_titles() {
    let w = World::new("ui-data-linked");
    let s = w.studio("KRNL");
    let nights = sleep(&w, &s);
    let rows =
        w.ui("uiData:ask", ask(&s, json!([{ "databaseId": nights, "rows": { "propertyIds": [], "limit": 3 } }])));
    let night = |i: usize| rows["answers"][0]["rows"][i]["id"].clone();
    let naps = w.ui(
        "databases:create",
        json!({ "workspaceId": s.ws, "name": "Naps", "properties": [
            { "id": "p_nap", "name": "Nap", "type": "title" },
            { "id": "p_kind", "name": "Kind", "type": "checkbox" },
            { "id": "p_after", "name": "After", "type": "relation", "settings": { "relation": { "databaseId": nights } } },
        ] }),
    );
    for (nap, long, after) in
        [("a", true, json!([night(0)])), ("b", false, json!([night(0), night(1)])), ("c", true, json!([]))]
    {
        let values = json!({ "p_nap": nap, "p_kind": long, "p_after": after });
        w.ui("databases:rowsAdd", json!({ "databaseId": naps, "rows": [values] }));
    }
    let by = |by: &str, split: &str| {
        let by = json!({ "propertyId": by, "split": { "propertyId": split } });
        w.ui("uiData:ask", ask(&s, json!([{ "databaseId": naps, "by": by }])))
    };
    let names = json!({ night(0).as_str().unwrap(): "2026-12-23", night(1).as_str().unwrap(): "2026-12-24" });
    let out = by("p_after", "p_kind");
    assert_eq!(out["labels"], names);
    let answer = &out["answers"][0];
    assert_eq!(answer["splits"], json!(["true", "false"]));
    assert_eq!(answer["groups"][0], json!({ "key": night(0), "rows": 2, "values": [], "parts": [1, 1] }));
    assert_eq!(answer["groups"][2], json!({ "key": "__empty", "rows": 1, "values": [], "parts": [1, 0] }));
    // And the other way round, for the colours.
    let out = by("p_kind", "p_after");
    assert_eq!((&out["labels"], &out["answers"][0]["splits"]), (&names, &json!([night(0), night(1), "__empty"])));
}

/// A button only needs the names of what it writes, so nothing is read for it.
#[test]
fn a_question_about_no_rows_reads_none() {
    let w = World::new("ui-data-bare");
    let s = w.studio("KRNL");
    let db = sleep(&w, &s);
    let out = w.ui("uiData:ask", ask(&s, json!([{ "databaseId": db }])));
    assert_eq!(out["databases"][&db]["rows"], Value::Null);
    assert_eq!(out["databases"][&db]["properties"].as_array().unwrap().len(), 3);
}

#[test]
fn a_question_that_asks_too_much_is_refused() {
    let w = World::new("ui-data-limits");
    let s = w.studio("KRNL");
    let db = sleep(&w, &s);
    let refused = |asks: Value| match w.ui_as(&w.app.identity, "uiData:ask", ask(&s, asks)) {
        Err(AppError::App { code: "bad_request", message }) => message,
        other => panic!("not refused: {other:?}"),
    };
    let rows = |limit: usize| json!({ "databaseId": db, "rows": { "propertyIds": [], "limit": limit } });
    assert!(refused(json!([rows(501)])).contains("at most 500"));
    assert!(refused(Value::Array(vec![rows(1); MAX_ASKS + 1])).contains("at most 96"));
    assert!(refused(json!([{ "databaseId": db, "measures": [{ "aggregation": "sum" }] }])).contains("count"));
    assert!(refused(json!([{ "databaseId": db, "by": { "propertyId": "p_day", "grain": "minute" } }]))
        .contains("day, week"));
    assert!(
        refused(json!([{ "databaseId": db, "filter": { "propertyId": "p_day", "op": "near" } }])).contains("filter.op")
    );
}
