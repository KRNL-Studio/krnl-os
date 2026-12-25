//! Agent database actions and preview expiry. TS: hub/convex/databaseAgent.ts:1-1098.
//! Row comments are database_pages.rs.

use super::agent_api::{
    args::{js_to_number, Args},
    names::decide,
};
use super::database_computed::{computed_references, prepare_local_computed, properties};
use super::database_forms as forms;
use super::database_relations::{
    project_database, random_uuid, relation_properties, resolve_relations, restricted_relations, visible_relation_query,
};
use super::database_runtime::{database_descendants, database_rows_for, RowSelector};
use super::database_shared::{automatic, field, join_known, js_string, parse_cell, stable_serialize};
use super::database_subitems::set_parent_for;
use super::database_templates as templates;
use super::database_values::{colour_re, validate_values};
use super::databases::*;
use super::js::{date_parse, js_len, js_trim, truthy};
use super::keys::sha256;
use super::prosemirror::{commit_prepared_document, live_document, replace_step, settle_edits};
use super::{fields, now_ms, str_of, Job, Jobs};
use crate::access::{access, Feature, Level, Place};
use crate::rpc::Ctx;
use crate::App;
use krnl_core::{id::is_id_of, AppError, AppResult, Table};
use krnl_docs::{
    blocknote::markdown_to_blocks,
    document::{blocks_node, document_blocks, document_markdown},
};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
pub const JOBS: Jobs = &[("databaseAgent:expire", Job::Mutation(expire))];
fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}
fn bad(message: impl Into<String>) -> AppError {
    fail("bad_request", message)
}
fn text<'a>(v: Option<&'a Value>, label: &str) -> AppResult<&'a str> {
    v.and_then(Value::as_str).filter(|s| js_len(s) <= 200).ok_or_else(|| bad(format!("{label} must be text")))
}
fn words<'a>(v: Option<&'a Value>, label: &str) -> AppResult<&'a str> {
    v.and_then(Value::as_str).ok_or_else(|| bad(format!("{label} must be text")))
}
fn yes_no(v: &Value, label: &str) -> AppResult<bool> {
    v.as_bool().ok_or_else(|| bad(format!("{label} must be true or false")))
}
fn object(v: Option<&Value>) -> AppResult<&Args> {
    v.and_then(Value::as_object).ok_or_else(|| bad("Expected an object"))
}
fn only_known<'a>(v: &'a Value, what: &str, known: &[&str]) -> AppResult<&'a Args> {
    let o = object(Some(v))?;
    let odd: Vec<_> = o.keys().map(String::as_str).filter(|k| !known.contains(k)).collect();
    if !odd.is_empty() {
        return Err(bad(format!("{what} takes {}; not {}", known.join(", "), odd.join(", "))));
    }
    Ok(o)
}
pub(super) fn find_ref<'a>(
    all: &'a [Value],
    reference: &str,
    key: &str,
    what: &str,
    list: &str,
    escape: &str,
) -> AppResult<Option<&'a Value>> {
    let by_id = all.iter().find(|x| field(x, key) == reference);
    let by_name: Vec<_> = all
        .iter()
        .filter(|x| field(x, "name").as_str().unwrap_or_default().to_lowercase() == reference.to_lowercase())
        .collect();
    if let Some(id) = by_id {
        if by_name.iter().any(|x| !std::ptr::eq(*x, id)) {
            let name = field(id, "name").as_str().unwrap_or_default();
            return Err(bad(format!("{reference} is the ID of {name} and the name of another {what}. Use {name}'s name, or the other's ID from {list}.{escape}")));
        }
    }
    if by_name.len() > 1 && by_id.is_none() {
        let (first, rest) = what.split_once(' ').unwrap_or((what, ""));
        let plural = if rest.is_empty() { format!("{first}s") } else { format!("{first}s {rest}") };
        return Err(bad(format!("{} {plural} are called {reference}. Use its ID from {list}.{escape}", by_name.len())));
    }
    Ok(by_id.or_else(|| by_name.first().copied()))
}
fn by_ref<'a>(
    all: &'a [Value],
    reference: &str,
    key: &str,
    what: &str,
    list: &str,
    escape: &str,
) -> AppResult<&'a Value> {
    find_ref(all, reference, key, what, list, escape)?
        .ok_or_else(|| fail("not_found", format!("No {what} {reference}")))
}
fn property_for<'a>(p: &'a [Value], reference: Option<&Value>) -> AppResult<&'a Value> {
    by_ref(
        p,
        text(reference, "Property")?,
        "id",
        "property",
        "db_read",
        " If both are taken, rename one with db_property (op update) and property_id.",
    )
}
fn target_for<'a>(p: &'a [Value], a: &Args) -> AppResult<&'a Value> {
    let Some(v) = a.get("property_id") else { return property_for(p, a.get("property")) };
    if a.contains_key("property") {
        return Err(bad("Give property or property_id, not both"));
    }
    let id = text(Some(v), "property_id")?;
    p.iter().find(|p| field(p, "id") == id).ok_or_else(|| fail("not_found", format!("No property with the ID {id}")))
}
fn selected_property<'a>(p: &'a [Value], o: &Args, what: &str) -> AppResult<&'a Value> {
    if ["property", "propertyId"].iter().any(|k| o.get(*k) == Some(&Value::Null)) {
        return Err(bad(format!("{what}: property and propertyId are text; leave one out rather than null")));
    }
    let by_id = o
        .get("propertyId")
        .map(|id| -> AppResult<&Value> {
            let id = text(Some(id), "Property ID")?;
            p.iter().find(|p| field(p, "id") == id).ok_or_else(|| bad(format!("No property with the ID {id}")))
        })
        .transpose()?;
    let property = if o.contains_key("property") { Some(property_for(p, o.get("property"))?) } else { by_id };
    let property = property.ok_or_else(|| bad(format!("{what} needs property or propertyId")))?;
    if by_id.is_some_and(|id| field(id, "id") != field(property, "id")) {
        return Err(bad(format!(
            "{what} names two properties: {} and {}",
            text(o.get("property"), "Property")?,
            field(by_id.unwrap(), "id").as_str().unwrap_or_default()
        )));
    }
    Ok(property)
}
fn person_ref(members: &[Value], reference: &str) -> AppResult<Option<String>> {
    let live: Vec<_> = members.iter().filter(|m| !truthy(m.get("removed"))).cloned().collect();
    Ok(find_ref(&live, reference, "_id", "person", "members", "")?.and_then(|m| m["_id"].as_str()).map(str::to_owned))
}
fn option_ref(p: &Value, reference: &str) -> AppResult<Option<String>> {
    let options = p["settings"]["options"].as_array().map(Vec::as_slice).unwrap_or_default();
    Ok(find_ref(
        options,
        reference,
        "id",
        &format!("option of {}", p["name"].as_str().unwrap_or_default()),
        "db_read",
        "",
    )?
    .and_then(|o| o["id"].as_str())
    .map(str::to_owned))
}
/// A choice a property does not have, with the ones it has, so the next call can be right.
fn no_option(p: &Value, given: &str) -> AppError {
    const SHOWN: usize = 30;
    let property = p["name"].as_str().unwrap_or_default();
    let names: Vec<&str> =
        p["settings"]["options"].as_array().into_iter().flatten().filter_map(|o| o["name"].as_str()).collect();
    let more = names.len().saturating_sub(SHOWN);
    let mut has = names[..names.len() - more].join(", ");
    if more > 0 {
        has.push_str(&format!(" and {more} more"));
    }
    bad(match has.as_str() {
        "" => format!("No option {given} in {property}, which has none yet. Give it options first."),
        has => format!("No option {given} in {property}. It has: {has}."),
    })
}
/// Refuses a value that names a choice its property does not have.
fn known_options(p: &Value, value: &Value) -> AppResult<()> {
    if !["select", "status", "multi_select"].contains(&p["type"].as_str().unwrap_or_default()) {
        return Ok(());
    }
    let options = p["settings"]["options"].as_array().map(Vec::as_slice).unwrap_or_default();
    let given = value.as_array().map(Vec::as_slice).unwrap_or(std::slice::from_ref(value));
    let missing =
        given.iter().filter_map(Value::as_str).find(|v| !v.is_empty() && !options.iter().any(|o| o["id"] == *v));
    missing.map_or(Ok(()), |v| Err(no_option(p, v)))
}
fn value_for(p: &Value, value: &Value, members: &[Value]) -> AppResult<Value> {
    let ty = p["type"].as_str().unwrap_or_default();
    let member = |s: &str| -> AppResult<Value> { Ok(json!(person_ref(members, s)?.unwrap_or_else(|| s.into()))) };
    let option = |s: &str| -> AppResult<Value> { Ok(json!(option_ref(p, s)?.unwrap_or_else(|| s.into()))) };
    if value.is_null() {
        return Ok(Value::Null);
    }
    if ty == "title" && value.as_str().is_some_and(|s| js_trim(s).is_empty()) {
        return Err(bad(format!("{} is required: give the row a title", p["name"].as_str().unwrap_or_default())));
    }
    if let Some(s) = value.as_str() {
        if ["created_time", "edited_time"].contains(&ty) {
            return Ok(json!(date_parse(s)));
        }
        if ["created_by", "edited_by"].contains(&ty) {
            return member(s);
        }
        if ["select", "status"].contains(&ty) && !js_trim(s).is_empty() {
            return option(js_trim(s));
        }
        if ty == "multi_select" {
            let pieces = s.split(',').map(str::to_owned).collect::<Vec<_>>();
            let options = p["settings"]["options"].as_array().map(Vec::as_slice).unwrap_or_default();
            let picked = join_known(
                &pieces,
                |s| {
                    options.iter().any(|o| {
                        o["id"] == s || o["name"].as_str().is_some_and(|n| n.to_lowercase() == s.to_lowercase())
                    })
                },
                ",",
            );
            let out = picked.iter().map(|s| option(js_trim(s))).collect::<AppResult<Vec<_>>>()?;
            return Ok(if out.is_empty() { Value::Null } else { json!(out) });
        }
    }
    let parsed = if let Some(s) = value.as_str() {
        parse_cell(s, p, &json!({"strict":true})).map_err(bad)?
    } else {
        value.clone()
    };
    if ty == "person" {
        if let Some(a) = parsed.as_array() {
            return a
                .iter()
                .map(|v| member(v.as_str().unwrap_or_default()))
                .collect::<AppResult<Vec<_>>>()
                .map(Value::Array);
        }
    }
    if ["select", "status"].contains(&ty) {
        if let Some(s) = parsed.as_str() {
            return option(s);
        }
    }
    if ty == "multi_select" {
        if let Some(a) = parsed.as_array() {
            return a
                .iter()
                .map(|v| option(v.as_str().unwrap_or_default()))
                .collect::<AppResult<Vec<_>>>()
                .map(Value::Array);
        }
    }
    Ok(parsed)
}
fn once(values: &Args, p: &Value, key: &str) -> AppResult<()> {
    if values.contains_key(p["id"].as_str().unwrap_or_default()) {
        return Err(bad(format!(
            "{key} names {}, which has a value already in this row; give it once",
            p["name"].as_str().unwrap_or_default()
        )));
    }
    Ok(())
}
pub(super) fn values_for(p: &[Value], input: Option<&Value>, members: &[Value], presets: bool) -> AppResult<Value> {
    values_by(p, input, members, presets, false)
}
/// A property by its exact ID alone, never by a name: what `by_id: true` asks for, so a property renamed to
/// another's (deleted) ID is never written in its place.
fn by_exact_id<'a>(p: &'a [Value], id: &str) -> AppResult<&'a Value> {
    p.iter().find(|x| field(x, "id") == id).ok_or_else(|| fail("not_found", format!("No property with the ID {id}")))
}
/// The `by_id` flag of a write: keys are property IDs only (default false: an ID or a name).
fn by_id_flag(a: &Args) -> AppResult<bool> {
    Ok(a.get("by_id").map(|v| yes_no(v, "by_id")).transpose()?.unwrap_or(false))
}
fn values_by(p: &[Value], input: Option<&Value>, members: &[Value], presets: bool, by_id: bool) -> AppResult<Value> {
    let mut values = Map::new();
    for (name, value) in object(input)? {
        let property = if by_id { by_exact_id(p, name)? } else { property_for(p, Some(&json!(name)))? };
        once(&values, property, name)?;
        if automatic(&property["type"]) {
            return Err(bad(if presets {
                "Automatic properties cannot be preset"
            } else {
                "Automatic properties cannot be written"
            }));
        }
        let v = if presets && value.as_str().is_some_and(templates::has_token) {
            match property["type"].as_str().unwrap_or_default() {
                "date" => json!({"start":js_trim(value.as_str().unwrap())}),
                "person" if js_trim(value.as_str().unwrap()) == "@me" => json!(["@me"]),
                _ => value.clone(),
            }
        } else {
            let v = value_for(property, value, members)?;
            known_options(property, &v)?;
            v
        };
        values.insert(property["id"].as_str().unwrap_or_default().into(), v);
    }
    if presets {
        Ok(json!(values))
    } else {
        validate_values(&json!(p), &json!(values))
    }
}
fn choice_for(p: &Value, entry: &Value, members: &[Value]) -> AppResult<Value> {
    let name = js_trim(text(Some(entry), "Filter value")?);
    let ty = p["type"].as_str().unwrap_or_default();
    if ["person", "created_by", "edited_by"].contains(&ty) {
        return person_ref(members, name)?.map(|v| json!(v)).ok_or_else(|| bad(format!("No person {name}")));
    }
    if ["select", "status", "multi_select"].contains(&ty) {
        return option_ref(p, name)?.map(|v| json!(v)).ok_or_else(|| no_option(p, name));
    }
    Ok(json!(name))
}
fn filter_for(p: &[Value], raw: &Value, members: &[Value], depth: usize) -> AppResult<Value> {
    if depth > 8 {
        return Err(bad("Too many filter groups"));
    }
    let filter = object(Some(raw))?;
    if filter.get("op").is_some_and(|v| v == "and" || v == "or") {
        only_known(raw, "A filter group", &["op", "filters"])?;
        let filters = filter
            .get("filters")
            .and_then(Value::as_array)
            .filter(|f| f.len() <= 100)
            .ok_or_else(|| bad("Invalid filter group"))?;
        return Ok(
            json!({"op":filter["op"],"filters":filters.iter().map(|f|filter_for(p,f,members,depth+1)).collect::<AppResult<Vec<_>>>()?}),
        );
    }
    only_known(raw, "A filter", &["property", "propertyId", "op", "value"])?;
    let property = selected_property(p, filter, "A filter")?;
    let op = text(filter.get("op"), "Filter condition")?;
    if op == "any_of" || op == "none_of" {
        let raw = match filter.get("value") {
            Some(Value::Array(a)) => a.clone(),
            Some(Value::String(s)) => s.split(',').map(|s| json!(s)).collect(),
            _ => return Err(bad(format!("{op} needs a list of values"))),
        };
        return Ok(
            json!({"propertyId":property["id"],"op":op,"value":raw.iter().map(|v|choice_for(property,v,members)).collect::<AppResult<Vec<_>>>()?}),
        );
    }
    let ty = property["type"].as_str().unwrap_or_default();
    let mut out = json!({"propertyId":property["id"],"op":op});
    if ["empty", "not_empty"].contains(&op) {
        return Ok(out);
    }
    let Some(v) = filter.get("value") else { return Ok(out) };
    let mut value = if ["select", "status", "multi_select"].contains(&ty) && ty != "multi_select" && v.is_string() {
        choice_for(property, v, members)?
    } else {
        value_for(property, v, members)?
    };
    if op.contains("contains") {
        if let Some(a) = value.as_array() {
            value = a.first().cloned().unwrap_or(json!(""));
        }
    }
    if ty == "multi_select"
        && value.is_string()
        && !property["settings"]["options"].as_array().is_some_and(|a| a.iter().any(|o| o["id"] == value))
    {
        return Err(no_option(property, value.as_str().unwrap()));
    }
    out["value"] = value;
    Ok(out)
}
fn request_for(p: &[Value], a: &Args, members: &[Value]) -> AppResult<Value> {
    let sorts=a.get("sorts").map(|v| -> AppResult<Value> {
        let a=v.as_array().filter(|a|a.len()<=10).ok_or_else(||bad("Use at most ten sorts"))?;
        a.iter().map(|s|{let s=only_known(s,"A sort",&["property","propertyId","direction"])?;
 Ok(json!({"propertyId":selected_property(p,s,"A sort")?["id"],"direction":text(s.get("direction"),"Sort direction")?}))}).collect::<AppResult<Vec<_>>>().map(Value::Array)
    }).transpose()?;
    let totals = a
        .get("totals")
        .map(|v| -> AppResult<Value> {
            let mut out = Map::new();
            for (name, op) in object(Some(v))? {
                out.insert(property_for(p, Some(&json!(name)))?["id"].as_str().unwrap_or_default().into(), op.clone());
            }
            Ok(json!(out))
        })
        .transpose()?;
    let mut out = Map::new();
    if let Some(v) = a.get("filters") {
        out.insert("filters".into(), filter_for(p, v, members, 0)?);
    }
    if let Some(v) = sorts {
        out.insert("sorts".into(), v);
    }
    if let Some(v) = totals {
        out.insert("totals".into(), v);
    }
    if let Some(v) = a.get("group_by") {
        out.insert("groupBy".into(), property_for(p, Some(v))?["id"].clone());
    }
    if let Some(v) = a.get("search") {
        out.insert("search".into(), json!(text(Some(v), "Search")?));
    }
    if let Some(v) = a.get("cursor") {
        out.insert(
            "cursor".into(),
            json!(v.as_str().filter(|s| js_len(s) <= 2_000_000).ok_or_else(|| bad("Invalid cursor"))?),
        );
    }
    out.insert("limit".into(), json!(if a.contains_key("limit") { js_to_number(a.get("limit")) } else { 100.0 }));
    Ok(json!(out))
}
const VIEW_TYPES: &[&str] = &["table", "board", "list", "gallery", "calendar", "timeline"];
const PROPERTY_SETTINGS: &[&str] = &["swimlane", "dateProperty", "coverProperty", "endDateProperty"];
const VIEW_SETTINGS: &[&str] = &[
    "swimlane",
    "dateProperty",
    "coverProperty",
    "endDateProperty",
    "cardSize",
    "calendarMode",
    "timelineZoom",
    "timelineTable",
    "showEmptyGroups",
];
const OPTION_KEYS: &[&str] = &["id", "name", "color", "group"];
fn settings_input(v: &Value) -> AppResult<&Args> {
    let s = only_known(
        v,
        "settings",
        &[
            "formula",
            "rollup",
            "relation",
            "format",
            "currency",
            "min",
            "max",
            "prefix",
            "relative",
            "hideWhenEmpty",
            "options",
            "pinned",
        ],
    )?;
    for (key, known) in [
        ("formula", &["expression", "resultType", "bindings", "relatedBindings"][..]),
        ("rollup", &["relationId", "propertyId", "operation"][..]),
        ("relation", &["databaseId", "pairedPropertyId", "twoWay"][..]),
    ] {
        if let Some(v) = s.get(key).filter(|v| !v.is_null()) {
            only_known(v, &format!("settings.{key}"), known)?;
        }
    }
    Ok(s)
}
fn view_config_for(p: &[Value], a: &Args, members: &[Value], base: &Value) -> AppResult<Value> {
    let request_args: Args = ["filters", "sorts", "totals", "group_by"]
        .into_iter()
        .filter_map(|k| a.get(k).filter(|v| !v.is_null()).map(|v| (k.into(), v.clone())))
        .collect();
    let request = request_for(p, &request_args, members)?;
    let mut config = base.as_object().cloned().unwrap_or_default();
    for key in ["settings", "widths"] {
        if a.get(key) == Some(&Value::Null) {
            return Err(bad(format!("{key} takes the ones to change; set one to null to clear it")));
        }
    }
    for (arg, key) in [
        ("filters", "filters"),
        ("sorts", "sorts"),
        ("totals", "totals"),
        ("group_by", "groupBy"),
        ("properties", "visibleProperties"),
        ("frozen", "frozen"),
        ("widths", "widths"),
    ] {
        let Some(value) = a.get(arg) else { continue };
        if value.is_null() {
            config.remove(key);
            continue;
        }
        let value = match arg {
            "properties" => json!(value
                .as_array()
                .ok_or_else(|| bad("properties must be a list"))?
                .iter()
                .map(|v| property_for(p, Some(v)).map(|p| p["id"].clone()))
                .collect::<AppResult<Vec<_>>>()?),
            "frozen" => {
                if !value.is_number() {
                    return Err(bad("frozen must be a number"));
                }
                value.clone()
            }
            "widths" => {
                let mut widths = base["widths"].as_object().cloned().unwrap_or_default();
                for (reference, width) in object(Some(value))? {
                    let prop = property_for(p, Some(&json!(reference)))?;
                    let id = prop["id"].as_str().unwrap_or_default();
                    if width.is_null() {
                        widths.remove(id);
                    } else {
                        if !width.is_number() {
                            return Err(bad("A column width is a number of pixels"));
                        }
                        widths.insert(id.into(), width.clone());
                    }
                }
                json!(widths)
            }
            _ => request[key].clone(),
        };
        config.insert(key.into(), value);
    }
    if let Some(value) = a.get("settings").filter(|v| !v.is_null()) {
        let mut settings = base["settings"].as_object().cloned().unwrap_or_default();
        for (key, value) in only_known(value, "settings", VIEW_SETTINGS)? {
            if value.is_null() {
                settings.remove(key);
            } else {
                settings.insert(
                    key.clone(),
                    if PROPERTY_SETTINGS.contains(&key.as_str()) {
                        property_for(p, Some(value))?["id"].clone()
                    } else {
                        value.clone()
                    },
                );
            }
        }
        config.insert("settings".into(), json!(settings));
    }
    Ok(json!(config))
}
fn view_name(value: &Value) -> AppResult<&str> {
    let name = words(Some(value), "View name")?;
    if js_len(name) > 100 {
        return Err(bad(format!("A view name is at most 100 characters; this one is {}", js_len(name))));
    }
    Ok(name)
}
fn view_shown(view: &Value) -> Value {
    json!({"id":view["_id"],"name":view["name"],"type":view["type"],"config":view["config"],"visibility":view.get("visibility").filter(|v|!v.is_null()).unwrap_or(&json!("shared"))})
}
/// The colours options take in turn when none is given: the swatches the app offers, so neighbours differ.
const OPTION_COLOURS: [&str; 8] =
    ["#3b82f6", "#22c55e", "#a855f7", "#f59e0b", "#ec4899", "#14b8a6", "#f97316", "#ef4444"];
