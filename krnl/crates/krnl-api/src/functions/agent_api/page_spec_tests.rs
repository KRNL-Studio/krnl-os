//! What an agent may leave out of a page spec, and what it hears when it gets one wrong (page_spec.rs).

use krnl_core::AppError;
use serde_json::{json, Value};

use super::page_spec::own_format;
use crate::functions::reviews_tests::{Fixture, BOT};

/// A films list made the way an agent makes one: options by their labels, no ids.
fn films(f: &Fixture) -> String {
    let made = f.agent(
        "db_create",
        json!({ "name": "Films", "project": "KOB", "properties": [
            { "name": "Film", "type": "title" },
            { "name": "Status", "type": "status", "settings": { "options": ["Want to watch", "Watched"] } },
            { "name": "Genres", "type": "multi_select", "settings": { "options": [{ "name": "Drama" }, { "name": "Comedy", "color": "yellow" }] } },
            { "name": "My rating", "type": "number" },
            { "name": "Watched on", "type": "date" },
        ] }),
    );
    made["id"].as_str().unwrap().to_owned()
}

fn schema(f: &Fixture, db: &str) -> Vec<Value> {
    f.agent("db_schema", json!({ "database": db }))["properties"].as_array().unwrap().clone()
}

fn named<'v>(all: &'v [Value], name: &str) -> &'v Value {
    all.iter().find(|x| x["name"] == name).unwrap_or_else(|| panic!("no {name} in {all:?}"))
}

fn refusal(f: &Fixture, action: &str, a: Value) -> String {
    match f.w.call(&f.key, BOT, action, a).unwrap_err() {
        AppError::App { message, .. } | AppError::AppWithData { message, .. } => message,
        other => panic!("not a refusal: {other:?}"),
    }
}

fn page(root: Value) -> Value {
    json!({ "project": "KOB", "spec": { "title": "Films", "root": root } })
}

#[test]
fn a_page_made_from_names_is_stored_by_id() {
    let f = Fixture::new("page-spec-names");
    let db = films(&f);
    let props = schema(&f, &db);
    let id = |name: &str| named(&props, name)["id"].clone();
    let option =
        |p: &str, name: &str| named(named(&props, p)["settings"]["options"].as_array().unwrap(), name)["id"].clone();
    let made = f.agent(
        "ui_page_create",
        page(json!({ "type": "stack", "children": [
            { "type": "kpi_card", "id": "part_1", "title": "Watched", "databaseId": db, "aggregation": "count",
              "filter": { "propertyId": "status", "op": "equals", "value": "Watched" } },
            { "type": "tabs", "tabs": [{ "label": "All", "children": [
                { "type": "data_table", "databaseId": db, "propertyIds": ["Film", "My rating"],
                  "sort": [{ "propertyId": "My rating", "direction": "desc" }],
                  "filter": { "op": "or", "filters": [
                    { "propertyId": "Status", "op": "any_of", "value": ["Watched", "Want to watch"] },
                    { "propertyId": "Genres", "op": "contains", "value": "Drama" } ] } }] }] },
            { "type": "action_button", "label": "Add a film", "action": { "type": "db_row_create", "databaseId": db,
              "values": { "Status": "Want to watch", "Genres": ["Comedy"], "Watched on": "2026-12-20" } } },
        ] })),
    );
    let url = made["url"].as_str().unwrap();
    assert!(url.ends_with(&format!("/w/{}/p/{}/apps/{}", f.s.ws, f.p, made["id"].as_str().unwrap())), "{url}");

    let spec = &f.agent("ui_page_get", json!({ "page": made["id"] }))["spec"];
    let parts = &spec["root"]["children"];
    assert_eq!(
        parts[0]["filter"],
        json!({ "propertyId": id("Status"), "op": "equals", "value": option("Status", "Watched") })
    );
    assert_eq!(parts[0]["format"], "number");
    let table = &parts[1]["tabs"][0]["children"][0];
    assert_eq!(table["propertyIds"], json!([id("Film"), id("My rating")]));
    assert_eq!(table["sort"][0]["propertyId"], id("My rating"));
    assert_eq!(
        table["filter"]["filters"],
        json!([
            { "propertyId": id("Status"), "op": "any_of", "value": [option("Status", "Watched"), option("Status", "Want to watch")] },
            { "propertyId": id("Genres"), "op": "any_of", "value": option("Genres", "Drama") },
        ])
    );
    assert_eq!(
        parts[2]["action"]["values"],
        json!({ id("Status").as_str().unwrap(): option("Status", "Want to watch"),
                id("Genres").as_str().unwrap(): [option("Genres", "Comedy")],
                id("Watched on").as_str().unwrap(): { "start": "2026-12-20" } })
    );
    // Every part has an id of its own, and the one that was given is kept.
    let ids = [
        &spec["root"]["id"],
        &parts[0]["id"],
        &parts[1]["id"],
        &parts[1]["tabs"][0]["id"],
        &table["id"],
        &parts[2]["id"],
    ];
    assert_eq!(ids[1], "part_1");
    for (i, a) in ids.iter().enumerate() {
        assert!(a.is_string() && !ids[..i].contains(a), "{ids:?}");
    }
}

