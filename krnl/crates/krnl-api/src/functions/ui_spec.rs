//! The Intelligent UI's spec, version 1, checked on the way in: a port of
//! hub/src/components/intelligent-ui/schema.ts (`validateUiPageSpec`, `validateWidgetManifest`, `isSafeUrl`,
//! `parseUrlPrefix`), with the same limits, paths and messages, so a spec the renderer accepts is one the
//! core stores and the other way round. Nothing in a spec runs: Tier 1 blocks are drawn by the Kernel
//! renderer and Tier 2 widgets run in the sandbox with only what their manifest declares.
//!
//! Past the shape, `bindings` lists every database and property a spec or a manifest names by id, with
//! its path, so the store can refuse a binding to another workspace's database (ui_pages.rs) and a reader
//! can be told which bindings a renamed or deleted property left behind.

use serde_json::{Map, Value};

use super::js::{js_len, js_trim};
use super::ui_blocks::{self, Field, Fit, Is, Shape, DRAWINGS};

/// schema.ts `LIMITS`.
pub(crate) mod limits {
    pub const MAX_DEPTH: usize = 8;
    pub const MAX_NODES: usize = 200;
    pub const MAX_CHILDREN: usize = 48;
    pub const MAX_TABS: usize = 12;
    pub const MAX_PROPERTY_IDS: usize = 32;
    pub const MAX_FILTER_DEPTH: usize = 4;
    pub const MAX_FILTER_CONDITIONS: usize = 32;
    pub const MAX_STRING: usize = 2_000;
    pub const MAX_ID: usize = 128;
    pub const MAX_WIDGETS: usize = 16;
    pub const MAX_WIDGET_READS: usize = 16;
    pub const MAX_WIDGET_ACTIONS: usize = 16;
    pub const MAX_BINDINGS: usize = 16;
    pub const MAX_HTML_BUNDLE_BYTES: usize = 512 * 1024;
    pub const MAX_ACTION_PAYLOAD_CHARS: usize = 20_000;
    pub const MAX_CELL_VALUES: usize = 64;
    pub const MAX_ROWS_LIMIT: f64 = 500.0;
}
use limits::*;

pub(crate) const AGGREGATIONS: &[&str] = &["count", "sum", "avg", "min", "max"];
pub(crate) const VALUE_FORMATS: &[&str] = &["currency_inr", "currency_usd", "number", "percent", "duration"];
pub(crate) const FILTER_OPS: &[&str] = &[
    "equals",
    "not_equals",
    "contains",
    "not_contains",
    "gt",
    "gte",
    "lt",
    "lte",
    "empty",
    "not_empty",
    "any_of",
    "none_of",
    "is_checked",
    "is_unchecked",
    "in_current_month",
    "in_previous_month",
    "within_past_days",
    "within_next_days",
    "before_today",
    "on_or_before_today",
    "on_or_after_today",
];
pub(crate) const VALUELESS_FILTER_OPS: &[&str] = &[
    "empty",
    "not_empty",
    "is_checked",
    "is_unchecked",
    "in_current_month",
    "in_previous_month",
    "before_today",
    "on_or_before_today",
    "on_or_after_today",
];
const ACTION_TYPES: &[&str] = &["db_row_create", "db_row_update", "open_url"];
const RESERVED_KEYS: &[&str] = &["__proto__", "constructor", "prototype"];
const MAX_ERRORS: usize = 100;

/// One problem, with the path to it (`root.children[2].databaseId`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Issue {
    pub path: String,
    pub message: String,
}

impl Issue {
    pub(crate) fn new(path: impl Into<String>, message: impl Into<String>) -> Issue {
        Issue { path: path.into(), message: message.into() }
    }

    pub(crate) fn json(&self) -> Value {
        serde_json::json!({ "path": self.path, "message": self.message })
    }
}

struct Ctx {
    errors: Vec<Issue>,
    failures: usize,
    nodes: usize,
    block_ids: Vec<String>,
    /// Embedded widget blocks whose bindings were well formed: (path, block).
    widget_refs: Vec<(String, Value)>,
    /// Conditions a question may hold past a block's own: the days it looks at and what the viewer chose.
    spare: usize,
}

impl Ctx {
    fn new() -> Ctx {
        Ctx { errors: vec![], failures: 0, nodes: 0, block_ids: vec![], widget_refs: vec![], spare: 0 }
    }

    fn fail(&mut self, path: &str, message: impl Into<String>) {
        self.failures += 1;
        if self.errors.len() < MAX_ERRORS {
            self.errors.push(Issue::new(path, message));
        }
    }

    fn done(self) -> Result<(), Vec<Issue>> {
        if self.failures == 0 {
            Ok(())
        } else {
            Err(self.errors)
        }
    }
}

fn cut(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// What a value is, for a message (schema.ts `kindOf`).
fn kind_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => cut(s, 40),
        Some(Value::Null) => "null".into(),
        Some(Value::Array(_)) => "array".into(),
        Some(Value::Object(_)) => "object".into(),
        Some(Value::Number(_)) => "number".into(),
        Some(Value::Bool(_)) => "boolean".into(),
        None => "undefined".into(),
    }
}

fn join(path: &str, key: &str) -> String {
    if path.is_empty() {
        key.to_owned()
    } else {
        format!("{path}.{key}")
    }
}

fn only_keys(ctx: &mut Ctx, path: &str, value: &Map<String, Value>, allowed: &[&str]) {
    let mut unknown = 0;
    for key in value.keys() {
        if allowed.contains(&key.as_str()) {
            continue;
        }
        // The first says what goes there; the rest of the same object need not say it again.
        let known = if unknown == 0 { format!(". Use {}", allowed.join(", ")) } else { String::new() };
        ctx.fail(&join(path, &cut(key, 64)), format!("Unknown field{known}"));
        unknown += 1;
        if unknown >= 8 {
            return;
        }
    }
}

