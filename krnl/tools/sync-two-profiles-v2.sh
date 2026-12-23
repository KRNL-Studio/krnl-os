#!/usr/bin/env bash
# Run signed v2 admission, catch-up, concurrent edits, and SQLCipher checks on loopback.
# rustup picks the toolchain from krnl/rust-toolchain.toml. CARGO_TARGET_DIR, when set, says where the build goes.
# BUILD_SLOT, when set, names a command that runs cargo once a build slot is free (a shared machine's queue).
set -euo pipefail

cd "$(dirname "$0")/.."
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-3}" BUILD_SLOT_PRIORITY=0
test_cmd=(cargo test -p krnl-sync --lib --locked profile::v2_tests::v2_profile_two_profiles_smoke -- --exact --nocapture)
if [ -n "${BUILD_SLOT:-}" ]; then
    exec "$BUILD_SLOT" "${test_cmd[@]}"
fi
exec "${test_cmd[@]}"
