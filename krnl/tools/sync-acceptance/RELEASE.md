# Running the sync release gate

Run from an isolated checkout of the exact candidate. Keep stdout and the JSON report with the commit and platform. The gate uses fresh encrypted profiles and reports each checklist group as pass, fail or blocked. A fail or blocked result exits 1.

## Mac

From the repository root, substitute your assigned worker paths. The two copies of `krnl-serve` are kept apart because the second Cargo command replaces the default binary. Production cases use the first copy. Checks labelled as hosted fixtures use the second.

```sh
handoff=/Users/rohitgoyal/Coding/atlas/handoff
scratch="$handoff/tmp/m-h4"
logs="$handoff/logs/m-h4"
mac_build="$handoff/tools/mac-build"
mkdir -p "$scratch/bin" "$logs"
import_fixture="$scratch/imported-fixture"
target=$(cd krnl && "$mac_build" --target-dir)
space_for_build() {
  row=$(df -h /System/Volumes/Data | tail -1)
  printf '%s\n' "$row"
  if ! printf '%s\n' "$row" | awk '{n=$4; if (n ~ /Ti?$/) exit 0; if (n ~ /Gi?$/) {sub(/Gi?$/, "", n); exit !(n+0>=8)}; exit 1}'; then
    printf '%s\n' 'Stopping this build: less than 8 GB free on /System/Volumes/Data.' >&2
    return 1
  fi
}
space_for_build && (cd krnl && TMPDIR="$scratch" "$mac_build" cargo build -p krnl-api --bin krnl-serve --locked) || exit 1
cp "$target/debug/krnl-serve" "$scratch/bin/krnl-serve"
space_for_build && krnl/tools/sync-acceptance/build-profile-probe.sh "$target" "$scratch/profile-probe" || exit 1
space_for_build && (cd krnl && TMPDIR="$scratch" "$mac_build" cargo build -p krnl-api --bin krnl-serve --features test-identities --locked) || exit 1
cp "$target/debug/krnl-serve" "$scratch/bin/krnl-serve-seam"
space_for_build && (cd krnl && TMPDIR="$scratch" "$mac_build" cargo build -p krnl-import --bin krnl-import --locked) || exit 1
cp "$target/debug/krnl-import" "$scratch/bin/krnl-import"
python3 krnl/tools/sync-acceptance/prove-h4-seam.py "$scratch/bin/krnl-serve" \
  "$scratch/bin/krnl-serve-seam" "$scratch/h4-binary-proof"

python3 krnl/tools/sync-two-cores.py --core "$scratch/bin/krnl-serve" \
  --seam-core "$scratch/bin/krnl-serve-seam" --profile-probe "$scratch/profile-probe" \
  --import-tool "$scratch/bin/krnl-import" --import-fixture "$import_fixture" \
  --scratch "$scratch" --out "$logs/latest.json" --findings "$logs/findings.txt" --timeout 90
```

For the archive case, copy the hosted export fixture `workspace.jsonl.gz` and its matching `fixture.json` to `$import_fixture`. Preserve the original archive bytes. Use the same fixture on both platforms.

Add `--case offline-convergence` to run that case alone. Supply a full side-by-side comparison from the same head with `--parity-json "$logs/side-by-side.json"`. Run the unchanged side-by-side gate with the checked-in `krnl/tools/side-by-side/gate/known.json`.

## ROG and other platforms

Run from the same commit on the ROG. Use the platform's normal pinned build wrapper if one is assigned. The paths below assume Cargo's default target location. Record the same-head result on each supported platform.

```sh
scratch="$PWD/krnl-sync-release-artifacts"
mkdir -p "$scratch/bin"
import_fixture="$scratch/imported-fixture"
(cd krnl && cargo +1.93.1 build -p krnl-api --bin krnl-serve --locked)
cp krnl/target/debug/krnl-serve "$scratch/bin/krnl-serve"
krnl/tools/sync-acceptance/build-profile-probe.sh "$PWD/krnl/target" "$scratch/profile-probe"
(cd krnl && cargo +1.93.1 build -p krnl-api --bin krnl-serve --features test-identities --locked)
cp krnl/target/debug/krnl-serve "$scratch/bin/krnl-serve-seam"
(cd krnl && cargo +1.93.1 build -p krnl-import --bin krnl-import --locked)
cp krnl/target/debug/krnl-import "$scratch/bin/krnl-import"
python3 krnl/tools/sync-acceptance/prove-h4-seam.py "$scratch/bin/krnl-serve" \
  "$scratch/bin/krnl-serve-seam" "$scratch/h4-binary-proof"

python3 krnl/tools/sync-two-cores.py --core "$scratch/bin/krnl-serve" \
  --seam-core "$scratch/bin/krnl-serve-seam" --profile-probe "$scratch/profile-probe" \
  --import-tool "$scratch/bin/krnl-import" --import-fixture "$import_fixture" \
  --scratch "$scratch" --out "$scratch/latest.json" --timeout 90
(cd krnl && cargo +1.93.1 test -p krnl-sync --lib --locked \
  profile::v2_tests::v2_profile_two_profiles_smoke -- --exact --nocapture)
```