pub(crate) fn is_valid_id(v: &str) -> bool {
    let mut chars = v.chars();
    let Some(first) = chars.next() else { return false };
    v.len() <= MAX_ID
        && (first.is_ascii_alphanumeric() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
        && !RESERVED_KEYS.contains(&v)
}

/// schema.ts `SLUG`: lower-case letters, digits and hyphens, starting with a letter or digit, at most 64.
pub(crate) fn is_valid_slug(v: &str) -> bool {
    let mut chars = v.chars();
    let Some(first) = chars.next() else { return false };
    v.len() <= 64
        && (first.is_ascii_lowercase() || first.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn is_semver(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    parts.len() == 3 && parts.iter().all(|p| (1..=4).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()))
}

fn str_(ctx: &mut Ctx, path: &str, value: Option<&Value>, required: bool, max: usize) {
    if value.is_none() && !required {
        return;
    }
    let Some(Value::String(s)) = value else { return ctx.fail(path, "Expected text") };
    if js_len(s) > max {
        return ctx.fail(path, format!("Longer than {max} characters"));
    }
    if required && js_trim(s).is_empty() {
        ctx.fail(path, "Expected text");
    }
}

fn id(ctx: &mut Ctx, path: &str, value: Option<&Value>, required: bool) {
    if value.is_none() && !required {
        return;
    }
    if !matches!(value, Some(Value::String(s)) if is_valid_id(s)) {
        ctx.fail(path, "Expected an id");
    }
}

fn one_of(ctx: &mut Ctx, path: &str, value: Option<&Value>, options: &[&str], required: bool) {
    if value.is_none() && !required {
        return;
    }
    if !matches!(value, Some(Value::String(s)) if options.contains(&s.as_str())) {
        ctx.fail(path, format!("Expected one of {}", options.join(", ")));
    }
}

fn bool_(ctx: &mut Ctx, path: &str, value: Option<&Value>) {
    if value.is_some_and(|v| !v.is_boolean()) {
        ctx.fail(path, "Expected true or false");
    }
}

fn int(ctx: &mut Ctx, path: &str, value: Option<&Value>, min: f64, max: f64, required: bool) {
    if value.is_none() && !required {
        return;
    }
    let ok = value.and_then(Value::as_f64).is_some_and(|n| n.fract() == 0.0 && n >= min && n <= max);
    if !ok {
        ctx.fail(path, format!("Expected a whole number from {min} to {max}"));
    }
}

fn id_list(ctx: &mut Ctx, path: &str, value: Option<&Value>, min: usize, max: usize) {
    let Some(Value::Array(items)) = value.filter(|v| v.as_array().is_some_and(|a| a.len() >= min && a.len() <= max))
    else {
        return ctx.fail(path, format!("Expected a list of {min} to {max} ids"));
    };
    for (i, v) in items.iter().enumerate() {
        id(ctx, &format!("{path}[{i}]"), Some(v), true);
    }
    let mut seen: Vec<&Value> = vec![];
    for v in items {
        if seen.contains(&v) {
            return ctx.fail(path, "Lists the same id twice");
        }
        seen.push(v);
    }
}

fn text_size(value: &Value) -> usize {
    match value {
        Value::String(s) => js_len(s),
        Value::Array(a) => a.iter().filter_map(Value::as_str).map(js_len).sum(),
        Value::Object(o) => ["start", "end", "timeZone"].iter().filter_map(|k| o.get(*k)?.as_str()).map(js_len).sum(),
        _ => 0,
    }
}

fn cell_value(ctx: &mut Ctx, path: &str, value: &Value) {
    match value {
        Value::Null | Value::Bool(_) => {}
        Value::Number(n) => {
            if !n.as_f64().is_some_and(f64::is_finite) {
                ctx.fail(path, "Expected a finite number");
            }
        }
        Value::String(_) => str_(ctx, path, Some(value), false, MAX_STRING),
        Value::Array(items) => {
            if items.len() > MAX_CELL_VALUES {
                return ctx.fail(path, "Too many values");
            }
            for (i, v) in items.iter().enumerate() {
                let p = format!("{path}[{i}]");
                if v.is_string() {
                    str_(ctx, &p, Some(v), false, MAX_STRING);
                } else {
                    ctx.fail(&p, "Expected text");
                }
            }
        }
        Value::Object(o) => {
            only_keys(ctx, path, o, &["start", "end", "timeZone"]);
            str_(ctx, &format!("{path}.start"), o.get("start"), true, 40);
            str_(ctx, &format!("{path}.end"), o.get("end"), false, 40);
            str_(ctx, &format!("{path}.timeZone"), o.get("timeZone"), false, 64);
        }
    }
}

fn values(ctx: &mut Ctx, path: &str, value: Option<&Value>, required: bool) {
    if value.is_none() && !required {
        return;
    }
    let Some(Value::Object(o)) = value else { return ctx.fail(path, "Expected property values keyed by property id") };
    if o.len() > MAX_PROPERTY_IDS {
        return ctx.fail(path, "Too many properties");
    }
    let mut chars = 0;
    for (key, v) in o {
        let p = format!("{path}.{}", cut(key, 64));
        id(ctx, &p, Some(&Value::String(key.clone())), true);
        let before = ctx.failures;
        cell_value(ctx, &p, v);
        if ctx.failures == before {
            chars += text_size(v);
        }
    }
    if chars > MAX_ACTION_PAYLOAD_CHARS {
        ctx.fail(path, format!("More than {MAX_ACTION_PAYLOAD_CHARS} characters of text in all"));
    }
}

fn filter(ctx: &mut Ctx, path: &str, value: Option<&Value>, depth: usize, count: &mut usize) {
    let Some(value) = value else { return };
    let Value::Object(f) = value else { return ctx.fail(path, "Expected a filter") };
    if depth > MAX_FILTER_DEPTH + usize::from(ctx.spare > 0) {
        return ctx.fail(path, format!("Filters nest deeper than {MAX_FILTER_DEPTH}"));
    }
    *count += 1;
    if *count > MAX_FILTER_CONDITIONS + ctx.spare {
        return ctx.fail(path, format!("More than {MAX_FILTER_CONDITIONS} conditions"));
    }
    let op = f.get("op").and_then(Value::as_str);
    if matches!(op, Some("and" | "or")) {
        only_keys(ctx, path, f, &["op", "filters"]);
        let Some(Value::Array(list)) = f.get("filters").filter(|l| l.as_array().is_some_and(|a| !a.is_empty())) else {
            return ctx.fail(&format!("{path}.filters"), "Expected a list of filters");
        };
        if *count + list.len() > MAX_FILTER_CONDITIONS + ctx.spare {
            return ctx.fail(&format!("{path}.filters"), format!("More than {MAX_FILTER_CONDITIONS} conditions"));
        }
        for (i, sub) in list.iter().enumerate() {
            filter(ctx, &format!("{path}.filters[{i}]"), Some(sub), depth + 1, count);
        }
        return;
    }
    only_keys(ctx, path, f, &["propertyId", "op", "value"]);
    id(ctx, &format!("{path}.propertyId"), f.get("propertyId"), true);
    one_of(ctx, &format!("{path}.op"), f.get("op"), FILTER_OPS, true);
    let valueless = op.is_some_and(|op| VALUELESS_FILTER_OPS.contains(&op));
    if !valueless && f.get("value").is_none() {
        ctx.fail(&format!("{path}.value"), "This condition needs a value");
    }
    if let Some(v) = f.get("value") {
        cell_value(ctx, &format!("{path}.value"), v);
    }
    if matches!(op, Some("within_past_days" | "within_next_days"))
        && !f.get("value").and_then(Value::as_f64).is_some_and(|n| (0.0..=3660.0).contains(&n))
    {
        ctx.fail(&format!("{path}.value"), "Expected a number of days");
    }
}

/// The first thing wrong with a question's filter. It may hold a little more than a block's own.
pub(crate) fn check_filter(value: &Value) -> Option<Issue> {
    let mut ctx = Ctx { spare: 16, ..Ctx::new() };
    filter(&mut ctx, "filter", Some(value), 0, &mut 0);
    ctx.done().err()?.into_iter().next()
}

fn sorts(ctx: &mut Ctx, path: &str, value: Option<&Value>) {
    let Some(value) = value else { return };
    let Some(list) = value.as_array().filter(|a| a.len() <= 4) else {
        return ctx.fail(path, "Expected up to 4 sorts, each {propertyId, direction}");
    };
    for (i, s) in list.iter().enumerate() {
        let p = format!("{path}[{i}]");
        let Value::Object(s) = s else {
            ctx.fail(&p, "Expected a sort");
            continue;
        };
        only_keys(ctx, &p, s, &["propertyId", "direction"]);
        id(ctx, &format!("{p}.propertyId"), s.get("propertyId"), true);
        one_of(ctx, &format!("{p}.direction"), s.get("direction"), &["asc", "desc"], true);
    }
}

fn action(ctx: &mut Ctx, path: &str, value: Option<&Value>) {
    let Some(Value::Object(a)) = value else { return ctx.fail(path, "Expected an action") };
    match a.get("type").and_then(Value::as_str) {
        Some("db_row_create") => {
            only_keys(ctx, path, a, &["type", "databaseId", "values"]);
            id(ctx, &format!("{path}.databaseId"), a.get("databaseId"), true);
            values(ctx, &format!("{path}.values"), a.get("values"), false);
        }
        Some("db_row_update") => {
            only_keys(ctx, path, a, &["type", "databaseId", "rowId", "values"]);
            id(ctx, &format!("{path}.databaseId"), a.get("databaseId"), true);
            id(ctx, &format!("{path}.rowId"), a.get("rowId"), true);
            values(ctx, &format!("{path}.values"), a.get("values"), true);
        }
        Some("open_url") => {
            only_keys(ctx, path, a, &["type", "url"]);
            if !a.get("url").and_then(Value::as_str).is_some_and(is_safe_url) {
                ctx.fail(&format!("{path}.url"), "Only https, http, mailto and in-app links are allowed");
            }
        }
        _ => ctx.fail(&format!("{path}.type"), format!("Unknown action. Expected one of {}", ACTION_TYPES.join(", "))),
    }
}

fn binding(ctx: &mut Ctx, path: &str, value: &Value) {
    let Value::Object(b) = value else { return ctx.fail(path, "Expected a binding") };
    match b.get("kind").and_then(Value::as_str) {
        Some("rows") => {
            only_keys(ctx, path, b, &["kind", "databaseId", "propertyIds", "filter", "sort", "limit"]);
            id(ctx, &format!("{path}.databaseId"), b.get("databaseId"), true);
            id_list(ctx, &format!("{path}.propertyIds"), b.get("propertyIds"), 1, MAX_PROPERTY_IDS);
            filter(ctx, &format!("{path}.filter"), b.get("filter"), 0, &mut 0);
            sorts(ctx, &format!("{path}.sort"), b.get("sort"));
            int(ctx, &format!("{path}.limit"), b.get("limit"), 1.0, MAX_ROWS_LIMIT, false);
        }
        Some("aggregate") => {
            only_keys(ctx, path, b, &["kind", "databaseId", "propertyId", "aggregation", "format", "filter"]);
            id(ctx, &format!("{path}.databaseId"), b.get("databaseId"), true);
            one_of(ctx, &format!("{path}.aggregation"), b.get("aggregation"), AGGREGATIONS, true);
            let count = b.get("aggregation").and_then(Value::as_str) == Some("count");
            id(ctx, &format!("{path}.propertyId"), b.get("propertyId"), !count);
            one_of(ctx, &format!("{path}.format"), b.get("format"), VALUE_FORMATS, false);
            filter(ctx, &format!("{path}.filter"), b.get("filter"), 0, &mut 0);
        }
        Some("value") => {
            only_keys(ctx, path, b, &["kind", "value", "valueType", "unconfirmed"]);
            if let Some(ty) = b.get("valueType") {
                if ty != "number" || !matches!(b.get("value"), Some(Value::Number(_) | Value::Null)) {
                    ctx.fail(path, "Expected a numeric binding");
                }
            }
            if let Some(flag) = b.get("unconfirmed") {
                if flag != true
                    || b.get("valueType").and_then(Value::as_str) != Some("number")
                    || !b.get("value").is_some_and(Value::is_number)
                {
                    ctx.fail(path, "Expected a number to confirm");
                }
            }
            let v = b.get("value");
            if !matches!(v, Some(Value::Null | Value::String(_) | Value::Number(_) | Value::Bool(_))) {
                ctx.fail(&format!("{path}.value"), "Expected text, a number, true or false");
            }
            if let Some(Value::String(_)) = v {
                str_(ctx, &format!("{path}.value"), v, false, MAX_STRING);
            }
            if let Some(Value::Number(n)) = v {
                if !n.as_f64().is_some_and(f64::is_finite) {
                    ctx.fail(&format!("{path}.value"), "Expected a finite number");
                }
            }
        }
        _ => ctx.fail(&format!("{path}.kind"), "Expected rows, aggregate or value"),
    }
}

fn children(ctx: &mut Ctx, path: &str, value: Option<&Value>, depth: usize) {
    let Some(Value::Array(list)) = value else { return ctx.fail(path, "Expected a list of blocks") };
    if list.len() > MAX_CHILDREN {
        return ctx.fail(path, format!("More than {MAX_CHILDREN} blocks"));
    }
    for (i, child) in list.iter().enumerate() {
        block(ctx, &format!("{path}[{i}]"), Some(child), depth + 1);
    }
}

const BASE_KEYS: &[&str] = &["id", "type", "span"];

fn block(ctx: &mut Ctx, path: &str, value: Option<&Value>, depth: usize) {
    if depth > MAX_DEPTH {
        return ctx.fail(path, format!("Blocks nest deeper than {MAX_DEPTH}"));
    }
    ctx.nodes += 1;
    if ctx.nodes > MAX_NODES {
        if ctx.nodes == MAX_NODES + 1 {
            ctx.fail(path, format!("More than {MAX_NODES} blocks"));
        }
        return;
    }
    let Some(Value::Object(b)) = value else { return ctx.fail(path, "Expected a block") };
    let ty = b.get("type").and_then(Value::as_str).unwrap_or_default();
    let Some(shape) = ui_blocks::block(ty) else {
        return ctx.fail(&format!("{path}.type"), format!("Unknown block type: {}", kind_of(b.get("type"))));
    };
    id(ctx, &format!("{path}.id"), b.get("id"), true);
    if let Some(Value::String(bid)) = b.get("id") {
        if ctx.block_ids.contains(bid) {
            ctx.fail(&format!("{path}.id"), format!("Another block already uses the id {bid}"));
        }
        ctx.block_ids.push(bid.clone());
    }
    if b.contains_key("span") {
        choice(ctx, &format!("{path}.span"), b.get("span"), &[1, 2, 3, 4].map(Value::from));
    }
    let names: Vec<&str> = BASE_KEYS.iter().copied().chain(shape.fields.iter().map(|f| f.name.as_str())).collect();
    only_keys(ctx, path, b, &names);
    fields(ctx, path, b, shape, depth);
    if ty == "embedded_widget" && !b.contains_key("widgetSlug") && !b.contains_key("widgetId") {
        ctx.fail(path, "Name the widget with widgetSlug or widgetId");
    }
}

/// One of the choices the table lists, words or numbers.
fn choice(ctx: &mut Ctx, path: &str, value: Option<&Value>, options: &[Value]) {
    let same = |o: &Value| match o {
        Value::Number(n) => value.and_then(Value::as_f64) == n.as_f64(),
        o => value == Some(o),
    };
    if !options.iter().any(same) {
        let list: Vec<String> =
            options.iter().map(|o| o.as_str().map_or_else(|| o.to_string(), str::to_owned)).collect();
        ctx.fail(path, format!("Expected one of {}", list.join(", ")));
    }
}

fn is_colour(v: &str) -> bool {
    v.len() == 7 && v.starts_with('#') && v[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_time(v: &str) -> bool {
    let b = v.as_bytes();
    let two = |at: usize, most: u8| {
        b[at].is_ascii_digit() && b[at + 1].is_ascii_digit() && (b[at] - b'0') * 10 + b[at + 1] - b'0' <= most
    };
    b.len() == 5 && b[2] == b':' && two(0, 23) && two(3, 59)
}

/// Each field of a block or a part of one, as the shared table says it is (schema.ts `fields`).
fn fields(ctx: &mut Ctx, path: &str, value: &Map<String, Value>, shape: &'static Shape, depth: usize) {
    for field in &shape.fields {
        let p = format!("{path}.{}", field.name);
        let v = value.get(&field.name);
        let required = field.needed(value);
        if v.is_none() && !required {
            continue;
        }
        let text = v.and_then(Value::as_str);
        let min = field.min.unwrap_or(0.0);
        match field.is {
            Is::Text => str_(ctx, &p, v, required, field.max.map_or(MAX_STRING, |n| n as usize)),
            Is::Id | Is::Database | Is::Property => id(ctx, &p, v, true),
            Is::Slug => {
                if !text.is_some_and(is_valid_slug) {
                    ctx.fail(&p, "Expected a slug of lower-case letters, digits and hyphens");
                }
            }
            Is::Properties => {
                id_list(ctx, &p, v, min as usize, field.max.map_or(MAX_PROPERTY_IDS, |n| n as usize));
            }
            Is::One => choice(ctx, &p, v, field.choices()),
            Is::Yes => bool_(ctx, &p, v),
            Is::True => {
                if v != Some(&Value::Bool(true)) {
                    ctx.fail(&p, "Expected true, or leave it out");
                }
            }
            Is::Whole => int(ctx, &p, v, min, field.max.unwrap_or(f64::MAX), true),
            Is::Number => {
                let fits = |n: f64| {
                    n.is_finite() && field.above.is_none_or(|a| n > a) && field.max.is_none_or(|most| n <= most)
                };
                if !v.and_then(Value::as_f64).is_some_and(fits) {
                    let above = field.above.map(|a| format!(" above {a}")).unwrap_or_default();
                    let most = field.max.map(|m| format!(" and up to {m}")).unwrap_or_default();
                    ctx.fail(&p, format!("Expected a number{above}{most}"));
                }
            }
            Is::Colour => {
                if !text.is_some_and(is_colour) {
                    ctx.fail(&p, "Expected a colour such as #d7263d");
                }
            }
            Is::Drawing => drawing(ctx, &p, v),
            Is::Time => {
                if !text.is_some_and(is_time) {
                    ctx.fail(&p, "Expected a time such as 07:30");
                }
            }
            Is::Filter if v.is_none() => ctx.fail(&p, "Expected a filter"),
            Is::Filter => filter(ctx, &p, v, 0, &mut 0),
            Is::Sort => sorts(ctx, &p, v),
            Is::Action => action(ctx, &p, v),
            Is::Values => {
                values(ctx, &p, v, true);
                if v.and_then(Value::as_object).is_some_and(Map::is_empty) {
                    ctx.fail(&p, "Expected a value to set");
                }
            }
            Is::Bindings => bindings(ctx, path, value),
            Is::Blocks => children(ctx, &p, v, depth),
            Is::Tabs => tabs(ctx, &p, v, depth),
            Is::Part => part(ctx, &p, v, field, depth),
            Is::Parts => {
                let most = field.max.unwrap_or_default();
                match v.and_then(Value::as_array).filter(|l| l.len() >= min as usize && l.len() <= most as usize) {
                    None => ctx.fail(&p, format!("Expected a list of {min} to {most}")),
                    Some(list) => {
                        for (i, item) in list.iter().enumerate() {
                            part(ctx, &format!("{p}[{i}]"), Some(item), field, depth);
                        }
                    }
                }
            }
        }
    }
}

fn part(ctx: &mut Ctx, path: &str, value: Option<&Value>, field: &'static Field, depth: usize) {
    let shape = field.shape();
    let Some(Value::Object(o)) = value else { return ctx.fail(path, format!("Expected {}", shape.word)) };
    let names: Vec<&str> = shape.fields.iter().map(|f| f.name.as_str()).collect();
    only_keys(ctx, path, o, &names);
    fields(ctx, path, o, shape, depth);
}

/// A drawing by its name, one character, or its outlines.
fn drawing(ctx: &mut Ctx, path: &str, value: Option<&Value>) {
    match value {
        Some(Value::String(s)) => {
            if s.chars().count() != 1 && !DRAWINGS.contains(s) {
                ctx.fail(path, format!("Expected one character, or one of {}", DRAWINGS.join(", ")));
            }
        }
        Some(Value::Object(o)) => {
            only_keys(ctx, path, o, &["lines"]);
            let outline = |l: &Value| {
                l.as_array().is_some_and(|l| {
                    (6..=400).contains(&l.len())
                        && l.len() % 2 == 0
                        && l.iter().all(|n| n.as_f64().is_some_and(|n| n.abs() <= 128.0))
                })
            };
            let lines = o.get("lines").and_then(Value::as_array);
            if !lines.is_some_and(|l| (1..=24).contains(&l.len()) && l.iter().all(outline)) {
                ctx.fail(
                    &format!("{path}.lines"),
                    "Expected 1 to 24 outlines, each [x, y, x, y, ...] with 3 to 200 points from -128 to 128",
                );
            }
        }
        _ => ctx.fail(path, "Expected a drawing"),
    }
}

fn tabs(ctx: &mut Ctx, path: &str, value: Option<&Value>, depth: usize) {
    let Some(tabs) = value.and_then(Value::as_array).filter(|t| (1..=MAX_TABS).contains(&t.len())) else {
        return ctx.fail(path, format!("Expected 1 to {MAX_TABS} tabs"));
    };
    let mut tab_ids: Vec<Option<&Value>> = vec![];
    for (i, tab) in tabs.iter().enumerate() {
        let tp = format!("{path}[{i}]");
        let Value::Object(t) = tab else {
            ctx.fail(&tp, "Expected a tab");
            continue;
        };
        only_keys(ctx, &tp, t, &["id", "label", "children"]);
        id(ctx, &format!("{tp}.id"), t.get("id"), true);
        if tab_ids.contains(&t.get("id")) {
            ctx.fail(&format!("{tp}.id"), "Another tab already uses this id");
        }
        tab_ids.push(t.get("id"));
        str_(ctx, &format!("{tp}.label"), t.get("label"), true, 80);
        children(ctx, &format!("{tp}.children"), t.get("children"), depth);
    }
}

fn bindings(ctx: &mut Ctx, path: &str, block: &Map<String, Value>) {
    let at = format!("{path}.bindings");
    match block.get("bindings") {
        Some(Value::Object(all)) if all.len() > MAX_BINDINGS => {
            ctx.fail(&at, format!("More than {MAX_BINDINGS} bindings"));
        }
        Some(Value::Object(all)) => {
            let before = ctx.failures;
            for (key, v) in all {
                let bp = format!("{at}.{}", cut(key, 64));
                id(ctx, &bp, Some(&Value::String(key.clone())), true);
                binding(ctx, &bp, v);
            }
            if ctx.failures == before {
                ctx.widget_refs.push((path.to_owned(), Value::Object(block.clone())));
            }
        }
        _ => ctx.fail(&at, "Expected bindings keyed by read"),
    }
}

/// What stands in braces in a cover's words: "{late}" is that figure, and "{late|bill|bills}" the word that goes
/// with it, for 1 and for any other.
fn in_braces(words: &str) -> impl Iterator<Item = (&str, usize)> {
    let insides = words.split('{').skip(1).filter_map(|rest| rest.split_once('}'));
    insides.map(|(inside, _)| (inside.split('|').next().unwrap_or_default(), inside.matches('|').count()))
}

/// schema.ts `cover`: its words may only name figures it has.
fn cover(ctx: &mut Ctx, value: Option<&Value>) {
    let Some(value) = value else { return };
    let before = ctx.failures;
    let Value::Object(o) = value else { return ctx.fail("cover", "Expected a cover") };
    let shape = ui_blocks::part("cover");
    let names: Vec<&str> = shape.fields.iter().map(|f| f.name.as_str()).collect();
    only_keys(ctx, "cover", o, &names);
    fields(ctx, "cover", o, shape, 0);
    if ctx.failures != before {
        return;
    }
    let list = |key: &str| o.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let names: Vec<&str> = list("figures").iter().filter_map(|f| f["name"].as_str()).collect();
    for (i, name) in names.iter().enumerate() {
        if names[..i].contains(name) {
            ctx.fail(&format!("cover.figures[{i}].name"), format!("Another figure is already called {name}"));
        }
    }
    let unknown = |name: &str| format!("No figure is called {}", cut(name, 40));
    for (i, s) in list("says").iter().enumerate() {
        for key in ["say", "line"] {
            let at = format!("cover.says[{i}].{key}");
            for (name, forms) in in_braces(s[key].as_str().unwrap_or_default()) {
                if !names.contains(&name) {
                    ctx.fail(&at, unknown(name));
                } else if forms != 0 && forms != 2 {
                    ctx.fail(
                        &at,
                        format!("Expected the word for 1 and the word for more, as in {{{name}|thing|things}}"),
                    );
                }
            }
        }
        let Some(figure) = s["figure"].as_str() else { continue };
        if !names.contains(&figure) {
            ctx.fail(&format!("cover.says[{i}].figure"), unknown(figure));
        }
        if s.get("op").is_none() || s.get("value").is_none() {
            ctx.fail(&format!("cover.says[{i}]"), "A figure to go by needs op and value");
        }
    }
}

fn manifest(ctx: &mut Ctx, path: &str, value: Option<&Value>) {
    let Some(Value::Object(m)) = value else { return ctx.fail(path, "Expected a widget manifest") };
    only_keys(ctx, path, m, &["manifestVersion", "slug", "name", "version", "description", "reads", "allowedActions"]);
    if m.get("manifestVersion").and_then(Value::as_f64) != Some(1.0) {
        ctx.fail(&format!("{path}.manifestVersion"), "Only manifest version 1 is supported");
    }
    if !m.get("slug").and_then(Value::as_str).is_some_and(is_valid_slug) {
        ctx.fail(&format!("{path}.slug"), "Expected a slug of lower-case letters, digits and hyphens");
    }
    str_(ctx, &format!("{path}.name"), m.get("name"), true, 120);
    if !m.get("version").and_then(Value::as_str).is_some_and(is_semver) {
        ctx.fail(&format!("{path}.version"), "Expected a version such as 1.0.0");
    }
    str_(ctx, &format!("{path}.description"), m.get("description"), false, 400);
    match m.get("reads") {
        Some(Value::Array(reads)) if reads.len() <= MAX_WIDGET_READS => {
            let mut keys: Vec<Option<&Value>> = vec![];
            for (i, r) in reads.iter().enumerate() {
                let rp = format!("{path}.reads[{i}]");
                let Value::Object(r) = r else {
                    ctx.fail(&rp, "Expected a read");
                    continue;
                };
                only_keys(ctx, &rp, r, &["key", "kind", "description"]);
                id(ctx, &format!("{rp}.key"), r.get("key"), true);
                if keys.contains(&r.get("key")) {
                    ctx.fail(&format!("{rp}.key"), "Another read already uses this key");
                }
                keys.push(r.get("key"));
                one_of(ctx, &format!("{rp}.kind"), r.get("kind"), &["rows", "aggregate", "value"], true);
                str_(ctx, &format!("{rp}.description"), r.get("description"), false, 200);
            }
        }
        _ => ctx.fail(&format!("{path}.reads"), format!("Expected up to {MAX_WIDGET_READS} reads")),
    }
    let Some(Value::Array(grants)) =
        m.get("allowedActions").filter(|g| g.as_array().is_some_and(|a| a.len() <= MAX_WIDGET_ACTIONS))
    else {
        return ctx.fail(&format!("{path}.allowedActions"), format!("Expected up to {MAX_WIDGET_ACTIONS} actions"));
    };
    for (i, g) in grants.iter().enumerate() {
        let gp = format!("{path}.allowedActions[{i}]");
        let Value::Object(g) = g else {
            ctx.fail(&gp, "Expected an action grant");
            continue;
        };
        match g.get("type").and_then(Value::as_str) {
            Some(t @ ("db_row_create" | "db_row_update")) => {
                only_keys(ctx, &gp, g, &["type", "databaseId", "propertyIds"]);
                id(ctx, &format!("{gp}.databaseId"), g.get("databaseId"), true);
                let min = if t == "db_row_create" { 0 } else { 1 };
                id_list(ctx, &format!("{gp}.propertyIds"), g.get("propertyIds"), min, MAX_PROPERTY_IDS);
            }
            Some("open_url") => {
                only_keys(ctx, &gp, g, &["type", "urlPrefixes"]);
                match g.get("urlPrefixes") {
                    Some(Value::Array(prefixes)) if !prefixes.is_empty() && prefixes.len() <= 16 => {
                        for (j, u) in prefixes.iter().enumerate() {
                            if !u.as_str().is_some_and(is_url_prefix) {
                                ctx.fail(
                                    &format!("{gp}.urlPrefixes[{j}]"),
                                    "Expected an https or in-app prefix that ends its host with /",
                                );
                            }
                        }
                    }
                    _ => ctx.fail(&format!("{gp}.urlPrefixes"), "Expected 1 to 16 URL prefixes"),
                }
            }
            _ => {
                ctx.fail(&format!("{gp}.type"), format!("Unknown action. Expected one of {}", ACTION_TYPES.join(", ")))
            }
        }
    }
}

fn widget_definition(ctx: &mut Ctx, path: &str, value: &Value) {
    let Value::Object(w) = value else { return ctx.fail(path, "Expected a widget") };
    only_keys(ctx, path, w, &["id", "manifest", "htmlBundle"]);
    id(ctx, &format!("{path}.id"), w.get("id"), true);
    manifest(ctx, &format!("{path}.manifest"), w.get("manifest"));
    html_bundle(ctx, &format!("{path}.htmlBundle"), w.get("htmlBundle"));
}

fn html_bundle(ctx: &mut Ctx, path: &str, value: Option<&Value>) {
    let too_large = format!("Larger than {} KB", MAX_HTML_BUNDLE_BYTES / 1024);
    let Some(Value::String(html)) = value else { return ctx.fail(path, "Expected the widget markup") };
    // UTF-8 bytes, as TextEncoder counts them: never less than the UTF-16 length the TS checks first.
    if html.len() > MAX_HTML_BUNDLE_BYTES {
        return ctx.fail(path, too_large);
    }
    if js_trim(html).is_empty() {
        ctx.fail(path, "Expected the widget markup");
    }
}

/// schema.ts `findWidgetDefinition`: by id when there is one (and then the slug, if given, must be that
/// same definition's), else by slug. Never falls back from a mismatched id to a slug.
pub(crate) fn find_widget<'d>(
    definitions: &'d [Value],
    widget_id: Option<&str>,
    slug: Option<&str>,
) -> Option<&'d Value> {
    let slug_of = |d: &Value| d.pointer("/manifest/slug").and_then(Value::as_str).map(str::to_owned);
    if let Some(wid) = widget_id {
        let by_id = definitions.iter().find(|d| d.get("id").and_then(Value::as_str) == Some(wid))?;
        return (slug.is_none() || slug_of(by_id).as_deref() == slug).then_some(by_id);
    }
    let slug = slug?;
    definitions.iter().find(|d| slug_of(d).as_deref() == Some(slug))
}

/// schema.ts `validateUiPageSpec`. `registry` are the widgets the workspace has stored (as
/// `{id, manifest, htmlBundle}`), looked up after the spec's own, as the renderer does: a block bound to
/// one is checked against its declared reads here, where the TS leaves it to mount time.
pub(crate) fn validate_page_spec(input: &Value, registry: &[Value]) -> Result<(), Vec<Issue>> {
    let mut ctx = Ctx::new();
    let Value::Object(spec) = input else { return Err(vec![Issue::new("", "Expected a page spec")]) };
    only_keys(
        &mut ctx,
        "",
        spec,
        &[
            "specVersion",
            "id",
            "title",
            "description",
            "templateKey",
            "locale",
            "embeddable",
            "cover",
            "root",
            "widgets",
        ],
    );
    if spec.get("specVersion").and_then(Value::as_f64) != Some(1.0) {
        ctx.fail("specVersion", "Only spec version 1 is supported");
    }
    id(&mut ctx, "id", spec.get("id"), true);
    str_(&mut ctx, "title", spec.get("title"), true, 200);
    str_(&mut ctx, "description", spec.get("description"), false, MAX_STRING);
    id(&mut ctx, "templateKey", spec.get("templateKey"), false);
    one_of(&mut ctx, "locale", spec.get("locale"), &["en-IN", "en-US"], false);
    block(&mut ctx, "root", spec.get("root"), 1);
    cover(&mut ctx, spec.get("cover"));
    if let Some(e) = spec.get("embeddable") {
        match e {
            Value::Object(e) => {
                only_keys(&mut ctx, "embeddable", e, &["allowed", "blockIds"]);
                if !e.get("allowed").is_some_and(Value::is_boolean) {
                    ctx.fail("embeddable.allowed", "Expected true or false");
                }
                if let Some(ids) = e.get("blockIds") {
                    id_list(&mut ctx, "embeddable.blockIds", Some(ids), 1, MAX_NODES);
                    for (i, b) in ids.as_array().into_iter().flatten().enumerate() {
                        if let Some(b) = b.as_str() {
                            if !ctx.block_ids.iter().any(|x| x == b) {
                                ctx.fail(&format!("embeddable.blockIds[{i}]"), format!("No block has the id {b}"));
                            }
                        }
                    }
                }
            }
            _ => ctx.fail("embeddable", "Expected embedding settings"),
        }
    }
    let mut widgets: Vec<Value> = vec![];
    let mut widgets_valid = true;
    if let Some(list) = spec.get("widgets") {
        match list {
            Value::Array(list) if list.len() <= MAX_WIDGETS => {
                let (mut ids, mut slugs): (Vec<String>, Vec<String>) = (vec![], vec![]);
                for (i, w) in list.iter().enumerate() {
                    let before = ctx.failures;
                    widget_definition(&mut ctx, &format!("widgets[{i}]"), w);
                    if ctx.failures != before {
                        widgets_valid = false;
                        continue;
                    }
                    let wid = w["id"].as_str().unwrap_or_default().to_owned();
                    let slug = w["manifest"]["slug"].as_str().unwrap_or_default().to_owned();
                    if ids.contains(&wid) {
                        ctx.fail(&format!("widgets[{i}].id"), format!("Another widget already uses the id {wid}"));
                    }
                    if slugs.contains(&slug) {
                        ctx.fail(
                            &format!("widgets[{i}].manifest.slug"),
                            format!("Another widget already uses the slug {slug}"),
                        );
                    }
                    ids.push(wid);
                    slugs.push(slug);
                    widgets.push(w.clone());
                }
            }
            _ => {
                widgets_valid = false;
                ctx.fail("widgets", format!("Expected up to {MAX_WIDGETS} widgets"));
            }
        }
    }
    if widgets_valid {
        let all: Vec<Value> = widgets.iter().chain(registry).cloned().collect();
        for (path, w) in std::mem::take(&mut ctx.widget_refs) {
            let (wid, slug) = (w.get("widgetId").and_then(Value::as_str), w.get("widgetSlug").and_then(Value::as_str));
            let Some(def) = find_widget(&all, wid, slug) else {
                if let (Some(wid), Some(slug)) = (wid, slug) {
                    if all.iter().any(|d| d.get("id").and_then(Value::as_str) == Some(wid)) {
                        ctx.fail(&format!("{path}.widgetSlug"), format!("The widget {wid} is not {slug}"));
                        continue;
                    }
                }
                // A widget the workspace does not have yet: the renderer shows a card for it.
                continue;
            };
            let m = &def["manifest"];
            let reads = m["reads"].as_array().cloned().unwrap_or_default();
            for (key, b) in w["bindings"].as_object().into_iter().flatten() {
                match reads.iter().find(|r| r["key"].as_str() == Some(key)) {
                    None => ctx.fail(
                        &format!("{path}.bindings.{key}"),
                        format!("The widget {} declares no read named {key}", m["slug"].as_str().unwrap_or_default()),
                    ),
                    Some(r) if r["kind"] != b["kind"] => ctx.fail(
                        &format!("{path}.bindings.{key}.kind"),
                        format!("The widget expects {} here", r["kind"].as_str().unwrap_or_default()),
                    ),
                    Some(_) => {}
                }
            }
        }
    }
    ctx.done()
}

/// schema.ts `validateWidgetManifest`.
pub(crate) fn validate_manifest(input: &Value) -> Result<(), Vec<Issue>> {
    let mut ctx = Ctx::new();
    manifest(&mut ctx, "", Some(input));
    ctx.done().map_err(|errors| {
        errors.into_iter().map(|e| Issue { path: e.path.trim_start_matches('.').to_owned(), ..e }).collect()
    })
}

/// A widget's markup on its own, for `uiWidgets:save`.
pub(crate) fn validate_html_bundle(input: Option<&Value>) -> Result<(), Vec<Issue>> {
    let mut ctx = Ctx::new();
    html_bundle(&mut ctx, "htmlBundle", input);
    ctx.done()
}

// ---------------------------------------------------------------------------------------------------------
// URL safety (schema.ts isSafeUrl, parseUrlPrefix)

const IN_APP_BASE: &str = "https://in-app.krnl.invalid";

/// An in-app path (`/w/…`) or an http, https or mailto URL. Refuses `javascript:`, `data:`, control
/// characters, a backslash, surrounding whitespace and a protocol-relative `//host`.
pub(crate) fn is_safe_url(raw: &str) -> bool {
    if raw.is_empty() || js_len(raw) > MAX_STRING || raw != js_trim(raw) {
        return false;
    }
    if raw.chars().any(|c| (c as u32) < 0x20 || c == '\u{7f}' || c == '\\') {
        return false;
    }
    if let Some(rest) = raw.strip_prefix('/') {
        return !rest.starts_with('/');
    }
    url::Url::parse(raw).is_ok_and(|u| matches!(u.scheme(), "https" | "http" | "mailto"))
}

fn grantable(raw: &str) -> Option<(bool, url::Url)> {
    if !is_safe_url(raw) {
        return None;
    }
    let in_app = raw.starts_with('/');
    let parsed = if in_app { url::Url::parse(IN_APP_BASE).ok()?.join(raw).ok()? } else { url::Url::parse(raw).ok()? };
    if in_app {
        if parsed.origin().ascii_serialization() != IN_APP_BASE || parsed.path().starts_with("//") {
            return None;
        }
    } else if !matches!(parsed.scheme(), "https" | "http") {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    let path = parsed.path().to_ascii_lowercase();
    if path.contains("%2f") || path.contains("%5c") {
        return None;
    }
    Some((in_app, parsed))
}

/// schema.ts `parseUrlPrefix`: an http(s) prefix that names its host and ends it with `/`, or an in-app path,
/// with no query or fragment.
pub(crate) fn is_url_prefix(raw: &str) -> bool {
    let Some((in_app, _)) = grantable(raw) else { return false };
    if raw.contains('?') || raw.contains('#') {
        return false;
    }
    if in_app {
        return true;
    }
    // `^https?:\/\/[^/?#]+\//i`: the host, then a slash.
    let lower = raw.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("https://").or_else(|| lower.strip_prefix("http://")) else { return false };
    rest.find(['/', '?', '#']).is_some_and(|at| at > 0 && rest.as_bytes()[at] == b'/')
}

// ---------------------------------------------------------------------------------------------------------
// Bindings

/// What a binding needs of the property it names, as resolve.ts `Need` says: any property, a number, a date,
/// one rows can be grouped by, one that reads as text, or what a filter condition means on it.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Need {
    Any,
    Number,
    Date,
    Groupable,
    Splits,
    Text,
    Filter { op: String, value: Option<Value> },
}

const NUMERIC: &[&str] = &["number"];
pub(crate) const DATES: &[&str] = &["date", "created_time", "edited_time"];
const UNGROUPABLE: &[&str] = &["files", "relation", "rollup"];

/// shared/databases.ts `resultType`: what a formula or rollup reads as.
pub(crate) fn result_type(p: &Value) -> &str {
    match p.get("type").and_then(Value::as_str).unwrap_or_default() {
        "formula" => p.pointer("/settings/formula/resultType").and_then(Value::as_str).unwrap_or("text"),
        "rollup" => match p.pointer("/settings/rollup/operation").and_then(Value::as_str) {
            Some("earliest" | "latest") => "date",
            _ => "number",
        },
        t => t,
    }
}

/// resolve.ts `toDay`: whether a value names a day.
fn is_day(v: Option<&Value>) -> bool {
    let day = |s: &str| {
        let b = s.as_bytes();
        b.len() >= 10
            && b[..4].iter().all(u8::is_ascii_digit)
            && b[4] == b'-'
            && b[5..7].iter().all(u8::is_ascii_digit)
            && b[7] == b'-'
            && b[8..10].iter().all(u8::is_ascii_digit)
    };
    match v {
        Some(Value::String(s)) => day(s),
        Some(Value::Number(n)) => n.as_f64().is_some_and(f64::is_finite),
        Some(Value::Object(o)) => o.get("start").and_then(Value::as_str).is_some_and(day),
        _ => false,
    }
}

impl Need {
    /// resolve.ts `fits` and `filterFits`.
    pub(crate) fn fits(&self, property: &Value) -> bool {
        let kind = result_type(property);
        let (number, date) = (NUMERIC.contains(&kind), DATES.contains(&kind));
        let text_like = !number && !date && kind != "checkbox";
        match self {
            Need::Any => true,
            Need::Number => number,
            Need::Date => date,
            Need::Splits if kind == "relation" => true,
            Need::Groupable | Need::Splits => {
                !UNGROUPABLE.contains(&property.get("type").and_then(Value::as_str).unwrap_or_default())
                    && kind != "files"
            }
            Need::Text => kind != "files",
            Need::Filter { op, value } => match op.as_str() {
                "empty" | "not_empty" => true,
                "is_checked" | "is_unchecked" => kind == "checkbox",
                "in_current_month" | "in_previous_month" | "within_past_days" | "within_next_days" | "before_today"
                | "on_or_before_today" | "on_or_after_today" => date,
                "gt" | "gte" | "lt" | "lte" => {
                    (number && value.as_ref().is_some_and(Value::is_number)) || (date && is_day(value.as_ref()))
                }
                "contains" | "not_contains" => text_like && value.as_ref().is_some_and(Value::is_string),
                "any_of" | "none_of" => text_like && value.as_ref().is_some_and(|v| v.is_string() || v.is_array()),
                "equals" | "not_equals" => {
                    if kind == "checkbox" {
                        value.as_ref().is_some_and(Value::is_boolean)
                    } else if number {
                        value.as_ref().is_some_and(Value::is_number)
                    } else if date {
                        is_day(value.as_ref())
                    } else {
                        value.as_ref().is_some_and(Value::is_string)
                    }
                }
                _ => true,
            },
        }
    }

    /// What it asks for, in words, for a report.
    pub(crate) fn describe(&self) -> &'static str {
        match self {
            Need::Any => "any property",
            Need::Number => "a number property",
            Need::Date => "a date property",
            Need::Groupable | Need::Splits => "a property rows can be grouped by",
            Need::Text => "a property that reads as text",
            Need::Filter { .. } => "a property this filter condition fits",
        }
    }
}

/// One property a binding names, with its path and what it needs of the property.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct BoundProperty {
    pub path: String,
    pub id: String,
    pub need: Need,
}

