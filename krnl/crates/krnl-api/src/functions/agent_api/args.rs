//! An agent's arguments as today's agent API reads them (agentApi.ts:79-163): input over a limit is
//! refused naming the field and the limit, never cut, and a value a fixed set does not allow is
//! refused with what it may be.

use krnl_core::{AppError, AppResult};
use serde_json::{Map, Value};

use crate::functions::js::{js_len, js_trim};

/// The arguments of one call (TS `Args`).
pub type Args = Map<String, Value>;

/// The issue statuses, in the order the board shows them (TS `STATUS`).
pub const STATUS: [&str; 7] = ["triage", "backlog", "todo", "in_progress", "in_review", "done", "canceled"];

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

/// `n.toLocaleString('en-GB')` for a count: digits in threes, with commas.
pub(crate) fn count(n: usize) -> String {
    let digits = n.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// TS `fits`: `max` in UTF-16 units, as `length` counts.
pub(super) fn fits<'s>(k: &str, x: &'s str, max: usize) -> AppResult<&'s str> {
    let n = js_len(x);
    if n > max {
        return Err(bad(format!("{k} is {} characters; the limit is {}", count(n), count(max))));
    }
    Ok(x)
}

/// TS `fewer`: a list over its limit is refused, naming it and the limit, never cut.
pub fn fewer(k: &str, n: usize, max: usize) -> AppResult<()> {
    if n > max {
        return Err(bad(format!("{k} has {} items; the limit is {}", count(n), count(max))));
    }
    Ok(())
}

/// TS `str`: text a call may leave out; absent, null and "" all mean not given.
pub fn str<'a>(a: &'a Args, k: &str, max: usize) -> AppResult<Option<&'a str>> {
    match a.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.is_empty() => Ok(None),
        Some(Value::String(s)) => fits(k, s, max).map(Some),
        Some(_) => Err(bad(format!("{k} must be text"))),
    }
}

/// TS `optionalRef`: a reference a call may leave out, which must name something when given.
pub fn optional_ref<'a>(a: &'a Args, k: &str, max: usize) -> AppResult<Option<&'a str>> {
    match a.get(k) {
        None => Ok(None),
        Some(Value::String(s)) if !s.is_empty() => fits(k, s, max).map(Some),
        Some(_) => Err(bad(format!("{k} must name one; leave it out to name none"))),
    }
}

/// The default limit of `str`.
pub const TEXT_MAX: usize = 20000;

/// TS `need`.
pub fn need<'a>(a: &'a Args, k: &str) -> AppResult<&'a str> {
    str(a, k, TEXT_MAX)?.ok_or_else(|| bad(format!("{k} is required")))
}

/// TS `need` with its `max`.
pub fn need_max<'a>(a: &'a Args, k: &str, max: usize) -> AppResult<&'a str> {
    str(a, k, max)?.ok_or_else(|| bad(format!("{k} is required")))
}

/// TS `given`: absent, null and "" are not given.
pub fn given(x: Option<&Value>) -> bool {
    !matches!(x, None | Some(Value::Null)) && x != Some(&Value::String(String::new()))
}

/// TS `shown` (issues.ts:640): a value as a refusal quotes it, cut to 40.
pub fn shown(x: &Value) -> String {
    match x {
        Value::String(s) => Value::String(crate::functions::js::js_slice(s, 40).to_owned()).to_string(),
        other => {
            let text = js_json(other);
            crate::functions::js::js_slice(&text, 40).to_owned()
        }
    }
}

/// `JSON.stringify` of a value: numbers and action object keys as JavaScript writes them.
pub fn js_json(v: &Value) -> String {
    match v {
        Value::Number(n) => n.as_f64().map(js_number_json).unwrap_or_else(|| n.to_string()),
        Value::Array(items) => format!("[{}]", items.iter().map(js_json).collect::<Vec<_>>().join(",")),
        Value::Object(m) => format!(
            "{{{}}}",
            krnl_mcp::keys_as_run(m.keys())
                .into_iter()
                .map(|key| {
                    let value = js_json(&m[&key]);
                    format!("{}:{value}", Value::String(key))
                })
                .collect::<Vec<_>>()
                .join(",")
        ),
        other => other.to_string(),
    }
}

/// A finite number as `JSON.stringify` and `String` write it: 3, 2.5, 1e+21, 1e-7.
pub fn js_number_json(n: f64) -> String {
    if !n.is_finite() {
        return "null".into();
    }
    if n == 0.0 {
        return "0".into();
    }
    let abs = n.abs();
    if (1e-6..1e21).contains(&abs) {
        return n.to_string();
    }
    // Exponent form, with the shortest digits that read back as the same number.
    let s = format!("{n:e}");
    let (mantissa, exp) = s.split_once('e').unwrap_or((&s, "0"));
    let exp: i32 = exp.parse().unwrap_or(0);
    format!("{mantissa}e{}{}", if exp < 0 { '-' } else { '+' }, exp.abs())
}

/// TS `statusArg`: a status or one of its other words. There is no blocked status.
pub fn status_arg(a: &Args) -> AppResult<Option<&'static str>> {
    let x = a.get("status");
    if !given(x) {
        return Ok(None);
    }
    let x = x.unwrap_or(&Value::Null);
    let word = x.as_str().map(|s| js_trim(s).to_lowercase()).unwrap_or_default();
    let status = STATUS.into_iter().find(|s| *s == word).or(match word.as_str() {
        "doing" => Some("in_progress"),
        "review" => Some("in_review"),
        "cancelled" => Some("canceled"),
        _ => None,
    });
    status.map(Some).ok_or_else(|| {
        bad(format!(
            "status must be one of {}; got {}. To say you are blocked, comment on the issue or post a question with needs_reply: there is no blocked status.",
            STATUS.join(", "),
            shown(x)
        ))
    })
}

