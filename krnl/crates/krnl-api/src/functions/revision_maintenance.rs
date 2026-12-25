//! hub/convex/revisionMaintenance.ts: thinning a page's old history in bounded steps.

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_docs::revisions::{is_restore_revision, RevisionKind, RevisionMetadata, OLD_HISTORY_BYTES};
use krnl_store::{Cursor, Doc, Index, IndexRange, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::js::{js_number, truthy};
use super::prosemirror::take_rows;
use super::{fields, str_of, Job, Jobs};
use crate::scheduler::run_after;
use crate::App;

pub const JOBS: Jobs = &[("revisionMaintenance:compact", Job::Mutation(compact))];

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Phase {
    Protect,
    Thin,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CompactArgs {
    doc_id: String,
    cutoff: f64,
    #[serde(default, deserialize_with = "optional")]
    phase: Option<Phase>,
    #[serde(default, deserialize_with = "optional")]
    cursor: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    hour: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    authors: Option<Vec<String>>,
    #[serde(default, deserialize_with = "optional")]
    old_bytes: Option<f64>,
}

/// A row as the revision helper reads it.
// TS: hub/convex/revisionMaintenance.ts:28, 66 isRestoreRevision(row)
fn metadata(row: &Doc) -> RevisionMetadata {
    RevisionMetadata {
        revision: row.get("revision").and_then(Value::as_f64).unwrap_or(0.0) as i64,
        created_by: str_of(row, "createdBy").into(),
        created_at: row.get("createdAt").and_then(Value::as_f64).unwrap_or(f64::NAN),
        updated_at: row.get("updatedAt").and_then(Value::as_f64),
        kind: row.get("kind").and_then(Value::as_str).and_then(RevisionKind::parse),
        reason: row.get("reason").and_then(Value::as_str).map(str::to_owned),
        restored_from: row.get("restoredFrom").and_then(Value::as_f64),
        protected: row.get("protected").and_then(Value::as_bool),
    }
}

/// No match gives NaN. The first complete match wins, including when an earlier prefix lacks digits.
// TS: hub/convex/revisionMaintenance.ts:29 Number(row.reason?.match(/restore revision (\d+)/i)?.[1])
fn legacy_source(reason: Option<&str>) -> f64 {
    let Some(reason) = reason else { return f64::NAN };
    const PREFIX: &[u8] = b"restore revision ";
    for (i, part) in reason.as_bytes().windows(PREFIX.len()).enumerate() {
        if part.eq_ignore_ascii_case(PREFIX) {
            let tail = &reason[i + PREFIX.len()..];
            let n = tail.bytes().take_while(u8::is_ascii_digit).count();
            if n > 0 {
                return tail[..n].parse().unwrap_or(f64::NAN);
            }
        }
    }
    f64::NAN
}

/// A bounded internal index read. Nothing here is returned to a viewer.
// TS: hub/server/engine/runtime.ts, revisionPage
fn page(r: &Read, range: &IndexRange, cursor: Option<&str>) -> AppResult<(Vec<Doc>, bool, String)> {
    if cursor == Some("_end_cursor") {
        return Ok((Vec::new(), true, "_end_cursor".into()));
    }
    let after = match cursor {
        None | Some("") => None,
        Some(c) => {
            Some(Cursor::decode_exact(c).ok_or_else(|| AppError::BadArgs(format!("cannot read the cursor {c:?}")))?)
        }
    };
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let (rows, more) =
        r.walk(range, Order::Desc, after.as_ref())?.visible_page(&anyone, &|_: &Viewer, _: &Doc| true, 50);
    // The extra row used to find `more` is not consumed by the cursor. The cursor stays valid
    // after thinning deletes the last row of this page.
    let cursor = rows
        .last()
        .filter(|_| more)
        .map(|d| range.index().cursor(d.get()).encode())
        .unwrap_or_else(|| "_end_cursor".into());
    Ok((rows.into_iter().map(Visible::into_inner).collect(), !more, cursor))
}

/// The UTF-8 byte count of the row as JSON.stringify writes it.
// TS: hub/convex/revisionMaintenance.ts:76 TextEncoder().encode(JSON.stringify(row)).byteLength
fn row_bytes(row: &Doc) -> usize {
    // krnl-store inserts _creationTime then _id, and serde_json has no preserve_order feature
    // (Cargo.toml and Cargo.lock), so its maps sort every key. Convex returns _id, _creationTime,
    // then stored fields. Order changes no bytes in the total. The docs writer keeps JavaScript's
    // string escapes and number text, including whole numbers, exponents and negative zero.
    let mut text = String::new();
    krnl_docs::js::write_json(&mut text, &Value::Object(row.clone()), &|keys| keys);
    text.len()
}

/// Protect restore sources first, then keep at most one old ordinary snapshot per author and hour,
/// subject to the shared byte budget. Every scheduled transaction walks at most one page.
// TS: hub/convex/revisionMaintenance.ts:8 compact
fn compact(_: &App, w: &Write, mut a: Value) -> AppResult<Value> {
    let CompactArgs { doc_id, cutoff, phase, cursor, mut hour, authors, old_bytes } = args(a.clone())?;
    id_arg(&doc_id, Table::Docs, "docId")?;
    if w.get(Table::Docs, &doc_id)?.is_none() {
        return Ok(Value::Null);
    }
    let revisions = Index::get(Table::DocRevisions, "by_docId_and_revision")?.eq("docId", doc_id.as_str());
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let all = |_: &Viewer, _: &Doc| true;
    if phase.unwrap_or(Phase::Protect) == Phase::Protect {
        let (rows, done, next) = page(w, &revisions, cursor.as_deref())?;
        for row in rows {
            let m = metadata(&row);
            if !is_restore_revision(&m) {
                continue;
            }
            // `??` falls back only for an absent or null field. A present value of another type
            // fails Number.isSafeInteger instead of falling back to the reason.
            let source = match row.get("restoredFrom") {
                None | Some(Value::Null) => legacy_source(m.reason.as_deref()),
                Some(value) => value.as_f64().unwrap_or(f64::NAN),
            };
            // Number.isSafeInteger refuses rounded digits beyond 2^53, infinities and fractions.
            if !source.is_finite() || source.fract() != 0.0 || !(1.0..=9_007_199_254_740_991.0).contains(&source) {
                continue;
            }
            let source_range = revisions.clone().eq("revision", js_number(source));
            let mut sources = w.walk(&source_range, Order::Asc, None)?.visible_take(&anyone, &all, 2);
            if sources.len() > 1 {
                let ids = sources.iter().map(|row| str_of(row.get(), "_id")).collect::<Vec<_>>();
                return Err(AppError::Internal(anyhow::anyhow!(
                    "unique() query returned more than one result from table docRevisions: [{}, ...]",
                    ids.join(", ")
                )));
            }
            if let Some(source) = sources.pop().map(Visible::into_inner).filter(|row| !truthy(row.get("protected"))) {
                w.patch(Table::DocRevisions, str_of(&source, "_id"), fields(json!({ "protected": true })))?;
            }
        }
        let next = if done {
            json!({ "docId": doc_id, "cutoff": js_number(cutoff), "phase": "thin" })
        } else {
            a["cursor"] = json!(next);
            a
        };
        run_after(w, 0.0, "revisionMaintenance:compact", next)?;
        return Ok(Value::Null);
    }
    // Only the ids: every row has its `_id`, whatever fields are asked for.
    let end = |order| w.walk_projected_batch(&revisions, order, &[], None, 1).map(|rows| take_rows(rows, 1).pop());
    let (first, latest) = (end(Order::Asc)?, end(Order::Desc)?);
    let range = Index::get(Table::DocRevisions, "by_docId_and_createdAt")?
        .eq("docId", doc_id)
        .lt("createdAt", js_number(cutoff));
    let (rows, done, next) = page(w, &range, cursor.as_deref())?;
    // A Set keeps first-seen order, including when the supplied array repeats a name.
    let mut seen = Vec::new();
    for author in authors.unwrap_or_default() {
        if !seen.contains(&author) {
            seen.push(author);
        }
    }
    let mut old_bytes = old_bytes.unwrap_or(0.0);
    for row in rows {
        let m = metadata(&row);
        if first.as_ref().is_some_and(|f| f.get("_id") == row.get("_id"))
            || latest.as_ref().is_some_and(|f| f.get("_id") == row.get("_id"))
            || truthy(row.get("protected"))
            || is_restore_revision(&m)
            || m.kind == Some(RevisionKind::Status)
            || m.updated_at.unwrap_or(m.created_at) >= cutoff
        {
            continue;
        }
        let bucket = (m.created_at / 3_600_000.0).floor();
        if hour != Some(bucket) {
            hour = Some(bucket);
            seen.clear();
        }
        let bytes = row_bytes(&row) as f64;
        let first_by_author = !seen.contains(&m.created_by);
        if first_by_author {
            seen.push(m.created_by);
        }
        if first_by_author && old_bytes + bytes <= OLD_HISTORY_BYTES as f64 {
            old_bytes += bytes;
        } else {
            w.delete(Table::DocRevisions, str_of(&row, "_id"))?;
        }
    }
    if !done {
        a["cursor"] = json!(next);
        // An undefined hour is omitted, rather than written as null, as the validator requires.
        if let Some(hour) = hour {
            a["hour"] = js_number(hour);
        }
        a["authors"] = json!(seen);
        a["oldBytes"] = js_number(old_bytes);
        run_after(w, 0.0, "revisionMaintenance:compact", a)?;
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests;
