use super::*;
use crate::net::framing::BadBlobPart;
use std::collections::VecDeque;

/// A consecutive set of exact, independently admitted parts from one manifest.
pub struct VerifiedBlobWindow<'a> {
    pub blob: VerifiedBlob<'a>,
    pub offset: u64,
    pub parts: &'a [Vec<u8>],
}

/// Holds a signed state generation until a staged file's metadata transaction
/// closes. The app acquires it inside the app writer, after private copy and hash.
pub struct BlobPolicyFence<'a> {
    db: &'a SyncDb,
    generation: u64,
}

impl BlobPolicyFence<'_> {
    pub fn guard(&self) -> Result<std::sync::RwLockReadGuard<'_, ()>> {
        self.db.capture_guard(self.generation)
    }
}

type ReaderKey = (Hash32, DeviceId, DeviceId);

#[derive(Default)]
pub(super) struct BlobReaders {
    generation: u64,
    known: VecDeque<ReaderKey>,
}

struct Span<'a> {
    first: usize,
    end: usize,
    manifest: &'a Hash32,
    scope: &'a Scope,
    offset: u64,
}

fn spans(targets: &[Target]) -> Result<Vec<Span<'_>>> {
    let mut groups: Vec<Span<'_>> = Vec::new();
    for (index, target) in targets.iter().enumerate() {
        let Target::BlobPart { scope, manifest, offset } = target else { bail!("expected attachment target") };
        if let Some(last) = groups.last_mut().filter(|span| span.manifest == manifest && span.scope == scope) {
            let expected = last.offset + (index - last.first) as u64 * BLOB_PART_BYTES as u64;
            ensure!(*offset == expected, "attachment window offsets are not consecutive");
            last.end += 1;
        } else {
            ensure!(!groups.iter().any(|span| span.manifest == manifest), "attachment manifest starts twice");
            groups.push(Span { first: index, end: index + 1, manifest, scope, offset: *offset });
        }
    }
    Ok(groups)
}

impl V2Profile {
    /// An attachment scan can reuse the verified graph without entering the
    /// profile gate. Exact transfer and publication still recheck live policy.
    pub fn attachment_scan_state(&self, workspace: &TypedRowId) -> Result<Arc<State>> {
        let pinned = self.workspace()?;
        let state = self.profile.with_opened(|log| log.state(pinned))?;
        ensure!(
            state.controls.bootstrap.as_ref().is_some_and(|pin| pin.workspace_row == workspace.id()),
            "attachment workspace is not the signed bootstrap row"
        );
        Ok(state)
    }

