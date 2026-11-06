//! JSON as JavaScript holds it once `JSON.parse` has read it: object keys in JavaScript's order
//! (array-index keys ascending, then the rest as first written; a repeated key keeps its first
//! place and its last value). serde_json's map sorts its keys, and today's code reads text out
//! of blocks in key order, so code that walks stored JSON the way today's does walks this.

use std::fmt;

use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};

#[derive(Clone, Debug, PartialEq)]
pub enum JsValue {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<JsValue>),
    Object(Vec<(String, JsValue)>),
}

impl JsValue {
    /// `JSON.parse`. Fails as serde_json does, including on nesting deeper than 128.
    pub fn parse(text: &str) -> serde_json::Result<JsValue> {
        serde_json::from_str(text)
    }
}

/// An array index as JavaScript orders object keys: the canonical decimal form of a number
/// below 2^32 - 1.
pub fn array_index(key: &str) -> Option<u32> {
    let n: u32 = key.parse().ok()?;
    (n != u32::MAX && n.to_string() == key).then_some(n)
}

/// JavaScript's property order for the keys an object literal or `JSON.parse` created.
fn js_order(entries: Vec<(String, JsValue)>) -> Vec<(String, JsValue)> {
    let mut out: Vec<(String, JsValue)> = Vec::with_capacity(entries.len());
    for (key, value) in entries {
        match out.iter_mut().find(|(k, _)| *k == key) {
            Some(slot) => slot.1 = value,
            None => out.push((key, value)),
        }
    }
    let (mut indices, rest): (Vec<_>, Vec<_>) = out.into_iter().partition(|(k, _)| array_index(k).is_some());
    indices.sort_by_key(|(k, _)| array_index(k));
    indices.extend(rest);
    indices
}

impl<'de> Deserialize<'de> for JsValue {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<JsValue, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = JsValue;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("JSON")
            }
            fn visit_unit<E>(self) -> Result<JsValue, E> {
                Ok(JsValue::Null)
            }
            fn visit_bool<E>(self, b: bool) -> Result<JsValue, E> {
                Ok(JsValue::Bool(b))
            }
            fn visit_i64<E>(self, n: i64) -> Result<JsValue, E> {
                Ok(JsValue::Number(n as f64))
            }
            fn visit_u64<E>(self, n: u64) -> Result<JsValue, E> {
                Ok(JsValue::Number(n as f64))
            }
            fn visit_f64<E>(self, n: f64) -> Result<JsValue, E> {
                Ok(JsValue::Number(n))
            }
            fn visit_str<E: de::Error>(self, s: &str) -> Result<JsValue, E> {
                Ok(JsValue::String(s.to_owned()))
            }
            fn visit_string<E>(self, s: String) -> Result<JsValue, E> {
                Ok(JsValue::String(s))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<JsValue, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element()? {
                    items.push(item);
                }
                Ok(JsValue::Array(items))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<JsValue, A::Error> {
                let mut entries = Vec::new();
                while let Some(entry) = map.next_entry::<String, JsValue>()? {
                    entries.push(entry);
                }
                Ok(JsValue::Object(js_order(entries)))
            }
        }
        d.deserialize_any(V)
    }
}

/// JavaScript's `\s` (WhiteSpace and LineTerminator) as the inside of a regex class. Rust's
/// White_Space differs: JavaScript counts U+FEFF and not U+0085.
pub const JS_SPACE_CHARS: &str =
    "\t\n\u{0B}\u{0C}\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}";

/// A character of JavaScript's `\s`.
pub fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'
    )
}

