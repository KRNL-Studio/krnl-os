//! A database view: which rows it shows, in which order, a page at a time, with its groups and totals.
//! TS: hub/server/engine/databaseQuery.ts compileDatabaseView and hub/server/engine/runtime.ts:298 databaseView.
//!
//! The hub runs a view as one SQL query over the rows' jsonb. Here it runs over the database's rows in memory, and the
//! parts of Postgres the query leans on are written out: SQL nulls and three-valued logic, jsonb's order and
//! containment, `#>> '{}'` text, `lower` (musl's, as on the reference server), text in byte order, casts that fail
//! on bad input, and calendar days in the viewer's time zone. The reference server is the one the oracle
//! (krnl/tools/database-oracle/view.mts) ran on: postgres:17-alpine, en_US.utf8 under musl, whose text order is the
//! bytes' order.

use std::cell::RefCell;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use krnl_core::access::{Viewer, Visible};
use krnl_core::text_search::{engine_query, matches, pg_lower, to_tsvector, TsQuery, SEARCH_INDEX_CHARS};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Index, IndexRange, Order, Read};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::database_shared::{
    compare_keys, encode_cursor, field, instant_ms, number_text, result_type, row_keys, stable_serialize, string,
    DAY_FILTER_OPS, GROUP_LIMIT, GROUP_TEXT_LIMIT,
};
use super::database_values::{tz_db, validate_config};
use super::js::{civil_days, date_parse, js_number, to_iso_string, truthy};

/// Property types whose cells are lists, matched by containment. TS: databaseQuery.ts:86
const LIST_TYPES: &[&str] = &["multi_select", "person", "files", "relation"];

fn bad(message: &str) -> AppError {
    AppError::app("bad_request", message)
}

/// What Postgres says when the query itself fails, a cast of bad data for instance. The hub returns it as a 500.
fn sql_error(message: impl Into<String>) -> AppError {
    AppError::Internal(anyhow::anyhow!(message.into()))
}

/// What JavaScript throws, also a 500 in the hub.
fn type_error(message: &str) -> AppError {
    AppError::Internal(anyhow::anyhow!(message.to_owned()))
}

// ---- Postgres's jsonb ------------------------------------------------------------------------------------------

/// The order of jsonb's value types inside a container (PG: jsonb.h enum jbvType).
fn jsonb_rank(v: &Value) -> u8 {
    match v {
        Value::Null => 0,
        Value::String(_) => 1,
        Value::Number(_) => 2,
        Value::Bool(_) => 3,
        Value::Array(_) => 0x10,
        Value::Object(_) => 0x11,
    }
}

/// An object's keys in jsonb's storage order: shorter first, then by bytes (PG: jsonb_util.c lengthCompareJsonbString).
fn storage_order(m: &Map<String, Value>) -> Vec<&String> {
    let mut keys: Vec<&String> = m.keys().collect();
    keys.sort_by(|a, b| a.len().cmp(&b.len()).then_with(|| a.as_bytes().cmp(b.as_bytes())));
    keys
}

/// Two values inside jsonb containers. PG: jsonb_util.c compareJsonbContainers, compareJsonbScalarValue.
fn jsonb_element_cmp(a: &Value, b: &Value) -> Ordering {
    match (a, b) {
        (Value::Null, Value::Null) => Ordering::Equal,
        // varstr_cmp in the database's collation, which on the reference server orders by bytes.
        (Value::String(a), Value::String(b)) => a.as_bytes().cmp(b.as_bytes()),
        (Value::Number(a), Value::Number(b)) => {
            a.as_f64().unwrap_or(f64::NAN).total_cmp_pg(b.as_f64().unwrap_or(f64::NAN))
        }
        (Value::Bool(a), Value::Bool(b)) => a.cmp(b),
        (Value::Array(x), Value::Array(y)) => {
            if x.len() != y.len() {
                return x.len().cmp(&y.len());
            }
            x.iter().zip(y).map(|(a, b)| jsonb_element_cmp(a, b)).find(|c| c.is_ne()).unwrap_or(Ordering::Equal)
        }
        (Value::Object(x), Value::Object(y)) => {
            if x.len() != y.len() {
                return x.len().cmp(&y.len());
            }
            for (kx, ky) in storage_order(x).into_iter().zip(storage_order(y)) {
                let c = kx.as_bytes().cmp(ky.as_bytes()).then_with(|| jsonb_element_cmp(&x[kx], &y[ky]));
                if c.is_ne() {
                    return c;
                }
            }
            Ordering::Equal
        }
        _ => jsonb_rank(a).cmp(&jsonb_rank(b)),
    }
}

/// jsonb's order of two whole values, which jsonb `<`, `=` and `order by` use. A scalar is stored as an array of one
/// marked "raw scalar", which sorts before a real array of the same length; so the empty array sorts before every
/// scalar, null included, and any other array after them (PG: jsonb_util.c compareJsonbContainers).
pub(super) fn jsonb_cmp(a: &Value, b: &Value) -> Ordering {
    match (a, b) {
        (Value::Object(_), Value::Object(_)) | (Value::Array(_), Value::Array(_)) => jsonb_element_cmp(a, b),
        (Value::Object(_), _) => Ordering::Greater,
        (_, Value::Object(_)) => Ordering::Less,
        (Value::Array(x), _) => {
            if x.is_empty() {
                Ordering::Less
            } else {
                Ordering::Greater
            }
        }
        (_, Value::Array(y)) => {
            if y.is_empty() {
                Ordering::Greater
            } else {
                Ordering::Less
            }
        }
        _ => jsonb_element_cmp(a, b),
    }
}

/// `list @> '[item]'::jsonb` for a scalar item: the list is an array holding it at its top level.
fn jsonb_contains(list: Option<&Value>, item: &Value) -> bool {
    list.and_then(Value::as_array).is_some_and(|l| l.iter().any(|v| jsonb_element_cmp(v, item).is_eq()))
}

fn has_nul(value: &Value) -> bool {
    match value {
        Value::String(s) => s.contains('\0'),
        Value::Array(items) => items.iter().any(has_nul),
        Value::Object(fields) => fields.iter().any(|(key, value)| key.contains('\0') || has_nul(value)),
        _ => false,
    }
}

/// A number as jsonb prints it: the decimal JavaScript sent, without an exponent (PG: numeric.c numeric_out).
fn numeric_text(n: f64) -> String {
    let text = number_text(n);
    let (sign, body) = text.strip_prefix('-').map_or(("", text.as_str()), |b| ("-", b));
    let (mantissa, exponent) = body.split_once('e').map_or((body, 0), |(m, e)| (m, e.parse::<i32>().unwrap_or(0)));
    let (int, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = format!("{int}{fraction}");
    let point = int.len() as i32 + exponent;
    let out = if point <= 0 {
        format!("0.{}{digits}", "0".repeat(-point as usize))
    } else if point as usize >= digits.len() {
        format!("{digits}{}", "0".repeat(point as usize - digits.len()))
    } else {
        format!("{}.{}", &digits[..point as usize], &digits[point as usize..])
    };
    format!("{sign}{out}")
}

/// jsonb's text of a value (PG: jsonb.c JsonbToCString, json.c escape_json).
pub(super) fn jsonb_out(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => numeric_text(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => {
            let mut out = String::with_capacity(s.len() + 2);
            out.push('"');
            for c in s.chars() {
                match c {
                    '"' => out.push_str("\\\""),
                    '\\' => out.push_str("\\\\"),
                    '\u{8}' => out.push_str("\\b"),
                    '\u{c}' => out.push_str("\\f"),
                    '\n' => out.push_str("\\n"),
                    '\r' => out.push_str("\\r"),
                    '\t' => out.push_str("\\t"),
                    c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
                    c => out.push(c),
                }
            }
            out.push('"');
            out
        }
        Value::Array(a) => format!("[{}]", a.iter().map(jsonb_out).collect::<Vec<_>>().join(", ")),
        Value::Object(m) => format!(
            "{{{}}}",
            storage_order(m)
                .into_iter()
                .map(|k| format!("{}: {}", jsonb_out(&Value::String(k.clone())), jsonb_out(&m[k])))
                .collect::<Vec<_>>()
                .join(", ")
        ),
    }
}

/// `value #>> '{}'`: a string's own text, any other value's jsonb text, and SQL null for JSON null.
fn jsonb_text(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        v => Some(jsonb_out(v)),
    }
}

