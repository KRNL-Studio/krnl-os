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

python3 krnl/tools/sync-two-cores.py --build-head "$(git rev-parse HEAD)" --core "$scratch/bin/krnl-serve" \
  --seam-core "$scratch/bin/krnl-serve-seam" --profile-probe "$scratch/profile-probe" \
  --import-tool "$scratch/bin/krnl-import" --import-fixture "$import_fixture" \
  --legacy-import-tool "$scratch/bin/krnl-import-ce718ac1" \
  --scratch "$scratch" --out "$logs/latest.json" --findings "$logs/findings.txt" --timeout 90
```

For editors and imports, stage `workspace.jsonl.gz` and `fixture.json` from the hosted export, and `first.jsonl.gz`, `second.jsonl.gz`, `legacy.jsonl.gz`, `first.json` and `second.json` from the hosted fixtures used by `tools/impsync2-acceptance.py`. Copy the platform's independently built historical importer at `ce718ac1` to `$scratch/bin/krnl-import-ce718ac1`. Preserve the archive bytes. Supply `--older-core` with a v2-only production binary to exercise refusal before installation of a v3 welcome.

Supply `--upgrade-probe "$scratch/bin/upgrade-probe"` to include the fresh used-workspace case in `lifecycle`. Build `krnl/tools/upgrade-probe.c` against the core's bundled SQLCipher and crypto libraries, as for `tools/upgrade-matrix.py`. The check records interruptions during opt-in, exact row preservation, independent reads and writes on both devices, and a queued run executing once.

Generate the editor-only archive on this checkout's isolated hosted verify instance. The generator
uses the ordinary editor mutation, then the read-only production exporter while the hosted typing
batch is still pending. It verifies that the body word and link occur only in the retained editor
records and writes the original archive's SHA-256. Supply the two resulting files alongside the other
import fixtures.

```sh
node .claude/skills/verify/atlas-verify.mjs up
(cd hub && node --import tsx ../krnl/tools/sync-acceptance/editor-archive.mts "$import_fixture")
node .claude/skills/verify/atlas-verify.mjs down
```

The two release races run with `--case exactly-one-start`. The release fixture accepts only the
synthetic provider destination and exposes credential presence counts. The check for a relayed
authority refusal retains the native framing trace in the case logs.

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

python3 krnl/tools/sync-two-cores.py --build-head "$(git rev-parse HEAD)" --core "$scratch/bin/krnl-serve" \
  --seam-core "$scratch/bin/krnl-serve-seam" --profile-probe "$scratch/profile-probe" \
  --import-tool "$scratch/bin/krnl-import" --import-fixture "$import_fixture" \
  --legacy-import-tool "$scratch/bin/krnl-import-ce718ac1" \
  --scratch "$scratch" --out "$scratch/latest.json" --timeout 90
(cd krnl && cargo +1.93.1 test -p krnl-sync --lib --locked \
  profile::v2_tests::v2_profile_two_profiles_smoke -- --exact --nocapture)
```

The probe links the bundled SQLCipher and OpenSSL archives from that build. The current fixture launcher and probe build script cover macOS and Linux. A Windows run needs a native launcher and probe build for its toolchain.

## G5 and G6

G5 needs two independently built default-feature release cores from a clean checkout of the same commit. A manifest-v2 core refuses a manifest-v3 welcome before installing rows. Use matching builds on both physical hosts. The Mac drives the loopback control API on each machine through a private fixture helper. The only traffic over SSH is the control exchange, small fixture commands and evidence collection. The product itself uses its native sync sockets for data. These commands target the Mac and the assigned ROG lane.

