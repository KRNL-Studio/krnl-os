//! Pure database helpers, ported from hub/shared/databases.ts.

use base64::Engine;
use serde_json::{json, Map, Value};
use std::sync::OnceLock;

use super::js::{date_parse, js_len, js_number, js_number_text, js_slice, js_trim, number_in, to_iso_string, truthy};

pub const PROPERTY_TYPES: &[&str] = &[
    "title",
    "text",
    "number",
    "select",
    "multi_select",
    "status",
    "date",
    "person",
    "checkbox",
    "url",
    "email",
    "phone",
    "files",
    "created_time",
    "created_by",
    "edited_time",
    "edited_by",
    "unique_id",
    "relation",
    "rollup",
    "formula",
];
pub const ROLLUP_OPERATIONS: &[&str] =
    &["count", "count_values", "sum", "average", "min", "max", "earliest", "latest", "percent_checked"];
pub const FILTER_OPS: &[&str] = &[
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
    "within_past",
    "within_next",
    "before_today",
    "after_today",
    "is_today",
];
pub const DAY_FILTER_OPS: &[&str] = &["within_past", "within_next", "before_today", "after_today", "is_today"];
pub const VALUELESS_FILTER_OPS: &[&str] = &["empty", "not_empty", "before_today", "after_today", "is_today"];
pub const DATABASE_NAME_MAX: usize = 200;
pub const DATABASE_DESCRIPTION_MAX: usize = 5000;
pub const ICON_MAX: usize = 32;
pub const GROUP_LIMIT: usize = 200;
pub const GROUP_TEXT_LIMIT: usize = 200;
pub const JOIN_MAX: usize = 5;

