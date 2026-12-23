//! Prototype: today's revision numbers and conflict refusals kept on a document whose content is
//! Yjs data. `Live` stands in for the docs row and step log the core will keep (unit 4); its
//! guards and numbering are krnl-docs' ports of prosemirror.ts.

use krnl_core::AppError;
use krnl_docs::document::{blocks_node, document_blocks};
use krnl_docs::guards::{expect_current, joins_session, next_revision, CHANGED};
use krnl_docs::pm::model::Node;
use krnl_docs::revisions::{RevisionKind, RevisionMetadata};
use krnl_docs::yjs::YDoc;
use serde_json::{json, Value};

/// One device's copy of a document: content as Yjs, plus the counters today's row keeps.
struct Live {
    y: YDoc,
    /// prosemirror-sync's step version: what `baseVersion` guards.
    version: i64,
    /// The page row's revision: what `expectedRevision` guards.
    revision: Option<i64>,
    history: Vec<RevisionMetadata>,
}

impl Live {
    fn new(device: u64, state: &[u8]) -> Live {
        Live { y: YDoc::load(device, &[state]).unwrap(), version: 1, revision: Some(1), history: Vec::new() }
    }

    fn blocks(&self) -> Vec<Value> {
        document_blocks(&self.y.read().doc).unwrap()
    }

    /// TS: prosemirror.ts recordDocument, the numbering part.
    fn record(&mut self, by: &str, kind: RevisionKind, now: f64) -> i64 {
        let revision = next_revision(self.revision);
        let latest = self.history.last();
        if joins_session(latest, self.revision, by, kind, None, now) {
            let latest = self.history.last_mut().unwrap();
            latest.revision = revision;
            latest.updated_at = Some(now);
        } else {
            self.history.push(RevisionMetadata {
                revision,
                created_by: by.into(),
                created_at: now,
                kind: Some(kind),
                ..Default::default()
            });
        }
        self.revision = Some(revision);
        revision
    }

    /// A guarded write (commitDocument): refused when stale, else one step and one revision.
    fn write(
        &mut self,
        by: &str,
        expected_revision: Option<i64>,
        base_version: Option<i64>,
        blocks: Value,
        now: f64,
    ) -> Result<(i64, i64, Vec<u8>), AppError> {
        expect_current(
            self.revision,
            self.version,
            expected_revision.map(|r| r as f64),
            base_version.map(|v| v as f64),
        )?;
        let read = self.y.read();
        let update = self.y.write(&blocks_node(&blocks)?, &mut { read.mapping });
        self.version += 1;
        let revision = self.record(by, RevisionKind::Edit, now);
        Ok((revision, self.version, update))
    }

    /// Another device's update. If it changed the document, the editor gets it as one step and it
    /// is recorded, so any guard taken before it fails.
    fn receive(&mut self, update: &[u8], by: &str, now: f64) {
        let before = self.y.read().doc.to_json_string();
        self.y.apply(update).unwrap();
        if self.y.read().doc.to_json_string() != before {
            self.version += 1;
            self.record(by, RevisionKind::Edit, now);
        }
    }
}

fn page(text: &str, more: &str) -> Value {
    json!([
        { "id": "a", "type": "paragraph", "content": text },
        { "id": "b", "type": "paragraph", "content": more },
    ])
}

fn conflict(r: Result<(i64, i64, Vec<u8>), AppError>) -> bool {
    matches!(r, Err(AppError::App { code: "conflict", message }) if message == CHANGED)
}

fn start() -> Vec<u8> {
    let y = YDoc::new(1);
    let read = y.read();
    y.write(&blocks_node(&page("one", "two")).unwrap(), &mut { read.mapping });
    y.state()
}

#[test]
fn revisions_advance_and_stale_guards_are_refused_as_today() {
    let mut live = Live::new(11, &start());
    let (r, v, _) = live.write("agent", Some(1), None, page("one!", "two"), 0.0).unwrap();
    assert_eq!((r, v), (2, 2));
    // A guard from before that write is refused, by revision and by version.
    assert!(conflict(live.write("agent", Some(1), None, page("x", "y"), 1.0)));
    assert!(conflict(live.write("agent", None, Some(1), page("x", "y"), 1.0)));
    // The same author within ten minutes joins the session: one history row, the number advances.
    let (r, v, _) = live.write("agent", Some(2), Some(2), page("one!!", "two"), 60_000.0).unwrap();
    assert_eq!((r, v), (3, 3));
    assert_eq!(live.history.len(), 1);
    assert_eq!(live.history[0].revision, 3);
    // Another author starts a row of their own.
    live.write("person", Some(3), None, page("one!!", "two?"), 61_000.0).unwrap();
    assert_eq!(live.history.iter().map(|h| h.revision).collect::<Vec<_>>(), [3, 4]);
}

#[test]
fn a_merge_from_another_device_advances_the_guards_on_this_one() {
    let s = start();
    let (mut a, mut b) = (Live::new(21, &s), Live::new(22, &s));
    let (_, _, from_a) = a.write("agent on A", Some(1), Some(1), page("one, by A", "two"), 0.0).unwrap();
    let (_, _, from_b) = b.write("person on B", Some(1), Some(1), page("one", "two, by B"), 0.0).unwrap();
    // A reads at revision 2, version 2; then B's edit arrives.
    a.receive(&from_b, "person on B", 5.0);
    b.receive(&from_a, "agent on A", 5.0);
    assert_eq!(a.blocks(), b.blocks());
    assert_eq!(document_blocks(&blocks_node(&page("one, by A", "two, by B")).unwrap()).unwrap(), a.blocks());
    // The guard A took before the merge no longer passes: the agent must read again.
    assert!(conflict(a.write("agent on A", Some(2), None, page("z", "z"), 6.0)));
    assert!(conflict(a.write("agent on A", None, Some(2), page("z", "z"), 6.0)));
    assert_eq!((a.revision, a.version), (Some(3), 3));
    // Receiving the same update again changes nothing, so nothing is recorded twice.
    a.receive(&from_b, "person on B", 7.0);
    assert_eq!((a.revision, a.version), (Some(3), 3));
}

#[test]
fn yjs_keeps_a_table_colwidth_change_with_a_trailing_null() {
    let table = blocks_node(&json!([{
        "id": "table", "type": "table", "content": {
            "type": "tableContent", "columnWidths": [120], "rows": [{"cells": ["Cell"]}]
        }
    }]))
    .unwrap();
    let mut resized = table.to_json();
    let cell = &mut resized["content"][0]["content"][0]["content"][0]["content"][0]["content"][0];
    assert_eq!(cell["attrs"]["colwidth"], json!([120]));
    cell["attrs"]["colwidth"] = json!([120, null]);
    let resized = Node::from_json(&resized).unwrap();

    let y = YDoc::new(1);
    y.write(&table, &mut y.read().mapping);
    y.write(&resized, &mut y.read().mapping);
    assert_eq!(y.read().doc.to_json(), resized.to_json());
}