```sh
handoff=/Users/rohitgoyal/Coding/atlas/handoff
scratch="$handoff/tmp/m-g5"
logs="$handoff/logs/m-g5"
head=$(git rev-parse HEAD)
tree=$(git rev-parse 'HEAD^{tree}')
g5_profile=${G5_BUILD_PROFILE:-release}
case "$g5_profile" in
  release) g5_cargo_dir=release; g5_release_flag=--release ;;
  dev) g5_cargo_dir=debug; g5_release_flag= ;;
  *) printf '%s\n' 'Use release or dev for G5_BUILD_PROFILE.' >&2; exit 2 ;;
esac
test -z "$(git status --porcelain)" || exit 1
mkdir -p "$scratch/bin/$head/$g5_profile" "$logs"
g5_space=$(df -h /System/Volumes/Data | tail -1)
printf '%s\n' "$g5_space"
if ! printf '%s\n' "$g5_space" | awk '{n=$4; if (n ~ /Ti?$/) exit 0; if (n ~ /Gi?$/) {sub(/Gi?$/, "", n); exit !(n+0>=8)}; exit 1}'; then
  printf '%s\n' 'Stopping build: less than 8 GiB free on the Mac.' >&2
  exit 75
fi
(cd krnl && TMPDIR="$scratch" "$handoff/tools/mac-build" cargo build -p krnl-api --bin krnl-serve --locked $g5_release_flag)
mac_target=$(cd krnl && "$handoff/tools/mac-build" --target-dir)
cp "$mac_target/$g5_cargo_dir/krnl-serve" "$scratch/bin/$head/$g5_profile/krnl-serve"

rog_cache=$(ssh -o BatchMode=yes rog-workstation 'printf "%s/.cache/m-g5\n" "$HOME"')
ROG_LANE=b TMPDIR="$scratch" "$handoff/tools/rog-build" sh "
  set -eu
  umask 077
  mkdir -p '$rog_cache/bin/$head/$g5_profile' '$rog_cache/tmp'
  export TMPDIR='$rog_cache/tmp'
  test \"\$(git rev-parse 'HEAD^')\" = '$head'
  test \"\$(git rev-parse 'HEAD^{tree}')\" = '$tree'
  cargo build -p krnl-api --bin krnl-serve --locked $g5_release_flag
  cp \"\$CARGO_TARGET_DIR/$g5_cargo_dir/krnl-serve\" '$rog_cache/bin/$head/$g5_profile/krnl-serve'
"
```

The lane uses a temporary commit to ship the source. The parent and tree checks pin the requested commit and source contents before Cargo starts. The copy at the end of the same lane call preserves the binary when the next worker takes the slot.

```sh
python3 krnl/tools/sync-acceptance/g5.py \
  --mac-core "$scratch/bin/$head/$g5_profile/krnl-serve" --rog-core "$rog_cache/bin/$head/$g5_profile/krnl-serve" \
  --head "$head" --build-profile "$g5_profile" --scratch "$scratch" --logs "$logs" --startup-timeout 240 \
  --timeout 90 --blob-timeout 120 --large-blob-timeout 150 --late-seed-timeout 180 \
  --include-pre-existing \
  --lan 192.168.1.140 192.168.1.86 fdb6:22cd:6c5b:40f4:18ea:2995:a1a2:8875 fdb6:22cd:6c5b:40f4:6bda:8acb:6931:c8bf \
  --tailscale 100.80.52.85 100.104.83.65
```

The command runs separate fresh profiles for paired and invited identities in both creator directions. It uses normal networking and then launches both cores with `KRNL_SYNC_RELAY_ONLY=1`. The run records opt-in, the join-to-ready time, ordinary edits, comments and database rows, partition writes, restarts, attachment integrity and timing, and the 500-edit burst. One burst and one 20 MiB file originate from the creator in each case. The reverse creator cases cover the other source. To isolate a case, use `--mode direct|relay`, `--source mac|rog`, and `--admission pair|invite` with one value per flag. To continue an interrupted rehearsal, supply `--skip-case` once per previously completed case and keep both runs' logs. Add `--workload attachments` or `--workload restart` to recheck just that workload after native enrollment.

`--include-pre-existing` appends a ninth case, `direct-mac-populated-pair`. It writes and reads a
folder, issue and comment, edited page, database and row, board and card, chat message, named agent
and attachment before opting in. The paired receiver must independently read the same content
and match the attachment SHA-256. The source manifest is retained if enrollment refuses the workspace.

For the dev-profile comparison, repeat the build block with `G5_BUILD_PROFILE=dev` at the same
commit. Use fresh profiles on the same NVMe filesystem and archive each run's JSON and binary hashes.

For an admission timing recheck, use `--workload onboarding --admission invite` with both modes and
both source sides. The driver starts separate native reads of the bound user, project and seeded
issue immediately after the accept RPC returns. Each result records elapsed time from both the
request and reply, independently of the 90-second up-to-date barrier. The first positive receiver
pull comes from its framing trace, normalized with the recorded clock-offset sample. The same
timers are recorded on pairing runs. The attachment-only rerun uses `--workload attachments
--blob-timeout 120 --large-blob-timeout 150`. Upload and post-finish receive each get their own
window. A start refusal copies the response body, request ID and the same-host sync status into its own
fixture receipt. A receiver deadline after a completed upload has a separate result.

