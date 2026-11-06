//! TS: hub/convex/lib/revisions.ts. A document's revision history: how long one person's edits
//! count as one revision, and which revisions compaction keeps.

use std::collections::{BTreeSet, HashMap};

use krnl_core::{AppError, AppResult};
use serde_json::Value;

/// Fixed from the first write, rather than extended by each append: at most six edit snapshots
/// per hour for a continuous, single-author session.
pub const EDIT_SESSION_MS: f64 = 10.0 * 60_000.0;
pub const RECENT_HISTORY_MS: f64 = 24.0 * 3_600_000.0;
pub const OLD_HISTORY_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RevisionKind {
    Created,
    Edit,
    Restore,
    Status,
}

impl RevisionKind {
    pub fn as_str(self) -> &'static str {
        match self {
            RevisionKind::Created => "created",
            RevisionKind::Edit => "edit",
            RevisionKind::Restore => "restore",
            RevisionKind::Status => "status",
        }
    }

    pub fn parse(s: &str) -> Option<RevisionKind> {
        Some(match s {
            "created" => RevisionKind::Created,
            "edit" => RevisionKind::Edit,
            "restore" => RevisionKind::Restore,
            "status" => RevisionKind::Status,
            _ => return None,
        })
    }
}

/// A revision row's metadata. Times are milliseconds, as JavaScript numbers.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RevisionMetadata {
    pub revision: i64,
    pub created_by: String,
    pub created_at: f64,
    pub updated_at: Option<f64>,
    pub kind: Option<RevisionKind>,
    pub reason: Option<String>,
    pub restored_from: Option<f64>,
    pub protected: Option<bool>,
}

/// `needle` in `haystack`, ignoring case as a JavaScript `/i` regular expression does for ASCII
/// letters (the only letters these patterns have). Returns where the match ends.
fn find_ascii_ci(haystack: &str, needle: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    (0..=h.len().checked_sub(n.len())?).find(|&i| h[i..i + n.len()].eq_ignore_ascii_case(n)).map(|i| i + n.len())
}

/// TS: lib/revisions.ts:23 revisionContent: a snapshot's Markdown. New snapshots keep exact
/// rich blocks, and their Markdown is made from them; legacy Markdown-only snapshots remain
/// readable.
pub fn revision_content(markdown: Option<&str>, blocks: Option<&Value>) -> AppResult<String> {
    if let Some(markdown) = markdown {
        return Ok(markdown.to_owned());
    }
    match blocks {
        Some(Value::Array(blocks)) => Ok(crate::blocknote::blocks_to_markdown(blocks)),
        _ => Err(AppError::app("conflict", "Revision content is missing")),
    }
}

pub fn is_restore_revision(snapshot: &RevisionMetadata) -> bool {
    snapshot.kind == Some(RevisionKind::Restore)
        || find_ascii_ci(snapshot.reason.as_deref().unwrap_or(""), "restore").is_some()
}

/// `Number(reason?.match(/restore revision (\d+)/i)?.[1])`: NaN (`None`) when there is no match.
fn legacy_source(reason: Option<&str>) -> Option<f64> {
    let mut rest = reason?;
    loop {
        let end = find_ascii_ci(rest, "restore revision ")?;
        let digits: &str = {
            let tail = &rest[end..];
            let len = tail.bytes().take_while(u8::is_ascii_digit).count();
            &tail[..len]
        };
        if !digits.is_empty() {
            return digits.parse::<f64>().ok();
        }
        // A match without digits: a regular expression tries again further on.
        rest = &rest[end - "restore revision ".len() + 1..];
    }
}

/// `Number.isSafeInteger(n) && n > 0`.
fn safe_positive(n: f64) -> bool {
    n.fract() == 0.0 && n > 0.0 && n <= 9_007_199_254_740_991.0
}

