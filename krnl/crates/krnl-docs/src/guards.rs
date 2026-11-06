//! The parts of hub/convex/prosemirror.ts that guard a write and number its revision, with no
//! storage in them, so they stay exactly as today whatever holds the document.

use krnl_core::{AppError, AppResult};

use crate::revisions::{RevisionKind, RevisionMetadata, EDIT_SESSION_MS};

/// The conflict every stale write gets.
pub const CHANGED: &str = "Document changed; read it again before editing";

/// TS: prosemirror.ts:194 validVersion. `Number.isSafeInteger(version) && version >= 0`.
pub fn valid_version(version: Option<f64>) -> AppResult<()> {
    match version {
        Some(v) if !(v.fract() == 0.0 && v.abs() <= 9_007_199_254_740_991.0) || v < 0.0 => {
            Err(AppError::app("bad_request", "Invalid document revision or version"))
        }
        _ => Ok(()),
    }
}

/// TS: prosemirror.ts:198 expectCurrent. `revision` is the page row's (`doc.revision ?? 0`),
/// `version` the live step version.
pub fn expect_current(
    revision: Option<i64>,
    version: i64,
    expected_revision: Option<f64>,
    base_version: Option<f64>,
) -> AppResult<()> {
    valid_version(expected_revision)?;
    valid_version(base_version)?;
    if expected_revision.is_some_and(|e| e != revision.unwrap_or(0) as f64)
        || base_version.is_some_and(|b| b != version as f64)
    {
        return Err(AppError::app("conflict", CHANGED));
    }
    Ok(())
}

/// TS: prosemirror.ts:132: the number the next recorded revision gets. It advances on every
/// change, so `expectedRevision` guards stay exact.
pub fn next_revision(revision: Option<i64>) -> i64 {
    revision.unwrap_or(0) + 1
}

/// TS: prosemirror.ts:144-157: whether a recorded edit joins the latest revision (one author's
/// session, fixed from its first write) instead of starting a new one. `latest` is only looked up
/// for an edit of a draft, as today.
pub fn joins_session(
    latest: Option<&RevisionMetadata>,
    revision: Option<i64>,
    created_by: &str,
    kind: RevisionKind,
    status: Option<&str>,
    now: f64,
) -> bool {
    if kind != RevisionKind::Edit || status.unwrap_or("draft") != "draft" {
        return false;
    }
    let Some(latest) = latest else { return false };
    latest.revision == revision.unwrap_or(0)
        && latest.created_by == created_by
        && latest.kind == Some(RevisionKind::Edit)
        && latest.protected != Some(true)
        && now >= latest.created_at
        && now - latest.created_at < EDIT_SESSION_MS
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(r: AppResult<()>) -> String {
        match r.unwrap_err() {
            AppError::App { code, message } => format!("{code}: {message}"),
            other => other.to_string(),
        }
    }

    #[test]
    fn stale_guards_are_refused_as_today() {
        assert!(expect_current(Some(3), 7, Some(3.0), Some(7.0)).is_ok());
        assert!(expect_current(None, 1, Some(0.0), None).is_ok());
        assert!(expect_current(Some(3), 7, None, None).is_ok());
        assert_eq!(message(expect_current(Some(3), 7, Some(2.0), None)), format!("conflict: {CHANGED}"));
        assert_eq!(message(expect_current(Some(3), 7, None, Some(6.0))), format!("conflict: {CHANGED}"));
        assert_eq!(
            message(expect_current(Some(3), 7, Some(1.5), None)),
            "bad_request: Invalid document revision or version"
        );
        assert_eq!(
            message(expect_current(Some(3), 7, None, Some(-1.0))),
            "bad_request: Invalid document revision or version"
        );
    }

    #[test]
    fn one_authors_edits_join_a_session_for_ten_minutes_from_its_start() {
        let latest = RevisionMetadata {
            revision: 4,
            created_by: "m1".into(),
            created_at: 1_000.0,
            kind: Some(RevisionKind::Edit),
            ..Default::default()
        };
        let joins = |by: &str, now: f64, status: Option<&str>| {
            joins_session(Some(&latest), Some(4), by, RevisionKind::Edit, status, now)
        };
        assert!(joins("m1", 1_000.0 + EDIT_SESSION_MS - 1.0, None));
        assert!(!joins("m1", 1_000.0 + EDIT_SESSION_MS, None));
        assert!(!joins("m2", 2_000.0, None));
        assert!(!joins("m1", 999.0, None));
        assert!(!joins("m1", 2_000.0, Some("approved")));
        assert!(!joins_session(Some(&latest), Some(5), "m1", RevisionKind::Edit, None, 2_000.0));
        assert!(!joins_session(Some(&latest), Some(4), "m1", RevisionKind::Restore, None, 2_000.0));
        assert_eq!(next_revision(None), 1);
        assert_eq!(next_revision(Some(4)), 5);
    }
}
