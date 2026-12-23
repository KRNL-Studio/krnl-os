//! Immutable native prompt fragments and deterministic authority-side assembly.

use std::collections::BTreeSet;

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Write};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{fields, js_len, str_of, JOINED_MAX};

const FRAGMENT: &str = "syncMentionV1:";
const SOURCE: &str = "syncMentionSourceV1";
const FROZEN: &str = "syncMentionFrozenV1";
const FOLLOW_UP: &str = "syncMentionFollowUpV1:";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Mention {
    pub source: String,
    pub requester: String,
    pub addition: String,
    pub prompt: String,
}

pub(super) fn mark_source(w: &Write, run: &str, event: &str) -> AppResult<()> {
    w.patch(Table::Runs, run, fields(json!({(SOURCE): event})))?;
    Ok(())
}

pub(super) fn append(w: &Write, run: &Doc, mention: &Mention) -> AppResult<bool> {
    let key = format!("{FRAGMENT}{}", mention.source);
    if run.contains_key(&key) || run.get(SOURCE).and_then(Value::as_str) == Some(mention.source.as_str()) {
        return Ok(false);
    }
    w.patch(Table::Runs, str_of(run, "_id"), fields(json!({(key): mention})))?;
    Ok(true)
}

/// What a shared run was asked with: the message or comment it was made for, and each added since.
pub(crate) fn sources(run: &Doc) -> impl Iterator<Item = &str> {
    let first = run.get(SOURCE).and_then(Value::as_str);
    first.into_iter().chain(run.keys().filter_map(|key| key.strip_prefix(FRAGMENT)))
}

fn mentions(run: &Doc) -> AppResult<Vec<Mention>> {
    let mut found = Vec::new();
    for (key, value) in run {
        let Some(source) = key.strip_prefix(FRAGMENT) else { continue };
        let mention: Mention = serde_json::from_value(value.clone())?;
        if mention.source != source {
            return Err(AppError::app("conflict", "Run mention does not match its source"));
        }
        found.push(mention);
    }
    found.sort_by(|a, b| a.source.cmp(&b.source));
    Ok(found)
}

#[derive(Debug)]
pub(crate) struct Assembled {
    pub prompt: String,
    pub included: BTreeSet<String>,
}

/// The authority freezes an explicit set of sources before granting a launch.
/// A replay preserves that selection even when an older source ID arrives late.
pub(crate) fn assemble(run: &Doc) -> AppResult<Assembled> {
    let frozen: Option<BTreeSet<String>> = run.get(FROZEN).cloned().map(serde_json::from_value).transpose()?;
    let mut prompt = str_of(run, "prompt").to_owned();
    let mut included = BTreeSet::new();
    let mut used = js_len(&prompt);
    for mention in mentions(run)? {
        let length = js_len(&mention.addition);
        if frozen.as_ref().map_or(used + length <= JOINED_MAX, |ids| ids.contains(&mention.source)) {
            used += length;
            prompt.push_str(&mention.addition);
            included.insert(mention.source);
        }
    }
    if frozen.as_ref().is_some_and(|ids| ids != &included) {
        return Err(AppError::app("unavailable", "A claimed mention is missing from this run"));
    }
    Ok(Assembled { prompt, included })
}

#[allow(dead_code, reason = "R2 uses this in the authority claim transaction")]
pub(crate) fn freeze(w: &Write, run: &Doc) -> AppResult<String> {
    let assembled = assemble(run)?;
    if !run.contains_key(FROZEN) {
        w.patch(Table::Runs, str_of(run, "_id"), fields(json!({(FROZEN): assembled.included})))?;
    }
    Ok(assembled.prompt)
}