/// `value ->> 'key'`.
fn member_text(v: Option<&Value>, key: &str) -> Option<String> {
    jsonb_text(v?.as_object()?.get(key))
}

/// `left(text, n)`: the first n characters.
fn left(text: &str, n: usize) -> String {
    text.chars().take(n).collect()
}

// ---- Postgres's casts -----------------------------------------------------------------------------------------

trait PgFloat {
    /// float8's order: NaN equals NaN and is above every other number (PG: float.c float8_cmp_internal).
    fn total_cmp_pg(self, other: f64) -> Ordering;
}
impl PgFloat for f64 {
    fn total_cmp_pg(self, other: f64) -> Ordering {
        match (self.is_nan(), other.is_nan()) {
            (true, true) => Ordering::Equal,
            (true, false) => Ordering::Greater,
            (false, true) => Ordering::Less,
            _ => self.partial_cmp(&other).unwrap(),
        }
    }
}

fn pg_space(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\r' | '\u{b}' | '\u{c}')
}

/// `text::double precision` (PG: float.c float8in).
fn float8(text: &str) -> AppResult<f64> {
    let t = text.trim_matches(pg_space);
    let lower = t.to_ascii_lowercase();
    let special = match lower.trim_start_matches(['+', '-']) {
        "nan" if lower == "nan" => Some(f64::NAN),
        "inf" | "infinity" => Some(if lower.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY }),
        _ => None,
    };
    if let Some(n) = special {
        return Ok(n);
    }
    let decimal = !t.is_empty()
        && t.trim_start_matches(['+', '-']).starts_with(|c: char| c.is_ascii_digit() || c == '.')
        && t.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-'));
    match t.parse::<f64>() {
        Ok(n) if decimal && n.is_finite() => Ok(n),
        Ok(_) if decimal => Err(sql_error(format!("\"{t}\" is out of range for type double precision"))),
        _ => Err(sql_error(format!("invalid input syntax for type double precision: \"{text}\""))),
    }
}

/// `text::boolean` (PG: bool.c parse_bool_with_len).
fn boolean(text: &str) -> AppResult<bool> {
    let t = text.trim_matches(pg_space).to_ascii_lowercase();
    let prefix = |word: &str, min: usize| t.len() >= min && word.starts_with(t.as_str());
    if prefix("true", 1) || prefix("yes", 1) || t == "on" || t == "1" {
        Ok(true)
    } else if prefix("false", 1) || prefix("no", 1) || prefix("off", 2) || t == "0" {
        Ok(false)
    } else {
        Err(sql_error(format!("invalid input syntax for type boolean: \"{text}\"")))
    }
}

/// `text::timestamptz` for the ISO forms the hub stores, as epoch milliseconds.
fn timestamptz(text: &str) -> AppResult<f64> {
    let ms = date_parse(text);
    if ms.is_nan() {
        return Err(sql_error(format!("invalid input syntax for type timestamp with time zone: \"{text}\"")));
    }
    Ok(ms + fractional_millisecond_carry(text))
}

fn has_offset(text: &str) -> bool {
    static OFFSET: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    OFFSET.get_or_init(|| regex::Regex::new(r"(Z|[+-][0-9]{2}:[0-9]{2})$").unwrap()).is_match(text)
}

/// The epoch milliseconds of a date or datetime text: an offset is honoured, and a date or a floating datetime is
/// UTC. TS: databaseQuery.ts:22 instantSql.
fn instant_of(text: &str) -> AppResult<f64> {
    let ms = instant_ms(text);
    if ms.is_nan() {
        return Err(sql_error(format!("invalid input syntax for type timestamp: \"{text}\"")));
    }
    Ok(ms + fractional_millisecond_carry(text))
}

/// PostgreSQL rounds the fractional second to microseconds before the view floors to milliseconds.
/// Date.parse already supplied the truncated milliseconds, so add only the carry.
fn fractional_millisecond_carry(text: &str) -> f64 {
    let Some((_, fraction)) = text.split_once('.') else { return 0.0 };
    let digits = fraction.bytes().take_while(u8::is_ascii_digit).count();
    if digits <= 6 {
        return 0.0;
    }
    let micros = (format!("0.{}", &fraction[..digits]).parse::<f64>().expect("decimal fraction") * 1_000_000.0)
        .round_ties_even();
    (micros / 1000.0).floor() - fraction[..3].parse::<f64>().expect("millisecond digits")
}

/// `to_timestamp(seconds)`, in microseconds since 1970 (PG: timestamp.c float8_timestamptz).
fn micros_of_seconds(seconds: f64) -> AppResult<i64> {
    if !seconds.is_finite() {
        return Err(sql_error("timestamp out of range"));
    }
    // From the first Julian day to the end of 294276 AD (PG: datatype/timestamp.h, DATETIME_MIN_JULIAN and
    // TIMESTAMP_END_JULIAN, in seconds from 1970).
    if !(-210_866_803_200.0..9_224_318_016_000.0).contains(&seconds) {
        return Err(sql_error(format!("timestamp out of range: \"{}\"", printf_g(seconds))));
    }
    const PG_EPOCH: f64 = 946_684_800.0;
    let micros = ((seconds - PG_EPOCH) * 1e6).round_ties_even();
    // Postgres keeps microseconds from 2000 and these from 1970, which do not fit near the end of its range. Such a
    // day is past what the day of a zone is worked out for here either (zone_day), so it is refused the same way.
    (micros as i64).checked_add(946_684_800_000_000).ok_or_else(|| sql_error("timestamp out of range"))
}

/// C's `printf("%g", x)` for a finite number: six significant digits, in exponent form below 1e-4 or from 1e6.
fn printf_g(x: f64) -> String {
    let e = format!("{x:.5e}");
    let (mantissa, exponent) = e.split_once('e').unwrap_or((&e, "0"));
    let exponent: i32 = exponent.parse().unwrap_or(0);
    let trim =
        |t: &str| if t.contains('.') { t.trim_end_matches('0').trim_end_matches('.').to_owned() } else { t.to_owned() };
    if (-4..6).contains(&exponent) {
        trim(&format!("{x:.*}", (5 - exponent) as usize))
    } else {
        let sign = if exponent < 0 { '-' } else { '+' };
        format!("{}e{sign}{:02}", trim(mantissa), exponent.abs())
    }
}

/// What float8 arithmetic raises when finite numbers give an infinite result (PG: float.h float_overflow_error).
fn overflow() -> AppError {
    sql_error("value out of range: overflow")
}

/// `sum(x::double precision)`: float8pl over the values, which refuses to overflow (PG: float.h float8_pl).
fn pg_sum(numbers: &[f64]) -> AppResult<f64> {
    let mut sum = numbers[0];
    for &x in &numbers[1..] {
        let next = sum + x;
        if next.is_infinite() && !sum.is_infinite() && !x.is_infinite() {
            return Err(overflow());
        }
        sum = next;
    }
    Ok(sum)
}

/// `avg(x::double precision)`: the sum over the count, through float8_accum, which also keeps the sum of squares
/// and refuses when either overflows (PG: float.c float8_accum, float8_avg).
fn pg_average(numbers: &[f64]) -> AppResult<f64> {
    let (mut n, mut sx, mut sxx) = (0.0f64, 0.0f64, 0.0f64);
    for &x in numbers {
        let (old_n, old_sx) = (n, sx);
        n += 1.0;
        sx += x;
        if old_n > 0.0 {
            let tmp = x * n - sx;
            sxx += tmp * tmp / (n * old_n);
            if sx.is_infinite() || sxx.is_infinite() {
                if !old_sx.is_infinite() && !x.is_infinite() {
                    return Err(overflow());
                }
                sxx = f64::NAN;
            }
        } else if x.is_infinite() || x.is_nan() {
            sxx = f64::NAN;
        }
    }
    Ok(sx / n)
}

