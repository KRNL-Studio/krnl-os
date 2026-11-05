//! Values as JavaScript has them, for the ports of today's TypeScript to give the same answers.

use serde_json::Value;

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

/// `String.prototype.trim`: JavaScript's whitespace, which takes in U+FEFF and leaves out U+0085.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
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

/// A number as JavaScript writes it into a string.
pub fn js_number_text(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 9.0e15 {
        (n as i64).to_string()
    } else {
        n.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn strings_trim_and_cut_as_javascript_counts() {
        assert_eq!(js_trim("\u{feff} hi \n"), "hi");
        assert_eq!(js_trim("\u{85}hi"), "\u{85}hi");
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