pub(super) fn field<'a>(v: &'a Value, key: &str) -> &'a Value {
    v.get(key).unwrap_or(&Value::Null)
}
pub(super) fn string(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
pub(super) fn includes(items: &[&str], v: &Value) -> bool {
    v.as_str().is_some_and(|v| items.contains(&v))
}
pub fn computed(ty: &Value) -> bool {
    includes(&["rollup", "formula"], ty)
}
pub fn automatic(ty: &Value) -> bool {
    includes(&["created_time", "created_by", "edited_time", "edited_by", "unique_id", "rollup", "formula"], ty)
}
pub fn result_type(p: &Value) -> Value {
    match string(field(p, "type")) {
        "formula" => {
            p.pointer("/settings/formula/resultType").filter(|v| !v.is_null()).cloned().unwrap_or(json!("text"))
        }
        "rollup" => {
            json!(if includes(&["earliest", "latest"], p.pointer("/settings/rollup/operation").unwrap_or(&Value::Null))
            {
                "date"
            } else {
                "number"
            })
        }
        _ => field(p, "type").clone(),
    }
}

/// Only the app's client groups by it today (shared/databases.ts groupId); the view's own groups cut text in
/// database_query.rs. Kept for the oracle test that checks it against today's code.
#[allow(dead_code)]
pub fn group_key(value: Option<&Value>) -> Value {
    let cut = |s: &str| Value::String(s.chars().take(GROUP_TEXT_LIMIT).collect());
    match value {
        Some(Value::String(s)) => cut(s),
        Some(Value::Array(v)) => Value::Array(v.iter().map(|v| cut(string(v))).collect()),
        _ => value.cloned().unwrap_or(Value::Null),
    }
}

/// JavaScript's shortest decimal, using the shared helper and its exponent thresholds.
pub(super) fn number_text(n: f64) -> String {
    if n.is_nan() {
        return "NaN".into();
    }
    if n.is_infinite() {
        return if n < 0.0 { "-Infinity" } else { "Infinity" }.into();
    }
    if n == 0.0 {
        return "0".into();
    }
    let raw = js_number_text(n.abs());
    let (base, exp) = raw.split_once(['e', 'E']).map_or((raw.as_str(), 0), |(b, e)| (b, e.parse::<i32>().unwrap()));
    let point = base.find('.').unwrap_or(base.len()) as i32;
    let digits: String = base.chars().filter(|&c| c != '.').collect();
    let zeros = digits.bytes().take_while(|&b| b == b'0').count();
    let digits = digits[zeros..].trim_end_matches('0');
    let exponent = point + exp - zeros as i32 - 1;
    let even = even_tie(n.abs(), digits, exponent);
    let digits = even.as_deref().unwrap_or(digits);
    let sign = if n < 0.0 { "-" } else { "" };
    if !(-6..21).contains(&exponent) {
        let tail = if digits.len() > 1 { format!(".{}", &digits[1..]) } else { String::new() };
        format!("{sign}{}{tail}e{}{exponent}", &digits[..1], if exponent >= 0 { "+" } else { "" })
    } else if exponent < 0 {
        format!("{sign}0.{}{}", "0".repeat((-exponent - 1) as usize), digits)
    } else {
        let point = (exponent + 1) as usize;
        if point >= digits.len() {
            format!("{sign}{digits}{}", "0".repeat(point - digits.len()))
        } else {
            format!("{sign}{}.{}", &digits[..point], &digits[point..])
        }
    }
}

/// Number::toString picks the even last digit when two shortest digit strings are equally close to n (ECMA-262
/// Number::toString step 5). Rust's shortest form does not: 217909303260967.125 prints as ...967.13, JS as ...967.12.
/// Returns the even digits when n sits exactly halfway between the two and the even one still reads back as n.
fn even_tie(n: f64, digits: &str, exponent: i32) -> Option<String> {
    let k = digits.len();
    if !digits.ends_with(['1', '3', '5', '7', '9']) {
        return None;
    }
    let exact = format!("{n:.1100e}");
    let (mantissa, exact_exp) = exact.split_once('e')?;
    if exact_exp.parse::<i32>().ok()? != exponent {
        return None;
    }
    let exact: String = mantissa.chars().filter(|&c| c != '.').collect();
    if exact.len() <= k || exact[k..].trim_end_matches('0') != "5" {
        return None;
    }
    let floor = &exact[..k];
    let mut even = floor.to_string();
    if floor.ends_with(['1', '3', '5', '7']) {
        let last = floor.as_bytes()[k - 1];
        even.pop();
        even.push((last + 1) as char);
    } else if floor.ends_with('9') {
        return None;
    }
    let back = format!("{}.{}0e{exponent}", &even[..1], &even[1..]).parse::<f64>().ok()?;
    (back == n && even != digits).then_some(even)
}

pub(super) fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => number_text(n.as_f64().unwrap()),
        Some(Value::Array(a)) => {
            a.iter().map(|v| if v.is_null() { String::new() } else { js_string(Some(v)) }).collect::<Vec<_>>().join(",")
        }
        Some(v @ Value::Object(_)) => number_in(v).map_or_else(|| "[object Object]".into(), number_text),
    }
}

fn array_index(s: &str) -> Option<u32> {
    let n = s.parse::<u32>().ok()?;
    (n != u32::MAX && n.to_string() == s).then_some(n)
}
pub(super) fn ordered_keys(m: &Map<String, Value>, stable: bool) -> Vec<&str> {
    let mut keys: Vec<_> = m.keys().map(String::as_str).collect();
    keys.sort_by(|a, b| match (array_index(a), array_index(b)) {
        (Some(a), Some(b)) => a.cmp(&b),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) if stable => a.encode_utf16().cmp(b.encode_utf16()),
        _ => std::cmp::Ordering::Equal,
    });
    keys
}