/// One database a spec or manifest names, with every property of it named alongside, each with its path. A
/// write target (an action a button runs, or a grant a widget the spec defines may ask for) needs edit
/// access to the database; a read needs only view. `row_id` is the row a `db_row_update` changes.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Binding {
    pub path: String,
    pub database_id: String,
    pub properties: Vec<BoundProperty>,
    pub write: bool,
    pub row_id: Option<String>,
}

fn push(out: &mut Vec<BoundProperty>, path: String, id: &str, need: Need) {
    out.push(BoundProperty { path, id: id.to_owned(), need });
}

fn filter_props(path: &str, f: Option<&Value>, out: &mut Vec<BoundProperty>) {
    let Some(f) = f else { return };
    if let Some(list) = f.get("filters").and_then(Value::as_array) {
        for (i, sub) in list.iter().enumerate() {
            filter_props(&format!("{path}.filters[{i}]"), Some(sub), out);
        }
    } else if let Some(p) = f.get("propertyId").and_then(Value::as_str) {
        let op = f.get("op").and_then(Value::as_str).unwrap_or_default().to_owned();
        push(out, format!("{path}.propertyId"), p, Need::Filter { op, value: f.get("value").cloned() });
    }
}

fn sort_props(path: &str, s: Option<&Value>, out: &mut Vec<BoundProperty>) {
    for (i, s) in s.and_then(Value::as_array).into_iter().flatten().enumerate() {
        if let Some(p) = s.get("propertyId").and_then(Value::as_str) {
            push(out, format!("{path}[{i}].propertyId"), p, Need::Any);
        }
    }
}