/// The calendar day of an instant in a time zone, `to_char(... at time zone zone, 'YYYY-MM-DD')`.
fn zone_day(micros: i64, zone: &jiff::tz::TimeZone) -> AppResult<String> {
    let at = jiff::Timestamp::from_microsecond(micros).map_err(|_| sql_error("timestamp out of range"))?;
    let date = at.to_zoned(zone.clone()).date();
    Ok(format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day()))
}

// ---- The request ----------------------------------------------------------------------------------------------

/// How a sort column is worked out from a row, and the SQL type it has. TS: databaseQuery.ts:181-221
#[derive(Clone)]
enum Column {
    /// A choice or a person, by its label, lower case.
    Label(String),
    /// A list of choices or people, by their labels joined with ", ".
    Labels(String),
    /// A date, by its start's instant.
    Date(String),
    /// A list kept as jsonb.
    Jsonb(String),
    Number(String),
    Checkbox(String),
    Text(String),
    /// A nested view's place in the tree: hierarchyOrder, or [order].
    Tree,
    Order,
    Id,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Text,
    Double,
    Boolean,
    Jsonb,
    Doubles,
}

impl Column {
    fn kind(&self) -> Kind {
        match self {
            Column::Label(_) | Column::Labels(_) | Column::Text(_) | Column::Id => Kind::Text,
            Column::Date(_) | Column::Number(_) | Column::Order => Kind::Double,
            Column::Checkbox(_) => Kind::Boolean,
            Column::Jsonb(_) => Kind::Jsonb,
            Column::Tree => Kind::Doubles,
        }
    }
}

/// A sort key: SQL null, or a value of its column's type.
#[derive(Clone, Debug)]
enum Key {
    Null,
    Text(String),
    Double(f64),
    Bool(bool),
    Jsonb(Value),
    Doubles(Vec<Option<f64>>),
}

impl Key {
    fn is_null(&self) -> bool {
        matches!(self, Key::Null)
    }

    /// Two keys of one column, neither null.
    fn cmp(&self, other: &Key) -> Ordering {
        match (self, other) {
            (Key::Text(a), Key::Text(b)) => a.as_bytes().cmp(b.as_bytes()),
            (Key::Double(a), Key::Double(b)) => a.total_cmp_pg(*b),
            (Key::Bool(a), Key::Bool(b)) => a.cmp(b),
            (Key::Jsonb(a), Key::Jsonb(b)) => jsonb_cmp(a, b),
            // PG: arrayfuncs.c array_cmp: element by element, a null element above any other, then the shorter first.
            (Key::Doubles(a), Key::Doubles(b)) => a
                .iter()
                .zip(b)
                .map(|(x, y)| match (x, y) {
                    (None, None) => Ordering::Equal,
                    (None, Some(_)) => Ordering::Greater,
                    (Some(_), None) => Ordering::Less,
                    (Some(x), Some(y)) => x.total_cmp_pg(*y),
                })
                .find(|c| c.is_ne())
                .unwrap_or_else(|| a.len().cmp(&b.len())),
            _ => Ordering::Equal,
        }
    }

    /// `a is not distinct from b`.
    fn same(&self, other: &Key) -> bool {
        match (self.is_null(), other.is_null()) {
            (true, true) => true,
            (false, false) => self.cmp(other).is_eq(),
            _ => false,
        }
    }

    /// The key as `jsonb_build_array` writes it.
    fn json(&self) -> Value {
        match self {
            Key::Null => Value::Null,
            Key::Text(s) => json!(s),
            Key::Double(n) if n.is_finite() => js_number(*n),
            Key::Double(n) => json!(number_text(*n)),
            Key::Bool(b) => json!(b),
            Key::Jsonb(v) => v.clone(),
            Key::Doubles(v) => Value::Array(v.iter().map(|n| n.map_or(Value::Null, js_number)).collect()),
        }
    }
}

/// A cursor's key as a parameter of its column's type: `$n::text`, `$n::double precision` and so on.
/// TS: databaseQuery.ts:247-251
fn key_param(v: &Value, kind: Kind) -> AppResult<Key> {
    if v.is_null() {
        return Ok(Key::Null);
    }
    // postgres.js sends a number or a string as its text, and a list as an array literal.
    let text = |v: &Value| match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => number_text(n.as_f64().unwrap_or(f64::NAN)),
        Value::Bool(b) => b.to_string(),
        v => jsonb_out(v),
    };
    Ok(match kind {
        Kind::Text => Key::Text(text(v)),
        Kind::Double => Key::Double(match v {
            Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
            v => float8(&text(v))?,
        }),
        Kind::Boolean => match v {
            Value::Bool(b) => Key::Bool(*b),
            v => Key::Bool(boolean(&text(v))?),
        },
        Kind::Jsonb => Key::Jsonb(v.clone()),
        Kind::Doubles => match v {
            Value::Array(items) => Key::Doubles(
                items
                    .iter()
                    .map(|n| match n {
                        Value::Null => Ok(None),
                        // An element of the array literal, which the cast reads as text: so "1" is 1.
                        n => float8(&text(n)).map(Some),
                    })
                    .collect::<AppResult<_>>()?,
            ),
            v => return Err(sql_error(format!("malformed array literal: \"{}\"", text(v)))),
        },
    })
}

/// Node's `Buffer.from(text, 'base64url')`: either alphabet, padding optional, stopping at the first `=` and skipping
/// any other character.
fn base64_lenient(text: &str) -> Vec<u8> {
    let mut sextets = Vec::new();
    for c in text.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        sextets.push(v);
    }
    let mut out = Vec::with_capacity(sextets.len() * 3 / 4);
    for chunk in sextets.chunks(4) {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, &s)| n | (u32::from(s) << (18 - 6 * i)));
        let bytes = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
        out.extend_from_slice(&bytes[..chunk.len().saturating_sub(1)]);
    }
    out
}

/// One view request over one database's rows.
struct View<'a> {
    /// The properties, each with its result type as its type (a formula of numbers is a number).
    properties: Vec<Value>,
    request: &'a Value,
    today: String,
    zone: std::cell::RefCell<Option<jiff::tz::TimeZone>>,
    nested: bool,
}

