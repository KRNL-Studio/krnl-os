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
fn array_index(key: &str) -> Option<u32> {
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
}