fn prop(path: &str, key: &str, v: &Value, need: Need, out: &mut Vec<BoundProperty>) {
    if let Some(p) = v.get(key).and_then(Value::as_str) {
        push(out, format!("{path}.{key}"), p, need);
    }
}

fn prop_list(path: &str, key: &str, v: &Value, out: &mut Vec<BoundProperty>) {
    for (i, p) in v.get(key).and_then(Value::as_array).into_iter().flatten().enumerate() {
        if let Some(p) = p.as_str() {
            push(out, format!("{path}.{key}[{i}]"), p, Need::Any);
        }
    }
}

fn values_props(path: &str, v: &Value, out: &mut Vec<BoundProperty>) {
    for k in v.get("values").and_then(Value::as_object).into_iter().flat_map(Map::keys) {
        push(out, format!("{path}.values.{k}"), k, Need::Any);
    }
}

/// The database and properties a widget's binding, an action or a grant names, each property with what resolve.ts
/// needs of it there.
fn bound(path: &str, v: &Value, write: bool, out: &mut Vec<Binding>) {
    let Some(db) = v.get("databaseId").and_then(Value::as_str) else { return };
    let mut props = vec![];
    prop(path, "propertyId", v, figure_need(v), &mut props);
    prop_list(path, "propertyIds", v, &mut props);
    filter_props(&format!("{path}.filter"), v.get("filter"), &mut props);
    sort_props(&format!("{path}.sort"), v.get("sort"), &mut props);
    values_props(path, v, &mut props);
    let row_id = v.get("rowId").and_then(Value::as_str).map(str::to_owned);
    out.push(Binding { path: path.to_owned(), database_id: db.to_owned(), properties: props, write, row_id });
}