impl View<'_> {
    fn property(&self, id: &str) -> Option<&Value> {
        self.properties.iter().find(|p| field(p, "id") == id)
    }

    fn ty(&self, id: &str) -> &str {
        self.property(id).map_or("", |p| string(field(p, "type")))
    }

    /// TS: hub/server/engine/databaseQuery.ts:75-148. PostgreSQL casts these JSON parameters
    /// during planning, even with no matching rows. A constant group can stop planning later arms.
    fn check_filter_casts(&self, filter: &Value) -> AppResult<Option<bool>> {
        let op = string(field(filter, "op"));
        if op == "and" || op == "or" {
            let and = op == "and";
            let mut constant = Some(and);
            for child in field(filter, "filters").as_array().map(Vec::as_slice).unwrap_or(&[]) {
                match self.check_filter_casts(child)? {
                    Some(value) if value != and => return Ok(Some(value)),
                    None => constant = None,
                    _ => {}
                }
            }
            return Ok(constant);
        }
        let ty = self.ty(string(field(filter, "propertyId")));
        let value = field(filter, "value");
        let raw = match op {
            "any_of" | "none_of" | "contains" | "not_contains" if LIST_TYPES.contains(&ty) => Some(value),
            "equals" | "not_equals" | "gt" | "gte" | "lt" | "lte" => {
                let operand = filter_operand(ty, value);
                operand.filter(|v| ty != "date" || !v.is_string())
            }
            _ => None,
        };
        if raw.is_some_and(has_nul) {
            return Err(sql_error("unsupported Unicode escape sequence"));
        }
        Ok(None)
    }

    fn zone(&self) -> AppResult<jiff::tz::TimeZone> {
        if let Some(z) = self.zone.borrow().as_ref() {
            return Ok(z.clone());
        }
        let name = self.request.get("timeZone").filter(|v| !v.is_null()).map_or("UTC", string);
        let zone = tz_db().get(name).map_err(|_| sql_error(format!("time zone \"{name}\" not recognized")))?;
        *self.zone.borrow_mut() = Some(zone.clone());
        Ok(zone)
    }

    /// `expression(id)`: the cell, SQL null when missing or JSON null, and a date's start. TS: databaseQuery.ts:66
    fn expression<'r>(&self, row: &'r Value, id: &str) -> Option<&'r Value> {
        let value = cell(row, id).filter(|v| !v.is_null())?;
        if self.ty(id) == "date" {
            value.as_object()?.get("start")
        } else {
            Some(value)
        }
    }

    /// The calendar day a value falls on for the viewer. TS: databaseQuery.ts:54 dayOf
    fn day_of(&self, text: Option<String>, epoch: bool) -> AppResult<Option<String>> {
        let Some(text) = text else { return Ok(None) };
        if epoch {
            let micros = micros_of_seconds(float8(&text)? / 1000.0)?;
            return zone_day(micros, &self.zone()?).map(Some);
        }
        if has_offset(&text) {
            let micros = (timestamptz(&text)? as i64) * 1000;
            return zone_day(micros, &self.zone()?).map(Some);
        }
        Ok(Some(left(&text, 10)))
    }

    /// A filter on one row, in SQL's three values: `None` is null. TS: databaseQuery.ts:75-149
    fn test(&self, f: &Value, row: &Value) -> AppResult<Option<bool>> {
        let op = string(field(f, "op"));
        if op == "and" || op == "or" {
            let and = op == "and";
            let mut unknown = false;
            for f in field(f, "filters").as_array().map(Vec::as_slice).unwrap_or(&[]) {
                match self.test(f, row)? {
                    Some(b) if b != and => return Ok(Some(b)),
                    None => unknown = true,
                    _ => {}
                }
            }
            return Ok(if unknown { None } else { Some(and) });
        }
        let id = string(field(f, "propertyId"));
        let ty = self.ty(id);
        let e = self.expression(row, id);
        let value = field(f, "value");
        match op {
            "empty" => return Ok(Some(empty(e))),
            "not_empty" => return Ok(Some(!empty(e))),
            "any_of" | "none_of" => {
                let ids = value.as_array().map(Vec::as_slice).unwrap_or(&[]);
                let any = ids.iter().any(|id| {
                    if LIST_TYPES.contains(&ty) {
                        jsonb_contains(e, id)
                    } else {
                        jsonb_text(e).is_some_and(|t| Some(t.as_str()) == id.as_str())
                    }
                });
                return Ok(Some(if op == "any_of" { any } else { !any }));
            }
            _ => {}
        }
        if DAY_FILTER_OPS.contains(&op) {
            // Days compare as YYYY-MM-DD text.
            let day = self.day_of(jsonb_text(e), ty != "date")?;
            let days = value.as_f64().unwrap_or(f64::NAN);
            let today = self.today.as_str();
            let between = |low: &str, high: &str| day.as_deref().is_some_and(|d| d >= low && d <= high);
            return Ok(Some(match op {
                "within_past" => between(&add_days(today, -days)?, today),
                "within_next" => between(today, &add_days(today, days)?),
                "before_today" => day.as_deref().is_some_and(|d| d < today),
                "after_today" => day.as_deref().is_some_and(|d| d > today),
                _ => between(today, today),
            }));
        }
        if op == "contains" || op == "not_contains" {
            let hit = if LIST_TYPES.contains(&ty) {
                jsonb_contains(e, value)
            } else {
                // position(lower($v) in lower(text)) > 0, so the empty text is in every value.
                let needle = pg_lower(&key_text(value));
                jsonb_text(e).is_some_and(|t| pg_lower(&t).contains(&needle))
            };
            return Ok(Some(if op == "contains" { hit } else { !hit }));
        }
        if ty == "date" {
            if let Some(start) = filter_operand(ty, value).and_then(Value::as_str) {
                if is_day(start) {
                    // A day compares with the day each value falls on, so 10 October matches 10:00 that day.
                    let day = self.day_of(jsonb_text(e), false)?;
                    return Ok(compare(op, day.as_deref().map(str::as_bytes), Some(start.as_bytes()), |a, b| a.cmp(b)));
                }
                let at = jsonb_text(e).map(|t| instant_of(&t)).transpose()?;
                return Ok(compare(op, at, Some(instant_ms(start)), |a, b| a.total_cmp_pg(b)));
            }
        }
        let value = filter_operand(ty, value).filter(|v| !v.is_null());
        Ok(compare(op, e, value, jsonb_cmp))
    }

    /// The sort columns, the view's own sorts first. TS: databaseQuery.ts:181-221
    fn columns(&self) -> AppResult<Vec<(Column, bool)>> {
        let sorts = sorts_of(self.request)?;
        let mut columns: Vec<(Column, bool)> = sorts
            .iter()
            .map(|s| {
                let id = string(field(s, "propertyId")).to_owned();
                let desc = field(s, "direction") == "desc";
                let column = match self.ty(&id) {
                    "select" | "status" | "created_by" | "edited_by" => Column::Label(id),
                    "person" | "multi_select" => Column::Labels(id),
                    "date" => Column::Date(id),
                    "number" | "created_time" | "edited_time" => Column::Number(id),
                    "checkbox" => Column::Checkbox(id),
                    "files" | "relation" => Column::Jsonb(id),
                    _ => Column::Text(id),
                };
                (column, desc)
            })
            .collect();
        if self.nested {
            columns.push((Column::Tree, false));
        }
        if columns.is_empty() {
            columns.push((Column::Order, false));
        }
        columns.push((Column::Id, false));
        Ok(columns)
    }

    /// `labelled(id, text)`: the label a choice or person has in this view, or the text itself, lower case.
    fn label(&self, id: &str, text: Option<String>) -> Option<String> {
        let text = text?;
        let labels = self.request.get("labels").and_then(|l| l.get(id)).filter(|v| !v.is_null());
        let label = labels.and_then(Value::as_object).and_then(|l| jsonb_text(l.get(&text)));
        Some(pg_lower(&label.unwrap_or(text)))
    }

    /// One row's key for one column. `values` is the row whose values sort it: in a nested view with sorts, the
    /// root of its tree, so a tree stays together.
    fn key(&self, column: &Column, row: &Value, values: &Value) -> AppResult<Key> {
        Ok(match column {
            Column::Label(id) => self.label(id, jsonb_text(cell(values, id))).map_or(Key::Null, Key::Text),
            Column::Labels(id) => {
                let items = cell(values, id).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
                let labels: Vec<String> = items.iter().filter_map(|v| self.label(id, jsonb_text(Some(v)))).collect();
                if labels.is_empty() {
                    Key::Null
                } else {
                    Key::Text(labels.join(", "))
                }
            }
            Column::Date(id) => match member_text(cell(values, id), "start") {
                Some(t) => Key::Double(instant_of(&t)?),
                None => Key::Null,
            },
            Column::Jsonb(id) => self.expression(values, id).map_or(Key::Null, |v| Key::Jsonb(v.clone())),
            Column::Number(id) => match jsonb_text(cell(values, id)) {
                Some(t) => Key::Double(float8(&t)?),
                None => Key::Null,
            },
            Column::Checkbox(id) => match jsonb_text(cell(values, id)) {
                Some(t) => Key::Bool(boolean(&t)?),
                None => Key::Null,
            },
            Column::Text(id) => jsonb_text(cell(values, id)).map_or(Key::Null, Key::Text),
            Column::Tree => match row.get("hierarchyOrder") {
                None => Key::Doubles(vec![jsonb_text(row.get("order")).map(|t| float8(&t)).transpose()?]),
                // translate(hierarchyOrder::text, '[]', '{}')::double precision[]
                Some(Value::Array(items)) => Key::Doubles(
                    items
                        .iter()
                        .map(|v| match v {
                            Value::Null => Ok(None),
                            Value::Number(_) => float8(&jsonb_out(v)).map(Some),
                            v => Err(sql_error(format!(
                                "invalid input syntax for type double precision: {}",
                                jsonb_out(v)
                            ))),
                        })
                        .collect::<AppResult<_>>()?,
                ),
                Some(v) => return Err(sql_error(format!("malformed array literal: \"{}\"", jsonb_out(v)))),
            },
            Column::Order => match jsonb_text(row.get("order")) {
                Some(t) => Key::Double(float8(&t)?),
                None => Key::Null,
            },
            Column::Id => Key::Text(string(field(row, "_id")).to_owned()),
        })
    }
}