/// JSON.stringify, including integer keys before other keys and JavaScript number text.
pub(super) fn stringify(v: &Value, stable: bool) -> String {
    if let Some(n) = number_in(v) {
        return if n.is_finite() { number_text(n) } else { "null".into() };
    }
    match v {
        Value::Array(a) => format!("[{}]", a.iter().map(|v| stringify(v, stable)).collect::<Vec<_>>().join(",")),
        Value::Object(m) => format!(
            "{{{}}}",
            ordered_keys(m, stable)
                .iter()
                .map(|k| format!("{}:{}", serde_json::to_string(k).unwrap(), stringify(&m[*k], stable)))
                .collect::<Vec<_>>()
                .join(",")
        ),
        _ => serde_json::to_string(v).unwrap(),
    }
}
pub fn stable_serialize(v: &Value) -> String {
    stringify(v, true)
}

fn decimal_parts(n: f64) -> (String, String) {
    let s = number_text(n.abs());
    let (base, exp) = s.split_once('e').map_or((s.as_str(), 0), |(b, e)| (b, e.parse::<i32>().unwrap()));
    let point = base.find('.').unwrap_or(base.len()) as i32 + exp;
    let digits: String = base.chars().filter(|&c| c != '.').collect();
    if point <= 0 {
        ("0".into(), format!("{}{digits}", "0".repeat((-point) as usize)))
    } else if point as usize >= digits.len() {
        (format!("{digits}{}", "0".repeat(point as usize - digits.len())), String::new())
    } else {
        (digits[..point as usize].into(), digits[point as usize..].into())
    }
}

// TS: hub/shared/databases.ts:235. Intl rounds decimal digits half away from zero.
fn intl_number(n: f64, currency: Option<&str>) -> String {
    let symbol = currency.map_or("", |c| if c == "$" { "$" } else { "₹" });
    let sign = if n.is_sign_negative() && !n.is_nan() { "-" } else { "" };
    if !n.is_finite() {
        return format!("{sign}{symbol}{}", if n.is_nan() { "NaN" } else { "∞" });
    }
    let places = if currency.is_some() { 2 } else { 3 };
    let (whole, mut fraction) = decimal_parts(n);
    while fraction.len() <= places {
        fraction.push('0');
    }
    let up = fraction.as_bytes()[places] >= b'5';
    let mut digits = format!("{whole}{}", &fraction[..places]).into_bytes();
    if up {
        let mut carry = true;
        for d in digits.iter_mut().rev() {
            if *d == b'9' {
                *d = b'0';
            } else {
                *d += 1;
                carry = false;
                break;
            }
        }
        if carry {
            digits.insert(0, b'1');
        }
    }
    let at = digits.len() - places;
    let mut fraction = String::from_utf8(digits[at..].to_vec()).unwrap();
    if currency.is_none() {
        fraction.truncate(fraction.trim_end_matches('0').len());
    }
    let whole = std::str::from_utf8(&digits[..at]).unwrap();
    let mut grouped = String::new();
    for (i, c) in whole.chars().enumerate() {
        let remaining = whole.len() - i;
        if i > 0
            && (remaining == 3
                || (remaining > 3 && (remaining - 3).is_multiple_of(if currency == Some("$") { 3 } else { 2 })))
        {
            grouped.push(',');
        }
        grouped.push(c);
    }
    format!("{sign}{symbol}{grouped}{}", if fraction.is_empty() { String::new() } else { format!(".{fraction}") })
}

/// `Number(n.toPrecision(12))` for a finite n. Rust's formatting is exact, as toPrecision is, but rounds an exact
/// tie to even, where toPrecision takes the larger digits: (100000000000.5 * 100).toPrecision(12) ends in 1.
fn to_precision_12(n: f64) -> f64 {
    // A double has at most 767 significant digits, so this is its exact value.
    let exact = format!("{:.766e}", n.abs());
    let (mantissa, exponent) = exact.split_once('e').unwrap();
    let digits = mantissa.replace('.', "");
    let (head, rest) = digits.split_at(12);
    if !(rest.starts_with('5') && rest[1..].bytes().all(|b| b == b'0')) {
        return format!("{n:.11e}").parse().unwrap();
    }
    let up = head.parse::<u64>().unwrap() + 1;
    let up: f64 = format!("{up}e{}", exponent.parse::<i32>().unwrap() - 11).parse().unwrap();
    if n < 0.0 {
        -up
    } else {
        up
    }
}

