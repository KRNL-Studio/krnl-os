//! Walk a signed cut backward through independently authenticated batch links. A received proof
//! cannot choose its own starting hash or replace the durable cursor.

use anyhow::{ensure, Context, Result};
use krnl_identity::State;

use crate::scope::{v2_address, v2_signed_cuts};
use crate::store::{SyncDb, V2CutVerdict, V2Head, V2Link, V2Stream, V2_ROUND_ITEMS};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProofStep {
    Complete,
    /// A retained continuation can consume another budgeted page immediately.
    Continue(V2Head),
    /// Ask an eligible peer for this exact node.
    Need(V2Head),
}

/// Process one page from the authenticated history. S7 supplies verified nodes as they arrive.
/// Do not treat an unproven prefix as accepted, even if the numeric cut is above it.
pub fn advance_proof(db: &SyncDb, stream: &V2Stream, anchor: V2Head, limit: usize) -> Result<ProofStep> {
    ensure!((1..=V2_ROUND_ITEMS).contains(&limit), "invalid cut proof page size");
    let id = anchor.proof_id();
    let progress = db.begin_v2_proof(stream, id, anchor)?;
    let mut next = progress.next;
    let mut nodes = Vec::new();
    let mut missing = false;
    while let Some(hash) = next.hash {
        if nodes.len() == limit {
            break;
        }
        let Some(node) = db.v2_branch_link(stream, hash)? else {
            missing = true;
            break;
        };
        ensure!(node.sequence == next.sequence, "cut hash names a batch at another sequence");
        next = V2Head::checked(node.sequence - 1, node.previous)?;
        nodes.push(node);
    }
    let saved = if nodes.is_empty() { progress } else { db.commit_v2_proof_page(stream, id, progress.next, &nodes)? };
    Ok(if saved.next.hash.is_none() {
        ProofStep::Complete
    } else if missing && next == saved.next {
        ProofStep::Need(saved.next)
    } else {
        ProofStep::Continue(saved.next)
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Eligibility {
    Eligible,
    Waiting(V2Head),
    OutsideCut,
    PolicyBlocked,
    Forked { first_ambiguous: u64 },
}

/// Historical authors retain an uncapped stream while they still hold the edit grant.
pub(crate) fn uncapped_stream(state: &State, stream: &V2Stream) -> Option<u64> {
    let address = v2_address(&stream.scope);
    let epoch = state.shared_controls()?.policies.get(&address)?.epoch;
    (epoch >= stream.scope.epoch
        && state.scope_right(&stream.author, &address, epoch) == Some(krnl_identity::ScopeRight::Edit))
    .then_some(epoch)
}

/// Evaluate the exact active cut set afresh. Proofs from voided cuts remain in the audit store,
/// and never affect eligibility while those cuts are inactive.
pub fn eligibility(db: &SyncDb, state: &State, stream: &V2Stream, link: V2Link) -> Result<Eligibility> {
    if state.shared_controls().is_none() {
        return Ok(Eligibility::PolicyBlocked);
    }
    let cuts = cut_heads(state, stream)?;
    if cuts.is_empty() && uncapped_stream(state, stream).is_none() {
        return Ok(Eligibility::PolicyBlocked);
    }
    active_eligibility(db, stream, link, &cuts)
}

fn active_eligibility(db: &SyncDb, stream: &V2Stream, link: V2Link, cuts: &[V2Head]) -> Result<Eligibility> {
    if cuts.is_empty() {
        if let Some(first_ambiguous) = db.v2_first_fork(stream)?.filter(|fork| *fork <= link.sequence) {
            return Ok(Eligibility::Forked { first_ambiguous });
        }
    }
    let mut waiting = None;
    for cut in cuts {
        match db.v2_cut_verdict(stream, *cut, link)? {
            V2CutVerdict::OnBranch => {}
            V2CutVerdict::Outside => return Ok(Eligibility::OutsideCut),
            V2CutVerdict::Waiting(next) => waiting = Some(next),
        }
    }
    Ok(waiting.map_or(Eligibility::Eligible, Eligibility::Waiting))
}

pub fn cut_heads(state: &State, stream: &V2Stream) -> Result<Vec<V2Head>> {
    v2_signed_cuts(state, &stream.scope, stream.author)
        .into_iter()
        .map(|(sequence, hash)| V2Head::from_cut(sequence, hash))
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RepairLimit {
    /// No cut or equivocation currently caps this stream.
    Unbounded,
    /// No repair can publish until every active proof is complete.
    Waiting(V2Head),
    MissingPrefix(u64),
    PolicyBlocked,
    /// The approved replay target. The app-store repair must commit before publishing this head.
    Exact(V2Head),
}

/// Compute the maximum provable prefix. The caller repairs all affected rows from eligible
/// history and only then publishes a replacement head.
pub fn repair_limit(db: &SyncDb, state: &State, stream: &V2Stream) -> Result<RepairLimit> {
    if state.shared_controls().is_none() {
        return Ok(RepairLimit::PolicyBlocked);
    }
    active_repair_limit(db, stream, &cut_heads(state, stream)?)
}

fn active_repair_limit(db: &SyncDb, stream: &V2Stream, cuts: &[V2Head]) -> Result<RepairLimit> {
    if cuts.is_empty() {
        let Some(first) = db.v2_first_fork(stream)? else { return Ok(RepairLimit::Unbounded) };
        let prefix = first - 1;
        let hash = if prefix == 0 { None } else { db.v2_unique_link_at(stream, prefix)?.map(|link| link.hash) };
        if prefix > 0 && hash.is_none() {
            // A fork can arrive before its prefix. Keep the stream frozen until the gap closes.
            return Ok(RepairLimit::MissingPrefix(prefix));
        }
        return Ok(RepairLimit::Exact(V2Head::checked(prefix, hash)?));
    }
    if cuts.iter().any(|cut| cut.sequence == 0) {
        return Ok(RepairLimit::Exact(V2Head::default()));
    }
    for &cut in cuts {
        let proof = db.begin_v2_proof(stream, cut.proof_id(), cut)?;
        if proof.next.hash.is_some() {
            return Ok(RepairLimit::Waiting(proof.next));
        }
    }
    let shortest = *cuts.iter().min_by_key(|head| head.sequence).context("empty cut set")?;
    let mut low = 0;
    let mut high = shortest.sequence;
    let mut hash = None;
    // Matching hashes on verified chains imply identical prefixes. Find the last match using
    // indexed lookups instead of reading two full chains back into memory.
    while low < high {
        let step = low + (high - low).div_ceil(2);
        let shared =
            db.v2_proved_hash(stream, shortest.proof_id(), step)?.context("cut proof is missing a verified link")?;
        let mut agree = true;
        for cut in cuts {
            agree &= db.v2_proved_hash(stream, cut.proof_id(), step)? == Some(shared);
        }
        if agree {
            low = step;
            hash = Some(shared);
        } else {
            high = step - 1;
        }
    }
    Ok(RepairLimit::Exact(V2Head::checked(low, hash)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::V2HistoryRoute;
    use krnl_core::sync_types::{Feature, Place, Scope, TypedRowId};
    use krnl_core::{new_id, Table};
    use krnl_identity::{DeviceId, Hash32, SignPub};
    use std::path::PathBuf;

    struct TestDb(PathBuf);

    impl TestDb {
        fn new() -> Self {
            let id = krnl_identity::crypto::random32();
            let path = std::env::temp_dir().join(format!("krnl-cut-{}", hex::encode(*id)));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn open(&self) -> SyncDb {
            SyncDb::open(&self.0.join("sync.db"), &[8; 32]).unwrap()
        }
    }

    impl Drop for TestDb {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn stream() -> V2Stream {
        V2Stream {
            scope: Scope {
                workspace: TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap(),
                place: Place::Workspace,
                feature: Feature::Issues,
                epoch: 1,
            },
            author: DeviceId(SignPub([1; 32])),
        }
    }

    fn node(sequence: u64, id: u8, previous: Option<u8>) -> V2Link {
        V2Link { sequence, hash: Hash32([id; 32]), previous: previous.map(|p| Hash32([p; 32])) }
    }

    fn keep(db: &SyncDb, stream: &V2Stream, link: V2Link) {
        db.keep_v2_history(&V2HistoryRoute::Batch(stream.clone()), link.hash, &[link.hash.0[0]], Some(link)).unwrap();
    }

    fn head(link: V2Link) -> V2Head {
        V2Head::checked(link.sequence, Some(link.hash)).unwrap()
    }

    #[test]
    fn forked_suffix_freezes_in_both_orders_and_cut_selects_exact_branch() {
        let root = node(1, 1, None);
        let left = node(2, 2, Some(1));
        let right = node(2, 12, Some(1));
        let beyond = node(3, 3, Some(2));
        for [first, competing] in [[left, right], [right, left]] {
            let path = TestDb::new();
            let db = path.open();
            let stream = stream();
            for link in [root, first] {
                keep(&db, &stream, link);
                assert!(db.accept_v2_head(&stream, link).unwrap());
            }
            keep(&db, &stream, competing);
            keep(&db, &stream, beyond);
            assert_eq!(active_eligibility(&db, &stream, root, &[]).unwrap(), Eligibility::Eligible);
            assert_eq!(active_repair_limit(&db, &stream, &[]).unwrap(), RepairLimit::Exact(head(root)));
            for link in [left, right, beyond] {
                assert_eq!(
                    active_eligibility(&db, &stream, link, &[]).unwrap(),
                    Eligibility::Forked { first_ambiguous: 2 }
                );
            }
            let cut = head(right);
            assert_eq!(advance_proof(&db, &stream, cut, 8).unwrap(), ProofStep::Complete);
            assert_eq!(active_repair_limit(&db, &stream, &[cut]).unwrap(), RepairLimit::Exact(cut));
            assert_eq!(active_eligibility(&db, &stream, right, &[cut]).unwrap(), Eligibility::Eligible);
            for link in [left, beyond] {
                assert_eq!(active_eligibility(&db, &stream, link, &[cut]).unwrap(), Eligibility::OutsideCut);
            }
            assert_eq!(active_repair_limit(&db, &stream, &[]).unwrap(), RepairLimit::Exact(head(root)));
        }
    }

    #[test]
    fn proof_waits_for_exact_parent_and_keeps_backward_progress_across_restart() {
        let path = TestDb::new();
        let db = path.open();
        let stream = stream();
        let a = node(1, 1, None);
        let b = node(2, 2, Some(1));
        let c = node(3, 3, Some(2));
        let d = node(4, 4, Some(3));
        let cut = head(d);
        for link in [a, c, d, node(2, 12, Some(1))] {
            keep(&db, &stream, link);
        }
        assert_eq!(advance_proof(&db, &stream, cut, 1).unwrap(), ProofStep::Continue(head(c)));
        assert_eq!(advance_proof(&db, &stream, cut, 8).unwrap(), ProofStep::Need(head(b)));
        assert_eq!(active_eligibility(&db, &stream, c, &[cut]).unwrap(), Eligibility::Waiting(head(b)));
        drop(db);
        let db = path.open();
        assert_eq!(advance_proof(&db, &stream, cut, 1).unwrap(), ProofStep::Need(head(b)));
        keep(&db, &stream, b);
        assert_eq!(advance_proof(&db, &stream, cut, 1).unwrap(), ProofStep::Continue(head(a)));
        assert_eq!(advance_proof(&db, &stream, cut, 1).unwrap(), ProofStep::Complete);
        assert_eq!(db.v2_proved_hash(&stream, cut.proof_id(), 2).unwrap(), Some(b.hash));
        assert_eq!(active_eligibility(&db, &stream, a, &[cut]).unwrap(), Eligibility::Eligible);
    }

    #[test]
    fn different_active_cuts_cannot_override_one_another() {
        let path = TestDb::new();
        let db = path.open();
        let stream = stream();
        let a = node(1, 1, None);
        let b = node(2, 2, Some(1));
        let foreign = node(2, 12, Some(1));
        for link in [a, b, foreign] {
            keep(&db, &stream, link);
        }
        let cuts = [head(b), head(foreign)];
        for cut in cuts {
            assert_eq!(advance_proof(&db, &stream, cut, 8).unwrap(), ProofStep::Complete);
        }
        assert_eq!(active_repair_limit(&db, &stream, &cuts).unwrap(), RepairLimit::Exact(head(a)));
        assert_eq!(active_eligibility(&db, &stream, b, &cuts).unwrap(), Eligibility::OutsideCut);
    }
}