/// `doc #> array['values', id]`.
fn cell<'r>(row: &'r Value, id: &str) -> Option<&'r Value> {
    row.get("values")?.as_object()?.get(id)
}

/// `(e is null or e = 'null' or e = '""' or e = '[]')`. TS: databaseQuery.ts:74
fn empty(e: Option<&Value>) -> bool {
    match e {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => s.is_empty(),
        Some(Value::Array(a)) => a.is_empty(),
        _ => false,
    }
}

/// A filter value as postgres.js sends it to `$n::text`.
fn key_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => number_text(n.as_f64().unwrap_or(f64::NAN)),
        v => jsonb_out(v),
    }
}

fn is_day(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

fn filter_operand<'a>(ty: &str, value: &'a Value) -> Option<&'a Value> {
    if ty == "date" && value.is_object() {
        value.get("start")
    } else {
        Some(value)
    }
}

/// `a OP b` for the comparison filters: equals is `is not distinct from`, not_equals `is distinct from`, and the
/// rest null when either side is.
fn compare<T>(op: &str, a: Option<T>, b: Option<T>, cmp: impl Fn(T, T) -> Ordering) -> Option<bool> {
    match (op, a, b) {
        ("equals", None, None) => Some(true),
        ("not_equals", None, None) => Some(false),
        ("equals", None, _) | ("equals", _, None) => Some(false),
        ("not_equals", None, _) | ("not_equals", _, None) => Some(true),
        (_, None, _) | (_, _, None) => None,
        (op, Some(a), Some(b)) => {
            let c = cmp(a, b);
            Some(match op {
                "equals" => c.is_eq(),
                "not_equals" => c.is_ne(),
                "gt" => c.is_gt(),
                "gte" => c.is_ge(),
                "lt" => c.is_lt(),
                _ => c.is_le(),
            })
        }
    }
}

/// The calendar day `days` after (or before, when negative) a YYYY-MM-DD day. TS: databaseQuery.ts:35 addDays
fn add_days(day: &str, days: f64) -> AppResult<String> {
    let start = date_parse(&format!("{day}T00:00:00Z"));
    let invalid = || type_error("Invalid time value");
    if start.is_nan() || days.is_nan() {
        return Err(invalid());
    }
    // setUTCDate(getUTCDate() + days) keeps the time of day and makes the day a whole number.
    let start = start as i64;
    let first = start.div_euclid(86_400_000);
    let (y, m, d) = super::js::civil_date(first);
    let target = (d as f64 + days).trunc();
    let ms = (civil_days(y, m, 1) as f64 + target - 1.0) * 86_400_000.0 + start.rem_euclid(86_400_000) as f64;
    let iso = to_iso_string(ms).ok_or_else(invalid)?;
    Ok(left(&iso, 10))
}

/// `request.sorts ?? []`.
fn sorts_of(request: &Value) -> AppResult<&[Value]> {
    match request.get("sorts") {
        None | Some(Value::Null) => Ok(&[]),
        Some(Value::Array(s)) => Ok(s),
        Some(_) => Err(type_error("(request.sorts ?? []).map is not a function")),
    }
}

/// The group a value falls in: text cut to groupTextLimit, and each item of a list as text cut the same way.
/// TS: databaseQuery.ts:27 groupKeySql
fn group_value(v: Option<&Value>) -> Option<Value> {
    match v? {
        Value::String(s) => Some(json!(left(s, GROUP_TEXT_LIMIT))),
        Value::Array(items) => Some(Value::Array(
            items
                .iter()
                .map(|i| jsonb_text(Some(i)).map_or(Value::Null, |t| json!(left(&t, GROUP_TEXT_LIMIT))))
                .collect(),
        )),
        v => Some(v.clone()),
    }
}

/// The view's fingerprint, which its cursors carry. TS: databaseQuery.ts:229-242
fn fingerprint(database_id: &str, request: &Value) -> String {
    let mut m = Map::new();
    m.insert("databaseId".into(), json!(database_id));
    for k in ["filters", "sorts", "search", "timeZone", "dateRange", "nested"] {
        if let Some(v) = request.get(k) {
            m.insert(k.into(), v.clone());
        }
    }
    let hash = Sha256::digest(stable_serialize(&Value::Object(m)).as_bytes());
    hash.iter().map(|b| format!("{b:02x}")).collect::<String>()[..20].to_owned()
}

/// The keys a cursor resumes after, checked against the view's columns. TS: databaseQuery.ts:243-268
fn cursor_keys(cursor: &str, fingerprint: &str, columns: &[(Column, bool)]) -> AppResult<Vec<Value>> {
    let invalid = || bad("Invalid view cursor");
    let text = String::from_utf8_lossy(&base64_lenient(cursor)).into_owned();
    let parsed: Value = serde_json::from_str(&text).map_err(|_| invalid())?;
    if parsed.get("fingerprint").and_then(Value::as_str) != Some(fingerprint) {
        return Err(invalid());
    }
    let keys = parsed.get("keys").and_then(Value::as_array).ok_or_else(invalid)?;
    if keys.len() != columns.len() {
        return Err(invalid());
    }
    for (v, (column, _)) in keys.iter().zip(columns) {
        // A cursor from before a sort's key type changed (dates were text) is refused, not sent to SQL.
        let wrong = match column.kind() {
            Kind::Double => !v.is_null() && !v.is_number(),
            Kind::Text => !v.is_null() && !v.is_string(),
            _ => false,
        };
        if wrong {
            return Err(invalid());
        }
    }
    Ok(keys.clone())
}

/// Whether a row's keys come after a cursor's, in the view's order with nulls first both ways.
fn after(keys: &[Key], cursor: &[Key], columns: &[(Column, bool)]) -> bool {
    (0..columns.len()).any(|i| {
        keys[..i].iter().zip(&cursor[..i]).all(|(k, c)| k.same(c))
            && if cursor[i].is_null() {
                !keys[i].is_null()
            } else {
                !keys[i].is_null() && {
                    let c = keys[i].cmp(&cursor[i]);
                    if columns[i].1 {
                        c.is_lt()
                    } else {
                        c.is_gt()
                    }
                }
            }
    })
}

/// The view's order: column by column, nulls first both ways.
fn order(a: &[Key], b: &[Key], columns: &[(Column, bool)]) -> Ordering {
    for ((a, b), (_, desc)) in a.iter().zip(b).zip(columns) {
        let c = match (a.is_null(), b.is_null()) {
            (true, true) => Ordering::Equal,
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
            _ if *desc => b.cmp(a),
            _ => a.cmp(b),
        };
        if c.is_ne() {
            return c;
        }
    }
    Ordering::Equal
}

/// A request for a page of a view, checked.
struct Asked<'a> {
    database_id: &'a str,
    request: &'a Value,
    v: View<'a>,
    filters: Option<&'a Value>,
    range: Option<&'a Value>,
    search: Option<TsQuery>,
    columns: Vec<(Column, bool)>,
    fingerprint: String,
    cursor: Option<Vec<Key>>,
    row_ids: Option<HashSet<&'a str>>,
    limit: usize,
}

/// The rows a view matches, by their place in the table and in the view's order, and what it says of them all. Every page
/// of the view is cut from it.
struct Matched {
    rows: Vec<(usize, Vec<Key>)>,
    groups: Vec<(Option<Value>, usize)>,
    aggregates: Map<String, Value>,
}

/// A database view over `rows`, the database's rows (archived ones too; only the database's own are used).
/// `today` is the viewer's day when the request does not give one. TS: databaseQuery.ts compileDatabaseView and
/// runtime.ts:298-337 databaseView.
pub fn view(database_id: &str, properties: &Value, request: &Value, rows: &[Value], today: &str) -> AppResult<Value> {
    let asked = asked(database_id, properties, request, today)?;
    page_of(&asked, rows, &matched(&asked, rows)?)
}