pub(super) fn display_number(value: f64, property: Option<&Value>) -> String {
    let settings = property.map(|p| field(p, "settings")).unwrap_or(&Value::Null);
    if property.is_some_and(|p| field(p, "type") == "number") {
        match string(field(settings, "format")) {
            "percent" => {
                let value = value * 100.0;
                // TS: hub/shared/databases.ts:234, Number(value.toPrecision(12)).
                let rounded = if value.is_finite() { to_precision_12(value) } else { value };
                return format!("{}%", number_text(rounded));
            }
            "currency" => return intl_number(value, Some(string(field(settings, "currency")))),
            "comma" => return intl_number(value, None),
            _ => {}
        }
    }
    number_text(value)
}

pub fn display_value(value: Option<&Value>, property: Option<&Value>) -> String {
    let Some(value) = value.filter(|v| !v.is_null()) else { return String::new() };
    let options = property.and_then(|p| p.pointer("/settings/options")).and_then(Value::as_array);
    let label = |v: &Value| {
        options
            .and_then(|o| o.iter().find(|o| field(o, "id") == v))
            .and_then(|o| o.get("name"))
            .filter(|v| !v.is_null())
    };
    match value {
        Value::Bool(b) => if *b { "Yes" } else { "No" }.into(),
        Value::Array(a) => a
            .iter()
            .map(|v| {
                let v = label(v).unwrap_or(v);
                if v.is_null() {
                    String::new()
                } else {
                    js_string(Some(v))
                }
            })
            .collect::<Vec<_>>()
            .join(", "),
        Value::Object(_) if number_in(value).is_none() => format!(
            "{}{}",
            js_string(value.get("start")),
            if truthy(value.get("end")) { format!(" → {}", js_string(value.get("end"))) } else { String::new() }
        ),
        Value::Number(n) if property.is_some_and(|p| field(p, "type") == "number") => {
            display_number(n.as_f64().unwrap(), property)
        }
        _ => js_string(Some(label(value).unwrap_or(value))),
    }
}

pub fn valid_date(value: Option<&Value>) -> bool {
    static DATE: OnceLock<regex::Regex> = OnceLock::new();
    let Some(s) = value.and_then(Value::as_str) else { return false };
    if !DATE
        .get_or_init(|| {
            regex::Regex::new(
                r"^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]+)?)?(Z|[+-][0-9]{2}:[0-9]{2})?)?$",
            )
            .unwrap()
        })
        .is_match(s)
        || !date_parse(s).is_finite()
    {
        return false;
    }
    to_iso_string(date_parse(&format!("{}T00:00:00Z", &s[..10]))).is_some_and(|iso| iso[..10] == s[..10])
}

