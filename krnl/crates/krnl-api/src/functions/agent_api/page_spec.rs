//! A page spec as an agent writes it, made into the one the store keeps. An agent may leave out the ids of the
//! page, its blocks and its tabs, and may name a property or an option in words, as the `db_*` tools let it. A
//! name nothing answers to is refused here with the names there are: stored, a filter on an unknown option would
//! match no row and the page would show 0 without a word.

use std::collections::{BTreeMap, HashSet};

use krnl_core::{AppError, AppResult};
use krnl_store::{Doc, Read};
use serde_json::{json, Map, Value};

use crate::access::{access, Level};
use crate::functions::database_agent::{find_ref, values_for};
use crate::functions::database_relations::project_database;
use crate::functions::ui_pages::{bound_database, invalid, SPEC_VERSION};
use crate::functions::ui_spec::{is_valid_id, validate_page_spec, Issue};
use crate::rpc::Ctx;

/// Every field that names one property ends in the first, and every list of them in the second (the table of blocks
/// is tested for it).
const PROPERTY: &str = "ropertyId";
const PROPERTIES: &str = "ropertyIds";
const CHOICES: &[&str] = &["select", "status", "multi_select"];

/// The spec to store. `title` is the call's own, for a spec without one. `stored` is the spec a change replaces: a
/// name it already holds is left for `check_spec` to judge, so a page with a binding broken earlier can still be
/// mended a part at a time.
pub(super) fn as_stored(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    mut spec: Value,
    title: Option<&str>,
    stored: Option<&Value>,
) -> AppResult<Value> {
    if let Value::Object(s) = &mut spec {
        s.entry("specVersion").or_insert(json!(SPEC_VERSION));
        s.entry("id").or_insert(json!("page"));
        if let Some(title) = title {
            s.entry("title").or_insert(json!(title));
        }
    }
    if let Some(root) = spec.get_mut("root") {
        let mut used = HashSet::new();
        each_part(root, &mut |part| {
            used.extend(part.get("id").and_then(Value::as_str).map(str::to_owned));
        });
        let mut n = 0;
        each_part(root, &mut |part| {
            if !part.contains_key("id") {
                let id = loop {
                    n += 1;
                    let id = format!("part_{n}");
                    if !used.contains(&id) {
                        break id;
                    }
                };
                part.insert("id".into(), json!(id));
            }
        });
    }
    let mut held = HashSet::new();
    if let Some(stored) = stored {
        strings(stored, &mut held);
    }
    let mut names = Names { ctx, r, me, held, databases: BTreeMap::new(), unread: vec![], issues: vec![] };
    names.walk("", None, &mut spec)?;
    let Names { mut issues, unread, .. } = names;
    // The rest of what is wrong is said in the same answer, so one more call can put it all right. Names in a block
    // whose database is not there could not be looked up: the database is what is wrong with them.
    let shape = validate_page_spec(&spec, &[]).err().unwrap_or_default().into_iter().filter(|s| {
        !issues.iter().any(|i| i.path == s.path)
            && !unread.iter().any(|db: &String| {
                s.message == "Expected an id"
                    && s.path != *db
                    && s.path.starts_with(db.strip_suffix("databaseId").unwrap_or(db))
            })
    });
    let shape: Vec<Issue> = shape.collect();
    issues.extend(shape);
    if issues.is_empty() {
        Ok(spec)
    } else {
        Err(invalid("The page spec", issues))
    }
}

/// Runs `f` on a block, then on every block and tab inside it.
fn each_part(part: &mut Value, f: &mut impl FnMut(&mut Map<String, Value>)) {
    let Value::Object(o) = part else { return };
    f(o);
    for key in ["children", "tabs"] {
        for inner in o.get_mut(key).and_then(Value::as_array_mut).into_iter().flatten() {
            each_part(inner, f);
        }
    }
}

fn strings<'v>(v: &'v Value, out: &mut HashSet<&'v str>) {
    match v {
        Value::String(s) => _ = out.insert(s),
        Value::Array(a) => a.iter().for_each(|v| strings(v, out)),
        Value::Object(o) => o.iter().for_each(|(k, v)| {
            out.insert(k);
            strings(v, out);
        }),
        _ => {}
    }
}

fn message_of(e: AppError) -> AppResult<String> {
    match e {
        AppError::App { message, .. } | AppError::AppWithData { message, .. } => Ok(message),
        other => Err(other),
    }
}

/// A database as the agent sees it: its name and the properties db_read would list.
#[derive(Clone)]
struct Seen {
    name: String,
    properties: Vec<Value>,
}

struct Names<'a> {
    ctx: &'a Ctx<'a>,
    r: &'a Read<'a>,
    me: &'a Doc,
    held: HashSet<&'a str>,
    databases: BTreeMap<String, Option<Seen>>,
    /// Where the spec names a database that is not there.
    unread: Vec<String>,
    issues: Vec<Issue>,
}

