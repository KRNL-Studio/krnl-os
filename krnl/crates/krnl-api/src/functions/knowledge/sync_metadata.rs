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

type Fields = BTreeMap<MetadataField, MetadataChange>;
type Edits = BTreeMap<MetadataField, Vec<Candidate>>;
type Ancestry = BTreeMap<IntentId, BTreeSet<IntentId>>;
type Conflicts = BTreeMap<MetadataField, Vec<Candidate>>;

fn common_past(frontier: &[&Candidate], ancestors: &Ancestry) -> BTreeSet<IntentId> {
    let Some((first, rest)) = frontier.split_first() else {
        return BTreeSet::new();
    };
    let mut common = ancestors[&first.intent].clone();
    for candidate in rest {
        common.retain(|id| ancestors[&candidate.intent].contains(id));
    }
    common
}

fn candidates<'a>(
    edits: &'a Edits,
    ancestors: &Ancestry,
    field: MetadataField,
    past: Option<&BTreeSet<IntentId>>,
) -> Vec<&'a Candidate> {
    maximal(
        edits.get(&field).into_iter().flatten().filter(|edit| past.is_none_or(|ids| ids.contains(&edit.intent))),
        ancestors,
    )
}

fn last_agreed<'a>(
    edits: &'a Edits,
    ancestors: &Ancestry,
    field: MetadataField,
    mut frontier: Vec<&'a Candidate>,
) -> Option<MetadataChange> {
    while has_conflict(&frontier) {
        let common = common_past(&frontier, ancestors);
        frontier = candidates(edits, ancestors, field, Some(&common));
    }
    frontier.first().map(|candidate| candidate.change.clone())
}

const LIFECYCLE: [MetadataField; 2] = [MetadataField::Status, MetadataField::SupersededBy];

fn valid_lifecycle(fields: &Fields) -> bool {
    !matches!(fields.get(&MetadataField::Status), Some(MetadataChange::Set(status)) if status == "superseded")
        || matches!(fields.get(&MetadataField::SupersededBy), Some(MetadataChange::Set(target))
            if target.as_str().is_some_and(|target| !target.is_empty()))
}

fn publish(
    initial: &Fields,
    edits: &Edits,
    ancestors: &Ancestry,
    past: Option<&BTreeSet<IntentId>>,
) -> (Fields, Conflicts) {
    let mut fields = initial.clone();
    let mut conflicts = BTreeMap::new();
    for &field in edits.keys() {
        let mut current = candidates(edits, ancestors, field, past);
        if current.is_empty() {
            continue;
        }
        let value = last_agreed(edits, ancestors, field, current.clone())
            .or_else(|| initial.get(&field).cloned())
            .unwrap_or(MetadataChange::Clear);
        fields.insert(field, value);
        if has_conflict(&current) {
            current.sort_by_key(|edit| edit.intent);
            conflicts.insert(field, current.into_iter().cloned().collect());
        }
    }
    if !valid_lifecycle(&fields) {
        let frontier: Vec<_> = LIFECYCLE
            .into_iter()
            .flat_map(|field| {
                let mut current = candidates(edits, ancestors, field, past);
                current.sort_by_key(|edit| edit.intent);
                if !current.is_empty() {
                    conflicts.insert(field, current.iter().map(|edit| (*edit).clone()).collect());
                }
                current
            })
            .collect();
        let mut common = common_past(&frontier, ancestors);
        loop {
            let mut common_frontier = Vec::new();
            for field in LIFECYCLE {
                let current = candidates(edits, ancestors, field, Some(&common));
                let value =
                    last_agreed(edits, ancestors, field, current.clone()).or_else(|| initial.get(&field).cloned());
                if let Some(value) = value {
                    fields.insert(field, value);
                } else {
                    fields.remove(&field);
                }
                common_frontier.extend(current);
            }
            if valid_lifecycle(&fields) {
                break;
            }
            common = common_past(&common_frontier, ancestors);
        }
    }
    (fields, conflicts)
}