pub fn parse_cell(text: &str, p: &Value, options: &Value) -> Result<Value, String> {
    if computed(field(p, "type")) {
        let mut p = p.clone();
        p["type"] = result_type(&p);
        // A formula whose result type is "formula" recurses until JavaScript runs out of stack.
        if field(&p, "type") == "formula" {
            return Err("Maximum call stack size exceeded".into());
        }
        return parse_cell(text, &p, options);
    }
    let ty = string(field(p, "type"));
    if js_trim(text).is_empty() {
        return Ok(if ty == "title" { json!("Untitled") } else { Value::Null });
    }
    let name = js_string(p.get("name"));
    if ty == "number" {
        static PLAIN: OnceLock<regex::Regex> = OnceLock::new();
        if truthy(options.get("strict"))
            && !PLAIN
                .get_or_init(|| {
                    regex::Regex::new(r"^[+-]?[₹$]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?%?$").unwrap()
                })
                .is_match(js_trim(text))
        {
            return Err(format!("{name} needs a plain number such as 1.5 or 7000. \"{}\" can be read more than one way: use a dot for decimals and no commas or spaces.", js_slice(js_trim(text), 40)));
        }
        let cleaned: String = text
            .chars()
            .filter(|&c| !['₹', '$', ',', '%'].contains(&c) && !js_trim(&c.to_string()).is_empty())
            .collect();
        let n = if let Some(digits) = cleaned.strip_prefix("0x").or_else(|| cleaned.strip_prefix("0X")) {
            parse_radix(digits, 16)
        } else if let Some(digits) = cleaned.strip_prefix("0b").or_else(|| cleaned.strip_prefix("0B")) {
            parse_radix(digits, 2)
        } else if let Some(digits) = cleaned.strip_prefix("0o").or_else(|| cleaned.strip_prefix("0O")) {
            parse_radix(digits, 8)
        } else {
            cleaned.parse::<f64>().unwrap_or(f64::NAN)
        };
        if cleaned.is_empty() || !n.is_finite() {
            return Err(format!("{name} needs a number"));
        }
        return Ok(js_number(if text.contains('%') { n / 100.0 } else { n }));
    }
    if ty == "checkbox" {
        // TS: hub/shared/databases.ts:275. A non-unicode /i regex folds ASCII letters only, so compare that way
        // (to_lowercase would read the Kelvin sign as k).
        let is = |words: &[&str]| words.iter().any(|w| text.eq_ignore_ascii_case(w));
        if !is(&["true", "false", "yes", "no", "1", "0", "checked", "unchecked"]) {
            return Err(format!("{name} needs Yes or No"));
        }
        return Ok(json!(is(&["true", "yes", "1", "checked"])));
    }
    if ty == "date" {
        static ARROW: OnceLock<regex::Regex> = OnceLock::new();
        let parts: Vec<_> = ARROW.get_or_init(|| regex::Regex::new(r"[\t\n\v\f\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*→[\t\n\v\f\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*").unwrap()).split(text).collect();
        let mut out = json!({"start":parts[0]});
        if let Some(end) = parts.get(1).filter(|s| !s.is_empty()) {
            out["end"] = json!(end);
        }
        return Ok(out);
    }
    let opts = p.pointer("/settings/options").and_then(Value::as_array);
    let option = |s: &str| {
        let s = js_trim(s);
        opts.and_then(|opts| opts.iter().find(|o| field(o, "name") == s || field(o, "id") == s))
            .and_then(|o| o.get("id"))
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or(json!(s))
    };
    Ok(match ty {
        "relation" => json!(text.split(',').map(js_trim).filter(|s| !s.is_empty()).collect::<Vec<_>>()),
        "multi_select" => Value::Array(
            join_known(
                &text.split(',').map(str::to_owned).collect::<Vec<_>>(),
                |s| opts.is_some_and(|o| o.iter().any(|o| field(o, "name") == s)),
                ",",
            )
            .iter()
            .map(|s| option(s))
            .collect(),
        ),
        "person" | "files" => Value::Array(text.split(',').map(option).collect()),
        "select" | "status" => option(text),
        _ => json!(text),
    })
}
/// `Number("0x…")` (and 0b, 0o): the whole integer, rounded once to the nearest double, ties to even. Each
/// digit is `bits` bits; the first 125 or more bits are kept exactly and any later nonzero bit is folded
/// into the lowest, which rounds as the whole number would.
fn parse_radix(s: &str, radix: u32) -> f64 {
    if s.is_empty() {
        return f64::NAN;
    }
    let bits = radix.trailing_zeros();
    let (mut top, mut shift, mut sticky) = (0u128, 0i32, false);
    for c in s.chars() {
        let Some(d) = c.to_digit(radix) else { return f64::NAN };
        if top >> (128 - bits) == 0 {
            top = (top << bits) | u128::from(d);
        } else {
            shift += bits as i32;
            sticky |= d != 0;
        }
    }
    (top | u128::from(sticky)) as f64 * 2f64.powi(shift)
}