fn known_colour(option: &Args) -> AppResult<()> {
    match option.get("color") {
        Some(c) if !colour_re().is_match(&js_string(Some(c))) => Err(bad(format!(
            "An option's color is gray, red, orange, yellow, green, blue, purple, pink or a hex such as #3b82f6, not {}",
            js_string(Some(c))
        ))),
        _ => Ok(()),
    }
}
/// An option of a new property, from a label or `{id?, name, color?, group?}`: what is left out is filled in.
fn new_option(given: &Value, at: usize, status: bool) -> AppResult<Value> {
    let mut option = match given.as_str() {
        Some(name) => fields(json!({ "name": name })),
        None => only_known(given, "An option", OPTION_KEYS)?.clone(),
    };
    known_colour(&option)?;
    option.entry("id").or_insert(json!(format!("o{at}")));
    option.entry("color").or_insert(json!(OPTION_COLOURS[at % OPTION_COLOURS.len()]));
    if status {
        option.entry("group").or_insert(json!("todo"));
    }
    Ok(json!(option))
}
fn property_input(raw: &Value) -> AppResult<Value> {
    let p = only_known(raw, "A property", &["id", "name", "type", "settings"])?;
    let settings = p.get("settings").map(settings_input).transpose()?;
    let mut out = json!({"id":match p.get("id"){Some(v)=>text(Some(v),"Property ID")?.into(),None=>format!("p_{}",random_uuid().replace('-',""))},"name":text(p.get("name"),"Property name")?,"type":text(p.get("type"),"Property type")?});
    if let Some(settings) = settings {
        let mut s = settings.clone();
        if let Some(options) = settings.get("options").and_then(Value::as_array) {
            s.insert(
                "options".into(),
                json!(options
                    .iter()
                    .enumerate()
                    .map(|(i, o)| new_option(o, i, p.get("type") == Some(&json!("status"))))
                    .collect::<AppResult<Vec<_>>>()?),
            );
        }
        out["settings"] = json!(s);
    }
    Ok(out)
}
/// A rollup may name its relation, and the property it reads there, as every other tool does.
fn rollups_by_name(ctx: &Ctx, r: &Read, me: &Doc, all: &mut [Value]) -> AppResult<()> {
    let relations: Vec<Value> = all.iter().filter(|p| p["type"] == "relation").cloned().collect();
    for rollup in all.iter_mut().filter(|p| p["type"] == "rollup").filter_map(|p| p.pointer_mut("/settings/rollup")) {
        let named = |all: &[Value], key: &str, what: &str| {
            let Some(reference) = rollup[key].as_str() else { return Ok(None) };
            match all.iter().find(|p| p["id"] == reference) {
                Some(known) => Ok(Some(known.clone())),
                None => find_ref(all, reference, "id", what, "db_read", "").map(|p| p.cloned()),
            }
        };
        // One that is not there is left as it is, for the check of every property to refuse.
        let Some(relation) = named(&relations, "relationId", "relation")? else { continue };
        let there = relation.pointer("/settings/relation/databaseId").and_then(Value::as_str).unwrap_or_default();
        let read = match database_for(ctx, r, me, there, Level::View) {
            Ok(database) => named(properties(&Value::Object(database)), "propertyId", "property")?,
            Err(_) => None,
        };
        rollup["relationId"] = relation["id"].clone();
        if let Some(read) = read {
            rollup["propertyId"] = read["id"].clone();
        }
    }
    Ok(())
}
fn changed_property(p: &Value, a: &Args) -> AppResult<Value> {
    if a.get("type").is_some_and(|v| v != &p["type"]) {
        return Err(bad("A property’s type is changed with db_property (op convert), which converts its values"));
    }
    if !a.contains_key("name") && !a.contains_key("settings") {
        return Err(bad("Give a new name or settings"));
    }
    let settings = a.get("settings").map(settings_input).transpose()?;
    if settings.and_then(|s| s.get("options")).is_some_and(|v| !v.is_array()) {
        return Err(bad("options must be a list"));
    }
    let had = p["settings"]["options"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut out = p.clone();
    if let Some(v) = a.get("name") {
        out["name"] = json!(text(Some(v), "Property name")?);
    }
    if let Some(settings) = settings {
        let mut s = p["settings"].as_object().cloned().unwrap_or_default();
        s.extend(settings.clone());
        if let Some(options) = settings.get("options").and_then(Value::as_array) {
            let options=options.iter().enumerate().map(|(i, o)| -> AppResult<Value> {
                let given=if o.is_string(){fields(json!({"name":o}))}else{only_known(o,"An option",OPTION_KEYS)?.clone()};
                known_colour(&given)?;
                let name=text(given.get("name"),"Option name")?;
                let id=given.get("id").map(|v|text(Some(v),"Option ID")).transpose()?;
                let alike:Vec<_>=had.iter().filter(|x|x["name"].as_str().is_some_and(|n|n.to_lowercase()==name.to_lowercase())).collect();
                let same=match id.and_then(|id|had.iter().find(|x|x["id"]==id)) {Some(x)=>Some(x),None=>{if alike.len()>1{return Err(bad(format!("{} options of {} are called {name}. Give each as {{id, name}}, with its ID from db_read.",alike.len(),p["name"].as_str().unwrap_or_default())));
}alike.first().copied()}};
                if let (Some(id),Some(same))=(id,same){if same["id"]!=id{return Err(bad(format!("The option {} has the id {}, not {id}",same["name"].as_str().unwrap_or_default(),same["id"].as_str().unwrap_or_default())));
}}
                let mut option=same.cloned().unwrap_or_else(||{let mut o=json!({"id":format!("o_{}",random_uuid().replace('-',"")),"color":OPTION_COLOURS[i % OPTION_COLOURS.len()]});
if p["type"]=="status"{o["group"]=json!("todo");
}o});
                option.as_object_mut().unwrap().extend(given.clone());
option["name"]=json!(name);
if let Some(same)=same{option["id"]=same["id"].clone();
}Ok(option)
            }).collect::<AppResult<Vec<_>>>()?;
            s.insert("options".into(), json!(options));
        }
        out["settings"] = json!(s);
    }
    Ok(out)
}
fn shown(p: Option<&Value>, value: Option<&Value>) -> Value {
    let Some(p) = p else { return value.cloned().unwrap_or(Value::Null) };
    let label = |v: &Value| {
        p["settings"]["options"]
            .as_array()
            .and_then(|a| a.iter().find(|o| o["id"] == *v))
            .map_or_else(|| v.clone(), |o| o["name"].clone())
    };
    match (p["type"].as_str(), value) {
        (Some("select" | "status"), Some(v)) if v.is_string() => label(v),
        (Some("multi_select"), Some(Value::Array(a))) => json!(a.iter().map(label).collect::<Vec<_>>()),
        _ => value.cloned().unwrap_or(Value::Null),
    }
}
/// A form as an agent reads it: questions by property name. Publishing one is a person's to do.
/// TS: hub/convex/databaseAgent.ts:338 formShown
fn form_shown(database: &Value, f: &Value) -> Value {
    let p = properties(database);
    let questions: Vec<Value> = f["fields"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|q| {
            let mut out = json!({"label":q["label"],"help":q["help"],"required":q["required"]});
            if let Some(name) = p.iter().find(|p| p["id"] == q["propertyId"]).map(|p| &p["name"]) {
                out["property"] = name.clone();
            }
            out
        })
        .collect();
    let defaults: Args = f["defaults"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(id, value)| match p.iter().find(|p| p["id"] == *id) {
            Some(property) => {
                (property["name"].as_str().unwrap_or_default().into(), shown(Some(property), Some(value)))
            }
            None => (id.clone(), value.clone()),
        })
        .collect();
    let mut out = json!({"id":f["_id"],"name":f["name"],"public":f["enabled"],"questions":questions,"defaults":defaults,"thankYou":f["thankYou"]});
    for key in ["redirect", "dailyLimit"] {
        if let Some(v) = f.get(key) {
            out[key] = v.clone();
        }
    }
    out
}
fn row_snapshot(row: &Value) -> String {
    let o: Args = ["values", "order", "editedAt", "archived", "pageId"]
        .into_iter()
        .filter_map(|k| row.get(k).map(|v| (k.into(), v.clone())))
        .collect();
    sha256(&stable_serialize(&json!(o)))
}
fn target_snapshot(r: &Read, row: &Value, reaches: bool) -> AppResult<String> {
    if !reaches {
        return Ok(row_snapshot(row));
    }
    let mut below = database_descendants(
        r,
        row["databaseId"].as_str().unwrap_or_default(),
        row["_id"].as_str().unwrap_or_default(),
    )?;
    below.sort_by(|x, y| x["_id"].as_str().cmp(&y["_id"].as_str()));
    Ok(sha256(&stable_serialize(
        &json!({"row":row_snapshot(row),"parentId":row.get("parentId").unwrap_or(&Value::Null),"below":below.iter().map(|r|json!([r["_id"],r.get("parentId").unwrap_or(&Value::Null),row_snapshot(r)])).collect::<Vec<_>>()}),
    )))
}
fn row_in(value: &str) -> AppResult<&str> {
    if is_id_of(value, Table::DatabaseRows) {
        Ok(value)
    } else {
        Err(fail("not_found", "No such row"))
    }
}

// TS: hub/convex/databaseAgent.ts:487 (databaseAction)
pub(crate) fn database_action(
    ctx: &Ctx,
    r: &Read,
    w: Option<&Write>,
    me: &Doc,
    action: &str,
    a: &Args,
) -> AppResult<Value> {
    if action == "db_list" {
        let ac = access(ctx, r, me);
        let range = if let Some(project) = a.get("projectId").filter(|v| truthy(Some(v))) {
            Index::get(Table::Databases, "by_workspaceId_and_projectId")?
                .eq("workspaceId", me["workspaceId"].clone())
                .eq("projectId", project.clone())
        } else {
            Index::get(Table::Databases, "by_workspaceId")?.eq("workspaceId", me["workspaceId"].clone())
        };
        let mut failed = None;
        let rows = decide(r.walk(&range, Order::Asc, None)?, 5001);
        let template_owners = super::ui_templates::template_database_owners(ctx, r, me)?;
        let mut out = Vec::new();
        for (i, d) in rows.iter().enumerate() {
            if i >= 5000 {
                return Err(bad(
                    "There are too many databases here to list them all at once. Give a project to list its own.",
                ));
            }
            let can = if truthy(d.get("archived")) {
                false
            } else {
                match ac.can(&Place::of(d), Feature::Docs, Level::View) {
                    Ok(v) => v,
                    Err(e) => {
                        failed = Some(e);
                        false
                    }
                }
            };
            if let Some(e) = failed.take() {
                return Err(e);
            }
            if can {
                if out.len() >= 1000 {
                    return Err(bad(
                        "There are too many databases here to list them all at once. Give a project to list its own.",
                    ));
                }
                let mut item: Args = [
                    ("_id", "id"),
                    ("name", "name"),
                    ("rowCount", "rowCount"),
                    ("projectId", "projectId"),
                    ("folderId", "folderId"),
                    ("templateInstallKey", "templateInstallKey"),
                    ("templateRef", "templateRef"),
                ]
                .into_iter()
                .filter_map(|(from, to)| d.get(from).map(|v| (to.into(), v.clone())))
                .collect();
                if let Some(owner) = d.get("_id").and_then(Value::as_str).and_then(|id| template_owners.get(id)) {
                    item.insert("templateInstallKey".into(), json!(owner.install_key));
                    item.entry("templateRef").or_insert_with(|| json!(owner.template_ref));
                    if let Some(install_id) = &owner.install_id {
                        item.insert("templateInstallId".into(), json!(install_id));
                    }
                }
                out.push(json!(item));
            }
        }
        return Ok(json!(out));
    }
    if action == "db_create" {
        let properties = a
            .get("properties")
            .map(|v| {
                let mut all = v
                    .as_array()
                    .ok_or_else(|| bad("Properties must be a list"))?
                    .iter()
                    .map(property_input)
                    .collect::<AppResult<Vec<_>>>()?;
                rollups_by_name(ctx, r, me, &mut all)?;
                Ok::<_, AppError>(Value::Array(all))
            })
            .transpose()?;
        return Ok(
            json!({"id":create_for(ctx,writing(w)?,me,NewDatabase{name:text(a.get("name"),"Name")?.into(),project_id:a.get("projectId").and_then(Value::as_str).map(str::to_owned),folder_id:a.get("folderId").and_then(Value::as_str).map(str::to_owned),properties})?}),
        );
    }
    let write = [
        "db_update",
        "db_rows_add",
        "db_rows_duplicate",
        "db_rows_update",
        "db_row_move",
        "db_property_add",
        "db_property_update",
        "db_properties_update",
        "db_property_remove",
        "db_properties_order",
        "db_property_convert",
        "db_property_convert_cancel",
        "db_form_save",
        "db_form_delete",
        "db_template_save",
        "db_template_duplicate",
        "db_template_delete",
        "db_templates_set",
    ]
    .contains(&action)
        || (action == "db_row_page" && (a.contains_key("markdown") || a.contains_key("blocks")))
        || (action == "db_row_files" && a.contains_key("files"));
    let id = text(a.get("database"), "Database")?;
    if !is_id_of(id, Table::Databases) {
        return Err(fail("not_found", "No such database"));
    }
    let database = Value::Object(database_for(ctx, r, me, id, if write { Level::Edit } else { Level::View })?);
    // The core has no kind index. Its two kinds scanned in index order keep the same first 1000.
    let mut members = Vec::new();
    for kind in ["agent", "human"] {
        members.extend(
            decide(
                r.scan(
                    Table::Members,
                    &[("workspaceId", me["workspaceId"].clone()), ("kind", json!(kind))],
                    Order::Asc,
                    None,
                )?,
                1000 - members.len(),
            )
            .into_iter()
            .map(Value::Object),
        );
        if members.len() == 1000 {
            break;
        }
    }

    let p = properties(&database);
    if action == "db_templates" {
        let hidden = restricted_relations(ctx, r, me, p)?;
        return Ok(json!(templates::list_templates_for(ctx,r,me,id)?.into_iter().map(|mut t| {
            super::database_relations::redact_relation_values(&mut t, "values", &hidden);
            let presets:Args=t.get("values").and_then(Value::as_object).into_iter().flatten().map(|(key,v)|(p.iter().find(|p|p["id"]==*key).and_then(|p|p["name"].as_str()).unwrap_or(key).into(),v.clone())).collect();
            let mut out=json!({"id":t["_id"],"name":t["name"],"default":database.get("defaultTemplateId")==t.get("_id"),"presets":presets});
if let Some(page)=t.get("pageId"){out["pageId"]=page.clone();
}out
        }).collect::<Vec<_>>()));
    }
    if ["db_template_save", "db_template_duplicate", "db_template_delete", "db_templates_set"].contains(&action) {
        let w = writing(w)?;
        let rows = templates::list_templates_for(ctx, r, me, id)?.into_iter().map(Value::Object).collect::<Vec<_>>();
        let pick = |reference: Option<&Value>| -> AppResult<&Value> {
            if let Some(value) = a.get("template_id") {
                if a.contains_key("template") {
                    return Err(bad("Give template or template_id, not both"));
                }
                let id = text(Some(value), "template_id")?;
                rows.iter()
                    .find(|t| t["_id"] == id)
                    .ok_or_else(|| fail("not_found", format!("No template with the ID {id}")))
            } else {
                by_ref(&rows, text(reference, "Template")?, "_id", "template", "db_read", " Or name it by template_id.")
            }
        };
        if action == "db_template_save" {
            let existing = if a.contains_key("template") || a.contains_key("template_id") {
                Some(pick(a.get("template"))?)
            } else {
                None
            };
            let values = match a.get("values") {
                Some(v) => values_for(p, Some(v), &members, true)?,
                None => existing.and_then(|t| t.get("values")).cloned().unwrap_or(json!({})),
            };
            let name = match a.get("name") {
                Some(v) => words(Some(v), "Name")?,
                None => existing.and_then(|t| t["name"].as_str()).ok_or_else(|| bad("Give the template a name"))?,
            };
            return Ok(
                json!({"id":templates::save_template_for(ctx,w,me,&database,templates::SaveArgs{template_id:existing.and_then(|t|t["_id"].as_str()).map(str::to_owned),name:name.into(),values})?}),
            );
        }
        if action == "db_template_duplicate" {
            let copy_id = templates::duplicate_template_for(
                ctx,
                w,
                me,
                &database,
                pick(a.get("template"))?["_id"].as_str().unwrap_or_default(),
            )?;
            let copy = w.get(Table::DatabaseTemplates, &copy_id)?.expect("copy");
            // TS answers copy.pageId, which JSON leaves out when the template has no page.
            let mut out = json!({"id":copy_id,"name":copy["name"]});
            if let Some(page) = copy.get("pageId") {
                out["pageId"] = page.clone();
            }
            return Ok(out);
        }
        if action == "db_template_delete" {
            templates::remove_template_for(
                ctx,
                w,
                me,
                &database,
                pick(a.get("template"))?["_id"].as_str().unwrap_or_default(),
            )?;
            return Ok(json!({"ok":true}));
        }
        let default_id = a
            .get("default")
            .map(|v| if v.is_null() { Ok(None) } else { pick(Some(v)).map(|t| t["_id"].as_str().map(str::to_owned)) })
            .transpose()?;
        let order = a
            .get("order")
            .map(|v| -> AppResult<Vec<String>> {
                v.as_array()
                    .ok_or_else(|| bad("order must be a list of template names"))?
                    .iter()
                    .map(|v| pick(Some(v)).map(|t| t["_id"].as_str().unwrap_or_default().into()))
                    .collect()
            })
            .transpose()?;
        if default_id.is_none() && order.is_none() {
            return Err(bad("Give default or order"));
        }
        templates::configure_templates_for(ctx, w, me, &database, templates::ConfigureArgs { default_id, order })?;
        return Ok(json!({"ok":true}));
    }
    if action == "db_forms" {
        let hidden = restricted_relations(ctx, r, me, p)?;
        return Ok(json!(forms::list_forms_for(ctx, r, me, id)?
            .into_iter()
            .map(|mut f| {
                super::database_relations::redact_relation_values(&mut f, "defaults", &hidden);
                form_shown(&database, &Value::Object(f))
            })
            .collect::<Vec<_>>()));
    }
    if action == "db_form_save" || action == "db_form_delete" {
        let w = writing(w)?;
        let all = forms::list_forms_for(ctx, r, me, id)?.into_iter().map(Value::Object).collect::<Vec<_>>();
        let form = match a.get("form") {
            None => None,
            Some(v) => Some(by_ref(&all, text(Some(v), "Form")?, "_id", "form", "db_read", "")?),
        };
        if action == "db_form_delete" {
            let form = form.ok_or_else(|| bad("Name the form to delete"))?;
            forms::remove_form_for(ctx, w, me, &database, form["_id"].as_str().unwrap_or_default())?;
            return Ok(json!({"ok":true}));
        }
        let hidden = restricted_relations(ctx, r, me, p)?;
        let visible = relation_properties(p, &hidden);
        if form.is_none() && !a.contains_key("questions") {
            return Err(bad("Give a new form its questions"));
        }
        let fields = match a.get("questions") {
            // A form found by name has its questions: the check above leaves no other way here.
            None => serde_json::from_value::<Vec<forms::FormField>>(form.map_or(Value::Null, |f| f["fields"].clone()))
                .map_err(anyhow::Error::from)?,
            Some(questions) => questions
                .as_array()
                .ok_or_else(|| bad("questions must be a list"))?
                .iter()
                .map(|q| {
                    let question = match q {
                        Value::String(_) => {
                            let mut o = Args::new();
                            o.insert("property".into(), q.clone());
                            o
                        }
                        _ => only_known(q, "A question", &["property", "label", "help", "required"])?.clone(),
                    };
                    let property = property_for(&visible, question.get("property"))?;
                    Ok(forms::FormField {
                        property_id: property["id"].as_str().unwrap_or_default().into(),
                        label: match question.get("label") {
                            None => property["name"].as_str().unwrap_or_default().into(),
                            Some(v) => words(Some(v), "Question label")?.into(),
                        },
                        help: match question.get("help") {
                            None => String::new(),
                            Some(v) => words(Some(v), "Question help")?.into(),
                        },
                        required: match question.get("required") {
                            None => false,
                            Some(v) => yes_no(v, "required")?,
                        },
                    })
                })
                .collect::<AppResult<Vec<_>>>()?,
        };
        let name = match a.get("name") {
            None => form.and_then(|f| f["name"].as_str()).ok_or_else(|| bad("Give the form a name"))?,
            Some(v) => words(Some(v), "Form name")?,
        };
        let defaults = match a.get("defaults") {
            None => form.and_then(|f| f.get("defaults")).cloned().unwrap_or(json!({})),
            Some(v) => values_for(&visible, Some(v), &members, false)?,
        };
        let thank_you = match a.get("thank_you") {
            None => form.and_then(|f| f["thankYou"].as_str()).unwrap_or_default(),
            Some(v) => words(Some(v), "Thank-you message")?,
        };
        let redirect = match a.get("redirect") {
            None => form.and_then(|f| f["redirect"].as_str()).map(str::to_owned),
            Some(Value::Null) => None,
            Some(v) => Some(words(Some(v), "Redirect")?.to_owned()),
        };
        // Left out, save_form_for keeps the limit the form has.
        let daily_limit = match a.get("daily_limit") {
            None => None,
            Some(v) => Some(v.as_f64().ok_or_else(|| bad("daily_limit must be a number of responses a day"))?),
        };
        let saved = forms::save_form_for(
            ctx,
            w,
            me,
            &database,
            forms::FormInput {
                form_id: form.and_then(|f| f["_id"].as_str()).map(str::to_owned),
                name: name.into(),
                fields,
                defaults,
                thank_you: thank_you.into(),
                redirect,
                daily_limit,
            },
        )?;
        let mut row = w.get(Table::DatabaseForms, &saved)?.ok_or_else(|| fail("not_found", "No such form"))?;
        super::database_relations::redact_relation_values(&mut row, "defaults", &hidden);
        return Ok(form_shown(&database, &Value::Object(row)));
    }
    if action == "db_schema" {
        let (shown, hidden) = project_database(ctx, r, me, database.clone())?;
        let props = properties(&shown);
        let views: Vec<_> = views_of(r, id)?
            .into_iter()
            .filter(|v| visible_view(v, me))
            .map(|mut view| {
                if let Some(config) = view.get_mut("config") {
                    *config = visible_relation_query(config.take(), &hidden);
                }
                view_shown(&view)
            })
            .collect();
        // What db_rows_update's schema_hash is checked against: any property added, removed or changed since
        // this read changes it.
        let mut out = json!({"id":id,"name":database["name"],"properties":props,"rowCount":database["rowCount"],"views":views,"schemaHash":schema_hash(&database)});
        if let Some(c) = database.get("conversion").filter(|v| truthy(Some(v))) {
            let mut conversion = json!({"type":c["target"]["type"],"batch_id":c["batchId"],"cursor":c["cursor"]});
            if let Some(prop) = props.iter().find(|p| p["id"] == c["propertyId"]) {
                conversion["property"] = prop["name"].clone();
            }
            out["conversion"] = conversion;
        }
        return Ok(out);
    }
    if action == "db_query" {
        let hidden = restricted_relations(ctx, r, me, p)?;
        let props = relation_properties(p, &hidden);
        let request = visible_relation_query(request_for(&props, a, &members)?, &hidden);
        if a.get("prepare").map(|v| yes_no(v, "prepare")).transpose()?.unwrap_or(false) {
            prepare_local_computed(ctx, writing(w)?, me, &database, &request)?;
        } else {
            let unstored = computed_references(p, &request)
                .into_iter()
                .filter(|id| !database["storedComputed"].as_array().is_some_and(|a| a.contains(id)))
                .collect::<Vec<_>>();
            if !unstored.is_empty() {
                return Err(bad(format!(
                    "{} must be stored before a query can use it. {}",
                    unstored
                        .iter()
                        .filter_map(|id| p.iter().find(|p| p["id"] == *id))
                        .filter_map(|p| p["name"].as_str())
                        .collect::<Vec<_>>()
                        .join(", "),
                    if me.get("kind") == Some(&json!("human")) {
                        "Open a view with this filter in KRNL OS once, which stores them."
                    } else {
                        "Call db_query again with prepare: true."
                    }
                )));
            }
        }
        let mut result = query_for(ctx, r, me, id, request.clone())?;
        result["aggregates"] = named_values(&props, result.get("aggregates"));
        if let Some(groups) = result["groups"].as_array_mut() {
            for g in groups {
                g["value"] = shown(props.iter().find(|p| p["id"] == request["groupBy"]), g.get("value"));
            }
        }
        let rows=result["rows"].as_array().map(Vec::as_slice).unwrap_or_default().iter().map(|row|{
            let values:Args=props.iter().filter(|p| !hidden.contains(p["id"].as_str().unwrap_or_default())).map(|p|(p["name"].as_str().unwrap_or_default().into(),shown(Some(p),row["values"].get(p["id"].as_str().unwrap_or_default())))).collect();
            let mut out=json!({"id":row["_id"],"values":values,"relations":named_values(&props,row.get("relations")),"errors":named_values(&props,row.get("computedErrors"))});
for k in ["pageId","editedAt"]{if let Some(v)=row.get(k){out[k]=v.clone();
}}out
        }).collect::<Vec<_>>();
        result["rows"] = json!(rows);
        return Ok(result);
    }
    if action == "db_rows_add" {
        let rows = a
            .get("rows")
            .and_then(Value::as_array)
            .filter(|r| r.len() <= 500)
            .ok_or_else(|| bad("Add up to 500 rows"))?;
        let parent = a.get("parent").map(|v| row_in(text(Some(v), "Parent")?)).transpose()?;
        let reference = a.get("template").map(|v| text(Some(v), "Template")).transpose()?;
        let template = if let Some(reference) = reference.filter(|s| !s.is_empty()) {
            let rows =
                templates::list_templates_for(ctx, r, me, id)?.into_iter().map(Value::Object).collect::<Vec<_>>();
            Some(
                by_ref(&rows, reference, "_id", "template", "db_read", "")?["name"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
            )
        } else {
            reference.map(str::to_owned)
        };
        let by_id = by_id_flag(a)?;
        let rows =
            json!(rows.iter().map(|v| values_by(p, Some(v), &members, false, by_id)).collect::<AppResult<Vec<_>>>()?);
        let key_property = a
            .get("key_property")
            .map(|v| {
                let found = if by_id { by_exact_id(p, text(Some(v), "Property")?) } else { property_for(p, Some(v)) };
                found.map(|p| p["id"].as_str().unwrap_or_default())
            })
            .transpose()?;
        let batch_id = a.get("batch_id").map(|v| text(Some(v), "Batch ID").map(str::to_owned)).transpose()?;
        let added = add_for(
            ctx,
            writing(w)?,
            me,
            id,
            &rows,
            AddRows { key_property, batch_id, template: template.as_deref(), actor_id: None },
        )?;
        if let Some(parent) = parent {
            for row in added["ids"].as_array().into_iter().flatten() {
                set_parent_for(
                    ctx,
                    writing(w)?,
                    me,
                    id,
                    row.as_str().unwrap_or_default(),
                    Some(parent),
                    added["batchId"].as_str().unwrap_or_default(),
                )?;
            }
        }
        return Ok(added);
    }
    if action == "db_row_move" {
        let batch_id = random_uuid();
        let parent =
            if a.get("parent") == Some(&Value::Null) { None } else { Some(row_in(text(a.get("parent"), "Parent")?)?) };
        set_parent_for(ctx, writing(w)?, me, id, row_in(text(a.get("row"), "Row")?)?, parent, &batch_id)?;
        return Ok(json!({"batchId":batch_id}));
    }
    if action == "db_update" {
        let optional = |key, label| a.get(key).map(|v| words(Some(v), label).map(str::to_owned)).transpose();
        update_database(
            ctx,
            writing(w)?,
            me,
            &database,
            optional("name", "Name")?,
            optional("icon", "Icon")?,
            optional("description", "Description")?,
        )?;
        let after = r.get(Table::Databases, id)?.expect("database");
        let mut out = json!({"id":after["_id"],"name":after["name"],"icon":after.get("icon").unwrap_or(&Value::Null)});
        if let Some(v) = after.get("description") {
            out["description"] = v.clone();
        }
        return Ok(out);
    }
    if action == "db_row_files" {
        let row = row_in(text(a.get("row"), "Row")?)?;
        if !a.contains_key("files") {
            if let Some(v) = a.get("property") {
                if property_for(p, Some(v))?["type"] != "files" {
                    return Err(bad("Choose a files property"));
                }
            }
            return Ok(json!({"pageId":ensure_page_for(ctx,writing(w)?,me,id,row)?}));
        }
        let property = property_for(p, a.get("property"))?;
        let files = a["files"]
            .as_array()
            .ok_or_else(|| bad("files must be a list of storage IDs"))?
            .iter()
            .map(|v| text(Some(v), "Storage ID").map(str::to_owned))
            .collect::<AppResult<Vec<_>>>()?;
        return append_files_for(
            ctx,
            writing(w)?,
            me,
            &database,
            row,
            property["id"].as_str().unwrap_or_default(),
            &files,
            None,
        );
    }
    if action == "db_property_convert" {
        let going = database.get("conversion");
        let asked = |going: Option<&Value>| -> AppResult<Value> {
            let old = property_for(p, a.get("property"))?;
            let ty = text(a.get("type"), "Property type")?;
            if old["type"] == ty {
                return Err(bad(format!("{} is a {ty} property already", old["name"].as_str().unwrap_or_default())));
            }
            let typed = if going.is_some_and(|g| g["id"] == old["id"] && g["type"] == ty) {
                going.unwrap().clone()
            } else {
                let mut o = old.clone();
                o["type"] = json!(ty);
                o
            };
            if !a.contains_key("name") && !a.contains_key("settings") {
                Ok(typed)
            } else {
                let mut a = a.clone();
                a.remove("type");
                changed_property(&typed, &a)
            }
        };
        let (target, batch_id) = if a.contains_key("cursor") {
            let going = going
                .filter(|g| g.get("batchId") == a.get("batch_id"))
                .ok_or_else(|| fail("conflict", "No such conversion is going; start it again"))?;
            let target = going["target"].clone();
            let batch = going["batchId"].as_str().unwrap_or_default().to_owned();
            if ["property", "type", "name", "settings"].iter().any(|k| a.contains_key(*k))
                && (!a.contains_key("property")
                    || !a.contains_key("type")
                    || stable_serialize(&asked(Some(&target))?) != stable_serialize(&target))
            {
                return Err(fail("conflict",format!("This conversion makes {} a {} property. Carry it on with only its cursor and batch_id, or cancel it first.",target["name"].as_str().unwrap_or_default(),target["type"].as_str().unwrap_or_default())));
            }
            (target, batch)
        } else {
            if a.contains_key("batch_id") {
                return Err(bad("batch_id carries on a conversion with its cursor. Leave both out to start one."));
            }
            (asked(None)?, random_uuid())
        };
        let cursor = a.get("cursor").map(|v| text(Some(v), "Cursor").map(str::to_owned)).transpose()?;
        let page = convert_property_for(ctx, writing(w)?, me, &database, target, cursor, &batch_id)?;
        return Ok(
            json!({"done":page["cursor"].is_null(),"cursor":page["cursor"],"batch_id":batch_id,"cleared":page["cleared"]}),
        );
    }
    if action == "db_property_convert_cancel" {
        let cancelled = truthy(database.get("conversion"));
        if cancelled {
            cancel_conversion_for(writing(w)?, &database)?;
        }
        return Ok(json!({"ok":true,"cancelled":cancelled}));
    }
    if action == "db_view_save" || action == "db_view_delete" {
        let views = views_of(r, id)?.into_iter().filter(|v| visible_view(v, me)).collect::<Vec<_>>();
        let reference = a.get("view").map(|v| text(Some(v), "View")).transpose()?;
        let view = reference.map(|s| by_ref(&views, s, "_id", "view", "db_read", "")).transpose()?;
        if action == "db_view_delete" {
            let view = view.ok_or_else(|| bad("Name the view to delete"))?;
            delete_view_for(ctx, writing(w)?, me, &database, view["_id"].as_str().unwrap_or_default())?;
            return Ok(json!({"ok":true}));
        }
        let ty = match a.get("type") {
            Some(v) => text(Some(v), "View type")?,
            None => view.and_then(|v| v["type"].as_str()).unwrap_or("table"),
        };
        if !VIEW_TYPES.contains(&ty) {
            return Err(bad(format!("A view is one of {}", VIEW_TYPES.join(", "))));
        }
        if a.get("visibility").is_some_and(|v| v != "shared" && v != "personal") {
            return Err(bad("visibility is shared or personal"));
        }
        let name = match a.get("name") {
            Some(v) => view_name(v)?,
            None => view.and_then(|v| v["name"].as_str()).unwrap_or(ty),
        };
        let config = view_config_for(p, a, &members, view.map(|v| &v["config"]).unwrap_or(&json!({})))?;
        let view_id = save_view_for(
            ctx,
            writing(w)?,
            me,
            &database,
            ViewInput {
                view_id: view.and_then(|v| v["_id"].as_str()).map(str::to_owned),
                name: name.into(),
                r#type: ty.into(),
                config,
                visibility: a.get("visibility").and_then(Value::as_str).map(str::to_owned),
            },
        )?;
        return Ok(view_shown(&json!(r.get(Table::DatabaseViews, &view_id)?.expect("view"))));
    }
    if ["db_property_update", "db_property_remove", "db_properties_order"].contains(&action) {
        let mut next = if action == "db_properties_order" {
            let order = a
                .get("order")
                .and_then(Value::as_array)
                .ok_or_else(|| bad("order must be a list of property names"))?;
            let next = order.iter().map(|v| property_for(p, Some(v)).cloned()).collect::<AppResult<Vec<_>>>()?;
            if next.len() != p.len() || next.iter().map(|p| &p["id"]).collect::<HashSet<_>>().len() != p.len() {
                return Err(bad("Order every property once"));
            }
            next
        } else {
            let target = target_for(p, a)?;
            if action == "db_property_remove" {
                if target["type"] == "title" {
                    return Err(bad("Keep the title property"));
                }
                p.iter().filter(|p| p["id"] != target["id"]).cloned().collect()
            } else {
                p.iter()
                    .map(|p| if p["id"] == target["id"] { changed_property(p, a) } else { Ok(p.clone()) })
                    .collect::<AppResult<Vec<_>>>()?
            }
        };
        rollups_by_name(ctx, r, me, &mut next)?;
        properties_for(ctx, writing(w)?, me, id, json!(next))?;
        return Ok(json!(current_properties(ctx, r, me, id)?));
    }
    if action == "db_properties_update" {
        let changes = a
            .get("changes")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| bad("changes must be a list of property changes"))?;
        if changes.len() > 200 {
            return Err(bad(format!("changes has {} items; the limit is 200", changes.len())));
        }
        let mut next = p.to_vec();
        let mut seen = HashSet::new();
        for (i, raw) in changes.iter().enumerate() {
            let change = only_known(raw, &format!("changes[{i}]"), &["property", "property_id", "name", "settings"])?;
            let target = target_for(p, change)?;
            if !seen.insert(&target["id"]) {
                return Err(bad(format!(
                    "changes[{i}]: {} is changed twice. Give each property once.",
                    target["name"].as_str().unwrap_or_default()
                )));
            }
            let at = p.iter().position(|p| p["id"] == target["id"]).unwrap();
            next[at] = changed_property(target, change)?;
        }
        rollups_by_name(ctx, r, me, &mut next)?;
        properties_for(ctx, writing(w)?, me, id, json!(next))?;
        return Ok(json!(current_properties(ctx, r, me, id)?));
    }
    if action == "db_property_add" {
        let property = property_input(a.get("property").unwrap_or(&Value::Null))?;
        let mut next = p.to_vec();
        next.push(property.clone());
        rollups_by_name(ctx, r, me, &mut next)?;
        properties_for(ctx, writing(w)?, me, id, json!(next))?;
        return Ok(current_properties(ctx, r, me, id)?
            .into_iter()
            .find(|p| p["id"] == property["id"])
            .expect("added property"));
    }
    if action == "db_row_page" {
        return row_page(ctx, r, w, me, &database, a, write);
    }
    if action == "db_rows_duplicate" {
        let rows = a
            .get("rows")
            .and_then(Value::as_array)
            .filter(|a| a.iter().all(Value::is_string))
            .ok_or_else(|| bad("rows must be a list of row IDs"))?;
        let ids = rows
            .iter()
            .map(|v| {
                let s = v.as_str().unwrap();
                if is_id_of(s, Table::DatabaseRows) {
                    Ok(s.to_owned())
                } else {
                    Err(fail("not_found", format!("No such row {s}")))
                }
            })
            .collect::<AppResult<Vec<_>>>()?;
        let result = super::database_row_copies::duplicate_rows_for(ctx, writing(w)?, me, id, &ids)?;
        return Ok(
            json!({"duplicated":result["done"],"ids":result["ids"],"skipped":result["skipped"],"batch_id":result["batchId"]}),
        );
    }
    if action != "db_rows_update" {
        return Err(bad("Unknown database action"));
    }
    rows_update(ctx, writing(w)?, me, &database, a, &members)
}
/// A database's schema as `db_schema` answers it (`schemaHash`) and `db_rows_update` checks it (`schema_hash`).
fn schema_hash(database: &Value) -> String {
    sha256(&stable_serialize(&database["properties"]))
}
fn writing<'a, 'c>(w: Option<&'a Write<'c>>) -> AppResult<&'a Write<'c>> {
    w.ok_or_else(|| AppError::Internal(anyhow::anyhow!("a database write needs a write transaction")))
}
// TS: hub/convex/databaseAgent.ts:49 (currentProperties)
fn current_properties(ctx: &Ctx, r: &Read, me: &Doc, id: &str) -> AppResult<Vec<Value>> {
    let database = r.get(Table::Databases, id)?.expect("database");
    let props = database.get("properties").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    Ok(relation_properties(props, &restricted_relations(ctx, r, me, props)?))
}

fn named_values(p: &[Value], value: Option<&Value>) -> Value {
    json!(value
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .map(|(id, v)| (
            p.iter().find(|p| p["id"] == *id).and_then(|p| p["name"].as_str()).unwrap_or(id).to_owned(),
            v.clone()
        ))
        .collect::<Args>())
}
fn row_page(
    ctx: &Ctx,
    r: &Read,
    w: Option<&Write>,
    me: &Doc,
    database: &Value,
    a: &Args,
    write: bool,
) -> AppResult<Value> {
    let row_id = text(a.get("row"), "Row")?;
    let row = if is_id_of(row_id, Table::DatabaseRows) { r.get(Table::DatabaseRows, row_id)? } else { None };
    let row = row
        .filter(|r| !truthy(r.get("archived")) && Some(&r["databaseId"]) == database.get("_id"))
        .ok_or_else(|| fail("not_found", "No such row"))?;
    if !write {
        let Some(page) = row.get("pageId").and_then(Value::as_str).filter(|p| !p.is_empty()) else {
            return Ok(json!({"pageId":null,"revision":0,"baseVersion":0,"markdown":"","blocks":[]}));
        };
        if let Some(w) = w {
            settle_edits(ctx, w, page)?;
        } else {
            // Today's query also fails when settleEdits reaches a write.
            let range = Index::get(Table::DocEdits, "by_docId")?.eq("docId", page);
            if !decide(r.walk(&range, Order::Asc, None)?, 10).is_empty() {
                return Err(AppError::Internal(anyhow::anyhow!("settleEdits cannot write in a query")));
            }
        }
        let doc = r
            .get(Table::Docs, page)?
            .filter(|d| d.get("databaseRowId") == row.get("_id"))
            .ok_or_else(|| fail("not_found", "No such row page"))?;
        let live = live_document(r, page)?;
        return Ok(
            json!({"pageId":page,"revision":doc.get("revision").unwrap_or(&json!(0)),"baseVersion":live.version,"markdown":document_markdown(&live.doc)?,"blocks":document_blocks(&live.doc)?}),
        );
    }
    if a.get("mode").is_some_and(|v| v != "append" && v != "replace") {
        return Err(bad("Use append or replace"));
    }
    if a.contains_key("markdown") == a.contains_key("blocks") {
        return Err(bad("Provide markdown or blocks"));
    }
    if a.get("markdown").is_some_and(|v| v.as_str().is_none_or(|s| js_len(s) > 900_000)) {
        return Err(bad("Invalid page body"));
    }
    if a.get("blocks").is_some_and(|v| !v.is_array()) {
        return Err(bad("Blocks must be a list"));
    }
    if a.get("mode") != Some(&json!("append")) && !a.contains_key("expectedRevision") && !a.contains_key("baseVersion")
    {
        return Err(bad("Read the page first and supply expectedRevision or baseVersion"));
    }
    let w = writing(w)?;
    let page = ensure_page_for(ctx, w, me, database["_id"].as_str().unwrap_or_default(), row_id)?;
    settle_edits(ctx, w, &page)?;
    let doc = w.get(Table::Docs, &page)?.expect("page");
    let live = live_document(w, &page)?;
    let blocks = match a.get("blocks") {
        Some(v) => v.clone(),
        None => json!(markdown_to_blocks(a["markdown"].as_str().unwrap_or_default())?),
    };
    let incoming = blocks_node(&blocks)?;
    let (_, content) = replace_step(&live.doc, &incoming, a.get("mode") == Some(&json!("append")))?;
    let revision = a.get("expectedRevision").map(|v| js_to_number(Some(v)));
    let version = a.get("baseVersion").map(|v| js_to_number(Some(v)));
    let fresh = !truthy(row.get("pageId"));
    let expected = if fresh && revision == Some(0.0) {
        doc.get("revision").cloned()
    } else {
        revision.map(|v| json!(v)).or_else(|| doc.get("revision").cloned())
    };
    let base = if fresh && version == Some(0.0) { Some(json!(live.version)) } else { version.map(|v| json!(v)) };
    let mut prepared = fields(json!({"docId":page,"content":content.to_json_string(),"reason":"database agent edit"}));
    if let Some(v) = expected {
        prepared.insert("expectedRevision".into(), v);
    }
    if let Some(v) = base {
        prepared.insert("baseVersion".into(), v);
    }
    let mut result = commit_prepared_document(ctx, w, me, json!(prepared))?.into_json();
    result["pageId"] = json!(page);
    Ok(result)
}
/// An edit's `expect`: the values, by property name or id, its row must still hold for the edit to be made, each
/// resolved now to the property it names and the value as the row stores it. What `db_query` hides stays hidden:
/// names are those `db_query` shows (`relation_properties`), and a relation into a database the caller cannot
/// see is refused (`forbidden`) without reading a cell, as is a name the database has no property for, a
/// property worked out rather than stored (formula, rollup, created or edited time or by, unique id), and a
/// choice no option, or more than one, answers to (`bad_request`). The value is the one `db_query` showed:
/// a choice's label (when exactly one choice has it) or id, a date as `{ "start": … }`, a number as a number.
///
/// With `by_id`, each key is a property ID and only that: never a name, so a property renamed to another's
/// (deleted) ID is never the one checked.
fn expect_for(visible: &[Value], hidden: &HashSet<String>, v: &Value, by_id: bool) -> AppResult<Value> {
    let o = v.as_object().ok_or_else(|| bad("expect is an object of property names to the values they hold"))?;
    if o.len() > 50 {
        return Err(bad("expect names up to 50 properties"));
    }
    let mut out = Vec::with_capacity(o.len());
    for (name, value) in o {
        let found = if by_id {
            visible.iter().find(|x| field(x, "id") == name.as_str())
        } else {
            find_ref(visible, name, "id", "property", "db_read", "")?
        };
        let property = found.ok_or_else(|| {
            bad(format!(
                "expect names {name}, which is no property of this database (renamed or removed?). Call db_read and send what it names; nothing was updated."
            ))
        })?;
        let id = property["id"].as_str().unwrap_or_default();
        let ty = property["type"].as_str().unwrap_or_default();
        if hidden.contains(id) {
            return Err(fail(
                "forbidden",
                format!("expect names {name}, a relation to a database you cannot see, so it cannot be a precondition"),
            ));
        }
        if automatic(&property["type"]) {
            return Err(bad(format!(
                "expect names {name}, which is worked out ({ty}), not stored, so it cannot be a precondition"
            )));
        }
        let choice = |v: &Value| -> AppResult<Value> {
            let Some(s) = v.as_str() else {
                return Err(bad(format!(
                    "expect gives {name} {}, which is not one of its choices",
                    stable_serialize(v)
                )));
            };
            if js_trim(s).is_empty() {
                return Ok(Value::Null);
            }
            option_ref(property, js_trim(s))?
                .map(Value::String)
                .ok_or_else(|| bad(format!("expect gives {name} {s}, which is not one of its choices; see db_read")))
        };
        let value = match ty {
            "select" | "status" if !value.is_null() => choice(value)?,
            "multi_select" if !value.is_null() => {
                let list = value.as_array().ok_or_else(|| bad(format!("expect gives {name} a list of its choices")))?;
                json!(list.iter().map(choice).collect::<AppResult<Vec<_>>>()?)
            }
            _ => value.clone(),
        };
        out.push(json!({ "name": name, "property": id, "type": ty, "value": value }));
    }
    Ok(json!(out))
}

/// Two cells as the same for a precondition: the server's one comparison for `expect`. Empty (null, or blank
/// text) is empty, and text is trimmed, at the top only; anything else is the same JSON, with a number its
/// value as JavaScript has it (1 and 1.0 alike). Nothing is parsed: "100%" is not 1, and a list's blank text is
/// not empty. For a list property (choices, people, relations, files) an empty list is empty too.
fn same_cell(a: &Value, b: &Value, list: bool) -> bool {
    fn top(v: &Value, list: bool) -> Value {
        match v {
            Value::String(s) if s.trim().is_empty() => Value::Null,
            Value::String(s) => json!(s.trim()),
            Value::Array(a) if list && a.is_empty() => Value::Null,
            other => other.clone(),
        }
    }
    fn json_eq(a: &Value, b: &Value) -> bool {
        match (a, b) {
            (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
            (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| json_eq(x, y)),
            (Value::Object(x), Value::Object(y)) => {
                x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| json_eq(v, w)))
            }
            _ => a == b,
        }
    }
    json_eq(&top(a, list), &top(b, list))
}

