//! Runtime database validation from hub/convex/lib/databaseValues.ts.

use krnl_core::{AppError, AppResult};
use serde_json::{json, Map, Value};
use std::sync::OnceLock;

use super::database_formula::{formula_dependencies, parse_formula};
use super::database_shared::{
    automatic, computed, display_value, field, includes, instant_ms, js_string, ordered_keys, result_type,
    stable_serialize, string, valid_date, DAY_FILTER_OPS, FILTER_OPS, PROPERTY_TYPES, ROLLUP_OPERATIONS,
    VALUELESS_FILTER_OPS,
};
use super::js::{js_len, js_number, js_slice, js_trim, truthy};

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}
fn runtime(message: impl Into<String>) -> AppError {
    AppError::Internal(anyhow::anyhow!(message.into()))
}
pub(super) fn error_text(error: &AppError) -> String {
    match error {
        AppError::App { code, message } => format!(
            "{{\"code\":{},\"message\":{}}}",
            serde_json::to_string(code).unwrap(),
            serde_json::to_string(message).unwrap()
        ),
        _ => error.to_string(),
    }
}
fn key(v: Option<&Value>) -> bool {
    static KEY: OnceLock<regex::Regex> = OnceLock::new();
    KEY.get_or_init(|| regex::Regex::new(r"^[a-zA-Z][a-zA-Z0-9_-]{0,63}$").unwrap()).is_match(&js_string(v))
}
pub fn valid_email(value: &str) -> bool {
    static EMAIL: OnceLock<regex::Regex> = OnceLock::new();
    js_len(value) <= 254
        && EMAIL
            .get_or_init(|| {
                let atom = r"[\p{L}\p{N}!#$%&'*+/=?^_`{|}~-]+";
                let label = r"[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?";
                regex::Regex::new(&format!(r"^{atom}(?:\.{atom})*@{label}(?:\.{label})+$")).unwrap()
            })
            .is_match(value)
}
fn text_ids(x: &Value) -> bool {
    x.is_null() || x.as_object().is_some_and(|o| o.values().all(Value::is_string))
}
fn same_settings(a: Option<&Value>, b: &Value) -> bool {
    a.is_some_and(|a| {
        field(a, "type") == field(b, "type")
            && stable_serialize(field(a, "settings")) == stable_serialize(field(b, "settings"))
    })
}
fn check_setting_types(p: &Value) -> AppResult<()> {
    let s = field(p, "settings");
    let name = js_string(p.get("name"));
    for flag in ["relative", "hideWhenEmpty", "pinned"] {
        let v = field(s, flag);
        if !v.is_null() && !v.is_boolean() {
            return Err(bad(format!("{name}: {flag} is true or false")));
        }
    }
    if !field(s, "prefix").is_null() && !field(s, "prefix").is_string() {
        return Err(bad(format!("{name}: an ID prefix is text")));
    }
    if let Some(v) = field(s, "relation").get("twoWay") {
        if !v.is_boolean() {
            return Err(bad(format!("{name}: relation.twoWay is true or false")));
        }
    }
    if let Some(v) = field(s, "relation").get("pairedPropertyId").filter(|v| !v.is_null()) {
        if !v.is_string() {
            return Err(bad(format!("{name}: relation.pairedPropertyId is a property ID, as text")));
        }
    }
    if let Some(v) = field(s, "rollup").get("propertyId").filter(|v| !v.is_null()) {
        if !v.is_string() {
            return Err(bad(format!("{name}: rollup.propertyId is a property ID, as text")));
        }
    }
    let f = field(s, "formula");
    if truthy(Some(f)) && !field(f, "expression").is_string() {
        return Err(bad(format!("{name}: formula.expression is text")));
    }
    for k in ["bindings", "relatedBindings"] {
        if truthy(Some(f)) && !text_ids(field(f, k)) {
            return Err(bad(format!("{name}: formula.{k} maps names to property IDs, each as text")));
        }
    }
    Ok(())
}
fn method_text<'a>(v: Option<&'a Value>, expression: &str, method: &str) -> AppResult<&'a str> {
    match v {
        Some(Value::String(s)) => Ok(s),
        None => Err(runtime(format!("Cannot read properties of undefined (reading '{method}')"))),
        Some(Value::Null) => Err(runtime(format!("Cannot read properties of null (reading '{method}')"))),
        _ => Err(runtime(format!("{expression}.{method} is not a function"))),
    }
}
fn properties_array(properties: &Value) -> AppResult<&Vec<Value>> {
    properties.as_array().ok_or_else(|| runtime("properties.find is not a function"))
}
pub fn validate_properties(properties: &Value, before: Option<&Value>) -> AppResult<()> {
    let Some(properties) = properties.as_array() else {
        return Err(bad("Use one title property and at most 100 properties"));
    };
    if properties.len() > 100 {
        return Err(bad("Use one title property and at most 100 properties"));
    }
    if properties.iter().any(Value::is_null) {
        return Err(runtime("Cannot read properties of null (reading 'type')"));
    }
    if properties.iter().filter(|p| field(p, "type") == "title").count() != 1 {
        return Err(bad("Use one title property and at most 100 properties"));
    }
    let mut ids = Vec::new();
    let mut names = Vec::new();
    for (i, p) in properties.iter().enumerate() {
        // TS: hub/convex/lib/databaseValues.ts:88, keep the short-circuit order.
        if !key(p.get("id")) || ids.contains(&p.get("id")) {
            return Err(bad("Invalid or duplicate property"));
        }
        let name = method_text(p.get("name"), "p.name", "trim")?;
        if js_trim(name).is_empty()
            || js_len(name) > 100
            || names.contains(&name.to_lowercase())
            || !includes(PROPERTY_TYPES, field(p, "type"))
        {
            return Err(bad("Invalid or duplicate property"));
        }
        ids.push(p.get("id"));
        names.push(name.to_lowercase());
        let was = before.and_then(Value::as_array).and_then(|a| a.iter().find(|b| b.get("id") == p.get("id")));
        if was.is_none_or(|was| was.get("name") != p.get("name")) {
            if let Some(taken) =
                properties.iter().enumerate().find(|(j, q)| *j != i && q.get("id") == p.get("name")).map(|(_, q)| q)
            {
                return Err(bad(format!(
                    "{name} is the ID of the property {}. Give this property another name.",
                    js_string(taken.get("name"))
                )));
            }
        }
        let s = field(p, "settings");
        if !same_settings(was, p) {
            check_setting_types(p)?;
        }
        if field(p, "type") == "formula" {
            let f = field(s, "formula");
            if !truthy(Some(f)) || !includes(&["number", "text", "date", "checkbox"], field(f, "resultType")) {
                return Err(bad("Choose a formula result type"));
            }
            // TS: hub/convex/lib/databaseValues.ts validateProperties.
            let dependencies = parse_formula(string(field(f, "expression")))
                .and_then(|root| formula_dependencies(&root))
                .map_err(bad)?;
            let missing = field(&dependencies, "properties").as_array().unwrap().iter().find(|name| {
                !properties
                    .iter()
                    .any(|q| q.get("name") == Some(name) || q.get("id") == field(f, "bindings").get(string(name)))
            });
            if let Some(name) = missing {
                return Err(bad(format!("Formula refers to an unknown property, {}", string(name))));
            }
        }
        if field(p, "type") == "rollup" {
            let r = field(s, "rollup");
            let related =
                properties.iter().any(|q| q.get("id") == r.get("relationId") && field(q, "type") == "relation");
            if !truthy(Some(r)) || (!related && !includes(ROLLUP_OPERATIONS, field(r, "operation"))) {
                return Err(bad("Choose a relation and rollup operation"));
            }
            if !related {
                return Err(bad("A rollup's relationId is a relation on the same database"));
            }
            if !includes(ROLLUP_OPERATIONS, field(r, "operation")) {
                return Err(bad(format!("A rollup's operation is one of {}", ROLLUP_OPERATIONS.join(", "))));
            }
        }
        if field(p, "type") == "relation"
            && (!truthy(s.get("relation")) || !field(field(s, "relation"), "databaseId").is_string())
        {
            return Err(bad("Choose a relation database"));
        }
        if truthy(s.get("format")) && !includes(&["plain", "comma", "currency", "percent"], field(s, "format")) {
            return Err(bad("A number's format is plain, comma, currency or percent"));
        }
        if truthy(s.get("currency")) && !includes(&["₹", "$"], field(s, "currency")) {
            return Err(bad("A number's currency is ₹ or $"));
        }
        let min = field(s, "min");
        let max = field(s, "max");
        if (!min.is_null() && !min.as_f64().is_some_and(f64::is_finite))
            || (!max.is_null() && !max.as_f64().is_some_and(f64::is_finite))
            || min.as_f64().zip(max.as_f64()).is_some_and(|(min, max)| min > max)
        {
            return Err(bad("Invalid number bounds"));
        }
        if truthy(s.get("prefix")) && field(s, "prefix").as_str().is_some_and(|s| js_len(s) > 30) {
            return Err(bad("ID prefix is too long"));
        }
        if truthy(s.get("options")) {
            let Some(opts) = field(s, "options").as_array() else {
                return Err(bad("Invalid options"));
            };
            if opts.len() > 200 {
                return Err(bad("Invalid options"));
            }
            let mut seen = Vec::new();
            for o in opts {
                if o.is_null() {
                    return Err(runtime("Cannot read properties of null (reading 'id')"));
                }
                if seen.contains(&o.get("id")) {
                    return Err(bad("Invalid options"));
                }
                seen.push(o.get("id"));
            }
            for o in opts {
                if !key(o.get("id")) {
                    return Err(bad("Invalid option"));
                }
                let n = method_text(o.get("name"), "o.name", "trim")?;
                if js_trim(n).is_empty()
                    || js_len(n) > 100
                    || !colour_re().is_match(&js_string(o.get("color")))
                    || (truthy(o.get("group")) && !includes(&["todo", "in_progress", "done"], field(o, "group")))
                {
                    return Err(bad("Invalid option"));
                }
            }
            for (j, o) in opts.iter().enumerate() {
                if was.and_then(|w| w.pointer("/settings/options")).and_then(Value::as_array).is_some_and(|opts| {
                    opts.iter().any(|w| w.get("id") == o.get("id") && w.get("name") == o.get("name"))
                }) {
                    continue;
                }
                if let Some(other) =
                    opts.iter().enumerate().find(|(k, x)| *k != j && x.get("id") == o.get("name")).map(|(_, x)| x)
                {
                    return Err(bad(format!(
                        "{} is the ID of the option {} in {name}. Give this option another name.",
                        js_string(o.get("name")),
                        js_string(other.get("name"))
                    )));
                }
            }
        }
    }
    Ok(())
}