/// A figure is a number, except a count, which counts rows of any kind.
fn figure_need(v: &Value) -> Need {
    if v.get("aggregation").and_then(Value::as_str) == Some("count") {
        Need::Any
    } else {
        Need::Number
    }
}

/// What the table says a block, a cover or a part of one names. A part with no database of its own names properties
/// of the one it is in, `props`. Blocks inside this one are left to `block_bindings`.
fn shape_bindings(
    path: &str,
    v: &Value,
    shape: &'static Shape,
    props: &mut Vec<BoundProperty>,
    out: &mut Vec<Binding>,
) {
    let database = shape.fields.iter().find(|f| f.is == Is::Database).and_then(|f| v.get(&f.name)?.as_str());
    let mut own = vec![];
    let mine = if database.is_some() { &mut own } else { props };
    for field in &shape.fields {
        let Some(value) = v.get(&field.name) else { continue };
        let at = format!("{path}.{}", field.name);
        match field.is {
            Is::Property => {
                let need = match field.fit.unwrap_or(Fit::Any) {
                    Fit::Any => Need::Any,
                    Fit::Number => Need::Number,
                    Fit::Date => Need::Date,
                    Fit::Groupable => Need::Groupable,
                    Fit::Splits => Need::Splits,
                    Fit::Text => Need::Text,
                    Fit::Figure => figure_need(v),
                };
                prop(path, &field.name, v, need, mine);
            }
            Is::Properties => prop_list(path, &field.name, v, mine),
            Is::Filter => filter_props(&at, Some(value), mine),
            Is::Sort => sort_props(&at, Some(value), mine),
            Is::Values => values_props(path, v, mine),
            Is::Part => shape_bindings(&at, value, field.shape(), mine, out),
            Is::Parts => {
                for (i, item) in value.as_array().into_iter().flatten().enumerate() {
                    shape_bindings(&format!("{at}[{i}]"), item, field.shape(), mine, out);
                }
            }
            _ => {}
        }
    }
    if let Some(db) = database {
        // A thing to log is written as the person who taps it, whose own access is checked then, so here it is a read.
        out.push(Binding {
            path: path.to_owned(),
            database_id: db.to_owned(),
            properties: own,
            write: false,
            row_id: None,
        });
    }
}