/// `String.prototype.trim`.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// `s.length`: UTF-16 units.
pub fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `String(n)`: ECMAScript's Number::toString, from the shortest digits that read back as `n`.
pub fn number_text(n: f64) -> String {
    if n.is_nan() {
        return "NaN".into();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if n == 0.0 {
        return "0".into();
    }
    let sign = if n < 0.0 { "-" } else { "" };
    // Rust's `{:e}` prints the shortest round-trip digits: "1.2345e-7".
    let e = format!("{:e}", n.abs());
    let (mantissa, exp) = e.split_once('e').expect("exponent form");
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n10 = exp.parse::<i32>().expect("an exponent") + 1;
    let body = if k <= n10 && n10 <= 21 {
        format!("{digits}{}", "0".repeat((n10 - k) as usize))
    } else if 0 < n10 && n10 <= 21 {
        format!("{}.{}", &digits[..n10 as usize], &digits[n10 as usize..])
    } else if -6 < n10 && n10 <= 0 {
        format!("0.{}{digits}", "0".repeat((-n10) as usize))
    } else {
        let e = n10 - 1;
        let rest = if k > 1 { format!(".{}", &digits[1..]) } else { String::new() };
        format!("{}{rest}e{}{}", &digits[..1], if e >= 0 { "+" } else { "-" }, e.abs())
    };
    format!("{sign}{body}")
}

/// A string as `JSON.stringify` writes it.
pub fn write_json_string(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Object keys in the order JavaScript lists them: array indices ascending, then the rest in the
/// given order (sorted by UTF-16 units first when `sort`, as `Object.keys(v).sort()` does).
pub fn js_key_order(mut keys: Vec<&str>, sort: bool) -> Vec<&str> {
    if sort {
        keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    }
    let (mut indices, rest): (Vec<&str>, Vec<&str>) = keys.into_iter().partition(|k| array_index(k).is_some());
    indices.sort_by_key(|k| array_index(k));
    indices.extend(rest);
    indices
}

/// The key order documentBlocks gives inline content (BlockNote 0.55's nodeToBlock): text is
/// `type, text, styles`, a link `type, href, content`, a mention `type, props {memberId, name}`,
/// and styles in mark order. Other keys come after them, sorted.
pub fn blocknote_key_order(keys: Vec<&str>) -> Vec<&str> {
    const ORDER: [&str; 15] = [
        "type",
        "text",
        "href",
        "props",
        "content",
        "styles",
        "memberId",
        "name",
        "bold",
        "italic",
        "underline",
        "strike",
        "code",
        "textColor",
        "backgroundColor",
    ];
    let rank = |k: &str| ORDER.iter().position(|o| *o == k).unwrap_or(ORDER.len());
    let mut keys = js_key_order(keys, true);
    keys.sort_by_key(|k| rank(k));
    keys
}

/// `JSON.stringify(v)` with object keys in `order`'s order.
pub fn write_json(out: &mut String, v: &serde_json::Value, order: &dyn Fn(Vec<&str>) -> Vec<&str>) {
    use serde_json::Value;
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(f64::NAN);
            out.push_str(&if f.is_finite() { number_text(f) } else { "null".into() });
        }
        Value::String(s) => write_json_string(out, s),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_json(out, item, order);
            }
            out.push(']');
        }
        Value::Object(o) => {
            out.push('{');
            for (i, key) in order(o.keys().map(String::as_str).collect()).into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_json_string(out, key);
                out.push(':');
                write_json(out, &o[key], order);
            }
            out.push('}');
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_keep_javascripts_order() {
        let v = JsValue::parse(r#"{"b":1,"a":2,"10":3,"2":4,"b":5,"01":6,"4294967295":7}"#).unwrap();
        let JsValue::Object(entries) = v else { panic!() };
        let keys: Vec<&str> = entries.iter().map(|(k, _)| k.as_str()).collect();
        // Object.keys(JSON.parse(...)) in Node.
        assert_eq!(keys, ["2", "10", "b", "a", "01", "4294967295"]);
        assert_eq!(entries[2].1, JsValue::Number(5.0));
    }

    #[test]
    fn numbers_print_as_javascripts_string() {
        // String(n) in Node.
        let cases = [
            (0.0, "0"),
            (-0.0, "0"),
            (1.0, "1"),
            (-1.5, "-1.5"),
            (0.1 + 0.2, "0.30000000000000004"),
            (1e21, "1e+21"),
            (1e20, "100000000000000000000"),
            (123456789012345680000.0, "123456789012345680000"),
            (1e-6, "0.000001"),
            (1e-7, "1e-7"),
            (1.5e-7, "1.5e-7"),
            (2.5e300, "2.5e+300"),
            (f64::MAX, "1.7976931348623157e+308"),
            (5e-324, "5e-324"),
            (f64::NAN, "NaN"),
            (f64::INFINITY, "Infinity"),
            (f64::NEG_INFINITY, "-Infinity"),
            (9007199254740993.0, "9007199254740992"),
            (0.5, "0.5"),
            (100.0, "100"),
        ];
        for (n, text) in cases {
            assert_eq!(number_text(n), text, "{n:e}");
        }
    }

    #[test]
    fn strings_print_as_json_stringify() {
        let mut out = String::new();
        write_json_string(&mut out, "a\"\\\u{8}\u{c}\n\r\t\u{1}\u{1f}\u{7f}\u{2028}é👋");
        // JSON.stringify in Node.
        assert_eq!(out, "\"a\\\"\\\\\\b\\f\\n\\r\\t\\u0001\\u001f\u{7f}\u{2028}é👋\"");
    }
}