/// TS `flag`: true or false, with absent and null meaning `otherwise`.
pub fn flag(a: &Args, k: &str, otherwise: bool) -> AppResult<bool> {
    match a.get(k) {
        None | Some(Value::Null) => Ok(otherwise),
        Some(Value::Bool(b)) => Ok(*b),
        Some(x) => Err(bad(format!("{k} must be true or false; got {}", shown(x)))),
    }
}

/// TS `issueRef`: `id` or `key`, each a key like VAL-3 or an id (KOB-72).
pub fn issue_ref(a: &Args) -> AppResult<&str> {
    if let Some(id) = str(a, "id", TEXT_MAX)? {
        return Ok(id);
    }
    str(a, "key", TEXT_MAX)?.ok_or_else(|| bad("Pass the issue key or id, e.g. {id: \"RES-104\"}"))
}

/// `Number(x)` for a field (`undefined` when absent): NaN when it is not a number.
pub fn js_to_number(x: Option<&Value>) -> f64 {
    match x {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => string_to_number(s),
        // An array becomes its items joined by commas first: [] is 0, [5] is 5, two items are NaN.
        Some(Value::Array(items)) => match items.as_slice() {
            [] => 0.0,
            [one] => match one {
                Value::Null => 0.0,
                Value::Array(_) => js_to_number(Some(one)),
                Value::Object(_) => f64::NAN,
                Value::String(s) => string_to_number(s),
                Value::Bool(b) => string_to_number(if *b { "true" } else { "false" }),
                Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
            },
            _ => f64::NAN,
        },
        Some(Value::Object(_)) => f64::NAN,
    }
}

/// `Number(s)` for text: the whole of it, trimmed, in decimal, 0x, 0o or 0b, or Infinity.
pub fn string_to_number(s: &str) -> f64 {
    let t = js_trim(s);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = t.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return digits.chars().fold(0.0, |n, c| n * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0)));
        }
    }
    let (sign, rest) = match t.as_bytes()[0] {
        b'-' => (-1.0, &t[1..]),
        b'+' => (1.0, &t[1..]),
        _ => (1.0, t),
    };
    if rest == "Infinity" {
        return sign * f64::INFINITY;
    }
    // A decimal literal: digits, a point, digits, an exponent. Rust also reads "inf" and "nan", which
    // JavaScript does not.
    let valid = !rest.is_empty()
        && !rest.starts_with(['+', '-'])
        && rest.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-'))
        && rest.chars().any(|c| c.is_ascii_digit());
    if !valid {
        return f64::NAN;
    }
    rest.parse::<f64>().map(|n| sign * n).unwrap_or(f64::NAN)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn args(v: Value) -> Args {
        v.as_object().cloned().unwrap()
    }

    #[test]
    fn text_over_its_limit_is_refused_with_both_counts() {
        let a = args(json!({ "doing": "x".repeat(1201) }));
        let e = str(&a, "doing", 200).unwrap_err();
        assert_eq!(e.to_string(), "doing is 1,201 characters; the limit is 200");
        assert_eq!(str(&args(json!({ "x": "" })), "x", 5).unwrap(), None);
        assert_eq!(str(&args(json!({ "x": 3 })), "x", 5).unwrap_err().to_string(), "x must be text");
    }

    #[test]
    fn a_status_takes_its_other_words_and_refuses_blocked() {
        assert_eq!(status_arg(&args(json!({ "status": " Doing " }))).unwrap(), Some("in_progress"));
        assert_eq!(status_arg(&args(json!({ "status": "" }))).unwrap(), None);
        let e = status_arg(&args(json!({ "status": "blocked" }))).unwrap_err();
        assert!(e.to_string().starts_with(
            "status must be one of triage, backlog, todo, in_progress, in_review, done, canceled; got \"blocked\"."
        ));
        let e = status_arg(&args(json!({ "status": 7 }))).unwrap_err();
        assert!(e.to_string().contains("; got 7. "));
    }

    #[test]
    fn numbers_read_as_javascript_reads_them() {
        assert_eq!(js_to_number(Some(&json!("12"))), 12.0);
        assert_eq!(js_to_number(Some(&json!(" 0x1f "))), 31.0);
        assert!(js_to_number(Some(&json!("12px"))).is_nan());
        assert!(js_to_number(Some(&json!("inf"))).is_nan());
        assert_eq!(js_to_number(Some(&json!([]))), 0.0);
        assert_eq!(js_to_number(Some(&json!([5]))), 5.0);
        assert!(js_to_number(Some(&json!([1, 2]))).is_nan());
        assert!(js_to_number(None).is_nan());
        assert_eq!(js_number_json(1e21), "1e+21");
        assert_eq!(js_number_json(1762400000000.5), "1762400000000.5");
        assert_eq!(js_number_json(3.0), "3");
        assert_eq!(js_number_json(1e-7), "1e-7");
        assert_eq!(shown(&json!({ "a": [1.0, 2.5] })), "{\"a\":[1,2.5]}");
    }

    // TS: hub/convex/agentApi.test.ts:6 (numeric keys in quoted objects).
    #[test]
    fn shown_objects_use_javascript_index_key_order() {
        let value: Value = serde_json::from_str(r#"{"n":1000000000000000100}"#).unwrap();
        assert_eq!(shown(&value), r#"{"n":1000000000000000100}"#);
        assert_eq!(shown(&json!({ "a": 3, "10": 1, "2": 2 })), "{\"2\":2,\"10\":1,\"a\":3}");
        assert_eq!(js_json(&json!([{ "03": 3, "10": 1, "2": 2 }])), "[{\"2\":2,\"10\":1,\"03\":3}]");
    }
}