impl Names<'_> {
    fn database(&mut self, id: &str) -> AppResult<Option<Seen>> {
        if let Some(seen) = self.databases.get(id) {
            return Ok(seen.clone());
        }
        let ac = access(self.ctx, self.r, self.me);
        let seen = match bound_database(&ac, self.r, self.me, id, Level::View)? {
            None => None,
            Some(db) => {
                let (shown, _) = project_database(self.ctx, self.r, self.me, Value::Object(db))?;
                Some(Seen {
                    name: shown["name"].as_str().unwrap_or_default().to_owned(),
                    properties: shown["properties"].as_array().cloned().unwrap_or_default(),
                })
            }
        };
        self.databases.insert(id.to_owned(), seen.clone());
        Ok(seen)
    }

    /// Everything in the spec that names a database, wherever it is.
    /// `within` is the database an object with none of its own reads: a part of a block names its block's properties.
    fn walk(&mut self, path: &str, within: Option<&Seen>, v: &mut Value) -> AppResult<()> {
        let at = |key: &str| if path.is_empty() { key.to_owned() } else { format!("{path}.{key}") };
        match v {
            Value::Array(list) => {
                for (i, v) in list.iter_mut().enumerate() {
                    self.walk(&format!("{path}[{i}]"), within, v)?;
                }
            }
            Value::Object(o) => {
                let named = o.get("databaseId").and_then(Value::as_str).map(str::to_owned);
                let own = if let Some(id) = &named { self.database(id)? } else { within.cloned() };
                if let Some(id) = named {
                    match &own {
                        Some(db) => self.binding(&at, db, o)?,
                        // One the stored spec already named is check_spec's to judge.
                        None if self.held.contains(id.as_str()) => {}
                        None => {
                            if is_valid_id(&id) {
                                let message = format!("No database {id} in this workspace. db_list has their IDs");
                                self.issues.push(Issue::new(at("databaseId"), message));
                            }
                            self.unread.push(at("databaseId"));
                            fill_format(o, None);
                        }
                    }
                } else if let Some(db) = within {
                    self.binding(&at, db, o)?;
                }
                // Filters, sorts and a button's values have been read with the object that holds them.
                for (key, v) in o.iter_mut().filter(|(key, _)| !["filter", "sort", "values"].contains(&key.as_str())) {
                    // The blocks inside a block say which database they read.
                    let own = own.as_ref().filter(|_| key != "children" && key != "tabs");
                    self.walk(&at(key), own, v)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn binding(&mut self, at: &dyn Fn(&str) -> String, db: &Seen, o: &mut Map<String, Value>) -> AppResult<()> {
        for (key, v) in o.iter_mut() {
            if key.ends_with(PROPERTY) {
                self.property(&at(key), db, v)?;
            } else if key.ends_with(PROPERTIES) {
                for (i, v) in v.as_array_mut().into_iter().flatten().enumerate() {
                    self.property(&format!("{}[{i}]", at(key)), db, v)?;
                }
            }
        }
        let value = o.get("propertyId").or_else(|| o.get("valuePropertyId"));
        let value = db.properties.iter().find(|p| Some(&p["id"]) == value);
        fill_format(o, value);
        for (i, sort) in o.get_mut("sort").and_then(Value::as_array_mut).into_iter().flatten().enumerate() {
            if let Some(v) = sort.get_mut("propertyId") {
                self.property(&format!("{}[{i}].propertyId", at("sort")), db, v)?;
            }
        }
        if let Some(f) = o.get_mut("filter") {
            self.filter(&at("filter"), db, f)?;
        }
        // What a button writes is read as db_rows_add reads a row, so a value the press would refuse is refused now.
        if let Some(values) = o.get_mut("values").filter(|v| v.is_object()) {
            let before = self.issues.len();
            for (key, v) in values.as_object_mut().into_iter().flatten() {
                if let Ok(Some(p)) = find_ref(&db.properties, key, "id", "property", "db_read", "") {
                    self.choice(&format!("{}.{key}", at("values")), p, v)?;
                }
            }
            if self.issues.len() == before && !self.holds(db, values) {
                let dated = pressed_on(&db.properties, values);
                match values_for(&db.properties, Some(values), &[], false) {
                    Ok(mut read) => {
                        read.as_object_mut().into_iter().for_each(|o| o.extend(dated.clone()));
                        *values = read;
                    }
                    Err(e) => self.issues.push(Issue::new(at("values"), message_of(e)?)),
                }
            }
        }
        Ok(())
    }

    /// The options a filter or a button's value names, one or a list, when the property has options.
    fn choice(&mut self, path: &str, property: &Value, v: &mut Value) -> AppResult<bool> {
        if !CHOICES.contains(&property["type"].as_str().unwrap_or_default()) {
            return Ok(false);
        }
        match v {
            Value::Array(list) => {
                for (i, v) in list.iter_mut().enumerate() {
                    self.option(&format!("{path}[{i}]"), property, v)?;
                }
            }
            v => self.option(path, property, v)?,
        }
        Ok(true)
    }

    /// Whether a button's values are all from the stored spec, by the ids it keeps them under. A name is read
    /// again: the spec may say the same word elsewhere, as a title.
    fn holds(&self, db: &Seen, values: &Value) -> bool {
        let named = |key: &String| {
            let found = find_ref(&db.properties, key, "id", "property", "db_read", "").ok().flatten();
            found.is_some_and(|p| p["id"] != key.as_str())
        };
        if values.as_object().into_iter().flat_map(Map::keys).any(named) {
            return false;
        }
        let mut now = HashSet::new();
        strings(values, &mut now);
        !self.held.is_empty() && now.is_subset(&self.held)
    }

    /// Turns a property's name into its id. An id that no property has goes on to check_spec when the stored spec
    /// held it.
    fn property(&mut self, path: &str, db: &Seen, v: &mut Value) -> AppResult<Option<Value>> {
        let Some(given) = v.as_str().map(str::to_owned) else { return Ok(None) };
        match find_ref(&db.properties, &given, "id", "property", "db_read", "") {
            Ok(Some(found)) => {
                *v = found["id"].clone();
                return Ok(Some(found.clone()));
            }
            Ok(None) if is_valid_id(&given) && self.held.contains(given.as_str()) => {}
            Ok(None) => self.issues.push(Issue::new(
                path,
                format!("The database {} has no property {given}. It has {}", db.name, listed(&db.properties)),
            )),
            Err(e) => self.issues.push(Issue::new(path, message_of(e)?)),
        }
        Ok(None)
    }

    fn filter(&mut self, path: &str, db: &Seen, f: &mut Value) -> AppResult<()> {
        if let Some(list) = f.get_mut("filters").and_then(Value::as_array_mut) {
            for (i, f) in list.iter_mut().enumerate() {
                self.filter(&format!("{path}.filters[{i}]"), db, f)?;
            }
            return Ok(());
        }
        let Some(v) = f.get_mut("propertyId") else { return Ok(()) };
        let Some(property) = self.property(&format!("{path}.propertyId"), db, v)? else { return Ok(()) };
        let Some(v) = f.get_mut("value") else { return Ok(()) };
        if !self.choice(&format!("{path}.value"), &property, v)? {
            return Ok(());
        }
        // An option is stored by its id, and part of an id means nothing: "contains" is having that option.
        let op = match f["op"].as_str() {
            Some("contains") => "any_of",
            Some("not_contains") => "none_of",
            _ => return Ok(()),
        };
        f["op"] = json!(op);
        Ok(())
    }

    fn option(&mut self, path: &str, property: &Value, v: &mut Value) -> AppResult<()> {
        let Some(given) = v.as_str().map(str::to_owned) else { return Ok(()) };
        let options = property["settings"]["options"].as_array().map(Vec::as_slice).unwrap_or_default();
        let name = property["name"].as_str().unwrap_or_default();
        match find_ref(options, &given, "id", &format!("option of {name}"), "db_read", "") {
            Ok(Some(found)) => *v = found["id"].clone(),
            Ok(None) if self.held.contains(given.as_str()) => {}
            Ok(None) => {
                self.issues.push(Issue::new(path, format!("{name} has no option {given}. It has {}", listed(options))))
            }
            Err(e) => self.issues.push(Issue::new(path, message_of(e)?)),
        }
        Ok(())
    }
}

/// Takes out the dates that are the day or the minute of the press ("@today", "@now"), as the store keeps them.
fn pressed_on(properties: &[Value], values: &mut Value) -> Map<String, Value> {
    let mut dated = Map::new();
    let Some(values) = values.as_object_mut() else { return dated };
    values.retain(|key, v| {
        let said = v.get("start").unwrap_or(v);
        let Ok(Some(p)) = find_ref(properties, key, "id", "property", "db_read", "") else { return true };
        if p["type"] != "date" || (said != "@today" && said != "@now") {
            return true;
        }
        dated.insert(p["id"].as_str().unwrap_or_default().to_owned(), json!({ "start": said }));
        false
    });
    dated
}

/// A figure written without a format takes the one of the property it reads.
fn fill_format(block: &mut Map<String, Value>, property: Option<&Value>) {
    let says = |key: &str| block.get(key).and_then(Value::as_str);
    if matches!(says("type"), Some("kpi_card" | "chart_block")) && !block.contains_key("format") {
        let format = if says("aggregation") == Some("count") { "number" } else { own_format(property) };
        block.insert("format".into(), json!(format));
    }
}

/// The figure format of a number property's own settings, for a block that names none.
pub(super) fn own_format(property: Option<&Value>) -> &'static str {
    let settings = property.map_or(&Value::Null, |p| &p["settings"]);
    match (settings["format"].as_str(), settings["currency"].as_str()) {
        (Some("currency"), Some("$")) => "currency_usd",
        (Some("currency"), _) => "currency_inr",
        (Some("percent"), _) => "percent",
        _ => "number",
    }
}

/// The names there are, for a refusal: the first 30.
fn listed(all: &[Value]) -> String {
    let names: Vec<&str> = all.iter().take(30).filter_map(|x| x["name"].as_str()).collect();
    match (names.is_empty(), all.len().saturating_sub(30)) {
        (true, _) => "none".into(),
        (false, 0) => names.join(", "),
        (false, more) => format!("{} and {more} more", names.join(", ")),
    }
}
