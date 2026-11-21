#!/usr/bin/env bash
# Run signed v2 admission, catch-up, concurrent edits, and SQLCipher checks on loopback.
set -euo pipefail

cd "$(dirname "$0")/.."
export PATH="$HOME/.rustup/toolchains/1.93.1-x86_64-unknown-linux-gnu/bin:$PATH"
export CARGO_BUILD_JOBS=3 BUILD_SLOT_PRIORITY=0
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/mnt/rog-data/Media/krnl-build/wt-$(basename "$(git rev-parse --show-toplevel)")}"
exec "$HOME/.claude/orchestrate/krnl-app/bin/build-slot" cargo test -p krnl-sync --lib --locked \
    profile::v2_tests::v2_profile_two_profiles_smoke -- --exact --nocapture
