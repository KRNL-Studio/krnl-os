//! Values as JavaScript has them, for the ports of today's TypeScript to give the same answers.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};

/// Whether JavaScript reads a field as true: present, and not null, false, 0 or "".
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// JavaScript's `\s`, the whitespace `trim` takes away: Unicode's white space, with U+FEFF and
/// without U+0085.
pub fn js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// `String.prototype.trim`.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(js_space)
}

/// `slice(0, n)`: the first `n` UTF-16 units, never splitting a character.
pub fn js_slice(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > n {
            return &s[..i];
        }
    }
    s
}

/// `length`: in UTF-16 units.
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// A number as JSON, whole when it is one, as JavaScript prints it: 1024, not 1024.0.
pub fn js_number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9.0e15 {
        Value::from(n as i64)
    } else {
        Value::from(n)
    }
}

/// A number as today's engine stores and answers it: as itself, or, when JSON cannot hold it (Infinity,
/// -0), in Convex's `$float` form, the little-endian bytes in base64, which the app's client decodes back
/// to the same number (hub/server/engine/runtime.ts documentJson).
pub(super) fn engine_number(n: f64) -> Value {
    if n.is_finite() && !(n == 0.0 && n.is_sign_negative()) {
        js_number(n)
    } else {
        json!({"$float": STANDARD.encode(n.to_le_bytes())})
    }
}
/// A number `engine_number` wrote, back as itself.
pub(super) fn number_in(v: &Value) -> Option<f64> {
    v.as_f64().or_else(|| {
        let bytes = STANDARD.decode(v.get("$float")?.as_str()?).ok()?;
        Some(f64::from_le_bytes(bytes.try_into().ok()?))
    })
}
/// A number as JavaScript writes it into a string.
pub fn js_number_text(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 9.0e15 {
        (n as i64).to_string()
    } else {
        n.to_string()
    }
}

/// ECMAScript's ISO date forms. Offset-free datetimes use UTC, as on the hub server.
/// The calendar conversion deliberately permits days 29 to 31 to roll into the next month;
/// `valid_date` applies the stricter calendar check used by database cells.
pub fn date_parse(source: &str) -> f64 {
    use std::sync::OnceLock;
    static ISO: OnceLock<regex::Regex> = OnceLock::new();
    let re = ISO.get_or_init(|| regex::Regex::new(
        r"^([0-9]{4}|[+-][0-9]{6})-([0-9]{2})-([0-9]{2})(?:[Tt]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?(?:([Zz])|([+-])([0-9]{2}):?([0-9]{2}))?|[Zz])?$"
    ).unwrap());
    let Some(c) = re.captures(source) else { return f64::NAN };
    if &c[1] == "-000000" {
        return f64::NAN;
    }
    let n = |i| c.get(i).map_or(0, |m| m.as_str().parse::<i64>().unwrap());
    let (year, month, day, hour, minute, second) = (n(1), n(2), n(3), n(4), n(5), n(6));
    let fraction = c.get(7).map_or("", |m| m.as_str());
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 24
        || minute > 59
        || second > 59
        || (hour == 24 && (minute != 0 || second != 0 || fraction.bytes().any(|b| b != b'0')))
        || n(10) > 23
        || n(11) > 59
    {
        return f64::NAN;
    }
    let milli = fraction.bytes().take(3).enumerate().map(|(i, b)| i64::from(b - b'0') * [100, 10, 1][i]).sum::<i64>();
    let offset = (n(10) * 60 + n(11)) * if c.get(9).is_some_and(|m| m.as_str() == "-") { -1 } else { 1 };
    let ms = civil_days(year, month, 1) * 86_400_000
        + (day - 1) * 86_400_000
        + hour * 3_600_000
        + (minute - offset) * 60_000
        + second * 1000
        + milli;
    if ms.abs() > 8_640_000_000_000_000 {
        f64::NAN
    } else {
        ms as f64
    }
}

