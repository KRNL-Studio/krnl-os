//! The config read as JavaScript reads it. JSON.parse keeps an object's keys in the order
//! Object.keys gives them, and the first agent named is the one the runner speaks as (TS:
//! SPEAKER), so the order has to survive; `Number()` turns what a setting holds into a number.

use std::fmt;

use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};

// TS: atlas-runner.mjs soak, String.slice(-n)
pub(crate) fn js_slice_end(s: &str, n: usize) -> String {
    let units: Vec<_> = s.encode_utf16().collect();
    let start = if n == 0 { 0 } else { units.len().saturating_sub(n) };
    // JS would keep the half character here; Rust replaces a lone surrogate with U+FFFD.
    String::from_utf16_lossy(&units[start..])
}

/// A JSON value, its objects' keys in JavaScript's order: array-index keys first, ascending,
/// then the rest as written. A key written twice keeps its first place and its last value.
#[derive(Debug, Clone, PartialEq)]
pub enum Js {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Js>),
    Obj(Vec<(String, Js)>),
}

impl Js {
    /// TS: JSON.parse
    pub fn parse(text: &str) -> serde_json::Result<Js> {
        serde_json::from_str(text)
    }

    /// `value.key`: nothing for a key it does not have, or for anything but an object.
    pub fn get(&self, key: &str) -> Option<&Js> {
        match self {
            Js::Obj(o) => o.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Js::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn truthy(&self) -> bool {
        match self {
            Js::Null => false,
            Js::Bool(b) => *b,
            Js::Num(n) => *n != 0.0 && !n.is_nan(),
            Js::Str(s) => !s.is_empty(),
            Js::Arr(_) | Js::Obj(_) => true,
        }
    }

    /// TS: `Object.entries(value || {})`.
    pub fn entries(&self) -> Vec<(String, Js)> {
        match self {
            Js::Obj(o) => o.clone(),
            Js::Arr(a) => a.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
            Js::Str(s) => s.chars().enumerate().map(|(i, c)| (i.to_string(), Js::Str(c.to_string()))).collect(),
            _ => Vec::new(),
        }
    }

    /// TS: `Number(value)`.
    pub fn number(&self) -> f64 {
        match self {
            Js::Null => 0.0,
            Js::Bool(b) => f64::from(u8::from(*b)),
            Js::Num(n) => *n,
            Js::Str(s) => string_number(s),
            Js::Arr(a) => match a.as_slice() {
                [] | [Js::Null] => 0.0,
                [one] => one.number_of_string(),
                _ => f64::NAN,
            },
            Js::Obj(_) => f64::NAN,
        }
    }

    /// `Number(String(value))`, for the one element of an array.
    fn number_of_string(&self) -> f64 {
        match self {
            Js::Num(n) => *n,
            Js::Str(s) => string_number(s),
            Js::Arr(_) => self.number(),
            _ => f64::NAN,
        }
    }
}

/// TS: `Number(text)` for a string: blank is 0; decimal, `0x`/`0o`/`0b` and `Infinity` are read;
/// anything else is NaN.
pub fn string_number(text: &str) -> f64 {
    let s = text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    if s.is_empty() {
        return 0.0;
    }
    let radix = |digits: &str, base: u32| {
        if digits.is_empty() {
            return f64::NAN;
        }
        digits
            .chars()
            .try_fold(0.0, |n, c| c.to_digit(base).map(|d| n * f64::from(base) + f64::from(d)))
            .unwrap_or(f64::NAN)
    };
    match s.get(..2) {
        Some("0x" | "0X") => return radix(&s[2..], 16),
        Some("0o" | "0O") => return radix(&s[2..], 8),
        Some("0b" | "0B") => return radix(&s[2..], 2),
        _ => {}
    }
    let unsigned = s.strip_prefix(['+', '-']).unwrap_or(s);
    if unsigned == "Infinity" {
        return if s.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    // Rust reads "inf" and "nan" too, which JavaScript does not.
    if !unsigned.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-')) {
        return f64::NAN;
    }
    s.parse().unwrap_or(f64::NAN)
}

/// An array index, as JavaScript orders an object's keys: a canonical whole number below 2^32 - 1.
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) || !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u32>().ok().filter(|&n| n < u32::MAX)
}