fn block_bindings(path: &str, b: &Value, out: &mut Vec<Binding>) {
    let ty = b.get("type").and_then(Value::as_str).unwrap_or_default();
    match ty {
        // A button writes what its action says, so the action is a write target.
        "action_button" => bound(&format!("{path}.action"), &b["action"], true, out),
        "embedded_widget" => {
            for (key, v) in b["bindings"].as_object().into_iter().flatten() {
                bound(&format!("{path}.bindings.{key}"), v, false, out);
            }
        }
        _ => {
            if let Some(shape) = ui_blocks::block(ty) {
                shape_bindings(path, b, shape, &mut vec![], out);
            }
        }
    }
    for (i, tab) in b.get("tabs").and_then(Value::as_array).into_iter().flatten().enumerate() {
        for (j, c) in tab["children"].as_array().into_iter().flatten().enumerate() {
            block_bindings(&format!("{path}.tabs[{i}].children[{j}]"), c, out);
        }
    }
    for (i, c) in b.get("children").and_then(Value::as_array).into_iter().flatten().enumerate() {
        block_bindings(&format!("{path}.children[{i}]"), c, out);
    }
}

/// Every database and property a manifest's grants name, under `path`: each a write target.
pub(crate) fn manifest_bindings(path: &str, m: &Value) -> Vec<Binding> {
    let mut out = vec![];
    for (i, g) in m["allowedActions"].as_array().into_iter().flatten().enumerate() {
        bound(&join(path, &format!("allowedActions[{i}]")), g, true, &mut out);
    }
    out
}

