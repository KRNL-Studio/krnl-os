//! A device finishes one sweep of every currently available peer before starting a new sweep.

use std::collections::BTreeSet;

use iroh::EndpointId;
use krnl_sync::profile::PullProgress;

#[derive(Default)]
pub(super) struct PeerSweep {
    complete: BTreeSet<EndpointId>,
}

impl PeerSweep {
    pub(super) fn visited(&self, peer: EndpointId) -> bool {
        self.complete.contains(&peer)
    }

    pub(super) fn observe(&mut self, peer: EndpointId, progress: PullProgress) {
        if !progress.more {
            self.complete.insert(peer);
        }
    }

    pub(super) fn pending(&mut self, peers: &[EndpointId]) -> bool {
        if !peers.iter().all(|peer| self.complete.contains(peer)) {
            return true;
        }
        self.complete.clear();
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_peer_sweep_finishes_when_peers_end_on_different_pages() {
        let a = iroh::SecretKey::from_bytes(&[1; 32]).public();
        let b = iroh::SecretKey::from_bytes(&[2; 32]).public();
        let mut sweep = PeerSweep::default();
        sweep.observe(a, PullProgress { committed: 0, more: false });
        sweep.observe(b, PullProgress { committed: 0, more: true });
        assert!(sweep.visited(a));
        assert!(!sweep.visited(b));
        assert!(sweep.pending(&[a, b]));
        sweep.observe(b, PullProgress { committed: 1, more: true });
        assert!(sweep.pending(&[a, b]));
        sweep.observe(b, PullProgress { committed: 0, more: false });
        assert!(!sweep.pending(&[a, b]));
        assert!(!sweep.visited(a));
        assert!(!sweep.visited(b));
    }

    #[test]
    fn sync_a_completed_productive_sweep_can_show_up_to_date_immediately() {
        use super::super::{RoundProgress, SyncState};

        let peer = iroh::SecretKey::from_bytes(&[1; 32]).public();
        let mut sweep = PeerSweep::default();
        sweep.observe(peer, PullProgress { committed: 2, more: false });
        let progress = RoundProgress { changed: true, more: sweep.pending(&[peer]) };
        assert_eq!(progress.state(SyncState::CatchingUp, true), SyncState::UpToDate);
        assert!(!sweep.visited(peer));
    }
}
