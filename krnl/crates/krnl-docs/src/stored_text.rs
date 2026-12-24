//! The words a person reads in stored blocks, taken straight from their JSON. A search reads those of hundreds of
//! pages, and the tree `knowledge::rich_text` walks costs three times as much to build as the words do to read.

use std::fmt;

use serde::de::{DeserializeSeed, Deserializer, Error, MapAccess, SeqAccess, Visitor};

use crate::knowledge::{BLOCKS_DEPTH, TEXT_KEYS};

/// `rich_text` of the JSON. Nothing where only the tree can say: the JSON is not valid, it is nested past the limit, or
/// an object has a key that JavaScript would move (a number, or one written twice), an escape in a key or an odd type.
pub(crate) fn read(json: &str) -> Option<String> {
    let mut words = Words::default();
    let mut json = serde_json::Deserializer::from_str(json);
    Node { words: &mut words, depth: 0, text: true, item: false }.deserialize(&mut json).ok()?;
    json.end().ok()?;
    Some(words.lines())
}

#[derive(Default)]
struct Words<'j> {
    text: String,
    /// Where one line ends and the next begins. An object says what it is after its words, so in no order.
    breaks: Vec<usize>,
    /// The keys so far of each object that is open.
    keys: Vec<&'j str>,
}

impl Words<'_> {
    fn line(&mut self) {
        self.breaks.push(self.text.len());
    }

    fn lines(mut self) -> String {
        self.breaks.push(self.text.len());
        self.breaks.sort_unstable();
        let mut out = String::with_capacity(self.text.len() + self.breaks.len());
        let mut from = 0;
        for at in self.breaks {
            if at > from {
                if from > 0 {
                    out.push('\n');
                }
                out.push_str(&self.text[from..at]);
                from = at;
            }
        }
        out
    }
}

struct Node<'w, 'j> {
    words: &'w mut Words<'j>,
    depth: usize,
    /// Its string is read, and not only its shape.
    text: bool,
    /// It is in an array.
    item: bool,
}

impl<'j> DeserializeSeed<'j> for Node<'_, 'j> {
    type Value = ();

    fn deserialize<D: Deserializer<'j>>(self, d: D) -> Result<(), D::Error> {
        if self.depth > BLOCKS_DEPTH {
            return Err(D::Error::custom("nested too deep"));
        }
        d.deserialize_any(self)
    }
}