fn asked<'a>(database_id: &'a str, properties: &Value, request: &'a Value, today: &str) -> AppResult<Asked<'a>> {
    validate_config(properties, request)?;
    let typed: Vec<Value> = properties
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .map(|p| {
            let mut p = p.clone();
            if p.is_object() {
                p["type"] = result_type(&p);
            }
            p
        })
        .collect();
    let v = View {
        properties: typed,
        request,
        today: request.get("today").filter(|t| !t.is_null()).map_or_else(|| today.to_owned(), key_text),
        zone: Default::default(),
        nested: truthy(request.get("nested")),
    };

    // The search, or none when it has no words. TS: databaseQuery.ts:150
    let search = match request.get("search") {
        Some(s) if truthy(Some(s)) => match s.as_str() {
            Some(s) => engine_query(s),
            None => return Err(type_error("text.toLowerCase is not a function")),
        },
        _ => None,
    };

    // The calendar range, checked once the filters are. TS: databaseQuery.ts:159-176
    let range = request.get("dateRange").filter(|r| truthy(Some(r)));
    if let Some(range) = range {
        let is_date = |id: Option<&Value>| v.properties.iter().any(|p| p.get("id") == id && field(p, "type") == "date");
        let text = |k: &str| super::database_shared::js_string(range.get(k));
        let (start, end) = (text("start"), text("end"));
        if !is_date(range.get("propertyId"))
            || (range.get("endPropertyId").is_some() && !is_date(range.get("endPropertyId")))
            || !is_day(&start)
            || !is_day(&end)
            || start.encode_utf16().cmp(end.encode_utf16()).is_gt()
        {
            return Err(bad("Invalid calendar range"));
        }
    }

    let columns = v.columns()?;
    let fingerprint = fingerprint(database_id, request);
    let cursor = match request.get("cursor") {
        Some(c) if truthy(Some(c)) => Some(match c.as_str() {
            Some(c) => cursor_keys(c, &fingerprint, &columns)?,
            None => return Err(bad("Invalid view cursor")),
        }),
        _ => None,
    };
    let row_ids = match request.get("rowIds") {
        Some(ids) if truthy(Some(ids)) => {
            static ID: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
            let id = ID.get_or_init(|| regex::Regex::new(r"^[a-z0-9]{31,37}$").unwrap());
            let Some(ids) = ids
                .as_array()
                .filter(|ids| ids.len() <= 500 && ids.iter().all(|i| i.as_str().is_some_and(|i| id.is_match(i))))
            else {
                return Err(bad("Invalid changed rows"));
            };
            Some(ids.iter().filter_map(Value::as_str).collect::<HashSet<_>>())
        }
        _ => None,
    };
    let limit = match request.get("limit") {
        None | Some(Value::Null) => 100.0,
        Some(l) => l.as_f64().unwrap_or(f64::NAN),
    };
    if !(limit.fract() == 0.0 && (1.0..=500.0).contains(&limit)) {
        return Err(bad("Page size must be 1–500"));
    }
    let limit = limit as usize;
    let filters = request.get("filters").filter(|f| truthy(Some(f)));
    if let Some(filter) = filters {
        v.check_filter_casts(filter)?;
    }
    // The cursor's keys are cast in SQL, once the request has been accepted, and only when they are used.
    let cursor = match (&row_ids, cursor) {
        (None, Some(keys)) => Some(
            keys.iter()
                .zip(&columns)
                .map(|(v, (column, _))| key_param(v, column.kind()))
                .collect::<AppResult<Vec<_>>>()?,
        ),
        _ => None,
    };
    Ok(Asked { database_id, request, v, filters, range, search, columns, fingerprint, cursor, row_ids, limit })
}

/// The rows the view matches, on whatever page. TS: databaseQuery.ts:150-180
fn matched(asked: &Asked, rows: &[Value]) -> AppResult<Matched> {
    let Asked { database_id, request, v, filters, range, search, columns, .. } = asked;
    let by_id: HashMap<&str, &Value> = rows.iter().map(|r| (string(field(r, "_id")), r)).collect();
    let mut filtered: Vec<(usize, Vec<Key>)> = Vec::new();
    for (place, row) in rows.iter().enumerate() {
        if field(row, "databaseId") != database_id || field(row, "archived") != &json!(false) {
            continue;
        }
        if let Some(f) = filters {
            if v.test(f, row)? != Some(true) {
                continue;
            }
        }
        if let Some(range) = range {
            let value = cell(row, string(field(range, "propertyId")));
            let start = member_text(value, "start");
            let end = match range.get("endPropertyId").and_then(Value::as_str) {
                Some(end) => member_text(cell(row, end), "start"),
                None => member_text(value, "end"),
            };
            let low = super::database_shared::js_string(range.get("start"));
            let high = super::database_shared::js_string(range.get("end"));
            let inside = start.as_deref().is_some_and(|s| left(s, 10) <= high)
                && end.or(start).is_some_and(|e| left(&e, 10) >= low);
            if !inside {
                continue;
            }
        }
        if let Some(q) = search {
            let text = jsonb_text(row.get("searchText")).unwrap_or_default();
            if !matches(&to_tsvector(&left(&text, SEARCH_INDEX_CHARS)), q) {
                continue;
            }
        }
        // In a nested view with sorts, a row sorts by its tree's root. TS: databaseQuery.ts:296-299
        let root = if v.nested && !sorts_of(request)?.is_empty() {
            row.get("ancestors")
                .and_then(|a| a.get(0))
                .and_then(|r| jsonb_text(Some(r)))
                .and_then(|r| by_id.get(r.as_str()).copied())
                .unwrap_or(row)
        } else {
            row
        };
        let keys = columns.iter().map(|(c, _)| v.key(c, row, root)).collect::<AppResult<Vec<_>>>()?;
        filtered.push((place, keys));
    }

    // Groups and totals cover every matching row. TS: databaseQuery.ts:271-286, 309-312
    let mut groups: Vec<(Option<Value>, usize)> = Vec::new();
    let group_by = request.get("groupBy").filter(|g| truthy(Some(g))).map(string);
    if let Some(id) = group_by {
        // jsonb's text is one text for each jsonb value, so it can stand for the value in `group by`.
        let mut seen: HashMap<Option<String>, usize> = HashMap::new();
        for (place, _) in &filtered {
            let value = group_value(cell(&rows[*place], id));
            let at = *seen.entry(value.as_ref().map(jsonb_out)).or_insert_with(|| {
                groups.push((value.clone(), 0));
                groups.len() - 1
            });
            groups[at].1 += 1;
        }
        // order by n desc, value, with SQL null last
        groups.sort_by(|(a, n), (b, m)| {
            m.cmp(n).then_with(|| match (a, b) {
                (None, None) => Ordering::Equal,
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(a), Some(b)) => jsonb_cmp(a, b),
            })
        });
    }
    let mut aggregates = Map::new();
    if let Some(totals) = request.get("totals").and_then(Value::as_object) {
        for (id, op) in totals {
            let cells = filtered.iter().map(|(place, _)| cell(&rows[*place], id));
            let value = if op == "count" {
                json!(cells.filter(|c| !empty(*c)).count())
            } else {
                let numbers =
                    cells.filter_map(|c| jsonb_text(c).map(|t| float8(&t))).collect::<AppResult<Vec<f64>>>()?;
                if numbers.is_empty() {
                    Value::Null
                } else {
                    let n = match string(op) {
                        "sum" => pg_sum(&numbers)?,
                        "average" => pg_average(&numbers)?,
                        "min" => numbers
                            .iter()
                            .copied()
                            .reduce(|m, x| if x.total_cmp_pg(m).is_lt() { x } else { m })
                            .unwrap(),
                        _ => numbers
                            .iter()
                            .copied()
                            .reduce(|m, x| if x.total_cmp_pg(m).is_gt() { x } else { m })
                            .unwrap(),
                    };
                    Key::Double(n).json()
                }
            };
            aggregates.insert(id.clone(), value);
        }
    }

    filtered.sort_by(|a, b| order(&a.1, &b.1, columns));
    Ok(Matched { rows: filtered, groups, aggregates })
}