fn intl_zone(zone: &Value) -> bool {
    let name = js_string(Some(zone));
    // Intl also accepts fixed offsets (+05:30, +0530 or +05) in date cells, which have no validTimeZone regex gate.
    static OFFSET: OnceLock<regex::Regex> = OnceLock::new();
    if let Some(c) =
        OFFSET.get_or_init(|| regex::Regex::new(r"^[+-]([0-9]{2})(?::?([0-9]{2}))?$").unwrap()).captures(&name)
    {
        return c[1].parse::<u8>().unwrap() < 24 && c.get(2).is_none_or(|m| m.as_str().parse::<u8>().unwrap() < 60);
    }
    // The system's zone files hold a few names that are not zones, and Intl refuses them.
    if ["factory", "posixrules", "localtime", "posix", "right"].iter().any(|n| {
        name.eq_ignore_ascii_case(n)
            || name.get(..n.len() + 1).is_some_and(|p| p.eq_ignore_ascii_case(&format!("{n}/")))
    }) {
        return false;
    }
    // Intl knows US/Pacific-New, which the tz database dropped in 2020. jiff answers Etc/Unknown with its own
    // placeholder zone, which Intl refuses.
    name.eq_ignore_ascii_case("US/Pacific-New")
        || (!name.eq_ignore_ascii_case("Etc/Unknown") && tz_db().get(&name).is_ok())
}