The probe links the bundled SQLCipher and OpenSSL archives from that build. The current fixture launcher and probe build script cover macOS and Linux. A Windows run needs a native launcher and probe build for its toolchain.

## G5 and G6

G5 needs two real, independently built cores, one on the Mac and one on the ROG. Use fresh fixture profiles and the native lifecycle controls in [Sync controls](../../docs/sync-controls.md). Launch each host with ordinary networking and the framing log enabled. Set `relay_only=0` for the ordinary run and `relay_only=1` for the forced-relay run. Retain each host's stderr under the shared run label. Use separate profile and log folders for the two runs.

```sh
# In the fixture shell on each host, keep these values private and reuse them at restart.
umask 077
fixture_dir="$scratch/g5-${run_label:?set direct or forced-relay}"
mkdir -p "$fixture_dir"
key_hex=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
device_root_hex=$(python3 -c 'import secrets; print(secrets.token_hex(32))')

# Omit --sync-loopback. Set relay_only before launching.
KRNL_SYNC_ROLLOUT=1 KRNL_SYNC_RELAY_ONLY="${relay_only:?set 0 or 1}" \
  RUST_LOG=krnl_sync::net::framing=debug "$scratch/bin/krnl-serve" \
  --db "$fixture_dir/krnl.db" --key-hex "$key_hex" --device-root-hex "$device_root_hex" \
  > "$fixture_dir/launch.json" 2> "$fixture_dir/framing.log"
```

Opt in and restart both processes using their original fixture keys. Pair the two physical hosts, exchange their current address hints with the `peer` control, and create distinct markers on both devices. Verify each marker arrived on the other host, then restart one peer and repeat. Record the tested commit and host alongside matched accepted heads and empty outboxes. Keep only the framing log for path evidence. The app's launch file is private.

Run the release check with the collected logs. A valid direct trace has a positive `committed` count on a direct pull. The forced-relay trace needs a positive count on a relay pull and zero direct pulls with commits. Supply a flag once per file if retaining separate host logs.

```sh
python3 krnl/tools/sync-two-cores.py --core "$scratch/bin/krnl-serve" \
  --profile-probe "$scratch/profile-probe" --scratch "$scratch" \
  --out "$scratch/path-evidence.json" --case release-evidence \
  --direct-path-log "$scratch/physical-direct.log" --relay-path-log "$scratch/physical-forced-relay.log"
```

For the local leg of G6, run the production gate with the optional soak. Each cycle stops transport, commits while apart, restarts B while still paused, then heals and checks both checkpoints. Run it on a dedicated test host and retain the JSON and stderr logs. Cross-network soak evidence must additionally record real network interruptions through the direct and relay paths.

```sh
python3 krnl/tools/sync-two-cores.py --core "$scratch/bin/krnl-serve" \
  --profile-probe "$scratch/profile-probe" --scratch "$scratch" \
  --out "$scratch/soak.json" --timeout 90 --case release-evidence \
  --soak-seconds 86400 --soak-interval 120
```

Keep the prototype smoke as a lower-layer check. Preserve migration verification for the original signed history, pre-#327 edits, old and incompatible imports, revoked scopes, local credentials and in-flight authority work. Record the independent review at the tested head. Close these 36 plan records only against passing evidence.

- KOB-391, KOB-392, KOB-445, KOB-446, KOB-447, KOB-449, KOB-450, KOB-462, m-sync-relations
- KOB-398, KOB-399, KOB-423, KOB-424, KOB-425, KOB-435, KOB-437, KOB-442, KOB-390, KOB-452, KOB-464, KOB-465, KOB-466, KOB-509, KOB-510, m-sweep-sync-claim
- KOB-385, KOB-386, KOB-387, KOB-448, KOB-497, m-releases-device-races, m-sync-feed-queue-local, m-sync-form-token, m-sync-issue-import-twice, m-sync-link-credential, m-sync-one-row-tables