/// The page asked for, of all that the view matches. TS: databaseQuery.ts:291-305
fn page_of(asked: &Asked, rows: &[Value], matched: &Matched) -> AppResult<Value> {
    let Asked { database_id, request, v, columns, fingerprint, cursor, row_ids, limit, .. } = asked;
    let (limit, Matched { rows: found, groups, aggregates }) = (*limit, matched);
    let mut page: Vec<&(usize, Vec<Key>)> = found
        .iter()
        .filter(|(place, keys)| match (row_ids, cursor) {
            (Some(ids), _) => ids.contains(string(field(&rows[*place], "_id"))),
            (None, Some(c)) => after(keys, c, columns),
            (None, None) => true,
        })
        .take(limit + 1)
        .collect();

    // TS: runtime.ts:304-336
    let more = page.len() > limit;
    page.truncate(limit);
    let mut out: Vec<Value> = page
        .iter()
        .map(|(place, keys)| {
            let mut row = rows[*place].clone();
            let keys = Value::Array(keys.iter().map(Key::json).collect());
            if let Some(m) = row.as_object_mut() {
                m.insert(if v.nested { "nestedKeys" } else { "sortKeys" }.into(), keys);
            }
            row
        })
        .collect();
    let cursor = more.then(|| {
        let last = &page[page.len() - 1].1;
        encode_cursor(fingerprint, &Value::Array(last.iter().map(Key::json).collect()))
    });
    if v.nested && !out.is_empty() {
        let mut ids: Vec<Value> = Vec::new();
        for r in &out {
            let ancestors = match r.get("ancestors") {
                None | Some(Value::Null) => vec![],
                Some(Value::Array(a)) => a.clone(),
                Some(a) => vec![a.clone()],
            };
            for a in ancestors {
                if !ids.contains(&a) {
                    ids.push(a);
                }
            }
        }
        let selected: HashSet<String> = out.iter().map(|r| string(field(r, "_id")).to_owned()).collect();
        let context: HashSet<&str> =
            ids.iter().filter_map(Value::as_str).filter(|id| !selected.contains(*id)).collect();
        let has_context = ids.iter().any(|id| id.as_str().is_none_or(|id| !selected.contains(id)));
        for row in rows {
            if context.contains(string(field(row, "_id")))
                && jsonb_text(row.get("databaseId")).as_deref() == Some(*database_id)
                && field(row, "archived") == &json!(false)
            {
                let mut row = row.clone();
                if let Some(m) = row.as_object_mut() {
                    m.insert("contextOnly".into(), json!(true));
                }
                out.push(row);
            }
        }
        // A context row sorts with the first row of its subtree. TS: runtime.ts:322-325
        for i in 0..out.len() {
            if out[i].get("contextOnly").is_none() {
                continue;
            }
            let id = out[i]["_id"].clone();
            let source = out.iter().find(|r| {
                r.get("contextOnly").is_none()
                    && r.get("ancestors").and_then(Value::as_array).is_some_and(|a| a.contains(&id))
            });
            if let Some(keys) = source.and_then(|s| s.get("nestedKeys")).and_then(Value::as_array) {
                let mut keys = keys[..keys.len().saturating_sub(2)].to_vec();
                keys.push(
                    out[i]
                        .get("hierarchyOrder")
                        .filter(|h| !h.is_null())
                        .cloned()
                        .unwrap_or_else(|| json!([field(&out[i], "order")])),
                );
                keys.push(id);
                if let Some(m) = out[i].as_object_mut() {
                    m.insert("nestedKeys".into(), Value::Array(keys));
                }
            }
        }
        if has_context {
            out.sort_by(|a, b| {
                let (a, b) = (row_keys(a, request), row_keys(b, request));
                let c = compare_keys(a.as_array().unwrap(), b.as_array().unwrap(), request);
                c.partial_cmp(&0.0).unwrap_or(Ordering::Equal)
            });
        }
        let parents: HashSet<&str> = rows
            .iter()
            .filter(|r| field(r, "databaseId") == database_id && field(r, "archived") == &json!(false))
            .filter_map(|r| r.get("parentId").and_then(Value::as_str))
            .collect();
        for row in &mut out {
            let has = parents.contains(string(field(row, "_id")));
            if let Some(m) = row.as_object_mut() {
                m.insert("hasChildren".into(), json!(has));
            }
        }
    }

    Ok(json!({
        "rows": out,
        "total": found.len(),
        "groups": groups.iter().take(GROUP_LIMIT).map(|(value, n)| json!({"value": value, "count": n})).collect::<Vec<_>>(),
        "groupsTotal": groups.len(),
        "groupsTruncated": groups.len() > GROUP_LIMIT,
        "aggregates": aggregates,
        "cursor": cursor,
        "fingerprint": fingerprint,
    }))
}

fn rows_of(database_id: &str) -> AppResult<IndexRange> {
    Ok(Index::get(Table::DatabaseRows, "by_databaseId")?.eq("databaseId", json!(database_id)))
}

/// A database's rows, archived ones too, as a view reads them. Walking by_databaseId pins the read to the
/// database (`id:<databaseId>`), as the hub's databaseView does. Call it only after the database's ACL check.
pub(crate) fn database_rows(r: &Read, database_id: &str) -> AppResult<Vec<Value>> {
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    Ok(r.walk(&rows_of(database_id)?, Order::Asc, None)?
        .visible_take(&anyone, &|_: &Viewer, _: &krnl_store::Doc| true, usize::MAX)
        .into_iter()
        .map(|d| Value::Object(Visible::into_inner(d)))
        .collect())
}

/// One table's rows, read once for all the pages of it that one request asks for. Any page is cut from all the rows. The
/// calls run one after another (`rpc::by_table`), and the first of them reads the rows.
#[derive(Default)]
pub(crate) struct SharedTable(RefCell<Held>);

#[derive(Default)]
struct Held {
    /// With the table they are of.
    rows: Option<(String, Rc<Vec<Value>>)>,
    /// The last view of them worked out, and what it was asked for.
    view: Option<(String, Rc<Matched>)>,
}

/// A view of a database, on today's date in UTC when the request gives none. Call it only after the database's ACL check,
/// also when another call has read the rows. TS: runtime.ts:298 databaseView
pub(crate) fn database_view(
    r: &Read,
    shared: Option<&SharedTable>,
    database_id: &str,
    properties: &Value,
    request: &Value,
) -> AppResult<Value> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis();
    let today = to_iso_string(now as f64).map(|t| left(&t, 10)).unwrap_or_default();
    let Some(shared) = shared else {
        return view(database_id, properties, request, &database_rows(r, database_id)?, &today);
    };
    let asked = asked(database_id, properties, request, &today)?;
    let mut all = request.clone();
    if let Some(all) = all.as_object_mut() {
        all.retain(|k, _| k != "cursor" && k != "limit");
    }
    let of = stable_serialize(&json!([database_id, properties, all, today]));
    let mut held = shared.0.borrow_mut();
    let rows = match &held.rows {
        Some((table, rows)) if table == database_id => {
            // Reads nothing. It notes that this answer too depends on the table's rows.
            r.walk(&rows_of(database_id)?, Order::Asc, None)?;
            rows.clone()
        }
        _ => {
            *held = Held::default();
            let rows = Rc::new(database_rows(r, database_id)?);
            // Rows that could not all be loaded fail this call, and each other call finds that out for itself.
            if r.is_whole() {
                held.rows = Some((database_id.to_owned(), rows.clone()));
            }
            rows
        }
    };
    let matched = match &held.view {
        Some((view, matched)) if *view == of => matched.clone(),
        _ => {
            let matched = Rc::new(matched(&asked, &rows)?);
            if held.rows.is_some() {
                held.view = Some((of, matched.clone()));
            }
            matched
        }
    };
    page_of(&asked, &rows, &matched)
}