#[test]
fn a_name_nothing_answers_to_is_refused_with_the_names_there_are() {
    let f = Fixture::new("page-spec-refusals");
    let db = films(&f);
    let message = refusal(
        &f,
        "ui_page_create",
        page(json!({ "type": "stack", "children": [
            { "type": "kpi_card", "title": "Seen", "databaseId": db, "aggregate": "count",
              "filter": { "propertyId": "Status", "op": "equals", "value": "Seen" } },
            { "type": "data_table", "databaseId": db, "propertyIds": ["Film", "Stars given"] },
            { "type": "action_button", "label": "Add", "action": { "type": "db_row_create", "databaseId": db, "values": { "Status": "Seen" } } },
        ] })),
    );
    // One answer holds every mistake: the names, and what each block takes.
    for part in [
        "root.children[0].filter.value: Status has no option Seen. It has Want to watch, Watched",
        "root.children[1].propertyIds[1]: The database Films has no property Stars given. It has Film, Status, Genres, My rating, Watched on",
        "root.children[0].aggregate: Unknown field. Use id, type, span, title, databaseId, propertyId, aggregation, format, filter, capTarget, caption",
        "root.children[0].aggregation: Expected one of count, sum, avg, min, max",
        "root.children[2].action.values.Status: Status has no option Seen. It has Want to watch, Watched",
    ] {
        assert!(message.contains(part), "missing {part:?} in {message}");
    }
    assert!(!message.contains("more)"), "{message}");
}

#[test]
fn a_wrong_database_is_the_only_thing_said_of_its_block() {
    let f = Fixture::new("page-spec-database");
    let db = films(&f);
    let gone = format!("{}zzzz", &db[..db.len() - 4]);
    let message = refusal(
        &f,
        "ui_page_create",
        page(json!({ "type": "stack", "children": [
            { "type": "kpi_card", "title": "Stars", "databaseId": gone, "aggregation": "sum", "propertyId": "My rating" },
            { "type": "data_table", "databaseId": "", "propertyIds": ["Watched on"] },
            { "type": "data_table", "databaseId": db, "propertyIds": ["Film"] },
        ] })),
    );
    assert_eq!(
        message,
        format!(
            "The page spec is not valid: root.children[0].databaseId: No database {gone} in this workspace. db_list has \
             their IDs; root.children[1].databaseId: Expected an id"
        )
    );
}

#[test]
fn a_change_may_leave_what_was_broken_before_it() {
    let f = Fixture::new("page-spec-mend");
    let db = films(&f);
    let made = f.agent(
        "ui_page_create",
        page(json!({ "type": "stack", "children": [
            { "type": "data_table", "databaseId": db, "propertyIds": ["Film", "My rating"] },
            { "type": "kpi_card", "title": "Watched", "databaseId": db, "aggregation": "count", "format": "number",
              "filter": { "propertyId": "Status", "op": "equals", "value": "Watched" } },
        ] })),
    );
    f.agent("db_property_remove", json!({ "database": db, "property": "My rating" }));
    f.agent(
        "db_property_update",
        json!({ "database": db, "property": "Status", "settings": { "options": ["Want to watch"] } }),
    );
    let mut spec = f.agent("ui_page_get", json!({ "page": made["id"] }))["spec"].clone();
    spec["root"]["children"][1]["title"] = json!("Seen");
    let changed = f.agent("ui_page_update", json!({ "page": made["id"], "expected_version": 1, "spec": spec }));
    assert_eq!(changed["version"], 2);
}