/// The tz database bundled into the binary, so that every device accepts the same names. A system database can lack
/// the backward links (Asia/Calcutta, EST5EDT) that Intl accepts.
pub(super) fn tz_db() -> &'static jiff::tz::TimeZoneDatabase {
    static DB: OnceLock<jiff::tz::TimeZoneDatabase> = OnceLock::new();
    DB.get_or_init(jiff::tz::TimeZoneDatabase::bundled)
}
pub fn valid_time_zone(zone: &Value) -> bool {
    static ZONE: OnceLock<regex::Regex> = OnceLock::new();
    let Some(s) = zone.as_str() else {
        return false;
    };
    js_len(s) <= 64
        && ZONE.get_or_init(|| regex::Regex::new(r"^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$").unwrap()).is_match(s)
        && intl_zone(zone)
}

fn validate_number_cell(p: &Value, n: f64) -> AppResult<Value> {
    if !n.is_finite()
        || p.pointer("/settings/min").filter(|v| !v.is_null()).is_some_and(|min| n < coerce_number(min))
        || p.pointer("/settings/max").filter(|v| !v.is_null()).is_some_and(|max| n > coerce_number(max))
    {
        return Err(bad(format!("{} needs a number within its bounds", js_string(p.get("name")))));
    }
    Ok(js_number(if n == 0.0 { 0.0 } else { n }))
}
pub fn validate_cell(p: &Value, value: &Value) -> AppResult<Value> {
    if computed(field(p, "type")) {
        let mut p = p.clone();
        p["type"] = result_type(&p);
        // A formula whose result type is "formula" recurses until JavaScript runs out of stack.
        if field(&p, "type") == "formula" {
            return Err(runtime("Maximum call stack size exceeded"));
        }
        return validate_cell(&p, value);
    }
    let ty = string(field(p, "type"));
    let name = js_string(p.get("name"));
    if value.is_null() {
        if ty == "title" {
            return Err(bad("Title is required"));
        }
        return Ok(Value::Null);
    }
    if ty == "number" {
        let Some(n) = value.as_f64() else {
            return Err(bad(format!("{name} needs a number within its bounds")));
        };
        return validate_number_cell(p, n);
    } else if ty == "checkbox" {
        if !value.is_boolean() {
            return Err(bad(format!("{name} needs yes or no")));
        }
    } else if ty == "date" {
        if !value.is_object()
            || value.as_object().unwrap().keys().any(|k| !["start", "end", "timeZone"].contains(&k.as_str()))
            || !valid_date(value.get("start"))
            || value.get("end").is_some_and(|end| {
                !valid_date(Some(end)) || instant_ms(string(end)) < instant_ms(string(field(value, "start")))
            })
        {
            return Err(bad(format!("{name} needs a valid date or range")));
        }
        if truthy(value.get("timeZone")) && !intl_zone(field(value, "timeZone")) {
            return Err(bad("Invalid time zone"));
        }
    } else if ["multi_select", "person", "files", "relation"].contains(&ty) {
        let Some(a) = value.as_array() else {
            return Err(bad(format!("{name} needs a list")));
        };
        if a.len() > 200
            || a.iter().any(|v| !v.is_string() || js_len(string(v)) > 200)
            || a.iter().enumerate().any(|(i, v)| a[..i].contains(v))
        {
            return Err(bad(format!("{name} needs a list")));
        }
        if ty == "multi_select"
            && a.iter().any(|v| {
                !p.pointer("/settings/options")
                    .and_then(Value::as_array)
                    .is_some_and(|opts| opts.iter().any(|o| field(o, "id") == v))
            })
        {
            return Err(bad("Unknown option"));
        }
    } else {
        let Some(text) = value.as_str() else {
            return Err(bad(format!("{name} needs text")));
        };
        if js_len(text) > if ty == "text" { 100000 } else { 2000 } || (ty == "title" && js_trim(text).is_empty()) {
            return Err(bad(format!("{name} needs text")));
        }
        if ["select", "status"].contains(&ty)
            && !p
                .pointer("/settings/options")
                .and_then(Value::as_array)
                .is_some_and(|opts| opts.iter().any(|o| field(o, "id") == value))
        {
            return Err(bad("Unknown option"));
        }
        if ty == "email" && !valid_email(text) {
            return Err(bad("Invalid email"));
        }
        static PHONE: OnceLock<regex::Regex> = OnceLock::new();
        if ty == "phone" && !PHONE.get_or_init(|| regex::Regex::new(r"^\+?[0-9() .-]{5,30}$").unwrap()).is_match(text) {
            return Err(bad("Invalid phone"));
        }
        if ty == "url" && !url::Url::parse(text).is_ok_and(|u| ["https", "http"].contains(&u.scheme())) {
            return Err(bad("Use an http or https URL"));
        }
    }
    Ok(value.clone())
}
fn coerce_number(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64().unwrap(),
        _ => {
            let s = js_string(Some(v));
            let s = js_trim(&s);
            if s.is_empty() {
                0.0
            } else {
                s.parse().unwrap_or(f64::NAN)
            }
        }
    }
}
fn entries(v: &Value) -> Vec<(String, Value)> {
    match v {
        Value::Object(m) => ordered_keys(m, false).into_iter().map(|k| (k.into(), m[k].clone())).collect(),
        Value::Array(a) => a.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
        Value::String(s) => s.chars().enumerate().map(|(i, c)| (i.to_string(), json!(c.to_string()))).collect(),
        _ => Vec::new(),
    }
}
pub fn validate_values(properties: &Value, values: &Value) -> AppResult<Value> {
    if !values.is_object() {
        return Err(bad("Invalid values"));
    }
    let mut out = Map::new();
    for (id, value) in entries(values) {
        let p = properties_array(properties)?.iter().find(|p| field(p, "id").as_str() == Some(id.as_str()));
        let Some(p) = p.filter(|p| !automatic(field(p, "type"))) else {
            return Err(bad("Unknown or automatic property"));
        };
        out.insert(id, validate_cell(p, &value)?);
    }
    Ok(Value::Object(out))
}
pub fn search_text(properties: &Value, values: &Value) -> AppResult<String> {
    let mut text = Vec::new();
    for p in properties_array(properties)? {
        if includes(&["title", "text", "email", "url", "phone"], field(p, "type")) {
            if values.is_null() {
                return Err(runtime(format!("Cannot read properties of null (reading '{}')", js_string(p.get("id")))));
            }
            text.push(display_value(values.get(string(field(p, "id"))), None));
        }
    }
    Ok(js_slice(&text.join(" "), 100000).into())
}

