//! lib/many.ts: one change to several people, keys, connections or runs (KOB-147).

use std::collections::{HashMap, HashSet};

use krnl_core::{AppError, AppResult};
use serde_json::{json, Value};

/// The most people, keys, connections or runs one change takes (KOB-147): more than a list shows at once.
pub(crate) const MANY_MAX: usize = 100;

/// lib/many.ts `eachOnce`: does `act` to each id once. One refused is skipped in the refusal's own
/// words, and the rest still go; `act` may also return a reason of its own to skip one. Each
/// refusal comes before its writes, so a skipped one leaves nothing half done. Returns `manyV`: how
/// many it made, and each it skipped, saying why. What is not a refusal (a path not ported, a fault)
/// fails the whole change, as TS rethrows what is not a ConvexError.
pub(crate) fn each_once(
    ids: &[String],
    what: &str,
    mut act: impl FnMut(&str) -> AppResult<Option<String>>,
) -> AppResult<Value> {
    if ids.len() > MANY_MAX {
        return Err(AppError::app(
            "bad_request",
            format!("ids: change at most {MANY_MAX} {what} at once, not {}", ids.len()),
        ));
    }
    let mut done = 0;
    let mut skipped = Vec::new();
    let mut seen = HashSet::new();
    for id in ids.iter().filter(|id| seen.insert(id.as_str())) {
        match act(id) {
            // An empty reason is no reason, as `if (reason)` reads it.
            Ok(Some(reason)) if !reason.is_empty() => skipped.push(json!({ "id": id, "reason": reason })),
            Ok(_) => done += 1,
            // Any refusal (`ConvexError`), with data or without, in its own words.
            Err(AppError::App { message, .. } | AppError::AppWithData { message, .. }) => {
                skipped.push(json!({ "id": id, "reason": message }))
            }
            Err(e) => return Err(e),
        }
    }
    Ok(json!({ "done": done, "skipped": skipped }))
}

/// Each item once by `id`, in the order each id was first named, holding the value it was last named
/// with (as a JS `Map` set again keeps its place). One pass: a long list, which the `MANY_MAX` cap meets
/// only after this, no longer costs a scan of everything kept so far per item while the write is held.
pub(crate) fn last_of_each<T>(items: Vec<T>, id: impl Fn(&T) -> &str) -> Vec<T> {
    let mut at: HashMap<String, usize> = HashMap::with_capacity(items.len());
    let mut out: Vec<T> = Vec::with_capacity(items.len());
    for item in items {
        match at.get(id(&item)) {
            Some(&i) => out[i] = item,
            None => {
                at.insert(id(&item).to_owned(), out.len());
                out.push(item);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_id_keeps_its_first_place_and_its_last_value() {
        let named = vec![("a", 1), ("b", 2), ("a", 3), ("c", 4), ("b", 5)];
        assert_eq!(last_of_each(named, |x| x.0), vec![("a", 3), ("b", 5), ("c", 4)]);
        assert!(last_of_each(Vec::<(&str, i32)>::new(), |x| x.0).is_empty());
        // A long list with every id named twice still comes down to each id once, in order.
        let long: Vec<(String, usize)> = (0..200_000).chain(0..200_000).map(|n| (format!("id{n}"), n)).collect();
        let once = last_of_each(long, |x| x.0.as_str());
        assert_eq!(once.len(), 200_000);
        assert_eq!(once[123_456], ("id123456".to_owned(), 123_456));
    }

    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn each_is_done_once_and_a_refusal_skips_only_that_one() {
        let mut seen = Vec::new();
        let out = each_once(&ids(&["a", "b", "a", "c", "d"]), "runs", |id| {
            seen.push(id.to_string());
            match id {
                "b" => Err(AppError::app("forbidden", "Not yours")),
                "c" => Ok(Some("It has ended".into())),
                "d" => Ok(Some(String::new())),
                _ => Ok(None),
            }
        })
        .unwrap();
        assert_eq!(seen, ["a", "b", "c", "d"]);
        assert_eq!(
            out,
            json!({ "done": 2, "skipped": [{ "id": "b", "reason": "Not yours" }, { "id": "c", "reason": "It has ended" }] })
        );
    }

    #[test]
    fn more_than_the_most_is_refused_before_anything_is_done() {
        let many: Vec<String> = (0..=MANY_MAX).map(|i| i.to_string()).collect();
        let e = each_once(&many, "runs", |_| panic!("nothing is done")).unwrap_err();
        assert_eq!(e.to_string(), "ids: change at most 100 runs at once, not 101");
    }

    // TS: hub/convex/lib/many.ts:25, which skips any ConvexError, data and all.
    #[test]
    fn a_refusal_with_data_is_skipped_in_its_own_words_too() {
        let out = each_once(&ids(&["a", "b"]), "docs", |id| match id {
            "a" => Err(AppError::AppWithData {
                code: "conflict",
                message: "Changed since".into(),
                data: vec![("revision", json!(2))],
            }),
            _ => Ok(None),
        })
        .unwrap();
        assert_eq!(out, json!({ "done": 1, "skipped": [{ "id": "a", "reason": "Changed since" }] }));
    }

    #[test]
    fn an_error_that_is_not_a_refusal_stops_the_change() {
        let mut acted = Vec::new();
        let e = each_once(&ids(&["a", "b"]), "runs", |id| {
            acted.push(id.to_string());
            Err(AppError::Unported("x"))
        })
        .unwrap_err();
        assert!(matches!(e, AppError::Unported("x")));
        assert_eq!(acted, ["a"], "nothing after it is done");
    }
}