#[test]
fn options_need_only_a_label_and_a_colour_that_exists() {
    let f = Fixture::new("page-spec-options");
    let db = films(&f);
    let props = schema(&f, &db);
    let options = named(&props, "Status")["settings"]["options"].as_array().unwrap();
    assert_ne!(options[0]["color"], options[1]["color"], "neighbours share a colour: {options:?}");
    let genres = named(&props, "Genres")["settings"]["options"].as_array().unwrap();
    assert_eq!((&genres[0]["name"], &genres[1]["color"]), (&json!("Drama"), &json!("yellow")));
    assert_ne!(genres[0]["id"], genres[1]["id"]);

    let bad =
        json!([{ "name": "Kind", "type": "select", "settings": { "options": [{ "name": "Run", "color": "teal" }] } }]);
    let message = refusal(&f, "db_create", json!({ "name": "Workouts", "properties": bad }));
    assert!(message.contains("gray, red, orange") && message.ends_with("not teal"), "{message}");
}

#[test]
fn a_figure_without_a_format_takes_its_propertys_own() {
    let of = |settings: Value| own_format(Some(&json!({ "type": "number", "settings": settings })));
    assert_eq!(of(json!({ "format": "currency", "currency": "$" })), "currency_usd");
    assert_eq!(of(json!({ "format": "currency", "currency": "\u{20b9}" })), "currency_inr");
    assert_eq!(of(json!({ "format": "percent" })), "percent");
    assert_eq!(of(json!({})), "number");
    assert_eq!(own_format(None), "number");
}

/// What db_create says a number may look like is what the store takes.
#[test]
fn the_number_formats_an_agent_is_told_of_are_taken() {
    let tools: Value = serde_json::from_str(include_str!("../../../../krnl-mcp/src/tools.json")).unwrap();
    let all = tools.as_array().or_else(|| tools["tools"].as_array()).unwrap();
    let settings =
        &named(all, "db_create")["inputSchema"]["properties"]["properties"]["items"]["properties"]["settings"];
    let said = settings["description"].as_str().unwrap();
    let said = said.split("Number: format ").nth(1).unwrap().split(", min").next().unwrap();
    assert_eq!(said, "plain, comma, currency (with currency \"₹\" or \"$\") or percent");
    let f = Fixture::new("page-spec-formats");
    let make = |settings: Value| {
        json!({ "name": "Deals", "project": "KOB", "properties": [
            { "name": "Deal", "type": "title" }, { "name": "Value", "type": "number", "settings": settings } ] })
    };
    for settings in [
        json!({ "format": "plain" }),
        json!({ "format": "comma" }),
        json!({ "format": "percent" }),
        json!({ "format": "currency", "currency": "₹" }),
        json!({ "format": "currency", "currency": "$" }),
    ] {
        f.agent("db_create", make(settings));
    }
    assert_eq!(
        refusal(&f, "db_create", make(json!({ "format": "number" }))),
        "A number's format is plain, comma, currency or percent"
    );
    assert_eq!(
        refusal(&f, "db_create", make(json!({ "format": "currency", "currency": "£" }))),
        "A number's currency is ₹ or $"
    );
}