/// Protected checkpoints are exceptions to the hourly cap. Keep both the restore event and its
/// source, including sources named by legacy reasons.
pub fn retained_revisions(rows: &[RevisionMetadata]) -> BTreeSet<i64> {
    let mut sorted: Vec<&RevisionMetadata> = rows.iter().collect();
    sorted.sort_by_key(|r| r.revision);
    let mut keep = BTreeSet::new();
    let (Some(first), Some(last)) = (sorted.first(), sorted.last()) else { return keep };
    keep.insert(first.revision);
    keep.insert(last.revision);
    let mut hourly: HashMap<(String, i64), i64> = HashMap::new();
    for row in sorted {
        if is_restore_revision(row) || row.kind == Some(RevisionKind::Status) || row.protected == Some(true) {
            keep.insert(row.revision);
            // TS: lib/revisions.ts:47: `restoredFrom ?? Number(match)`, so a stored 0 does not fall
            // back to the reason.
            let source = row.restored_from.or_else(|| legacy_source(row.reason.as_deref()));
            if let Some(source) = source.filter(|s| safe_positive(*s)) {
                keep.insert(source as i64);
            }
        } else {
            hourly.insert((row.created_by.clone(), (row.created_at / 3_600_000.0).floor() as i64), row.revision);
        }
    }
    keep.extend(hourly.into_values());
    keep
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(revision: i64, by: &str, at: f64) -> RevisionMetadata {
        RevisionMetadata {
            revision,
            created_by: by.into(),
            created_at: at,
            kind: Some(RevisionKind::Edit),
            ..Default::default()
        }
    }

    // TS: hub/tests/revision-compaction.test.ts:11
    #[test]
    fn hourly_thinning_protects_first_latest_authors_restore_events_sources_and_status_checkpoints() {
        let mut rows: Vec<RevisionMetadata> = (0..15)
            .map(|i| RevisionMetadata {
                reason: Some("edit".into()),
                ..row(i + 1, if i % 2 == 1 { "b" } else { "a" }, i as f64 * 60_000.0)
            })
            .collect();
        rows[5].kind = Some(RevisionKind::Restore);
        rows[5].reason = Some("Restore revision 3".into());
        rows[7].kind = Some(RevisionKind::Restore);
        rows[7].reason = Some("Archive content restore".into());
        rows[9].kind = Some(RevisionKind::Restore);
        rows[9].restored_from = Some(4.0);
        rows[10].kind = Some(RevisionKind::Status);
        assert_eq!(retained_revisions(&rows), BTreeSet::from([1, 3, 4, 6, 8, 10, 11, 14, 15]));
        assert!(retained_revisions(&[]).is_empty());
        assert_eq!(retained_revisions(&rows[..1]), BTreeSet::from([1]));
        // UTC-hour buckets use the original session start, not its last edit.
        let first = &rows[0];
        let rows = [
            RevisionMetadata { updated_at: Some(3_599_999.0), ..first.clone() },
            RevisionMetadata { revision: 2, created_at: 3_590_000.0, updated_at: Some(3_600_000.0), ..first.clone() },
            RevisionMetadata { revision: 3, created_at: 3_600_001.0, ..first.clone() },
        ];
        assert_eq!(retained_revisions(&rows), BTreeSet::from([1, 2, 3]));
    }

    #[test]
    fn the_last_revision_of_each_author_hour_is_kept_with_the_first_and_last() {
        let h = 3_600_000.0;
        let rows =
            vec![row(1, "a", 0.0), row(2, "a", 10.0), row(3, "b", 20.0), row(4, "a", h + 1.0), row(5, "a", h + 2.0)];
        assert_eq!(retained_revisions(&rows), BTreeSet::from([1, 2, 3, 5]));
        assert!(retained_revisions(&[]).is_empty());
    }

    #[test]
    fn restores_keep_their_source_including_legacy_reasons() {
        let mut restore = row(6, "a", 0.0);
        restore.kind = Some(RevisionKind::Restore);
        restore.restored_from = Some(2.0);
        let mut legacy = row(8, "a", 1.0);
        legacy.reason = Some("Restore Revision 3 from yesterday".into());
        let mut status = row(9, "a", 2.0);
        status.kind = Some(RevisionKind::Status);
        let mut zero = row(10, "a", 3.0);
        zero.kind = Some(RevisionKind::Restore);
        zero.restored_from = Some(0.0);
        zero.reason = Some("restore revision 4".into());
        let rows = vec![
            row(1, "a", 0.0),
            row(2, "a", 0.0),
            row(3, "a", 0.0),
            row(4, "a", 0.0),
            restore,
            legacy,
            status,
            zero,
            row(11, "a", 4.0),
        ];
        assert!(is_restore_revision(&rows[5]));
        // 4 is named only by a reason on a row whose restoredFrom is 0: not kept.
        assert_eq!(retained_revisions(&rows), BTreeSet::from([1, 2, 3, 6, 8, 9, 10, 11]));
        assert_eq!(legacy_source(Some("restore revision x, restore revision 12")), Some(12.0));
        assert_eq!(legacy_source(Some("restored")), None);
    }
}