#[cfg(test)]
mod tests {
    use super::super::database_values::error_text;
    use super::*;
    use krnl_store::test_support::test_dir;

    /// A row as the oracle wrote it: its id, or its id with what the view added.
    /// TS: krnl/tools/database-oracle/view.mts:239-249
    fn projected(row: &Value, stored: &[Value], request: &Value) -> Value {
        let extras = ["sortKeys", "nestedKeys", "hasChildren", "contextOnly"];
        let id = field(row, "_id");
        let doc = stored.iter().find(|s| field(s, "_id") == id).expect("a stored row");
        let mut plain = row.as_object().unwrap().clone();
        plain.retain(|k, _| !extras.contains(&k.as_str()));
        assert_eq!(&Value::Object(plain), doc, "row {id} is not its stored document");
        let plain_keys = !truthy(request.get("nested"))
            && sorts_of(request).unwrap_or(&[]).is_empty()
            && row.get("sortKeys") == Some(&json!([field(doc, "order"), id]));
        let mut added = Map::new();
        for (k, v) in row.as_object().unwrap() {
            if extras.contains(&k.as_str()) && !(plain_keys && k == "sortKeys") {
                added.insert(k.clone(), v.clone());
            }
        }
        if added.is_empty() {
            id.clone()
        } else {
            added.insert("_id".into(), id.clone());
            Value::Object(added)
        }
    }

    #[test]
    fn database_views_match_typescript() {
        let file: Value = serde_json::from_str(include_str!("view_cases.json")).unwrap();
        let database_id = string(&file["databaseId"]);
        let rows = file["rows"].as_array().unwrap();
        let mut mismatches = 0;
        let cases = file["cases"].as_array().unwrap();
        for (i, case) in cases.iter().enumerate() {
            let request = &case["request"];
            let actual = view(database_id, &file["properties"], request, rows, "2026-10-09").map(|mut out| {
                let projected: Vec<Value> =
                    out["rows"].as_array().unwrap().iter().map(|r| projected(r, rows, request)).collect();
                out["rows"] = Value::Array(projected);
                out
            });
            let actual = actual.map_err(|e| error_text(&e));
            let expected = match case.get("error") {
                Some(e) => Err(string(e).to_owned()),
                None => Ok(case["ok"].clone()),
            };
            if actual != expected {
                mismatches += 1;
                if mismatches <= 30 {
                    eprintln!("view case {i} {request}:\n  expected {expected:?}\n  got      {actual:?}");
                }
            }
        }
        eprintln!("views: {} oracle cases, {mismatches} mismatches", cases.len());
        assert_eq!(mismatches, 0, "view oracle mismatches");
    }

    #[test]
    fn jsonb_orders_values_as_postgres_does() {
        let order = [
            json!([]),
            json!(null),
            json!(""),
            json!("a"),
            json!(-1),
            json!(2.5),
            json!(false),
            json!(true),
            json!([null]),
            json!([[]]),
            json!([1, 2]),
            json!({}),
            json!({"b": 1}),
            json!({"a": 1, "b": 1}),
        ];
        for (i, a) in order.iter().enumerate() {
            for (j, b) in order.iter().enumerate() {
                assert_eq!(jsonb_cmp(a, b), i.cmp(&j), "{a} against {b}");
            }
        }
        assert_eq!(jsonb_cmp(&json!(1), &json!(1.0)), Ordering::Equal);
        // Objects of as many pairs compare key by key in storage order: shorter keys first.
        assert_eq!(jsonb_cmp(&json!({"aa": 1, "b": 2}), &json!({"a": 1, "zz": 2})), Ordering::Greater);
        assert_eq!(
            jsonb_out(&json!({"bb": [1, "x\n"], "a": 1e21, "c": 1.5e-7})),
            r#"{"a": 1000000000000000000000, "c": 0.00000015, "bb": [1, "x\n"]}"#
        );
    }

    #[test]
    fn casts_refuse_what_postgres_refuses() {
        assert_eq!(float8(" 2.5 ").unwrap(), 2.5);
        assert!(float8("1e400").is_err());
        assert!(float8("abc").is_err());
        assert!(float8("-Infinity").unwrap().is_infinite());
        assert!(boolean("Yes").unwrap());
        assert!(!boolean("of").unwrap());
        assert!(boolean("o").is_err());
        assert_eq!(add_days("2026-03-01", -1.0).unwrap(), "2026-02-28");
        assert_eq!(add_days("2026-10-09", 3650.0).unwrap(), "2036-10-06");
        assert!(add_days("2026-13-01", 1.0).is_err());
        let message = |r: AppResult<f64>| r.map_err(|e| error_text(&e));
        assert_eq!(message(pg_sum(&[1e308, 1e308])), Err("value out of range: overflow".into()));
        assert_eq!(message(pg_average(&[1e200, -1e200])), Err("value out of range: overflow".into()));
        assert_eq!(message(pg_average(&[1.0, 2.0])), Ok(1.5));
        assert_eq!(
            micros_of_seconds(1e13).map_err(|e| error_text(&e)),
            Err("timestamp out of range: \"1e+13\"".into())
        );
        assert!(micros_of_seconds(9_223_500_000_000.0 - 1.0).is_err());
        assert_eq!(printf_g(123456.0), "123456");
        assert_eq!(printf_g(1234567.0), "1.23457e+06");
        assert_eq!(printf_g(-0.00012), "-0.00012");
        assert_eq!(printf_g(0.5), "0.5");
        // A nested cursor's path is an array literal, whose elements the cast reads as text.
        assert!(
            matches!(key_param(&json!(["1", 2.5, null]), Kind::Doubles).unwrap(), Key::Doubles(d) if d == [Some(1.0), Some(2.5), None])
        );
    }

    #[test]
    fn a_view_reads_its_database_and_an_announcement_wakes_it() {
        use krnl_store::Store;

        let dir = test_dir("krnl-database-query-");
        let store = Store::open_for_test(&dir.path().join("krnl.db"), &[7u8; 32]).unwrap();
        let workspace = krnl_core::new_id(Table::Workspaces);
        let database = krnl_core::new_id(Table::Databases);
        let other = krnl_core::new_id(Table::Databases);
        let properties = json!([{ "id": "n", "name": "N", "type": "number" }]);
        let ids: Vec<String> = store
            .write(|w| {
                let mut ids = Vec::new();
                for (db, n, archived) in [(&database, 2, false), (&database, 1, false), (&database, 3, true), (&other, 0, false)] {
                    let doc = json!({
                        "workspaceId": workspace, "databaseId": db, "values": { "n": n }, "order": n, "archived": archived,
                        "searchText": "", "sequence": n, "createdBy": "m", "editedBy": "m", "editedAt": 0,
                    });
                    ids.push(w.insert(Table::DatabaseRows, doc.as_object().unwrap().clone())?);
                }
                Ok(ids)
            })
            .unwrap();
        let request = json!({ "sorts": [{ "propertyId": "n", "direction": "asc" }], "totals": { "n": "sum" } });
        let (out, reads) = store
            .read_tracked(|r| {
                database_view(r, None, &database, &properties, &request).map_err(|e| anyhow::anyhow!(e.to_string()))
            })
            .unwrap();
        let shown: Vec<&Value> = out["rows"].as_array().unwrap().iter().map(|r| &r["_id"]).collect();
        assert_eq!(shown, [&json!(ids[1]), &json!(ids[0])]);
        assert_eq!(out["aggregates"], json!({ "n": 3 }));
        assert!(reads.0.get(&format!("id:{database}")).is_some_and(|t| t.contains("databaseRows")), "{reads:?}");
        let row = store.read(|r| r.get(Table::DatabaseRows, &ids[0])).unwrap().unwrap();
        let (_, writes) = store.write_tracked(|w| w.announce(Table::DatabaseRows, &row)).unwrap();
        assert!(writes.0.get(&format!("id:{database}")).is_some_and(|t| t.contains("databaseRows")), "{writes:?}");
        assert!(writes.0.contains_key(&format!("ws:{workspace}")), "{writes:?}");
    }
}
