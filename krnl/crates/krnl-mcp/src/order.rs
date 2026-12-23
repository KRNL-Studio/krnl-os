//! The order an object's keys came in. JavaScript keeps it, and a refusal that names several
//! arguments names them in that order (`unknownArguments`); the core reads JSON into sorted maps.

use std::collections::HashSet;
use std::fmt;

use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

/// The keys of the object at `path` in the JSON text `raw`, in `Object.keys` order, or None when
/// there is no object there (or the text is not JSON). A key sent twice is kept where JSON.parse keeps
/// it: at its first place, as JavaScript's objects keep a key where it was first set.
pub fn keys_in_order(raw: &[u8], path: &[&str]) -> Option<Vec<String>> {
    let mut de = serde_json::Deserializer::from_slice(raw);
    let mut found = Seek { path }.deserialize(&mut de).ok()?;
    de.end().ok()?;
    if let Some(keys) = &mut found {
        // JavaScript lists the keys that are array indexes first, smallest first, then the rest in
        // the order they were set.
        keys.sort_by_key(|k| index_of(k).map_or((1, 0), |i| (0, i)));
    }
    found
}

/// The keys of an object as an action run through `ctx.runAction` sees them: convexToJson sorts them
/// as `<` compares strings (by UTF-16 code units), and the object made from them lists the array
/// index keys first, smallest first. So the agent API names several unknown arguments in this order,
/// not the order they were sent. TS: convex/values value.ts `convexToJsonInternal`
pub fn keys_as_run<'k>(keys: impl IntoIterator<Item = &'k String>) -> Vec<String> {
    let mut keys: Vec<String> = keys.into_iter().cloned().collect();
    keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    keys.sort_by_key(|k| index_of(k).map_or((1, 0), |i| (0, i)));
    keys
}

/// A key that is an array index: "0", or digits with no leading zero, below 2^32 - 1.
fn index_of(key: &str) -> Option<u64> {
    let plain = !key.is_empty() && key.bytes().all(|b| b.is_ascii_digit()) && (key == "0" || !key.starts_with('0'));
    key.parse::<u64>().ok().filter(|i| plain && *i < u64::from(u32::MAX))
}

struct Seek<'p> {
    path: &'p [&'p str],
}

impl<'de> DeserializeSeed<'de> for Seek<'_> {
    type Value = Option<Vec<String>>;

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        d.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Seek<'_> {
    type Value = Option<Vec<String>>;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("JSON")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut keys: Vec<String> = Vec::new();
        // Looked up per key: `keys.contains` made a body of tens of thousands of keys (a 256 KB
        // request holds about 37,000) quadratic, on the async worker that answers MCP.
        let mut listed: HashSet<String> = HashSet::new();
        // JSON.parse keeps the last value of a key sent twice; so does the descent here.
        let mut found = None;
        while let Some(key) = map.next_key::<String>()? {
            match self.path.split_first() {
                Some((first, rest)) if *first == key => found = map.next_value_seed(Seek { path: rest })?,
                Some(_) => {
                    map.next_value::<IgnoredAny>()?;
                }
                None => {
                    map.next_value::<IgnoredAny>()?;
                    if !listed.contains(&key) {
                        listed.insert(key.clone());
                        keys.push(key);
                    }
                }
            }
        }
        Ok(if self.path.is_empty() { Some(keys) } else { found })
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(None)
    }

    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_come_in_the_order_they_were_sent() {
        let raw = br#"{"params":{"name":"issues","arguments":{"label":"x","folderz":"y","sort":"z","a":1}}}"#;
        assert_eq!(keys_in_order(raw, &["params", "arguments"]).unwrap(), ["label", "folderz", "sort", "a"]);
        assert_eq!(keys_in_order(raw, &[]).unwrap(), ["params"]);
    }

    #[test]
    fn no_object_there_is_none() {
        assert_eq!(keys_in_order(br#"{"params":{"arguments":[1,{"a":1}]}}"#, &["params", "arguments"]), None);
        assert_eq!(keys_in_order(br#"{"params":{}}"#, &["params", "arguments"]), None);
        assert_eq!(keys_in_order(br#"{"params":{"arguments":{}}"#, &["params", "arguments"]), None);
        assert_eq!(keys_in_order(b"[]", &[]), None);
    }

    #[test]
    fn index_keys_come_first_smallest_first() {
        // As node lists them.
        let raw = br#"{"b":1,"10":1,"a":1,"2":1,"01":1,"4294967295":1,"4294967294":1,"0":1}"#;
        assert_eq!(keys_in_order(raw, &[]).unwrap(), ["0", "2", "10", "4294967294", "b", "a", "01", "4294967295"]);
    }

    #[test]
    fn keys_as_run_are_sorted_with_index_keys_first() {
        let keys: Vec<String> =
            ["text", "member", "id", "10", "b", "2", "01", "\u{ff61}", "\u{1f600}"].map(String::from).into();
        // U+1F600 is the pair D83D DE00 in UTF-16, so it sorts before U+FF61, as JavaScript sorts it.
        assert_eq!(keys_as_run(&keys), ["2", "10", "01", "b", "id", "member", "text", "\u{1f600}", "\u{ff61}"]);
    }

    #[test]
    fn a_key_sent_twice_keeps_its_first_place_and_its_last_value() {
        assert_eq!(keys_in_order(br#"{"b":1,"a":2,"b":3}"#, &[]).unwrap(), ["b", "a"]);
        let raw = br#"{"args":{"x":1},"args":{"z":1,"y":2}}"#;
        assert_eq!(keys_in_order(raw, &["args"]).unwrap(), ["z", "y"]);
    }

    #[test]
    fn a_body_of_many_keys_keeps_each_once_in_its_first_place() {
        let keys: Vec<String> = (0..40_000).map(|n| format!("k{n}")).collect();
        let mut raw = String::from("{");
        for key in keys.iter().chain(keys.iter().rev()) {
            raw.push_str(&format!("\"{key}\":1,"));
        }
        raw.push_str("\"k0\":2}");
        assert_eq!(keys_in_order(raw.as_bytes(), &[]).unwrap(), keys);
    }
}
