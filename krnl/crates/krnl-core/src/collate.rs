//! JavaScript's `localeCompare`, as today's backend runs it: V8 asks ICU to collate, by Unicode's
//! collation in CLDR's root order, which English uses unchanged. ICU4X is the same algorithm over
//! the same data (its data is one CLDR release newer than Node 24's, which only matters for
//! characters Unicode added since), and `collate_cases.json` checks it against Node on 3 000 pairs.
//!
//! JavaScript's own `<` and `sort()` compare UTF-16 units, which is not this; see `utf16_cmp`.

use std::cmp::Ordering;
use std::sync::LazyLock;

use icu_collator::options::{CollatorOptions, Strength};
use icu_collator::preferences::{CollationNumericOrdering, CollatorPreferences};
use icu_collator::{Collator, CollatorBorrowed};

/// `a.localeCompare(b)` in an English runtime: every difference counts, accents and case last.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    static PLAIN: LazyLock<CollatorBorrowed<'static>> =
        LazyLock::new(|| Collator::try_new(CollatorPreferences::default(), CollatorOptions::default()).unwrap());
    PLAIN.compare(a, b)
}

/// `a.localeCompare(b, 'en', { sensitivity: 'base', numeric: true })`: letters alone, so neither
/// case nor accents tell two apart, and digits by the number they make ("v2" before "v10").
pub fn locale_compare_base_numeric(a: &str, b: &str) -> Ordering {
    static BASE_NUMERIC: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
        let mut prefs = CollatorPreferences::default();
        prefs.numeric_ordering = Some(CollationNumericOrdering::True);
        let mut options = CollatorOptions::default();
        options.strength = Some(Strength::Primary);
        Collator::try_new(prefs, options).unwrap()
    });
    BASE_NUMERIC.compare(a, b)
}

/// How JavaScript's `<` and a plain `sort()` order two strings: by UTF-16 units, which puts a
/// character beyond U+FFFF before U+E000 to U+FFFF, where Rust's order puts it after.
pub fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Cases {
        pairs: Vec<Pair>,
    }

    #[derive(Deserialize)]
    struct Pair {
        a: String,
        b: String,
        plain: i8,
        base_numeric: i8,
    }

    fn sign(o: Ordering) -> i8 {
        o as i8
    }

    #[test]
    fn strings_are_ordered_as_node_orders_them() {
        let cases: Cases = serde_json::from_str(include_str!("collate_cases.json")).unwrap();
        assert_eq!(cases.pairs.len(), 3032);
        let wrong: Vec<String> = cases
            .pairs
            .iter()
            .filter_map(|p| {
                let (plain, base) = (sign(locale_compare(&p.a, &p.b)), sign(locale_compare_base_numeric(&p.a, &p.b)));
                (plain != p.plain || base != p.base_numeric).then(|| {
                    format!("{:?} {:?}: {plain} {base}, today {} {}", p.a, p.b, p.plain, p.base_numeric)
                })
            })
            .collect();
        assert!(wrong.is_empty(), "{} of {}: {wrong:#?}", wrong.len(), cases.pairs.len());
    }

    #[test]
    fn javascript_compares_strings_by_utf16_units() {
        assert_eq!(utf16_cmp("\u{1F600}", "\u{FF21}"), Ordering::Less);
        assert_eq!("\u{1F600}".cmp("\u{FF21}"), Ordering::Greater);
        assert_eq!(utf16_cmp("a", "b"), Ordering::Less);
    }
}