impl<'j> Visitor<'j> for Node<'_, 'j> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("JSON")
    }

    fn visit_unit<E>(self) -> Result<(), E> {
        Ok(())
    }

    fn visit_bool<E>(self, _: bool) -> Result<(), E> {
        Ok(())
    }

    fn visit_i64<E>(self, _: i64) -> Result<(), E> {
        Ok(())
    }

    fn visit_u64<E>(self, _: u64) -> Result<(), E> {
        Ok(())
    }

    fn visit_f64<E>(self, _: f64) -> Result<(), E> {
        Ok(())
    }

    fn visit_str<E>(self, s: &str) -> Result<(), E> {
        if self.item {
            self.words.line();
        }
        if self.text {
            self.words.text.push_str(s);
        }
        Ok(())
    }

    fn visit_seq<A: SeqAccess<'j>>(self, mut items: A) -> Result<(), A::Error> {
        if self.item {
            self.words.line();
        }
        let (depth, text) = (self.depth + 1, self.text);
        while items.next_element_seed(Node { words: self.words, depth, text, item: true })?.is_some() {}
        self.words.line();
        Ok(())
    }

    fn visit_map<A: MapAccess<'j>>(self, mut fields: A) -> Result<(), A::Error> {
        let (start, open, depth) = (self.words.text.len(), self.words.keys.len(), self.depth + 1);
        // A run of text, which goes on the line it is in.
        let mut inline = true;
        while let Some(key) = fields.next_key::<&'j str>()? {
            if key.starts_with(|c: char| c.is_ascii_digit()) || self.words.keys[open..].contains(&key) {
                return Err(A::Error::custom("not in JavaScript's order"));
            }
            self.words.keys.push(key);
            if key == "type" && depth <= BLOCKS_DEPTH {
                inline = matches!(fields.next_value::<&'j str>()?, "text" | "link");
                continue;
            }
            // A board and its first card can both lack a type. The card starts a new line.
            if key == "cards" {
                self.words.line();
            }
            fields.next_value_seed(Node { words: self.words, depth, text: TEXT_KEYS.contains(&key), item: false })?;
        }
        self.words.keys.truncate(open);
        if !inline {
            self.words.breaks.push(start);
            self.words.line();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::js::JsValue;
    use crate::knowledge::rich_text;

    /// Whatever the JSON holds, the words are those of its tree, or are left to the tree to say.
    #[test]
    fn the_words_are_those_of_the_tree() {
        struct Dice(u64);
        impl Dice {
            fn roll(&mut self, n: usize) -> usize {
                self.0 = self.0.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
                (self.0 >> 33) as usize % n
            }
        }
        fn write(d: &mut Dice, depth: usize, out: &mut String) {
            const KEYS: [&str; 14] = [
                "type", "type", "text", "content", "children", "props", "title", "cards", "items", "caption", "styles",
                "name", "url", "7",
            ];
            const STRINGS: [&str; 9] =
                ["text", "link", "paragraph", "down", "load ", "", "a \\\"b\\\"", "caf\\u00e9\\n", "日本"];
            match if depth > 5 { d.roll(5) } else { d.roll(14) } {
                0 => *out += ["null", "true", "-1.5", "12"][d.roll(4)],
                1..=4 => *out += &format!("\"{}\"", STRINGS[d.roll(STRINGS.len())]),
                5..=8 => {
                    out.push('[');
                    for n in 0..d.roll(5) {
                        *out += if n > 0 { ", " } else { "" };
                        write(d, depth + 1, out);
                    }
                    out.push(']');
                }
                _ => {
                    out.push('{');
                    for n in 0..d.roll(5) {
                        let rare = usize::from(d.roll(9) == 0);
                        let key = KEYS[d.roll(13 + rare)];
                        *out += &format!("{}\"{key}\":", if n > 0 { "," } else { "" });
                        match key {
                            "type" if d.roll(9) > 0 => *out += &format!("\"{}\"", STRINGS[d.roll(3)]),
                            _ => write(d, depth + 1, out),
                        }
                    }
                    out.push('}');
                }
            }
        }
        let (mut dice, mut told, mut lines) = (Dice(11), 0, 0);
        for _ in 0..30_000 {
            let mut json = String::new();
            write(&mut dice, 0, &mut json);
            let tree = rich_text(&JsValue::parse(&json).unwrap()).unwrap();
            if let Some(words) = read(&json) {
                assert_eq!(words, tree, "{json}");
                told += 1;
                lines += usize::from(words.contains('\n'));
            }
        }
        assert!(told > 15_000 && lines > 3_000, "{told} told, {lines} of several lines");
    }

    #[test]
    fn a_page_as_it_is_stored_needs_no_tree() {
        let page = r#"[
            {"children":[],"content":[
                {"styles":{"bold":true},"text":"down","type":"text"},
                {"content":[{"styles":{},"text":"load","type":"text"}],"href":"https://example.test","type":"link"},
                {"styles":{},"text":" it \"now\"","type":"text"}
            ],"id":"a","props":{"level":2},"type":"heading"},
            {"children":[{"children":[],"content":[{"styles":{},"text":"Under it","type":"text"}],"id":"c","props":{},
                "type":"paragraph"}],"content":[],"id":"b","props":{"caption":"A map","name":"","url":"x"},"type":"image"}
        ]"#;
        let tree = rich_text(&JsValue::parse(page).unwrap()).unwrap();
        assert_eq!(tree, "download\n it \"now\"\nUnder it\nA map");
        assert_eq!(read(page), Some(tree));
    }

    #[test]
    fn what_only_the_tree_can_say_is_left_to_it() {
        let deep = |n: usize| format!("{}\"in\"{}", "[".repeat(n), "]".repeat(n));
        assert_eq!(read(&deep(BLOCKS_DEPTH)).as_deref(), Some("in"));
        let typed = |n: usize| format!("{}{{\"type\":\"text\"}}{}", "[".repeat(n), "]".repeat(n));
        assert_eq!(read(&typed(BLOCKS_DEPTH - 1)).as_deref(), Some(""));
        for json in [
            &deep(BLOCKS_DEPTH + 1),
            &typed(BLOCKS_DEPTH),
            r#"{"title":"b","2":"a"}"#,
            r#"{"title":"a","title":"b"}"#,
            r#"{"t\u0069tle":"a"}"#,
            r#"{"type":["text"]}"#,
            r#"["a""#,
            r#"["a"] "b""#,
        ] {
            assert_eq!(read(json), None, "{json}");
        }
    }
}