const CHOICE_FILTER_TYPES: &[&str] = &["select", "status", "multi_select", "person", "created_by", "edited_by"];
const DAY_FILTER_TYPES: &[&str] = &["date", "created_time", "edited_time"];
const MAX_FILTER_LIST: usize = 100;
const MAX_FILTER_DAYS: f64 = 3650.0;
fn property<'a>(properties: &'a Value, id: Option<&Value>) -> AppResult<&'a Value> {
    properties_array(properties)?.iter().find(|p| p.get("id") == id).ok_or_else(|| bad("Unknown view property"))
}
fn filter(properties: &Value, f: &Value, depth: usize, nodes: &mut usize) -> AppResult<()> {
    *nodes += 1;
    if *nodes > 100 || depth > 8 || (!f.is_object() && !f.is_array()) {
        return Err(bad("Filter is too complex"));
    }
    if includes(&["and", "or"], field(f, "op")) {
        let Some(filters) = field(f, "filters").as_array() else {
            return Err(bad("Invalid filter group"));
        };
        for f in filters {
            filter(properties, f, depth + 1, nodes)?;
        }
    } else {
        let p = property(properties, f.get("propertyId"))?;
        let op = field(f, "op");
        if !includes(FILTER_OPS, op) {
            return Err(bad("Unknown filter operator"));
        }
        if includes(&["any_of", "none_of"], op) {
            let list = field(f, "value");
            if !includes(CHOICE_FILTER_TYPES, &result_type(p))
                || !list.as_array().is_some_and(|list| {
                    !list.is_empty()
                        && list.len() <= MAX_FILTER_LIST
                        && list.iter().all(|id| id.is_string() && id != "")
                })
            {
                return Err(bad("Invalid choice filter"));
            }
        } else if includes(DAY_FILTER_OPS, op) {
            if !includes(DAY_FILTER_TYPES, &result_type(p)) {
                return Err(bad("Invalid date filter"));
            }
            if !includes(VALUELESS_FILTER_OPS, op)
                && !field(f, "value")
                    .as_f64()
                    .is_some_and(|n| n.is_finite() && n.fract() == 0.0 && (1.0..=MAX_FILTER_DAYS).contains(&n))
            {
                return Err(bad("Invalid date filter"));
            }
        } else if !includes(VALUELESS_FILTER_OPS, op) {
            let Some(value) = f.get("value") else {
                return Err(bad("Missing filter value"));
            };
            if includes(&["contains", "not_contains"], op) {
                if !includes(
                    &[
                        "title",
                        "text",
                        "url",
                        "email",
                        "phone",
                        "unique_id",
                        "multi_select",
                        "person",
                        "files",
                        "relation",
                    ],
                    &result_type(p),
                ) || !value.is_string()
                {
                    return Err(bad("Invalid contains filter"));
                }
            } else if automatic(field(p, "type")) && !computed(field(p, "type")) {
                if if includes(&["created_time", "edited_time"], field(p, "type")) {
                    !value.is_number()
                } else {
                    !value.is_string()
                } {
                    return Err(bad("Invalid automatic filter"));
                }
            } else {
                validate_cell(p, value)?;
            }
        }
    }
    Ok(())
}
fn not_iterable(v: &Value) -> AppError {
    let description = match v {
        Value::Bool(_) => format!("boolean {}", js_string(Some(v))),
        Value::Number(_) => format!("number {}", js_string(Some(v))),
        _ => "object".into(),
    };
    runtime(format!("{description} is not iterable (cannot read property Symbol(Symbol.iterator))"))
}
pub fn validate_config(properties: &Value, config: &Value) -> AppResult<()> {
    if config.is_null() {
        return Err(runtime("Cannot read properties of null (reading 'filters')"));
    }
    if truthy(config.get("filters")) {
        filter(properties, field(config, "filters"), 0, &mut 0)?;
    }
    if let Some(today) = config.get("today") {
        if today.as_str().is_none_or(|s| s.len() != 10) || !valid_date(Some(today)) {
            return Err(bad("Invalid day"));
        }
    }
    if let Some(zone) = config.get("timeZone") {
        if !valid_time_zone(zone) {
            return Err(bad("Invalid time zone"));
        }
    }
    if truthy(config.get("sorts"))
        && (!field(config, "sorts").is_array() || field(config, "sorts").as_array().is_some_and(|s| s.len() > 10))
    {
        return Err(bad("Use at most 10 sorts"));
    }
    if let Some(sorts) = config.get("sorts").filter(|v| !v.is_null()) {
        let empty = Vec::new();
        let sorts = if sorts == "" { &empty } else { sorts.as_array().ok_or_else(|| not_iterable(sorts))? };
        for s in sorts {
            if s.is_null() {
                return Err(runtime("Cannot read properties of null (reading 'propertyId')"));
            }
            property(properties, s.get("propertyId"))?;
            if !includes(&["asc", "desc"], field(s, "direction")) {
                return Err(bad("Invalid sort"));
            }
        }
    }
    if truthy(config.get("groupBy")) {
        property(properties, config.get("groupBy"))?;
    }
    if truthy(config.get("visibleProperties")) {
        let v = field(config, "visibleProperties");
        let Some(list) = v.as_array() else {
            if let Some(s) = v.as_str() {
                let chars: Vec<_> = s.chars().collect();
                if chars.iter().enumerate().any(|(i, c)| chars[..i].contains(c)) {
                    return Err(bad("Duplicate visible property"));
                }
                return Err(runtime("config.visibleProperties.forEach is not a function"));
            }
            return Err(not_iterable(v));
        };
        if list.iter().enumerate().any(|(i, v)| list[..i].contains(v)) {
            return Err(bad("Duplicate visible property"));
        }
        for id in list {
            property(properties, Some(id))?;
        }
    }
    for (id, width) in entries(field(config, "widths")) {
        property(properties, Some(&json!(id)))?;
        if !width.as_f64().is_some_and(|w| w.is_finite() && (60.0..=1000.0).contains(&w)) {
            return Err(bad("Invalid column width"));
        }
    }
    let frozen = field(config, "frozen");
    if !frozen.is_null()
        && !frozen.as_f64().is_some_and(|n| {
            n.is_finite()
                && n.fract() == 0.0
                && n >= 0.0
                && n <= properties_array(properties).map_or(0, Vec::len) as f64
        })
    {
        return Err(bad("Invalid frozen columns"));
    }
    for (id, op) in entries(field(config, "totals")) {
        let p = property(properties, Some(&json!(id)))?;
        if !includes(&["count", "sum", "average", "min", "max"], &op) || (op != "count" && result_type(p) != "number") {
            return Err(bad("Invalid total"));
        }
    }
    let s = field(config, "settings");
    for k in ["swimlane", "dateProperty", "endDateProperty", "coverProperty"] {
        if truthy(s.get(k)) {
            property(properties, s.get(k))?;
        }
    }
    for k in ["dateProperty", "endDateProperty"] {
        if truthy(s.get(k)) && field(property(properties, s.get(k))?, "type") != "date" {
            return Err(bad("Choose a date property"));
        }
    }
    if truthy(s.get("dateProperty")) && s.get("dateProperty") == s.get("endDateProperty") {
        return Err(bad("Choose different start and end properties"));
    }
    for (k, allowed, message) in [
        ("timelineZoom", &["day", "week", "month", "quarter"][..], "Invalid timeline zoom"),
        ("cardSize", &["small", "medium", "large"][..], "Invalid card size"),
        ("calendarMode", &["month", "week"][..], "Invalid calendar mode"),
    ] {
        // timelineTable is checked between zoom and card size in TypeScript.
        if k == "cardSize" {
            let v = field(s, "timelineTable");
            if !v.is_null() && !v.is_boolean() {
                return Err(bad("Invalid timeline table"));
            }
        }
        let v = field(s, k);
        if !v.is_null() && !includes(allowed, v) {
            return Err(bad(message));
        }
    }
    let show = field(s, "showEmptyGroups");
    if !show.is_null() && !show.is_boolean() {
        return Err(bad("Invalid empty group setting"));
    }
    Ok(())
}