A native attachment backlog recheck uses `--admission pair --workload attachments
--workload attachment-backlog --backlog-timeout 1800`. It queues 300 files from 100 KiB to 5 MiB
while the peer is paused. After resuming, the receiving host checks every digest and reads a database
row edited while files are still pending. The file manifest and result survive profile cleanup.

A follow-up workload can use `--late-seed-timeout 180` to give a slow signed seed another window.
The original seed deadline remains a separate assertion. The burst still measures 90 seconds
from the source's last commit. The driver submits the final edit after all concurrent batch replies
and reads it locally before checking the receiver. Add `--burst-both-ways` to measure both sources within one pair.

For the row-only signed-head check, replace `--include-pre-existing` with
`--mode relay --source rog --admission pair --workload restart --workload burst --signed-profile-evidence`.
Build the read-only probe beside `krnl-serve` on each host. On the Mac, run the space check before invoking
`krnl/tools/sync-acceptance/build-profile-probe.sh "$mac_target" "$scratch/bin/$head/$g5_profile/profile-probe" "$g5_cargo_dir"`.
Inside the ROG lane's existing build command, run
`tools/sync-acceptance/build-profile-probe.sh "$CARGO_TARGET_DIR" "$rog_cache/bin/$head/$g5_profile/profile-probe" "$g5_cargo_dir"`
after Cargo. The case checks both paused writes and the last burst edit from both peers, compares accepted
signed heads, and requires both peers to report up to date with zero pending files.

For public-relay correctness, omit `--include-pre-existing` and add
`--relay-observation-timeout 1200 --verify-drained-status` for the eight-case matrix.
The relay checks still verify exact contents, forced-path framing, partition writes and final status.
They record measured times and report an expired observation as unverified. Direct cases retain
their original deadlines. The final status check records both pending file counts.

Use the current local addresses when they change. The native product chooses its direct path through discovery. On this head, the `peer` control accepts hints only on loopback test profiles and returns HTTP 409 on ordinary networking. The driver records that response and lets discovery continue. An ordinary pull can select either direct or relay. Read the selected path events alongside the committing pull logs. LAN and Tailscale timings are separately attributable only if the selected addresses establish that path. Positive IPv4 or IPv6 fixture reachability establishes an available network for diagnosis.

```sh
python3 krnl/tools/sync-acceptance/g5-link.py 192.168.1.140 192.168.1.86
python3 krnl/tools/sync-acceptance/g5-link.py \
  fdb6:22cd:6c5b:40f4:18ea:2995:a1a2:8875 fdb6:22cd:6c5b:40f4:6bda:8acb:6931:c8bf
python3 krnl/tools/sync-acceptance/g5-link.py 100.80.52.85 100.104.83.65
```

The workstation keeps each profile, SQLCipher database, launch scratch and staged executable under
`~/.cache/m-g5` on NVMe. Rotated stderr traces, failure receipts and PID records go to
`/mnt/rog-data/Media/krnl-build/m-g5`. Keep a SHA-256-verified Linux release copy at
`/mnt/rog-data/Media/krnl-build/m-g5/bin/$head/release/krnl-serve` for the soak. Each run records both filesystems from the workstation.
Earlier timings from NTFS profiles are retained as storage-dependent observations.

Each case retains redirection logs, its result, and a file of owned PIDs and exit codes. The ROG helper stops its owned core and removes the generated profile after recording evidence. The Mac helper stops its core and leaves the generated profile in the assigned scratch folder. The first ROG starts can exceed 45 seconds. Keep the 240-second cold startup and enrollment-control deadline separate from the join-to-ready deadline. At the end, verify the leftover-process checks on both machines.

```sh
pgrep -fl '[m]-g5'
ssh -o BatchMode=yes rog-workstation "pgrep -af '[m]-g5'"
```

The driver uses the release log checker for its combined path result. A valid direct trace needs a completed direct pull with positive committed items. A valid forced-relay trace needs a completed relay pull with positive committed items and zero direct commits, including bounded checkpoints. Keep the per-host logs and case JSON with the build provenance. To replay the verifier separately, pass `--direct-path-log` and `--relay-path-log` to `sync-two-cores.py --case release-evidence` once per host log.

For the local leg of G6, set `scratch` back to the H4 fixture folder with its core and profile probe. Run the production gate with the optional soak. Each cycle stops transport, commits while apart, restarts B while still paused, then heals and checks both checkpoints. Run it on a dedicated test host and retain the JSON and stderr logs. Cross-network soak evidence must additionally record real network interruptions through the direct and relay paths.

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