/// Gregorian days since 1970-01-01, including ECMAScript's extended years.
pub(crate) fn civil_days(year: i64, month: i64, day: i64) -> i64 {
    let year = year - i64::from(month <= 2);
    let era = year.div_euclid(400);
    let yoe = year - era * 400;
    let month = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * month + 2) / 5 + day - 1;
    era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468
}

/// Inverse of `civil_days`, for `toISOString` and UTC calendar arithmetic.
pub(crate) fn civil_date(days: i64) -> (i64, i64, i64) {
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    (year + i64::from(month <= 2), month, day)
}

/// `new Date(ms).toISOString()`, or `None` when JavaScript throws RangeError.
pub fn to_iso_string(ms: f64) -> Option<String> {
    if !ms.is_finite() || ms.abs() > 8_640_000_000_000_000.0 {
        return None;
    }
    let ms = ms.trunc() as i64;
    let (year, month, day) = civil_date(ms.div_euclid(86_400_000));
    let time = ms.rem_euclid(86_400_000);
    let year = if (0..=9999).contains(&year) { format!("{year:04}") } else { format!("{year:+07}") };
    Some(format!(
        "{year}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        time / 3_600_000,
        time / 60_000 % 60,
        time / 1000 % 60,
        time % 1000
    ))
}

/// Compares two `order` values, smallest first, with a missing one (NaN) after every number.
/// The TypeScript sorts compared with `a - b`, which is NaN for a missing order; Rust's sort panics
/// on a comparison that is not a total order, so a missing order needs a place of its own.
pub fn order_cmp(a: f64, b: f64) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    match (a.is_nan(), b.is_nan()) {
        (false, false) => a.partial_cmp(&b).unwrap_or(Ordering::Equal),
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
    }
}

/// As `order_cmp`, largest first, with a missing order still after every number.
pub fn order_cmp_desc(a: f64, b: f64) -> std::cmp::Ordering {
    match (a.is_nan(), b.is_nan()) {
        (false, false) => order_cmp(b, a),
        _ => order_cmp(a, b),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_missing_order_goes_after_every_number_either_way() {
        let mut v = [2.0, f64::NAN, 1.0, f64::NAN, 3.0];
        v.sort_by(|a, b| order_cmp(*a, *b));
        assert_eq!(&v[..3], &[1.0, 2.0, 3.0]);
        assert!(v[3..].iter().all(|n| n.is_nan()));
        v.sort_by(|a, b| order_cmp_desc(*a, *b));
        assert_eq!(&v[..3], &[3.0, 2.0, 1.0]);
        assert!(v[3..].iter().all(|n| n.is_nan()));
    }

    #[test]
    fn strings_trim_and_cut_as_javascript_counts() {
        assert_eq!(js_trim("\u{feff} hi \n"), "hi");
        assert_eq!(js_trim("\u{85}hi"), "\u{85}hi");
        // `\s` takes in U+FEFF and the Unicode spaces, and leaves out U+0085.
        assert!(['\u{feff}', '\u{a0}', '\u{2028}', '\u{3000}', '\t'].into_iter().all(js_space));
        assert!(!js_space('\u{85}') && !js_space('\u{200b}') && !js_space('a'));
        assert_eq!(js_slice("héllo", 2), "hé");
        assert_eq!(js_slice("a😀b", 2), "a");
        assert_eq!(js_len("😀"), 2);
    }

    #[test]
    fn numbers_print_as_javascript_prints_them() {
        assert_eq!(js_number(2.0).to_string(), "2");
        assert_eq!(js_number(1.5).to_string(), "1.5");
        assert_eq!(js_number(1024.0), json!(1024));
        assert_eq!(js_number_text(2.5), "2.5");
        assert_eq!(js_number_text(9.0), "9");
    }

    #[test]
    fn truth_is_what_javascript_calls_true() {
        for falsy in [None, Some(json!(null)), Some(json!(false)), Some(json!(0)), Some(json!(""))] {
            assert!(!truthy(falsy.as_ref()), "{falsy:?}");
        }
        for t in [json!(true), json!(1), json!("x"), json!([]), json!({})] {
            assert!(truthy(Some(&t)), "{t}");
        }
    }
}
