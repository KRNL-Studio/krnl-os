//! Paginated queries as the engine runs them (wire notes 4.8): `paginationOpts` in, a page and the
//! cursor to the next one out.

use krnl_core::access::{Viewer, Visible, Walk};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Page, Read};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{optional, required};
use super::str_of;

/// The most rows one page holds, whatever `numItems` asks for.
pub(crate) const PAGE_MAX: usize = 1000;

/// A paginated query's `paginationOpts`, as `paginationOptsValidator` takes them: `cursor` must be
/// given, if only as null.
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageOpts {
    pub num_items: f64,
    #[serde(deserialize_with = "required")]
    pub cursor: Option<String>,
    #[serde(default)]
    pub end_cursor: Option<String>,
    // Taken, as the validator takes them, and not used: this store has no read limits to set.
    #[serde(default, rename = "id", deserialize_with = "optional")]
    _id: Option<f64>,
    #[serde(default, rename = "maximumRowsRead", deserialize_with = "optional")]
    _maximum_rows_read: Option<f64>,
    #[serde(default, rename = "maximumBytesRead", deserialize_with = "optional")]
    _maximum_bytes_read: Option<f64>,
}

/// Where a cursor points. None, "" and "_end_cursor" point nowhere, as in the engine. Anything else
/// must be a cursor this core gave out: the engine fails the query on one it cannot read.
fn place(cursor: Option<&str>) -> AppResult<Option<Page>> {
    match cursor {
        None | Some("" | "_end_cursor") => Ok(None),
        Some(c) => Page::decode(c)
            .filter(|p| p.created.is_finite())
            .map(Some)
            .ok_or_else(|| AppError::BadArgs(format!("cannot read the cursor {c:?}"))),
    }
}

/// One page of a newest-first walk, honouring `cursor` (exclusive) and `endCursor` (inclusive) as
/// the UI's paginated queries need, with `keep` checked while walking.
pub fn page_desc(
    r: &Read,
    viewer: &Viewer,
    table: Table,
    eq: &[(&str, Value)],
    opts: &PageOpts,
    keep: &dyn Fn(&Viewer, &Doc) -> bool,
) -> AppResult<(Vec<Visible<Doc>>, bool, String)> {
    let made = |d: &Doc| d["_creationTime"].as_f64().unwrap_or(0.0);
    page_by(&made, viewer, opts, keep, |after| r.scan(table, eq, krnl_store::Order::Desc, after))
}

/// As `page_desc`, over any walk that runs from the latest `at` down, and by id where two are the same. The cursors
/// carry that time.
pub fn page_by<I: Iterator<Item = Doc>>(
    at: &dyn Fn(&Doc) -> f64,
    viewer: &Viewer,
    opts: &PageOpts,
    keep: &dyn Fn(&Viewer, &Doc) -> bool,
    walk: impl FnOnce(Option<Page>) -> anyhow::Result<Walk<I>>,
) -> AppResult<(Vec<Visible<Doc>>, bool, String)> {
    if opts.num_items < 0.0 {
        return Err(AppError::BadArgs(format!("numItems must be a positive number, not {}", opts.num_items)));
    }
    if opts.cursor.as_deref() == Some("_end_cursor") {
        return Ok((Vec::new(), true, "_end_cursor".into()));
    }
    let after = place(opts.cursor.as_deref())?;
    let end = place(opts.end_cursor.as_deref())?;
    let walk = walk(after)?;
    let (rows, more) = match &end {
        // Up to and including the end cursor, however many rows that is.
        Some(end) => walk.visible_until(viewer, &keep, usize::MAX, |d: &Doc| {
            let c = at(d);
            c < end.created || (c == end.created && str_of(d, "_id") < end.id.as_str())
        }),
        // The engine stops once the page holds `numItems` rows, so 1.5 takes 2 and 0 takes 1.
        None => walk.visible_page(viewer, &keep, (opts.num_items.ceil() as usize).clamp(1, PAGE_MAX)),
    };
    let cursor = match rows.last() {
        Some(last) if more || end.is_some() => {
            Page { created: at(last.get()), id: str_of(last.get(), "_id").to_owned() }.encode()
        }
        _ => "_end_cursor".into(),
    };
    let done = !more && end.is_none();
    Ok((rows, done, if end.is_some() { opts.end_cursor.clone().unwrap_or_default() } else { cursor }))
}

/// A paginated answer in the engine's shape.
pub fn paginated(page: Vec<Value>, is_done: bool, cursor: String) -> Value {
    json!({ "continueCursor": cursor, "isDone": is_done, "page": page, "pageStatus": null, "splitCursor": null })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::functions::args::args;

    #[test]
    fn page_options_are_checked_as_the_validator_checks_them() {
        let opts = |v: Value| args::<PageOpts>(v);
        assert!(opts(json!({ "cursor": null, "numItems": 1.5, "endCursor": null, "id": 3, "maximumRowsRead": 10, "maximumBytesRead": 10 })).is_ok());
        assert!(opts(json!({ "numItems": 40 })).is_err());
        assert!(opts(json!({ "cursor": null })).is_err());
        assert!(opts(json!({ "cursor": null, "numItems": 40, "extra": 1 })).is_err());
        assert!(opts(json!({ "cursor": null, "numItems": 40, "id": null })).is_err());
    }

    #[test]
    fn only_cursors_this_core_made_are_read() {
        assert!(place(None).unwrap().is_none());
        assert!(place(Some("")).unwrap().is_none());
        assert!(place(Some("_end_cursor")).unwrap().is_none());
        let made = Page { created: 1_793_896_283_157.25, id: "k97bakgrzq6bgpschqbcjzbn0wrqzt1b".into() }.encode();
        assert_eq!(place(Some(&made)).unwrap().map(|p| p.id), Some("k97bakgrzq6bgpschqbcjzbn0wrqzt1b".to_owned()));
        for bad in ["garbage", "123", "[]", "NaN:k97bakgrzq6bgpschqbcjzbn0wrqzt1b"] {
            assert!(matches!(place(Some(bad)), Err(AppError::BadArgs(_))), "{bad}");
        }
    }
}