pub fn clean_config(properties: &Value, config: &Value) -> AppResult<Value> {
    let props = properties_array(properties)?;
    if config.is_null() {
        return Err(runtime("Cannot read properties of null (reading 'settings')"));
    }
    let known = |id: &Value| props.iter().any(|p| field(p, "id") == id);
    fn clean_filter(properties: &Value, f: &Value) -> AppResult<Option<Value>> {
        if f.is_null() {
            return Err(runtime("Cannot read properties of null (reading 'op')"));
        }
        if includes(&["and", "or"], field(f, "op")) {
            let Some(filters) = field(f, "filters").as_array() else {
                return Err(runtime(if field(f, "filters").is_null() {
                    "Cannot read properties of undefined (reading 'map')"
                } else {
                    "f.filters.map is not a function"
                }));
            };
            let mut out = f.clone();
            let mut kept = Vec::new();
            for f in filters {
                if let Some(f) = clean_filter(properties, f)? {
                    kept.push(f);
                }
            }
            out["filters"] = json!(kept);
            Ok(Some(out))
        } else {
            Ok(validate_config(properties, &json!({"filters":f})).is_ok().then(|| f.clone()))
        }
    }
    let mut settings: Map<String, Value> = entries(field(config, "settings")).into_iter().collect();
    for k in ["swimlane", "dateProperty", "endDateProperty", "coverProperty"] {
        if let Some(v) = settings.get(k) {
            if truthy(Some(v))
                && (!known(v)
                    || (["dateProperty", "endDateProperty"].contains(&k)
                        && props.iter().find(|p| field(p, "id") == v).is_none_or(|p| field(p, "type") != "date")))
            {
                settings.remove(k);
            }
        }
    }
    let mut out: Map<String, Value> = entries(config).into_iter().collect();
    out.remove("filters");
    if truthy(config.get("filters")) {
        if let Some(f) = clean_filter(properties, field(config, "filters"))? {
            out.insert("filters".into(), f);
        }
    }
    for (k, property_ids) in [("sorts", false), ("visibleProperties", true)] {
        out.remove(k);
        if let Some(v) = config.get(k).filter(|v| !v.is_null()) {
            let Some(a) = v.as_array() else {
                return Err(runtime(format!("config.{k}?.filter is not a function")));
            };
            out.insert(
                k.into(),
                json!(a
                    .iter()
                    .filter(|s| known(if property_ids { s } else { field(s, "propertyId") }))
                    .collect::<Vec<_>>()),
            );
        }
    }
    out.remove("groupBy");
    if truthy(config.get("groupBy")) && known(field(config, "groupBy")) {
        out.insert("groupBy".into(), field(config, "groupBy").clone());
    }
    out.insert(
        "widths".into(),
        Value::Object(entries(field(config, "widths")).into_iter().filter(|(id, _)| known(&json!(id))).collect()),
    );
    out.insert(
        "totals".into(),
        Value::Object(
            entries(field(config, "totals"))
                .into_iter()
                .filter(|(id, op)| {
                    known(&json!(id))
                        && (op == "count"
                            || props
                                .iter()
                                .find(|p| field(p, "id") == id.as_str())
                                .is_some_and(|p| result_type(p) == "number"))
                })
                .collect(),
        ),
    );
    out.insert("settings".into(), Value::Object(settings));
    out.remove("frozen");
    if let Some(frozen) = config.get("frozen") {
        let n = coerce_number(frozen);
        out.insert("frozen".into(), js_number(if n.is_nan() { n } else { n.min(props.len() as f64) }));
    }
    Ok(Value::Object(out))
}