/// The authority runs this in the same transaction as creation and its durable receipt.
/// Failure to create a follow-up leaves the fragment available for the next retry.
#[allow(dead_code, reason = "R2 invokes this when reconciling a claimed run")]
pub(crate) fn follow_up(
    w: &Write,
    run: &Doc,
    mut create: impl FnMut(&Mention) -> AppResult<Option<String>>,
) -> AppResult<Vec<String>> {
    let Some(frozen) = run.get(FROZEN) else { return Ok(Vec::new()) };
    let included: BTreeSet<String> = serde_json::from_value(frozen.clone())?;
    let mut runs = Vec::new();
    let mut links = Doc::new();
    for mention in mentions(run)? {
        if included.contains(&mention.source) {
            continue;
        }
        let key = format!("{FOLLOW_UP}{}", mention.source);
        if let Some(id) = run.get(&key).and_then(Value::as_str) {
            runs.push(id.to_owned());
        } else if let Some(id) = create(&mention)? {
            links.insert(key, json!(id));
            runs.push(id);
        }
    }
    if !links.is_empty() {
        w.patch(Table::Runs, str_of(run, "_id"), links)?;
    }
    Ok(runs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::functions::doc_content::tests::activate_shared_baseline;
    use crate::functions::world::World;

    fn fragment(source: &str, body: String) -> Mention {
        Mention { source: source.into(), requester: "requester".into(), addition: body.clone(), prompt: body }
    }

    #[test]
    fn native_mentions_deduplicate_and_freeze_before_late_or_overflow_followups() {
        let world = World::new("run-mention-intents");
        let id = world.put(Table::Runs, json!({"workspaceId":world.ws,"status":"queued","prompt":"base"}));
        world
            .app
            .store
            .write(|w| {
                activate_shared_baseline(w, &world.ws, None, [], [9; 32])?;
                let get = || Ok::<_, anyhow::Error>(w.get(Table::Runs, &id)?.unwrap());
                let a = fragment("a", "-first".into());
                let b = fragment("b", "-second".into());
                let overflow = fragment("c", "x".repeat(JOINED_MAX));
                for mention in [&overflow, &b, &a] {
                    assert!(append(w, &get()?, mention)?);
                }
                assert!(!append(w, &get()?, &b)?);
                assert_eq!(freeze(w, &get()?)?, "base-first-second");
                assert!(append(w, &get()?, &fragment("0-late", "-late".into()))?);
                assert_eq!(assemble(&get()?)?.prompt, "base-first-second");
                let mut spawned = Vec::new();
                let runs = follow_up(w, &get()?, |mention| {
                    spawned.push(mention.source.clone());
                    Ok(Some(format!("follow-up-{}", mention.source)))
                })?;
                assert_eq!(spawned, ["0-late", "c"]);
                assert_eq!(follow_up(w, &get()?, |_| unreachable!("already reconciled"))?, runs);
                assert_eq!(get()?["prompt"], "base");
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn two_offline_run_joins_converge_after_reordered_duplicate_delivery() {
        use krnl_core::sync_types::{
            BatchProvenance, Change, Feature, Field, Operation, Place, Placement, RowMutation, RowOrigin, Scope,
            TransactionId, TypedRowId, WriteKind,
        };
        use krnl_core::{new_id, Hlc};

        let a = World::new("mention-offline-a");
        let b = World::new("mention-offline-b");
        let run = TypedRowId::new(Table::Runs, new_id(Table::Runs)).unwrap();
        let scope = Scope {
            workspace: TypedRowId::new(Table::Workspaces, a.ws.clone()).unwrap(),
            place: Place::Workspace,
            feature: Feature::Issues,
            epoch: 1,
        };
        let batch = |author: u8, hash: u8| BatchProvenance {
            scope: scope.clone(),
            author: [author; 32],
            sequence: 1,
            batch_hash: [hash; 32],
        };
        let transaction = TransactionId([3; 16]);
        let creation = RowMutation {
            transaction,
            row: run.clone(),
            origin: RowOrigin::Created { device: [3; 32], transaction },
            placement: Placement { before: None, after: Some(scope.clone()) },
            operations: [("_creationTime", json!(1)), ("workspaceId", json!(a.ws)), ("prompt", json!("base"))]
                .into_iter()
                .map(|(key, value)| Operation {
                    hlc: Hlc { millis: 1, counter: 0, device: 3 },
                    kind: WriteKind::User,
                    change: Change::Set { field: Field::Column(key.into()), value },
                })
                .collect(),
        };
        let local = |world: &World, author, mention: &Mention| {
            world
                .app
                .store
                .write(|w| {
                    w.enable_sync_capture_v2([author; 32])?;
                    w.apply_batch_v2(&batch(3, 3), std::slice::from_ref(&creation))?;
                    append(w, &w.get(Table::Runs, run.id())?.unwrap(), mention)?;
                    let mut mutation = w.sync_outbox_v2(0, 10)?.into_values().next().unwrap().remove(0).mutation;
                    mutation.placement = Placement { before: Some(scope.clone()), after: Some(scope.clone()) };
                    Ok(mutation)
                })
                .unwrap()
        };
        let first = local(&a, 1, &fragment("a", "-a".into()));
        let second = local(&b, 2, &fragment("b", "-b".into()));
        let received = |world: &World, author, mutation: &RowMutation| {
            world
                .app
                .store
                .write(|w| {
                    for _ in 0..2 {
                        w.apply_batch_v2(&batch(author, author), std::slice::from_ref(mutation))?;
                    }
                    Ok(assemble(&w.get(Table::Runs, run.id())?.unwrap())?.prompt)
                })
                .unwrap()
        };
        assert_eq!(received(&a, 2, &second), "base-a-b");
        assert_eq!(received(&b, 1, &first), "base-a-b");
    }
}