/// The guide is all an agent reads before its first app, so its own example has to work as it stands.
#[test]
fn an_agent_makes_the_guides_example_as_it_is_written() {
    let f = Fixture::new("page-spec-guide");
    let told = f.agent("ui_guide", json!({}));
    assert!(told["guide"].as_str().unwrap().contains("# Blocks"));
    let made = f.agent("db_create", told["example"]["db_create"].clone());
    let spec = told["example"]["spec"].to_string().replace("DATABASE", made["id"].as_str().unwrap());
    let spec: Value = serde_json::from_str(&spec).unwrap();
    let page = f.agent("ui_page_create", json!({ "project": "KOB", "spec": spec }));
    let page = f.agent("ui_page_get", json!({ "page": page["id"] }));
    let bindings = page["bindings"].as_array().unwrap();
    assert!(!bindings.is_empty() && bindings.iter().all(|b| b["status"] == "ok"), "{bindings:?}");
    // The cover's columns were named in words too.
    let water = named(&schema(&f, made["id"].as_str().unwrap()), "Water on")["id"].clone();
    assert_eq!(page["spec"]["cover"]["figures"][0]["filter"]["propertyId"], water);
}

/// A button on each row sets the day it is pressed, which is known only then.
#[test]
fn a_rows_button_may_write_the_day_it_is_pressed() {
    let f = Fixture::new("page-spec-press");
    let db = films(&f);
    let props = schema(&f, &db);
    let id = |name: &str| named(&props, name)["id"].as_str().unwrap().to_owned();
    let list = |values: Value| {
        page(json!({ "type": "stack", "children": [
            { "type": "list_view", "databaseId": db, "propertyIds": ["My rating"], "press": { "label": "Seen", "values": values } },
        ] }))
    };
    let made = f.agent("ui_page_create", list(json!({ "Status": "Watched", "watched on": "@today", "My rating": 4 })));
    let read = f.agent("ui_page_get", json!({ "page": made["id"] }));
    let values = &read["spec"]["root"]["children"][0]["press"]["values"];
    let watched = &named(named(&props, "Status")["settings"]["options"].as_array().unwrap(), "Watched")["id"];
    assert_eq!(*values, json!({ id("Status"): watched, id("My rating"): 4, id("Watched on"): { "start": "@today" } }));
    // What was read goes back as it is, and beside something new.
    let again = |values: &Value| {
        let mut spec = read["spec"].clone();
        spec["root"]["children"][0]["press"]["values"] = values.clone();
        json!({ "page": made["id"], "spec": spec })
    };
    let mut more = again(values);
    more["expected_version"] = made["version"].clone();
    let mut version = f.agent("ui_page_update", more)["version"].clone();
    // A name is a name on a change too, even one the page already says as a title.
    let mut titled = again(&json!({ "Status": "Watched" }));
    titled["spec"]["root"]["children"][0]["title"] = json!("Status");
    titled["expected_version"] = version;
    let mut once_more = titled.clone();
    once_more["expected_version"] = f.agent("ui_page_update", titled)["version"].clone();
    version = f.agent("ui_page_update", once_more)["version"].clone();
    let now = f.agent("ui_page_get", json!({ "page": made["id"] }));
    assert_eq!(now["spec"]["root"]["children"][0]["press"]["values"], json!({ id("Status"): watched }));
    let mut fewer = again(&json!({ id("Watched on"): { "start": "@today" }, "Film": "Seen" }));
    fewer["expected_version"] = version;
    version = f.agent("ui_page_update", fewer)["version"].clone();
    assert!(version.is_number());

    for (values, says) in [
        (json!({}), "root.children[0].press.values: Expected a value to set"),
        (json!({ "Status": "Lost" }), "values.Status: Status has no option Lost"),
        (json!({ "Seen": true }), "No property Seen"),
        (json!({ "My rating": "@today" }), "My rating"),
    ] {
        let said = refusal(&f, "ui_page_create", list(values.clone()));
        assert!(said.contains(says), "{values}: {said}");
    }
}

#[test]
fn the_guide_gives_a_template_in_full_and_says_which_there_are() {
    let f = Fixture::new("page-spec-guide-templates");
    let told = f.agent("ui_guide", json!({}));
    for template in told["templates"].as_array().unwrap() {
        let whole = f.agent("ui_guide", json!({ "template": template["template"] }));
        assert_eq!(whole["template"], template["template"]);
        assert!(whole["databases"].is_array() && whole["spec"]["root"].is_object(), "{template}");
    }
    let said = refusal(&f, "ui_guide", json!({ "template": "nope" }));
    assert!(said.starts_with("No template nope. There are: health, deals, "), "{said}");
}