pub(super) fn colour_re() -> &'static regex::Regex {
    static COLOUR: OnceLock<regex::Regex> = OnceLock::new();
    COLOUR.get_or_init(|| {
        regex::Regex::new(r"^(#[0-9a-fA-F]{6}|gray|red|orange|yellow|green|blue|purple|pink)$").unwrap()
    })
}

#[cfg(test)]
mod tests {
    use super::super::database_shared::oracle;
    use super::*;
    #[test]
    fn database_values_matches_typescript() {
        oracle::check("values", |name, args| {
            let a = oracle::argument(args, 0).unwrap_or(Value::Null);
            let b = oracle::argument(args, 1).unwrap_or(Value::Null);
            let result = match name {
                "validEmail" => Ok(json!(valid_email(string(&a)))),
                "validTimeZone" => Ok(json!(valid_time_zone(&a))),
                "validateProperties" => {
                    validate_properties(&a, oracle::argument(args, 1).as_ref()).map(|()| Value::Null)
                }
                "validateCell" => {
                    if args[1].get("$number").is_some() {
                        validate_number_cell(&a, oracle::float(&args[1]))
                    } else {
                        validate_cell(&a, &b)
                    }
                }
                "validateValues" => validate_values(&a, &b),
                "searchText" => search_text(&a, &b).map(Value::String),
                "validateConfig" => validate_config(&a, &b).map(|()| Value::Null),
                "cleanConfig" => clean_config(&a, &b),
                _ => return None,
            };
            Some(result.map_err(|e| error_text(&e)))
        });
    }
}
