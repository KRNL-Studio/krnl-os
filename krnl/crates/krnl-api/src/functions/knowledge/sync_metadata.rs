//! Replay admitted document metadata intents against the signed baseline. The caller
//! owns admission, persistence and publishing the reducer's local projection.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{ensure, Result};
use krnl_core::sync_types::{TransactionId, TypedRowId};
use krnl_core::Table;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(super) type IntentId = [u8; 32];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct IntentBase {
    pub checkpoint: [u8; 32],
    pub heads: BTreeSet<IntentId>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum IntentFormat {
    V1,
}

pub(super) fn intent_id(domain: &[u8], intent: &impl Serialize) -> Result<IntentId> {
    let mut hash = Sha256::new();
    hash.update(domain);
    hash.update(serde_json::to_vec(intent)?);
    Ok(hash.finalize().into())
}

/// Kahn replay with an ID tie-break. Unknown parents and their descendants stay waiting.
/// Duplicate delivery collapses at the ID index before ordering.
pub(super) fn causal_order(
    entries: impl IntoIterator<Item = (IntentId, BTreeSet<IntentId>)>,
) -> (Vec<IntentId>, BTreeSet<IntentId>) {
    let mut remaining = BTreeMap::new();
    let mut children = BTreeMap::<IntentId, Vec<IntentId>>::new();
    for (id, parents) in entries {
        remaining.insert(id, parents.len());
        for parent in parents {
            children.entry(parent).or_default().push(id);
        }
    }
    let mut ready: BTreeSet<_> = remaining.iter().filter_map(|(id, count)| (*count == 0).then_some(*id)).collect();
    let mut ordered = Vec::new();
    while let Some(id) = ready.pop_first() {
        remaining.remove(&id);
        ordered.push(id);
        for child in children.remove(&id).into_iter().flatten() {
            let count = remaining.get_mut(&child).expect("a child follows every parent");
            *count -= 1;
            if *count == 0 {
                ready.insert(child);
            }
        }
    }
    (ordered, remaining.into_keys().collect())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum MetadataField {
    DocType,
    Status,
    Tags,
    ReviewDueAt,
    SupersededBy,
    SourceUrl,
    ReviewedAt,
    ReviewedBy,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum MetadataChange {
    Clear,
    Set(Value),
}

impl MetadataChange {
    fn same_value(&self, other: &Self) -> bool {
        // Use the same JSON encoding as intent identity, including the sign of zero.
        serde_json::to_vec(self).expect("JSON values serialize")
            == serde_json::to_vec(other).expect("JSON values serialize")
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct MetadataIntent {
    pub format: IntentFormat,
    pub transaction: TransactionId,
    pub doc: TypedRowId,
    pub base: IntentBase,
    pub fields: BTreeMap<MetadataField, MetadataChange>,
    pub resolve: BTreeSet<MetadataField>,
}

impl MetadataIntent {
    pub fn id(&self) -> Result<IntentId> {
        intent_id(b"krnl-doc-metadata-v1\0", self)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Candidate {
    pub intent: IntentId,
    pub change: MetadataChange,
}

#[derive(Debug, PartialEq)]
pub(super) struct MetadataReplay {
    pub base: IntentBase,
    pub fields: BTreeMap<MetadataField, MetadataChange>,
    pub conflicts: BTreeMap<MetadataField, Vec<Candidate>>,
    pub rejected: BTreeSet<IntentId>,
    pub waiting: BTreeSet<IntentId>,
}

fn maximal<'a>(
    entries: impl Iterator<Item = &'a Candidate>,
    ancestors: &BTreeMap<IntentId, BTreeSet<IntentId>>,
) -> Vec<&'a Candidate> {
    let mut out: Vec<&Candidate> = Vec::new();
    for candidate in entries {
        out.retain(|old| !ancestors[&candidate.intent].contains(&old.intent));
        out.push(candidate);
    }
    out
}

fn has_conflict(candidates: &[&Candidate]) -> bool {
    candidates.first().is_some_and(|first| candidates.iter().any(|c| !first.change.same_value(&c.change)))
}

pub(super) fn replay_metadata(
    doc: &TypedRowId,
    checkpoint: [u8; 32],
    initial: &BTreeMap<MetadataField, MetadataChange>,
    intents: impl IntoIterator<Item = MetadataIntent>,
) -> Result<MetadataReplay> {
    ensure!(doc.table() == Table::Docs, "metadata needs a document row");
    let mut journal = BTreeMap::new();
    for intent in intents {
        ensure!(&intent.doc == doc && intent.base.checkpoint == checkpoint, "metadata intent names another baseline");
        journal.insert(intent.id()?, intent);
    }
    let (order, waiting) = causal_order(journal.iter().map(|(id, entry)| (*id, entry.base.heads.clone())));
    let mut ancestors = BTreeMap::<IntentId, BTreeSet<IntentId>>::new();
    let mut heads = BTreeSet::new();
    let mut rejected = BTreeSet::new();
    let mut edits = BTreeMap::<MetadataField, Vec<Candidate>>::new();
    for id in order {
        let entry = &journal[&id];
        let mut past = entry.base.heads.clone();
        for parent in &entry.base.heads {
            past.extend(ancestors[parent].iter().copied());
            heads.remove(parent);
        }
        heads.insert(id);
        let ready = !entry.fields.is_empty()
            && entry.resolve.iter().all(|field| entry.fields.contains_key(field))
            && entry.fields.keys().all(|field| {
                let known = maximal(
                    edits.get(field).into_iter().flatten().filter(|old| past.contains(&old.intent)),
                    &ancestors,
                );
                entry.resolve.contains(field) == has_conflict(&known)
            });
        ancestors.insert(id, past);
        if !ready {
            rejected.insert(id);
            continue;
        }
        for (&field, change) in &entry.fields {
            edits.entry(field).or_default().push(Candidate { intent: id, change: change.clone() });
        }
    }

    let mut fields = initial.clone();
    let mut conflicts = BTreeMap::new();
    for (field, changes) in edits {
        let mut current = maximal(changes.iter(), &ancestors);
        if has_conflict(&current) {
            // Only a value known to every candidate can stay published during a conflict.
            let common = maximal(
                changes.iter().filter(|old| current.iter().all(|c| ancestors[&c.intent].contains(&old.intent))),
                &ancestors,
            );
            if let Some(old) = common.first().filter(|_| !has_conflict(&common)) {
                fields.insert(field, old.change.clone());
            } else {
                fields.entry(field).or_insert(MetadataChange::Clear);
            }
            current.sort_by_key(|candidate| candidate.intent);
            conflicts.insert(field, current.into_iter().cloned().collect());
        } else if let Some(candidate) = current.first() {
            fields.insert(field, candidate.change.clone());
        }
    }
    Ok(MetadataReplay { base: IntentBase { checkpoint, heads }, fields, conflicts, rejected, waiting })
}

#[cfg(test)]
pub(super) mod tests {
    use krnl_core::new_id;
    use serde::de::DeserializeOwned;
    use serde_json::json;

    use super::*;
    use crate::functions::world::World;

    pub(in crate::functions::knowledge) fn through_stores<T: Serialize + DeserializeOwned + Clone>(
        label: &str,
        input: &[T],
    ) -> [Vec<T>; 2] {
        fn deliver<T: Serialize + DeserializeOwned>(world: &World, entries: impl IntoIterator<Item = T>) -> Vec<T> {
            world
                .app
                .store
                .write(|w| {
                    w.conn().execute("create table test_intents (body text not null)", [])?;
                    for intent in entries {
                        w.conn().execute("insert into test_intents values (?1)", [serde_json::to_string(&intent)?])?;
                    }
                    Ok(())
                })
                .unwrap();
            world
                .app
                .store
                .read(|r| {
                    let mut stmt = r.conn().prepare("select body from test_intents order by rowid")?;
                    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
                    rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
                })
                .unwrap()
        }
        let a = World::new(label);
        let b = World::new(label);
        [deliver(&a, input.iter().cloned()), deliver(&b, input.iter().rev().chain(input.first()).cloned())]
    }

    fn edit(
        doc: &TypedRowId,
        nonce: u8,
        heads: impl IntoIterator<Item = IntentId>,
        field: MetadataField,
        change: MetadataChange,
        resolve: bool,
    ) -> MetadataIntent {
        MetadataIntent {
            format: IntentFormat::V1,
            transaction: TransactionId([nonce; 16]),
            doc: doc.clone(),
            base: IntentBase { checkpoint: [7; 32], heads: heads.into_iter().collect() },
            fields: BTreeMap::from([(field, change)]),
            resolve: resolve.then_some(field).into_iter().collect(),
        }
    }

    #[test]
    fn disjoint_edits_merge_and_clear_conflicts_with_set_in_either_delivery_order() {
        use MetadataChange::{Clear, Set};
        use MetadataField::{SourceUrl, Tags};
        let doc = TypedRowId::new(Table::Docs, new_id(Table::Docs)).unwrap();
        let baseline = BTreeMap::from([(SourceUrl, Set(json!("prior")))]);
        let left = edit(&doc, 1, [], SourceUrl, Clear, false);
        let right = edit(&doc, 2, [], SourceUrl, Set(json!("peer")), false);
        let tags = edit(&doc, 3, [], Tags, Set(json!(["sync"])), false);
        let [a, b] = through_stores("metadata-disjoint", &[left, right, tags]);
        let result = replay_metadata(&doc, [7; 32], &baseline, a).unwrap();
        assert_eq!(result, replay_metadata(&doc, [7; 32], &baseline, b).unwrap());
        assert_eq!(result.fields[&Tags], Set(json!(["sync"])));
        assert_eq!(result.fields[&SourceUrl], Set(json!("prior")));
        let conflicts = &result.conflicts[&SourceUrl];
        assert_eq!(conflicts.len(), 2);
        assert!(conflicts.iter().any(|entry| entry.change == Clear));
        assert!(conflicts.iter().any(|entry| entry.change == Set(json!("peer"))));
    }

    #[test]
    fn a_stale_follow_up_and_partitioned_resolutions_keep_every_candidate() {
        use MetadataChange::Set;
        use MetadataField::SourceUrl;
        let doc = TypedRowId::new(Table::Docs, new_id(Table::Docs)).unwrap();
        let change = |n| Set(json!(n));
        let a = edit(&doc, 1, [], SourceUrl, change(1), false);
        let b = edit(&doc, 2, [], SourceUrl, change(2), false);
        let stale = edit(&doc, 3, [a.id().unwrap()], SourceUrl, change(3), false);
        let parents = [a.id().unwrap(), b.id().unwrap()];
        let bad = edit(&doc, 4, parents, SourceUrl, change(4), false);
        let left = edit(&doc, 5, parents, SourceUrl, change(5), true);
        let right = edit(&doc, 6, parents, SourceUrl, change(6), true);
        let initial = BTreeMap::new();
        let concurrent = replay_metadata(&doc, [7; 32], &initial, [a.clone(), b.clone()]).unwrap();
        assert_eq!(concurrent.fields[&SourceUrl], MetadataChange::Clear);
        let partial = replay_metadata(&doc, [7; 32], &initial, [left.clone(), a.clone()]).unwrap();
        assert_eq!(partial.waiting, BTreeSet::from([left.id().unwrap()]));
        let [list_a, list_b] = through_stores("metadata-resolution", &[a, b, stale.clone(), bad.clone(), left, right]);
        let replay = |intents| replay_metadata(&doc, [7; 32], &initial, intents).unwrap();
        let result = replay(list_a.clone());
        assert_eq!(result, replay(list_b));
        assert_eq!(result.rejected, BTreeSet::from([bad.id().unwrap()]));
        assert_eq!(result.fields[&SourceUrl], change(1));
        assert_eq!(result.conflicts[&SourceUrl].len(), 3);
        assert!(result.conflicts[&SourceUrl].iter().any(|entry| entry.intent == stale.id().unwrap()));
        let final_edit = edit(&doc, 7, result.base.heads, SourceUrl, change(7), true);
        let resolved = replay(list_a.into_iter().chain([final_edit]).collect());
        assert!(resolved.conflicts.is_empty());
        assert_eq!(resolved.fields[&SourceUrl], change(7));
    }
}