pub fn join_known(pieces: &[String], known: impl Fn(&str) -> bool, separator: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < pieces.len() {
        let take = (2..=JOIN_MAX.min(pieces.len() - i))
            .rev()
            .find(|n| known(js_trim(&pieces[i..i + n].join(separator))))
            .unwrap_or(1);
        let joined = pieces[i..i + take].join(separator);
        let name = js_trim(&joined);
        if !name.is_empty() {
            out.push(name.to_owned());
        }
        i += take;
    }
    out
}
pub fn instant_ms(s: &str) -> f64 {
    let bytes = s.as_bytes();
    if s.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes.iter().enumerate().all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
    {
        return date_parse(&format!("{s}T00:00:00Z"));
    }
    static OFFSET: OnceLock<regex::Regex> = OnceLock::new();
    if OFFSET.get_or_init(|| regex::Regex::new(r"(Z|[+-][0-9]{2}:[0-9]{2})$").unwrap()).is_match(s) {
        date_parse(s)
    } else {
        date_parse(&format!("{s}Z"))
    }
}

pub fn row_keys(row: &Value, request: &Value) -> Value {
    let nested = truthy(request.get("nested"));
    if nested && truthy(row.get("nestedKeys")) {
        return field(row, "nestedKeys").clone();
    }
    if !nested && truthy(row.get("sortKeys")) {
        return field(row, "sortKeys").clone();
    }
    let sorts = request.get("sorts").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
    let mut values: Vec<_> = if sorts.is_empty() {
        vec![field(row, "order").clone()]
    } else {
        sorts
            .iter()
            .map(|s| {
                let v = field(field(row, "values"), string(field(s, "propertyId")));
                if v.is_object() {
                    js_number(instant_ms(string(field(v, "start"))))
                } else {
                    v.clone()
                }
            })
            .collect()
    };
    if nested {
        if sorts.is_empty() {
            values.clear();
        }
        values.push(
            row.get("hierarchyOrder").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| json!([field(row, "order")])),
        );
    }
    values.push(field(row, "_id").clone());
    Value::Array(values)
}
pub fn compare_cell(a: &Value, b: &Value) -> f64 {
    if let (Some(a), Some(b)) = (number_in(a), number_in(b)) {
        return a - b;
    }
    match (a, b) {
        (Value::Array(a), Value::Array(b)) => {
            if a.len() != b.len() {
                return a.len() as f64 - b.len() as f64;
            }
            for (a, b) in a.iter().zip(b) {
                let c = compare_cell(a, b);
                if c != 0.0 {
                    return c;
                }
            }
            0.0
        }
        (Value::String(a), Value::String(b)) => {
            for (a, b) in a.chars().zip(b.chars()) {
                if a != b {
                    return f64::from(a as u32) - f64::from(b as u32);
                }
            }
            js_len(a) as f64 - js_len(b) as f64
        }
        (Value::Bool(a), Value::Bool(b)) => f64::from(u8::from(*a)) - f64::from(u8::from(*b)),
        _ => match stable_serialize(a).encode_utf16().cmp(stable_serialize(b).encode_utf16()) {
            std::cmp::Ordering::Less => -1.0,
            std::cmp::Ordering::Equal => 0.0,
            std::cmp::Ordering::Greater => 1.0,
        },
    }
}
pub fn compare_keys(a: &[Value], b: &[Value], request: &Value) -> f64 {
    let length = a.len();
    for (i, a) in a.iter().enumerate() {
        let b = b.get(i).unwrap_or(&Value::Null);
        if !a.is_object() && !a.is_array() && a == b {
            continue;
        }
        if a.is_null() || b.is_null() {
            return if a.is_null() { -1.0 } else { 1.0 };
        }
        if truthy(request.get("nested")) && i + 2 == length {
            if let (Some(left), Some(right)) = (a.as_array(), b.as_array()) {
                for (a, b) in left.iter().zip(right) {
                    let (a, b) = (a.as_f64().unwrap_or(f64::NAN), b.as_f64().unwrap_or(f64::NAN));
                    if a != b {
                        return a - b;
                    }
                }
                if left.len() != right.len() {
                    return left.len() as f64 - right.len() as f64;
                }
                continue;
            }
        }
        let c = compare_cell(a, b);
        if c != 0.0 {
            return if request.get("sorts").and_then(|v| v.get(i)).is_some_and(|s| field(s, "direction") == "desc") {
                -c
            } else {
                c
            };
        }
    }
    0.0
}
pub fn encode_cursor(fingerprint: &str, keys: &Value) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(stringify(&json!({"fingerprint":fingerprint,"keys":keys}), false).as_bytes())
}