/// Every database and property a valid page spec names: its blocks', then its own widgets' grants.
pub(crate) fn page_bindings(spec: &Value) -> Vec<Binding> {
    let mut out = vec![];
    block_bindings("root", &spec["root"], &mut out);
    if let Some(cover) = spec.get("cover") {
        shape_bindings("cover", cover, ui_blocks::part("cover"), &mut vec![], &mut out);
    }
    for (i, w) in spec["widgets"].as_array().into_iter().flatten().enumerate() {
        out.extend(manifest_bindings(&format!("widgets[{i}].manifest"), &w["manifest"]));
    }
    out
}

/// Every widget a valid spec's blocks name from outside the spec: (widgetId, widgetSlug).
pub(crate) fn widget_refs(spec: &Value) -> Vec<(Option<String>, Option<String>)> {
    fn walk(b: &Value, out: &mut Vec<(Option<String>, Option<String>)>) {
        if b.get("type").and_then(Value::as_str) == Some("embedded_widget") {
            let text = |k: &str| b.get(k).and_then(Value::as_str).map(str::to_owned);
            out.push((text("widgetId"), text("widgetSlug")));
        }
        for c in b.get("children").and_then(Value::as_array).into_iter().flatten() {
            walk(c, out);
        }
        for t in b.get("tabs").and_then(Value::as_array).into_iter().flatten() {
            for c in t.get("children").and_then(Value::as_array).into_iter().flatten() {
                walk(c, out);
            }
        }
    }
    let mut out = vec![];
    walk(&spec["root"], &mut out);
    out
}

/// Replaces every `databaseId` a template names by reference with the id it was installed as, anywhere in
/// a spec or a manifest. A reference the map lacks is left as it is, for validation to report.
pub(crate) fn rebind(value: &mut Value, ids: &std::collections::BTreeMap<String, String>) {
    match value {
        Value::Object(o) => {
            for (k, v) in o.iter_mut() {
                match v {
                    Value::String(s) if k == "databaseId" => {
                        if let Some(id) = ids.get(s.as_str()) {
                            *s = id.clone();
                        }
                    }
                    _ => rebind(v, ids),
                }
            }
        }
        Value::Array(a) => a.iter_mut().for_each(|v| rebind(v, ids)),
        _ => {}
    }
}

/// How many problems a refusal lists: enough to put a whole page right in one more call.
const SHOWN_ISSUES: usize = 12;