pub(super) fn replay_metadata(
    doc: &TypedRowId,
    checkpoint: [u8; 32],
    initial: &BTreeMap<MetadataField, MetadataChange>,
    intents: impl IntoIterator<Item = MetadataIntent>,
) -> Result<MetadataReplay> {
    ensure!(doc.table() == Table::Docs, "metadata needs a document row");
    ensure!(valid_lifecycle(initial), "metadata checkpoint has an invalid lifecycle");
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
        let (mut base_fields, base_conflicts) = publish(initial, &edits, &ancestors, Some(&past));
        base_fields.extend(entry.fields.iter().map(|(&field, change)| (field, change.clone())));
        let ready = !entry.fields.is_empty()
            && entry.resolve.iter().all(|field| entry.fields.contains_key(field))
            && entry.fields.keys().all(|field| entry.resolve.contains(field) == base_conflicts.contains_key(field))
            && valid_lifecycle(&base_fields);
        ancestors.insert(id, past);
        if !ready {
            rejected.insert(id);
            continue;
        }
        for (&field, change) in &entry.fields {
            edits.entry(field).or_default().push(Candidate { intent: id, change: change.clone() });
        }
    }

    let (fields, conflicts) = publish(initial, &edits, &ancestors, None);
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
    #[test]
    fn partitioned_resolutions_preserve_the_last_agreed_url() {
        use MetadataChange::Set;
        use MetadataField::SourceUrl;
        let doc = TypedRowId::new(Table::Docs, new_id(Table::Docs)).unwrap();
        let initial = BTreeMap::from([(SourceUrl, Set(json!("checkpoint")))]);
        let agreed = edit(&doc, 1, [], SourceUrl, Set(json!("agreed")), false);
        let base = [agreed.id().unwrap()];
        let left = edit(&doc, 2, base, SourceUrl, Set(json!("left")), false);
        let right = edit(&doc, 3, base, SourceUrl, Set(json!("right")), false);
        let base = [left.id().unwrap(), right.id().unwrap()];
        let a = edit(&doc, 4, base, SourceUrl, Set(json!("a")), true);
        let b = edit(&doc, 5, base, SourceUrl, Set(json!("b")), true);
        let [a, b] = through_stores("metadata-agreed-url", &[agreed, left, right, a, b]);
        let result = replay_metadata(&doc, [7; 32], &initial, a).unwrap();
        assert_eq!(result, replay_metadata(&doc, [7; 32], &initial, b).unwrap());
        assert_eq!(result.fields[&SourceUrl], Set(json!("agreed")));
        assert_eq!(result.conflicts[&SourceUrl].len(), 2);
    }

    #[test]
    fn concurrent_lifecycle_edits_wait_for_a_valid_explicit_resolution() {
        use MetadataChange::{Clear, Set};
        use MetadataField::{Status, SupersededBy};
        let doc = TypedRowId::new(Table::Docs, new_id(Table::Docs)).unwrap();
        let successor = new_id(Table::Docs);
        let initial = BTreeMap::from([(Status, Set(json!("approved"))), (SupersededBy, Set(json!(successor)))]);
        let status = edit(&doc, 1, [], Status, Set(json!("superseded")), false);
        let clear = edit(&doc, 2, [], SupersededBy, Clear, false);
        let [a, b] = through_stores("metadata-lifecycle", &[status.clone(), clear.clone()]);
        let result = replay_metadata(&doc, [7; 32], &initial, a.clone()).unwrap();
        assert_eq!(result, replay_metadata(&doc, [7; 32], &initial, b).unwrap());
        assert_eq!(result.fields, initial);
        assert_eq!(result.conflicts[&Status][0].intent, status.id().unwrap());
        assert_eq!(result.conflicts[&SupersededBy][0].intent, clear.id().unwrap());
        let mut resolution = edit(&doc, 3, result.base.heads, Status, Set(json!("approved")), true);
        resolution.fields.insert(SupersededBy, Clear);
        resolution.resolve.insert(SupersededBy);
        let result = replay_metadata(&doc, [7; 32], &initial, a.into_iter().chain([resolution])).unwrap();
        assert!(result.conflicts.is_empty());
        assert_eq!(result.fields[&SupersededBy], Clear);
    }
}