#[cfg(test)]
pub(super) mod oracle {
    use super::*;
    pub fn decode(v: &Value) -> Value {
        if v.get("$undefined") == Some(&json!(true)) {
            return Value::Null;
        }
        if let Some(s) = v.get("$number").and_then(Value::as_str) {
            return js_number(s.parse().unwrap_or(f64::NAN));
        }
        match v {
            Value::Array(a) => Value::Array(a.iter().map(decode).collect()),
            Value::Object(m) => Value::Object(
                m.iter()
                    .filter(|(_, v)| v.get("$undefined") != Some(&json!(true)))
                    .map(|(k, v)| (k.clone(), decode(v)))
                    .collect(),
            ),
            _ => v.clone(),
        }
    }
    pub fn argument(args: &Value, i: usize) -> Option<Value> {
        args.get(i).filter(|v| v.get("$undefined") != Some(&json!(true))).map(decode)
    }
    pub fn float(v: &Value) -> f64 {
        v.get("$number").and_then(Value::as_str).map_or_else(|| v.as_f64().unwrap(), |s| s.parse().unwrap_or(f64::NAN))
    }
    /// Undoes the file's packing (see krnl/tools/database-oracle/cases.mts): shared fixtures, long runs of
    /// one piece of text, and long arrays of one value.
    fn unpack(v: &Value, fixtures: &Value) -> Value {
        if let Some(name) = v.get("$fixture").and_then(Value::as_str) {
            return unpack(&fixtures[name], fixtures);
        }
        if let Some(piece) = v.get("$repeat").and_then(Value::as_str) {
            let times = v["times"].as_u64().unwrap() as usize;
            return json!(format!("{}{}{}", string(field(v, "head")), piece.repeat(times), string(field(v, "tail"))));
        }
        if let Some(item) = v.get("$fill") {
            return Value::Array(vec![unpack(item, fixtures); v["times"].as_u64().unwrap() as usize]);
        }
        match v {
            Value::Array(a) => Value::Array(a.iter().map(|v| unpack(v, fixtures)).collect()),
            Value::Object(m) => Value::Object(m.iter().map(|(k, v)| (k.clone(), unpack(v, fixtures))).collect()),
            _ => v.clone(),
        }
    }
    pub fn check(module: &str, run: impl Fn(&str, &Value) -> Option<Result<Value, String>>) {
        let file: Value = serde_json::from_str(include_str!("database_cases.json")).unwrap();
        let fixtures = &file["fixtures"];
        let cases = file["cases"].as_array().unwrap();
        let mut checked = 0;
        let mut mismatches = 0;
        for (i, case) in cases.iter().enumerate() {
            let Some(actual) = run(string(field(case, "fn")), &unpack(field(case, "args"), fixtures)) else {
                continue;
            };
            checked += 1;
            let expected = if let Some(error) = case.get("error") {
                Err(string(&unpack(error, fixtures)).to_owned())
            } else {
                Ok(unpack(field(case, "ok"), fixtures))
            };
            if actual != expected {
                mismatches += 1;
                eprintln!("{module} case {i}, {}: expected {expected:?}, got {actual:?}", field(case, "fn"));
            }
        }
        assert!(checked > 0, "no {module} oracle cases ran");
        eprintln!("{module}: {checked} oracle cases, {mismatches} mismatches");
        assert_eq!(mismatches, 0, "{module} oracle mismatches");
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    /// Number("0x…") rounds the whole integer once; adding a digit at a time rounds at each step.
    #[test]
    fn a_long_radix_number_rounds_once_as_javascript_does() {
        assert_eq!(parse_radix("7ae69ecf7a3bdab", 16), 553496270701051300.0);
        assert_eq!(parse_radix(&"f".repeat(40), 16), 1.461501637330903e48);
        assert_eq!(parse_radix(&"1".repeat(60), 2), 1152921504606847000.0);
        assert_eq!(parse_radix(&format!("1{}1", "0".repeat(13)), 16), 72057594037927940.0);
        assert_eq!(parse_radix(&"f".repeat(300), 16), f64::INFINITY);
        assert!(parse_radix("12g", 16).is_nan());
    }
    #[test]
    fn database_shared_matches_typescript() {
        oracle::check("shared", |name, args| {
            let a = oracle::argument(args, 0).unwrap_or(Value::Null);
            let b = oracle::argument(args, 1).unwrap_or(Value::Null);
            let c = oracle::argument(args, 2).unwrap_or(Value::Null);
            Some(Ok(match name {
                "propertyTypes" => json!(PROPERTY_TYPES),
                "rollupOperations" => json!(ROLLUP_OPERATIONS),
                "filterOps" => json!(FILTER_OPS),
                "dayFilterOps" => json!(DAY_FILTER_OPS),
                "valuelessFilterOps" => json!(VALUELESS_FILTER_OPS),
                "DATABASE_NAME_MAX" => json!(DATABASE_NAME_MAX),
                "DATABASE_DESCRIPTION_MAX" => json!(DATABASE_DESCRIPTION_MAX),
                "ICON_MAX" => json!(ICON_MAX),
                "groupLimit" => json!(GROUP_LIMIT),
                "groupTextLimit" => json!(GROUP_TEXT_LIMIT),
                "JOIN_MAX" => json!(JOIN_MAX),
                "computed" => json!(computed(&a)),
                "automatic" => json!(automatic(&a)),
                "resultType" => result_type(&a),
                "groupKey" => group_key(Some(&a)),
                "displayValue" => json!(if args[0].get("$number").is_some() {
                    display_number(oracle::float(&args[0]), Some(&b))
                } else {
                    display_value(Some(&a), Some(&b))
                }),
                "validDate" => json!(valid_date(Some(&a))),
                "instantMs" => js_number(instant_ms(string(&a))),
                "dateParse" => js_number(date_parse(string(&a))),
                "toIsoString" => match to_iso_string(oracle::float(&args[0])) {
                    Some(s) => json!(s),
                    None => return Some(Err("Invalid time value".into())),
                },
                "parseCell" => return Some(parse_cell(string(&a), &b, &c)),
                "joinKnown" => json!(join_known(
                    &a.as_array().unwrap().iter().map(|v| string(v).to_owned()).collect::<Vec<_>>(),
                    |s| b.as_array().unwrap().iter().any(|v| v == s),
                    string(&c)
                )),
                "rowKeys" => row_keys(&a, &b),
                "compareCell" => js_number(compare_cell(&a, &b)),
                "compareKeys" => js_number(compare_keys(a.as_array().unwrap(), b.as_array().unwrap(), &c)),
                "encodeCursor" => json!(encode_cursor(string(&a), &b)),
                "stableSerialize" => json!(stable_serialize(&a)),
                _ => return None,
            }))
        });
    }
}