fn rows_update(ctx: &Ctx, w: &Write, me: &Doc, database: &Value, a: &Args, members: &[Value]) -> AppResult<Value> {
    let dry_run = a.get("dry_run").map(|v| yes_no(v, "dry_run")).transpose()?.unwrap_or(false);
    let by_id = by_id_flag(a)?;
    let wanted_schema = a.get("schema_hash").map(|v| text(Some(v), "schema_hash")).transpose()?;
    if dry_run && a.contains_key("confirmation") {
        return Err(bad("dry_run previews and confirmation applies; give one of them"));
    }
    let ways = ["edits", "row_ids", "filters"].into_iter().filter(|k| a.contains_key(*k)).collect::<Vec<_>>();
    if ways.len() > 1 {
        return Err(bad(format!("Choose rows with one of edits, row_ids or filters; not {}", ways.join(" and "))));
    }
    let narrowing = ["search", "sorts", "cursor", "limit", "group_by", "totals"]
        .into_iter()
        .filter(|k| a.contains_key(*k))
        .collect::<Vec<_>>();
    if !a.contains_key("filters") && !narrowing.is_empty() {
        return Err(bad(format!(
            "{} {} with filters; rows named by edits or row_ids are those rows",
            narrowing.join(" and "),
            if narrowing.len() > 1 { "go" } else { "goes" }
        )));
    }
    if a.contains_key("edits") && a.contains_key("values") {
        return Err(bad("Each edit has its own values; give values only with row_ids or filters"));
    }
    // The schema the caller read (db_schema's schemaHash), checked before schema-dependent validation of values,
    // expect, or filters so a column removed since the read reports `conflict` (409) rather than `not_found`.
    if let Some(wanted) = wanted_schema {
        if schema_hash(database) != wanted {
            return Err(fail(
                "conflict",
                "This database's schema changed since it was read, so nothing was updated. Call db_read and retry.",
            ));
        }
    }
    let p = properties(database);
    // What `db_query` shows: relations into databases the caller cannot see are hidden and renamed. Read only
    // when an edit has a precondition to resolve against it.
    let expects =
        a.get("edits").and_then(Value::as_array).is_some_and(|es| es.iter().any(|e| e.get("expect").is_some()));
    let hidden = if expects { restricted_relations(ctx, w, me, p)? } else { HashSet::new() };
    let visible = relation_properties(p, &hidden);
    let mut per_row = a
        .get("edits")
        .map(|v| -> AppResult<Vec<Value>> {
            v.as_array()
                .filter(|a| a.len() <= 500)
                .ok_or_else(|| bad("Edit up to 500 rows"))?
                .iter()
                .map(|e| {
                    let e =
                        only_known(e, "An edit", &["id", "values", "order", "archived", "archive_children", "expect"])?;
                    let id = text(e.get("id"), "Row ID")?;
                    if !is_id_of(id, Table::DatabaseRows) {
                        return Err(bad("Invalid row ID"));
                    }
                    let order =
                        e.get("order").map(|v| v.as_f64().ok_or_else(|| bad("order must be a number"))).transpose()?;
                    let archived = e.get("archived").map(|v| yes_no(v, "archived")).transpose()?;
                    if e.contains_key("archive_children") && archived != Some(true) {
                        return Err(bad("archive_children goes with archived: true. Restore each sub-item by its ID."));
                    }
                    let values = if e.contains_key("values") {
                        values_by(p, e.get("values"), members, false, by_id)?
                    } else {
                        json!({})
                    };
                    let children = e.get("archive_children").map(|v| yes_no(v, "archive_children")).transpose()?;
                    let mut out = json!({"id":id,"values":values});
                    if let Some(v) = order {
                        out["order"] = json!(v);
                    }
                    if let Some(v) = archived {
                        out["archived"] = json!(v);
                    }
                    if let Some(v) = children {
                        out["archiveChildren"] = json!(v);
                    }
                    if let Some(v) = e.get("expect") {
                        out["expect"] = expect_for(&visible, &hidden, v, by_id)?;
                    }
                    Ok(out)
                })
                .collect()
        })
        .transpose()?;
    let resolve =
        |v: &Value| resolve_relations(ctx, w, me, p, v.as_object().expect("values"), &Map::new()).map(Value::Object);
    if let Some(edits) = &mut per_row {
        for e in edits {
            e["values"] = resolve(&e["values"])?;
        }
    }
    let common =
        if per_row.is_some() { None } else { Some(resolve(&values_by(p, a.get("values"), members, false, by_id)?)?) };
    let ids = if let Some(edits) = &per_row {
        Some(edits.iter().map(|e| e["id"].clone()).collect::<Vec<_>>())
    } else {
        a.get("row_ids")
            .map(|v| -> AppResult<Vec<Value>> {
                v.as_array()
                    .filter(|a| a.len() <= 500)
                    .ok_or_else(|| bad("Use up to 500 row IDs"))?
                    .iter()
                    .map(|v| {
                        let id = text(Some(v), "Row ID")?;
                        if is_id_of(id, Table::DatabaseRows) {
                            Ok(json!(id))
                        } else {
                            Err(bad("Invalid row ID"))
                        }
                    })
                    .collect()
            })
            .transpose()?
    };
    if ids.as_ref().is_some_and(|ids| ids.iter().collect::<HashSet<_>>().len() != ids.len()) {
        return Err(bad("Use each row once"));
    }
    let with_archived =
        per_row.as_ref().is_some_and(|edits| edits.iter().any(|e| e.get("archived") == Some(&json!(false))));
    let edit = |id: &Value| per_row.as_ref().and_then(|es| es.iter().find(|e| e["id"] == *id));
    let reaches = |id: &Value| edit(id).is_some_and(|e| e["archived"] == true || e.get("order").is_some());
    let database_id = database["_id"].as_str().unwrap_or_default();
    let apply = |found: &[Value], batch_id: &str| -> AppResult<Args> {
        let mut rows = found.iter().collect::<Vec<_>>();
        if let Some(ids) = &ids {
            rows.sort_by_key(|row| ids.iter().position(|id| id == &row["_id"]).unwrap_or(usize::MAX));
        }
        let mut children = Vec::new();
        for row in rows {
            let e = edit(&row["_id"]);
            if e.is_some_and(|e| e["archived"] == true && e["archiveChildren"] == true) {
                children.extend(
                    database_descendants(w, database_id, row["_id"].as_str().unwrap_or_default())?
                        .into_iter()
                        .filter(|r| !truthy(r.get("archived")))
                        .map(|r| r["_id"].clone()),
                );
            }
            let values = e.map(|e| &e["values"]).or(common.as_ref()).expect("per row or common");
            update_for(
                ctx,
                w,
                me,
                database,
                row["_id"].as_str().unwrap_or_default(),
                values,
                batch_id,
                RowEdit {
                    order: e.and_then(|e| e.get("order")).and_then(Value::as_f64),
                    archived: e.and_then(|e| e.get("archived")).and_then(Value::as_bool),
                    archive_children: e.and_then(|e| e.get("archiveChildren")).and_then(Value::as_bool),
                },
            )?;
        }
        Ok(if children.is_empty() { Map::new() } else { fields(json!({"archivedSubitems":children})) })
    };
    // An edit's `expect`, checked against every row before any is written: one row no longer as expected
    // and the whole update is refused, nothing written.
    let unmet = |found: &[Value]| -> AppResult<()> {
        for row in found {
            let Some(expect) = edit(&row["_id"]).and_then(|e| e.get("expect")).and_then(Value::as_array) else {
                continue;
            };
            for x in expect {
                let raw = row["values"].get(x["property"].as_str().unwrap_or_default()).unwrap_or(&Value::Null);
                let list =
                    ["multi_select", "person", "relation", "files"].contains(&x["type"].as_str().unwrap_or_default());
                let holds = same_cell(raw, &x["value"], list);
                if !holds {
                    return Err(fail(
                        "conflict",
                        format!(
                            "Row {} changed: {} is no longer what was expected, so nothing was updated. Read it again and retry.",
                            row["_id"].as_str().unwrap_or_default(),
                            x["name"].as_str().unwrap_or_default()
                        ),
                    ));
                }
            }
        }
        Ok(())
    };
    if ids.is_none() && !a.contains_key("filters") {
        return Err(bad("Choose row_ids, edits, or filters"));
    }
    let request = if ids.is_some() {
        None
    } else {
        let mut r = request_for(p, a, members)?;
        if !a.contains_key("limit") {
            r["limit"] = json!(500);
        }
        Some(r)
    };
    let mut signature = fields(json!({"databaseId":database_id,"properties":database["properties"]}));
    if let Some(v) = &ids {
        signature.insert("ids".into(), json!(v));
    }
    if let Some(v) = &request {
        signature.insert("request".into(), v.clone());
    }
    if let Some(v) = &common {
        signature.insert("common".into(), v.clone());
    }
    if let Some(v) = &per_row {
        signature.insert("perRow".into(), json!(v));
    }
    if let Some(v) = a.get("batch_id") {
        signature.insert("batchId".into(), v.clone());
    }
    if let Some(v) = wanted_schema {
        signature.insert("schemaHash".into(), json!(v));
    }
    let signature = sha256(&stable_serialize(&json!(signature)));
    let lookup = |ids: &[Value]| {
        database_rows_for(
            w,
            database_id,
            &database["properties"],
            &RowSelector { row_ids: Some(ids), key_property: None, key_values: None, with_archived },
        )
    };
    if let Some(confirmation) = a.get("confirmation") {
        let id = text(Some(confirmation), "Confirmation")?;
        let approval =
            if is_id_of(id, Table::DatabaseConfirmations) { w.get(Table::DatabaseConfirmations, id)? } else { None };
        let approval = approval
            .filter(|ap| {
                ap.get("by") == me.get("_id")
                    && ap["databaseId"] == database_id
                    && ap["signature"] == signature
                    && ap["expiresAt"].as_f64().is_some_and(|n| n >= now_ms())
            })
            .ok_or_else(|| fail("conflict", "Preview this exact update again"))?;
        let targets = approval["targets"].as_array().expect("targets");
        let target_ids = targets.iter().map(|t| t["rowId"].clone()).collect::<Vec<_>>();
        let current = lookup(&target_ids)?;
        let snapshots = current
            .iter()
            .map(|row| target_snapshot(w, row, reaches(&row["_id"])).map(|snapshot| (row["_id"].clone(), snapshot)))
            .collect::<AppResult<HashMap<_, _>>>()?;
        if current.len() != targets.len()
            || targets.iter().any(|t| snapshots.get(&t["rowId"]).map(|s| json!(s)) != t.get("snapshot").cloned())
        {
            return Err(fail("conflict", "Rows changed after the preview; preview again"));
        }
        unmet(&current)?;
        let subitems = apply(&current, approval["batchId"].as_str().unwrap_or_default())?;
        w.delete(Table::DatabaseConfirmations, str_of(&approval, "_id"))?;
        let mut out = fields(
            json!({"updated":current.len(),"batchId":approval["batchId"],"cursor":approval["cursor"],"totalMatched":approval["totalMatched"]}),
        );
        out.extend(subitems);
        return Ok(json!(out));
    }
    if let Some(request) = &request {
        prepare_local_computed(ctx, w, me, database, request)?;
    }
    let page = if let Some(ids) = &ids {
        json!({"rows":lookup(ids)?,"cursor":null,"total":ids.len()})
    } else {
        query_for(ctx, w, me, database_id, request.clone().expect("request"))?
    };
    let rows = page["rows"].as_array().expect("rows");
    if ids.as_ref().is_some_and(|ids| rows.len() != ids.len()) {
        return Err(fail("not_found", "A row is unavailable in this database"));
    }
    unmet(rows)?;
    let paired = common
        .as_ref()
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(id, _)| p.iter().find(|p| p["id"] == *id && p["type"] == "relation"))
        .map(|p| &p["settings"]["relation"])
        .filter(|r| r["databaseId"] == database_id && truthy(r.get("pairedPropertyId")))
        .map(|r| r["pairedPropertyId"].clone())
        .collect::<HashSet<_>>();
    let moves = |id: &Value| {
        common.as_ref().is_some_and(|c| c.get(id.as_str().unwrap_or_default()).is_some())
            || paired.contains(id)
            || p.iter().find(|p| p["id"] == *id).is_some_and(|p| {
                ["edited_time", "edited_by", "formula", "rollup"].contains(&p["type"].as_str().unwrap_or_default())
            })
    };
    if request.as_ref().is_some_and(|r| {
        !page["cursor"].is_null() && r["sorts"].as_array().is_some_and(|ss| ss.iter().any(|s| moves(&s["propertyId"])))
    }) {
        return Err(bad("This update changes the sort of more rows than one page holds. Sort by another property or update fewer rows."));
    }
    let batch_id = match a.get("batch_id") {
        None => random_uuid(),
        Some(v) => text(Some(v), "Batch ID")?.into(),
    };
    if dry_run || rows.len() > 50 {
        let expires_at = now_ms() + 15.0 * 60_000.0;
        let row_ids = rows.iter().map(|r| r["_id"].clone()).collect::<Vec<_>>();
        let stored = lookup(&row_ids)?;
        let targets = rows
            .iter()
            .map(|row| -> AppResult<Value> {
                let raw = stored
                    .iter()
                    .find(|r| r["_id"] == row["_id"])
                    .ok_or_else(|| fail("not_found", "A row is unavailable in this database"))?;
                Ok(json!({"rowId":row["_id"],"snapshot":target_snapshot(w,raw,reaches(&row["_id"]))?}))
            })
            .collect::<AppResult<Vec<_>>>()?;
        let confirmation=w.insert(Table::DatabaseConfirmations,fields(json!({"workspaceId":me["workspaceId"],"databaseId":database_id,"by":me["_id"],"signature":signature,"targets":targets,"totalMatched":page["total"],"cursor":page["cursor"],"batchId":batch_id,"expiresAt":expires_at})))?;
        crate::scheduler::run_after(w, 15.0 * 60_000.0, "databaseAgent:expire", json!({"confirmation":confirmation}))?;
        return Ok(
            json!({"dryRun":true,"count":rows.len(),"totalMatched":page["total"],"cursor":page["cursor"],"confirmation":confirmation,"expiresAt":expires_at}),
        );
    }
    let mut out =
        fields(json!({"updated":rows.len(),"totalMatched":page["total"],"cursor":page["cursor"],"batchId":batch_id}));
    out.extend(apply(rows, &batch_id)?);
    Ok(json!(out))
}

// TS: hub/convex/databaseAgent.ts:1090 (expire)
fn expire(_: &App, w: &Write, a: Value) -> AppResult<Value> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct ExpireArgs {
        confirmation: String,
    }
    let a: ExpireArgs = super::args::args(a)?;
    super::args::id_arg(&a.confirmation, Table::DatabaseConfirmations, "confirmation")?;
    let id = a.confirmation;
    if let Some(row) = w.get(Table::DatabaseConfirmations, &id)? {
        if row["expiresAt"].as_f64().is_some_and(|n| n <= now_ms()) {
            w.delete(Table::DatabaseConfirmations, &id)?;
        }
    }
    Ok(Value::Null)
}
#[cfg(test)]
pub(crate) mod tests;