/// A list of problems as one message: the first few, with their paths, and how many more.
pub(crate) fn describe(what: &str, issues: &[Issue]) -> String {
    let shown: Vec<String> = issues
        .iter()
        .take(SHOWN_ISSUES)
        .map(|i| if i.path.is_empty() { i.message.clone() } else { format!("{}: {}", i.path, i.message) })
        .collect();
    let more = issues.len().saturating_sub(SHOWN_ISSUES);
    let tail = if more > 0 { format!(" (and {more} more)") } else { String::new() };
    format!("{what} is not valid: {}{tail}", shown.join("; "))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn spec(root: Value) -> Value {
        json!({ "specVersion": 1, "id": "page_t", "title": "T", "root": root })
    }

    fn kpi(id: &str) -> Value {
        json!({ "type": "kpi_card", "id": id, "title": "Spend", "databaseId": "db1", "propertyId": "p1",
                "aggregation": "sum", "format": "currency_inr" })
    }

    fn paths(r: Result<(), Vec<Issue>>) -> Vec<String> {
        r.unwrap_err().into_iter().map(|i| format!("{}: {}", i.path, i.message)).collect()
    }

    /// The renderer's own answers to the same specs (hub's grammar.test.ts writes them), so what an agent is told here
    /// is what the renderer would say.
    #[test]
    fn specs_are_judged_as_the_renderer_judges_them() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../../../../hub/tests/fixtures/ui-spec-cases.json")).unwrap();
        assert!(cases.len() > 20);
        for case in cases {
            let mut said = validate_page_spec(&case["spec"], &[]).err().map(|l| l.iter().map(Issue::json).collect());
            let mut said: Vec<Value> = said.take().unwrap_or_default();
            let mut expected = case["errors"].as_array().unwrap().clone();
            let by_path = |v: &Value| v.to_string();
            said.sort_by_key(by_path);
            expected.sort_by_key(by_path);
            assert_eq!(said, expected, "{}", case["name"]);
            if let Some(names) = case.get("names") {
                let named: Vec<String> =
                    page_bindings(&case["spec"]).into_iter().flat_map(|b| b.properties).map(|p| p.path).collect();
                assert_eq!(&json!(named), names, "{}", case["name"]);
            }
        }
    }

    #[test]
    fn a_small_page_is_valid() {
        let s = spec(json!({ "type": "stack", "id": "root", "children": [kpi("k1")] }));
        assert_eq!(validate_page_spec(&s, &[]), Ok(()));
        assert_eq!(
            page_bindings(&s),
            vec![Binding {
                path: "root.children[0]".into(),
                database_id: "db1".into(),
                properties: vec![BoundProperty {
                    path: "root.children[0].propertyId".into(),
                    id: "p1".into(),
                    need: Need::Number,
                }],
                write: false,
                row_id: None,
            }]
        );
    }

    #[test]
    fn unknown_versions_blocks_and_fields_are_refused_with_paths() {
        let mut s = spec(json!({ "type": "stack", "id": "root", "children": [
            { "type": "iframe", "id": "x" },
            { "type": "kpi_card", "id": "k", "title": "T", "databaseId": "db1", "aggregation": "count", "format": "number", "script": "alert(1)" },
        ] }));
        s["specVersion"] = json!(2);
        assert_eq!(
            paths(validate_page_spec(&s, &[])),
            [
                "specVersion: Only spec version 1 is supported",
                "root.children[0].type: Unknown block type: iframe",
                "root.children[1].script: Unknown field. Use id, type, span, title, databaseId, propertyId, aggregation, format, filter, capTarget, caption, target, over, unit",
            ]
        );
    }

    #[test]
    fn duplicate_ids_bad_urls_and_deep_trees_are_refused() {
        let mut root = json!({ "type": "stack", "id": "s0", "children": [] });
        let mut at = &mut root;
        for d in 1..10 {
            at["children"] = json!([{ "type": "stack", "id": format!("s{d}"), "children": [] }]);
            at = &mut at["children"][0];
        }
        let errs = paths(validate_page_spec(&spec(root), &[]));
        assert!(errs.iter().any(|e| e.ends_with("Blocks nest deeper than 8")), "{errs:?}");
        let s = spec(json!({ "type": "stack", "id": "root", "children": [kpi("k"), kpi("k"),
            { "type": "action_button", "id": "a", "label": "Go", "action": { "type": "open_url", "url": "javascript:alert(1)" } }] }));
        assert_eq!(
            paths(validate_page_spec(&s, &[])),
            [
                "root.children[1].id: Another block already uses the id k",
                "root.children[2].action.url: Only https, http, mailto and in-app links are allowed",
            ]
        );
    }

    #[test]
    fn urls_are_checked_as_the_renderer_checks_them() {
        for ok in ["/w/abc", "https://example.com/x", "mailto:a@b.c"] {
            assert!(is_safe_url(ok), "{ok}");
        }
        for bad in ["javascript:alert(1)", "//evil.example", " https://x", "java\tscript:x", "data:text/html,x", "a\\b"]
        {
            assert!(!is_safe_url(bad), "{bad}");
        }
        for ok in ["https://github.com/", "https://github.com/krnl/", "/w/"] {
            assert!(is_url_prefix(ok), "{ok}");
        }
        for bad in ["https:", "https://github.com", "https://x.com/?a", "https://u:p@x.com/", "/a%2fb"] {
            assert!(!is_url_prefix(bad), "{bad}");
        }
    }

    #[test]
    fn widget_bindings_must_match_declared_reads() {
        let widget = json!({ "id": "w1", "htmlBundle": "<p>x</p>", "manifest": { "manifestVersion": 1, "slug": "gauge",
            "name": "Gauge", "version": "1.0.0", "reads": [{ "key": "spend", "kind": "aggregate" }], "allowedActions": [] } });
        let block = json!({ "type": "embedded_widget", "id": "w", "widgetSlug": "gauge", "bindings": {
            "spend": { "kind": "rows", "databaseId": "db1", "propertyIds": ["p1"] },
            "other": { "kind": "value", "value": 1 } } });
        let s = spec(json!({ "type": "stack", "id": "root", "children": [block] }));
        let expect = [
            "root.children[0].bindings.other: The widget gauge declares no read named other",
            "root.children[0].bindings.spend.kind: The widget expects aggregate here",
        ];
        // From the spec's own widgets, and from the workspace's stored ones alike.
        let mut inline = s.clone();
        inline["widgets"] = json!([widget.clone()]);
        assert_eq!(paths(validate_page_spec(&inline, &[])), expect);
        assert_eq!(paths(validate_page_spec(&s, &[widget])), expect);
    }

    #[test]
    fn manifests_and_bundles_are_checked_strictly() {
        let m = json!({ "manifestVersion": 1, "slug": "Bad Slug", "name": "", "version": "1", "reads": [],
            "allowedActions": [{ "type": "db_row_update", "databaseId": "db1", "propertyIds": [] },
                               { "type": "open_url", "urlPrefixes": ["https:"] }, { "type": "fetch" }], "network": true });
        assert_eq!(
            paths(validate_manifest(&m)),
            [
                "network: Unknown field. Use manifestVersion, slug, name, version, description, reads, allowedActions",
                "slug: Expected a slug of lower-case letters, digits and hyphens",
                "name: Expected text",
                "version: Expected a version such as 1.0.0",
                "allowedActions[0].propertyIds: Expected a list of 1 to 32 ids",
                "allowedActions[1].urlPrefixes[0]: Expected an https or in-app prefix that ends its host with /",
                "allowedActions[2].type: Unknown action. Expected one of db_row_create, db_row_update, open_url",
            ]
        );
        let big = json!("x".repeat(MAX_HTML_BUNDLE_BYTES + 1));
        assert_eq!(paths(validate_html_bundle(Some(&big))), ["htmlBundle: Larger than 512 KB"]);
        // Bytes, not characters: 200,000 three-byte characters are 600,000 bytes.
        let wide = json!("€".repeat(200_000));
        assert_eq!(paths(validate_html_bundle(Some(&wide))), ["htmlBundle: Larger than 512 KB"]);
    }

    #[test]
    fn rebinding_replaces_template_references_everywhere() {
        let mut s = spec(json!({ "type": "stack", "id": "root", "children": [kpi("k1"),
            { "type": "embedded_widget", "id": "w", "widgetSlug": "g", "bindings": {
                "rows": { "kind": "rows", "databaseId": "db1", "propertyIds": ["p1"] } } }] }));
        let ids = [("db1".to_string(), "real".to_string())].into_iter().collect();
        rebind(&mut s, &ids);
        assert_eq!(s["root"]["children"][0]["databaseId"], "real");
        assert_eq!(s["root"]["children"][1]["bindings"]["rows"]["databaseId"], "real");
    }
}