impl<'de> Deserialize<'de> for Js {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Js, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Js;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("JSON")
            }
            fn visit_unit<E>(self) -> Result<Js, E> {
                Ok(Js::Null)
            }
            fn visit_none<E>(self) -> Result<Js, E> {
                Ok(Js::Null)
            }
            fn visit_bool<E>(self, b: bool) -> Result<Js, E> {
                Ok(Js::Bool(b))
            }
            fn visit_i64<E>(self, n: i64) -> Result<Js, E> {
                Ok(Js::Num(n as f64))
            }
            fn visit_u64<E>(self, n: u64) -> Result<Js, E> {
                Ok(Js::Num(n as f64))
            }
            fn visit_f64<E>(self, n: f64) -> Result<Js, E> {
                Ok(Js::Num(n))
            }
            fn visit_str<E>(self, s: &str) -> Result<Js, E> {
                Ok(Js::Str(s.to_owned()))
            }
            fn visit_string<E>(self, s: String) -> Result<Js, E> {
                Ok(Js::Str(s))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Js, A::Error> {
                let mut out = Vec::new();
                while let Some(v) = seq.next_element()? {
                    out.push(v);
                }
                Ok(Js::Arr(out))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Js, A::Error> {
                let mut out: Vec<(String, Js)> = Vec::new();
                while let Some((k, v)) = map.next_entry::<String, Js>()? {
                    match out.iter_mut().find(|(have, _)| *have == k) {
                        Some(slot) => slot.1 = v,
                        None => out.push((k, v)),
                    }
                }
                let (mut indices, rest): (Vec<_>, Vec<_>) =
                    out.into_iter().partition(|(k, _)| array_index(k).is_some());
                indices.sort_by_key(|(k, _)| array_index(k));
                indices.extend(rest);
                Ok(Js::Obj(indices))
            }
        }
        d.deserialize_any(V)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slice_end_counts_utf16_units_and_replaces_a_half_astral_character() {
        assert_eq!(js_slice_end("a😀b", 3), "😀b");
        assert_eq!(js_slice_end("a😀b", 2), "�b");
        assert_eq!(js_slice_end("short", 20), "short");
        assert_eq!(js_slice_end("a😀b", 0), "a😀b");
        assert_eq!(js_slice_end("", 4), "");
    }

    fn keys(text: &str) -> Vec<String> {
        Js::parse(text).unwrap().entries().into_iter().map(|(k, _)| k).collect()
    }

    #[test]
    fn an_object_keeps_its_keys_in_javascripts_order() {
        assert_eq!(keys(r#"{"codex": 1, "claude-code": 2}"#), ["codex", "claude-code"]);
        assert_eq!(keys(r#"{"b": 1, "10": 2, "a": 3, "2": 4, "01": 5}"#), ["2", "10", "b", "a", "01"]);
        let twice = Js::parse(r#"{"a": 1, "b": 2, "a": 3}"#).unwrap();
        assert_eq!(twice, Js::Obj(vec![("a".into(), Js::Num(3.0)), ("b".into(), Js::Num(2.0))]));
        assert_eq!(keys(r#"["x", "y"]"#), ["0", "1"]);
        assert_eq!(keys("5"), Vec::<String>::new());
    }

    #[test]
    fn number_reads_a_value_as_javascript_does() {
        let n = |text: &str| Js::parse(text).unwrap().number();
        assert_eq!(n("2"), 2.0);
        assert_eq!(n("2.0"), 2.0);
        assert_eq!(n(r#""3""#), 3.0);
        assert_eq!(n(r#"" 3 ""#), 3.0);
        assert_eq!(n(r#""""#), 0.0);
        assert_eq!(n("true"), 1.0);
        assert_eq!(n("null"), 0.0);
        assert_eq!(n("[]"), 0.0);
        assert_eq!(n("[4]"), 4.0);
        assert_eq!(n(r#"["0x1f"]"#), 31.0);
        assert!(n("[1, 2]").is_nan());
        assert!(n("{}").is_nan());
        assert!(n(r#""inf""#).is_nan());
        assert!(n(r#""nan""#).is_nan());
        assert!(n(r#""2 cats""#).is_nan());
        assert_eq!(n(r#""-Infinity""#), f64::NEG_INFINITY);
        assert_eq!(n(r#""1.e2""#), 100.0);
        assert!(n(r#""0x""#).is_nan());
    }
}