    pub(super) fn cached_blob_readers<'a>(
        &self,
        signed: &'a SignedBlobManifest,
        state: &State,
        log: &BTreeMap<Hash32, Entry>,
        generation: u64,
        from: DeviceId,
        to: DeviceId,
    ) -> Result<VerifiedBlob<'a>> {
        ensure!(self.db().capture_generation() == generation, "attachment signed policy changed");
        let key = (signed.id()?, from, to);
        {
            let cache = self.blob_readers.lock().unwrap();
            if cache.generation == generation && cache.known.contains(&key) {
                return Ok(VerifiedBlob::from_checked(signed));
            }
        }
        let verified = signed.verify_readers_at(state, log, from, to, || {
            self.profile
                .with_opened(|opened| opened.frontier(state.workspace, &signed.body.frontier))?
                .context("attachment policy frontier is missing")
        })?;
        ensure!(self.db().capture_generation() == generation, "attachment signed policy changed");
        let mut cache = self.blob_readers.lock().unwrap();
        if cache.generation != generation {
            cache.generation = generation;
            cache.known.clear();
        }
        if cache.known.len() == 64 {
            cache.known.pop_front();
        }
        if !cache.known.contains(&key) {
            cache.known.push_back(key);
        }
        Ok(verified)
    }

    fn window_claims<'a>(
        &self,
        spans: &[Span<'_>],
        signed: &'a [SignedBlobManifest],
        state: &State,
        log: &BTreeMap<Hash32, Entry>,
        generation: u64,
        peer_and_direction: (DeviceId, Direction),
    ) -> Result<Vec<VerifiedBlob<'a>>> {
        let (peer, direction) = peer_and_direction;
        let local = self.profile.device.id();
        let (from, to) = match direction {
            Direction::Send => (local, peer),
            Direction::Receive => (peer, local),
        };
        let mut checked = BTreeSet::new();
        let grants = spans
            .iter()
            .zip(signed)
            .map(|(span, manifest)| {
                if checked.insert(span.scope) {
                    let target =
                        Target::BlobPart { scope: span.scope.clone(), manifest: *span.manifest, offset: span.offset };
                    self.check_route(state, peer, direction, &target)?;
                }
                self.cached_blob_readers(manifest, state, log, generation, from, to)
            })
            .collect::<Result<Vec<_>>>()?;
        self.check_blob_claims(state, grants.iter().map(VerifiedBlob::manifest))?;
        Ok(grants)
    }

    pub(super) fn window_read(
        &self,
        remote: iroh::EndpointId,
        generation: u64,
        targets: &[Target],
    ) -> Result<Vec<Vec<u8>>> {
        let groups = spans(targets)?;
        let signed =
            groups.iter().map(|span| self.load_blob(span.scope, *span.manifest)).collect::<Result<Vec<_>>>()?;
        let grants = {
            let _gate = self.profile.busy.lock().unwrap();
            let (state, log) = self.graph()?;
            let peer = live_peer(&state, remote)?;
            self.window_claims(&groups, &signed, &state, &log, generation, (peer, Direction::Send))?
        };
        self.profile.store.read(|read| {
            let mut result = Vec::with_capacity(targets.len());
            for (group, verified) in groups.iter().zip(grants) {
                let count = group.end - group.first;
                let parts = self.policy.read_blob_window_parts(read, &verified, group.offset, count)?;
                ensure!(parts.len() == count, "attachment source window has missing parts");
                for (index, bytes) in parts.iter().enumerate() {
                    verified.stage(group.offset + (index * BLOB_PART_BYTES) as u64, bytes, |_, _, _| Ok(()))?;
                }
                result.extend(parts);
            }
            Ok(result)
        })
    }

    pub(super) fn window_commit(
        &self,
        remote: iroh::EndpointId,
        generation: u64,
        targets: &[Target],
        parts: &[Vec<u8>],
    ) -> Result<()> {
        ensure!(targets.len() == parts.len(), "attachment window has missing parts");
        let groups = spans(targets)?;
        let signed =
            groups.iter().map(|span| self.load_blob(span.scope, *span.manifest)).collect::<Result<Vec<_>>>()?;
        let (state, grants) = {
            let _gate = self.profile.busy.lock().unwrap();
            let (state, log) = self.graph()?;
            let peer = live_peer(&state, remote)?;
            let grants = self.window_claims(&groups, &signed, &state, &log, generation, (peer, Direction::Receive))?;
            (state, grants)
        };
        let verified = groups
            .iter()
            .zip(grants)
            .map(|(group, blob)| {
                let parts = &parts[group.first..group.end];
                for (index, bytes) in parts.iter().enumerate() {
                    let offset = group.offset + (index * BLOB_PART_BYTES) as u64;
                    blob.stage(offset, bytes, |_, _, _| Ok(()))
                        .map_err(|_| BadBlobPart { manifest: *group.manifest })?;
                }
                Ok(VerifiedBlobWindow { blob, offset: group.offset, parts })
            })
            .collect::<Result<Vec<_>>>()?;
        self.policy.stage_blob_window(
            &self.profile.store,
            &state,
            &verified,
            &BlobPolicyFence { db: self.db(), generation },
        )
    }

    /// Authorize staged publication using a current signed snapshot, then release
    /// the general gate. The metadata writer rechecks the live claim and takes
    /// the returned generation fence through its commit.
    pub fn with_blob_publication<T>(
        &self,
        peer: DeviceId,
        scope: &Scope,
        hash: Hash32,
        run: impl FnOnce(&State, &VerifiedBlob<'_>, &BlobPolicyFence<'_>) -> Result<T>,
    ) -> Result<T> {
        let signed = self.load_blob(scope, hash)?;
        let db = self.db();
        let (state, verified, generation) = {
            let _gate = self.profile.busy.lock().unwrap();
            let generation = db.capture_generation();
            let (state, log) = self.graph()?;
            self.check_route(&state, peer, Direction::Receive, &Target::History(V2HistoryRoute::Blob(scope.clone())))?;
            let verified =
                self.cached_blob_readers(&signed, &state, &log, generation, peer, self.profile.device.id())?;
            self.check_blob_claims(&state, std::iter::once(verified.manifest()))?;
            (state, verified, generation)
        };
        run(&state, &verified, &BlobPolicyFence { db, generation })
    }
}
