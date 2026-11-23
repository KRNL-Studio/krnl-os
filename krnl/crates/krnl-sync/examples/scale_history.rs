//! Append real signed, state-neutral history to a stopped synthetic scale fixture.
use std::io::{self, BufRead};
use std::path::PathBuf;

use anyhow::{ensure, Context, Result};
use krnl_identity::{log::Body, DeviceRoot, SignedEntry};
use krnl_store::Store;
use krnl_sync::profile::{now_ms, Profile};

fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let app = PathBuf::from(args.next().context("expected app database")?);
    let sync_dir = PathBuf::from(args.next().context("expected sync database directory")?);
    let total: usize = args.next().context("expected total entry count")?.to_string_lossy().parse()?;
    ensure!(args.next().is_none() && total <= 500_000, "expected a fixture of at most 500,000 entries");

    let stdin = io::stdin();
    let mut input = stdin.lock().lines();
    let mut read_key = || -> Result<[u8; 32]> {
        let line = input.next().context("missing fixture key")??;
        let mut key = [0; 32];
        hex::decode_to_slice(line, &mut key).context("invalid fixture key")?;
        Ok(key)
    };
    let store = Store::open(&app, &read_key()?)?;
    let profile = Profile::open(&sync_dir, DeviceRoot::from_bytes(read_key()?), store)?;
    let state = profile.capture_snapshot()?.context("fixture source is not enrolled")?;
    let state = state.state();
    let existing = profile.entries()?.len();
    let additional = total.checked_sub(existing).context("the fixture already has more controls than requested")?;
    let mut entries = Vec::with_capacity(additional);
    let now = now_ms();
    // Each leaf must be distinct, even with a fixed parent and signer. Grow a
    // balanced DAG and use short chains for any nodes left after its reduction.
    const FANOUT: usize = 128;
    let tree_size = |mut leaves: usize| {
        let mut all = leaves;
        while leaves > 1 {
            leaves = leaves.div_ceil(FANOUT);
            all += leaves;
        }
        all
    };
    let leaves = (0..=additional).rev().find(|n| tree_size(*n) <= additional).unwrap();
    if leaves > 0 {
        let mut layer = (0..leaves)
            .map(|offset| {
                let entry = SignedEntry::sign(
                    Some(state.workspace),
                    state.heads.clone(),
                    now + offset as u64,
                    &Body::Merge,
                    &profile.device,
                );
                let hash = entry.hash();
                entries.push(entry);
                hash
            })
            .collect::<Vec<_>>();
        let mut push = |parents| {
            let entry = SignedEntry::sign(Some(state.workspace), parents, now, &Body::Merge, &profile.device);
            let hash = entry.hash();
            entries.push(entry);
            hash
        };
        while layer.len() > 1 {
            layer = layer.chunks(FANOUT).map(|group| push(group.to_vec())).collect();
        }
        for _ in tree_size(leaves)..additional {
            layer[0] = push(layer.clone());
        }
    }
    profile.retain_scale_fixture_history(&entries)?;
    ensure!(profile.entries()?.len() == total, "fixture log count differs from the requested count");
    Ok(())
}
