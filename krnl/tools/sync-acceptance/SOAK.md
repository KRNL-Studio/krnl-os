# G6 production sync soak

G6 needs two completed 86,400-second runs from the frozen source commit. The local leg runs two isolated production cores on the Mac over loopback. The physical leg pairs the Mac and ROG over the native network. SSH carries host-local test commands and measurements. Each core accepts HTTP on its own loopback port.

## Before freezing

- Connect both machines to power. The owner sets their sleep and network preferences and keeps them awake for the window. Verify BatchMode SSH to `rog-workstation` and scheduled downtime with the owner.
- Check at least 8 GiB free on the Mac Data volume and on both ROG mounts. Put ROG profiles under `~/.cache/m-soak/` on ext4. The ROG data mount holds copied artifacts, control sources, counters, and PID logs.
- Record the full frozen commit and SHA-256 digests from the production build on each machine. Build with the default feature set. The harness checks that the production health endpoint leaves the test-identity flag disabled.
- Copy each core and the ordinary release `profile-probe` into the soak lane. Put `soak-queue-probe` alongside each profile probe. Link it with the bundled SQLCipher and OpenSSL archives already present in the production target. The commands below compile only the C probes if a copy is unavailable. Respect the workstation build hold.

From the soak worktree, set the frozen head and artifact directories in the shell. Use a new run folder for each candidate. `SOAK_MAC_RELEASE_BIN` and `SOAK_ROG_RELEASE_BIN` name the release worker's artifact directories. `SOAK_MAC_TARGET` and `SOAK_ROG_TARGET` name the corresponding production cargo targets.

```sh
cd /Users/rohitgoyal/Coding/atlas/.claude/worktrees/kob-sync-soak
: "${SOAK_FREEZE_HEAD:?set the full frozen source commit}"
: "${SOAK_MAC_RELEASE_BIN:?set the Mac release artifact directory}"
: "${SOAK_ROG_RELEASE_BIN:?set the ROG release artifact directory}"
: "${SOAK_MAC_TARGET:?set the Mac production target directory}"
: "${SOAK_ROG_TARGET:?set the ROG production target directory}"

soak_scratch=/Users/rohitgoyal/Coding/atlas/handoff/tmp/m-soak
soak_logs=/Users/rohitgoyal/Coding/atlas/handoff/logs/m-soak
soak_mac_bin="$soak_scratch/bin/$SOAK_FREEZE_HEAD"
soak_rog_bin="/mnt/rog-data/Media/krnl-build/m-soak/bin/$SOAK_FREEZE_HEAD"
soak_result="$soak_logs/$SOAK_FREEZE_HEAD"

df -h /System/Volumes/Data | tail -1
ssh -o BatchMode=yes rog-workstation 'df -PT "$HOME" /mnt/rog-data/Media/krnl-build'
mkdir -p "$soak_mac_bin" "$soak_result"
cp -p "$SOAK_MAC_RELEASE_BIN/krnl-serve" "$SOAK_MAC_RELEASE_BIN/profile-probe" "$soak_mac_bin/"
sh krnl/tools/sync-acceptance/soak_build_queue_probe.sh "$SOAK_MAC_TARGET" \
  "$soak_mac_bin/soak-queue-probe" > "$soak_result/mac-probe-build.log" 2>&1

ssh -o BatchMode=yes rog-workstation "mkdir -p '$soak_rog_bin' && \
  cp -p '$SOAK_ROG_RELEASE_BIN/krnl-serve' '$SOAK_ROG_RELEASE_BIN/profile-probe' '$soak_rog_bin/'"
scp -o BatchMode=yes krnl/tools/sync-acceptance/soak_queue_probe.c \
  krnl/tools/sync-acceptance/soak_build_queue_probe.sh "rog-workstation:$soak_rog_bin/"
ssh -o BatchMode=yes rog-workstation "sh '$soak_rog_bin/soak_build_queue_probe.sh' \
  '$SOAK_ROG_TARGET' '$soak_rog_bin/soak-queue-probe'" > "$soak_result/rog-probe-build.log" 2>&1
```

If the ROG ordinary profile probe is missing, copy `profile-probe.c` and `build-profile-probe.sh` from this same tools directory into the ROG soak bin directory and run `sh "$soak_rog_bin/build-profile-probe.sh" "$SOAK_ROG_TARGET" "$soak_rog_bin/profile-probe"` there. Confirm the recorded core digests match the release worker's build records.

Save the candidate manifest before either leg runs. The live release check hashes its Mac artifacts again and compares both legs to this file.

```sh
python3 - "$SOAK_FREEZE_HEAD" "$soak_mac_bin" "$soak_rog_bin" "$soak_result/frozen-build.json" <<'PY'
import hashlib
import json
from pathlib import Path
import shlex
import subprocess
import sys

head, mac, rog, output = sys.argv[1:]
names = {"core_sha256": "krnl-serve", "probe_sha256": "profile-probe",
         "queue_probe_sha256": "soak-queue-probe"}
mac_hashes = {key: hashlib.sha256((Path(mac) / name).read_bytes()).hexdigest()
              for key, name in names.items()}
remote = subprocess.check_output(
    ["ssh", "-o", "BatchMode=yes", "rog-workstation",
     shlex.join(["sha256sum", *(f"{rog}/{name}" for name in names.values())])], text=True,
)
rog_hashes = dict(zip(names, (line.split()[0] for line in remote.splitlines())))
assert len(rog_hashes) == len(names)
Path(output).write_text(json.dumps({"mac": {"head": head, **mac_hashes},
                                  "rog": {"head": head, **rog_hashes}}, indent=2) + "\n")
PY
```

## Run both legs

Use separate foreground terminal sessions in the same worktree, with the variables above set in each. Start the two legs on the same frozen candidate. A 120-second interval follows a completed cycle. The convergence deadline is separate from the startup and enrollment deadline.

```sh
python3 -B krnl/tools/sync-soak.py --leg local --core "$soak_mac_bin/krnl-serve" \
  --profile-probe "$soak_mac_bin/profile-probe" --build-head "$SOAK_FREEZE_HEAD" \
  --scratch "$soak_scratch" --out "$soak_result/local" --findings "$soak_result/findings.txt" \
  --duration 86400 --interval 120 --timeout 120 --startup-timeout 150 --hold 4 \
  > "$soak_result/local.console.log" 2>&1
```

```sh
python3 -B krnl/tools/sync-soak.py --leg physical --core "$soak_mac_bin/krnl-serve" \
  --profile-probe "$soak_mac_bin/profile-probe" --rog-core "$soak_rog_bin/krnl-serve" \
  --rog-probe "$soak_rog_bin/profile-probe" --build-head "$SOAK_FREEZE_HEAD" \
  --scratch "$soak_scratch" --out "$soak_result/physical" --findings "$soak_result/findings.txt" \
  --duration 86400 --interval 120 --timeout 120 --startup-timeout 150 --hold 4 \
  > "$soak_result/physical.console.log" 2>&1
```

The local leg also runs inline through `--case release-evidence --soak-seconds 86400 --soak-interval 120` when a completed local folder is unavailable. Keep its nested `local-soak/` folder as the local evidence.

Each cycle pauses the Mac endpoint, writes an issue with a comment, edits a page, and adds a database row in each direction. Cycle numbers divisible by ten add a 32 KiB attachment from each core. Authenticated reads check for no cross-partition visibility while apart. Some cycles restart the other core while the Mac remains paused. The physical leg switches both cores between automatic path selection and G5's forced relay mode while still partitioned. Positive signed pulls prove the selected path. A forced-relay cycle must have no committed direct items, including bounded pulls. Each cycle checks new data through normal reads and checks IDs for old and new records through workspace exports. Old attachments are read again at the end.

### Interruptions and cleanup

The driver journals transient SSH, route changes and local API interruptions and reopens the same profiles. A completed marker is read back before replaying a mutation whose response was lost. An attachment finish with no recoverable receipt fails the cycle and leaves the original attempt in place. Preflight or a stuck workload stops with a named failure after 15 minutes without recovery or cycle progress.

```sh
python3 -B krnl/tools/sync-soak.py --resume "$soak_result/physical" \
  >> "$soak_result/physical.console.log" 2>&1
python3 -B krnl/tools/sync-soak.py --stop "$soak_result/physical"
python3 -B krnl/tools/sync-soak.py --stop "$soak_result/local"
```

Use the same command with the local folder to resume the local leg. Resume uses the journal's last durable clock and reports the gap separately. A killed controller releases its control channels. The peer stops its child on EOF, hangup, a stop marker, or after 180 idle seconds. In-flight commands have their own bounds. `--stop` checks both ownership locks and reports any side whose cleanup cannot yet be confirmed. Run it again when SSH returns. The per-host `core.pids` files record started and stopped children. Keep the profile folders private because they hold generated fixture credentials.

## Read the result

Open `soak-summary.md` for the one-page result and `soak-progress.jsonl` for its supporting checks. An appended journal line is flushed and synced before the summary is replaced. A hard kill leaves the last complete summary and journal. The JSONL records request interruptions, both core samples, queue peaks observed during the partition and convergence polls, elapsed convergence seconds, and warning/error counts grouped by normalized message. The retained per-host counters include the full log counts. Trace tails are bounded to 128 KiB and folded into counters. The app stores attachment chunks in its encrypted database, so a zero blob-directory counter is expected when neither core creates a separate blob directory.

Each completed sample records RSS, numeric open descriptors, threads, app and sync database sizes and WAL sizes. Outbox depth is the captured transaction checkpoint minus the sealed checkpoint. Inbox depth counts distinct transport items staged and authenticated batches pending application. Inbox bytes include both stores. Captured writes, staging, pending batches, dirty rows and runnable projection jobs must drain when the accepted heads match.

| Metric | Minimum sustained increase | One-sample cap |
| --- | ---: | ---: |
| RSS | 96 MiB | 1 GiB |
| Open descriptors | 16 | 1,024 |
| Combined WAL | 32 MiB | 256 MiB |
| Outbox depth | 8 transactions | 4,096 |
| Inbox depth | 8 items | 4,096 |
| Inbox bytes | 8 MiB | 128 MiB |

A sustained increase needs at least seven rising steps in nine comparable end-of-cycle observations, with no material fall. Noise allowances are 4 MiB RSS, one descriptor, 1 MiB WAL, one queue item and 64 KiB inbox bytes. Process comparisons use the same launch when possible and matching post-launch cycle positions across scheduled restarts otherwise. A hard cap also checks observed transient peaks. These allowances tolerate allocator warm-up and SQLite checkpoints while catching persistent debt under this small, fixed workload. Database and blob data are expected to grow as the fixture writes and are reported separately. A crossed cap, missing health evidence, excess warning-message cardinality, unexpected exit, missed deadline, divergent or duplicated row, or partition leak fails the named check.

A passing leg has 86,400 measured active seconds, every cycle passing, at least ten cycles, exact bidirectional attachment reads, and confirmed cleanup. A recovered driver or SSH gap is recorded and excluded from active time. The physical leg needs proved restart, held pause, direct, and forced relay cycles. The local leg needs restart, held pause, and positive direct pulls. One-hour rehearsals are shorter evidence.

## Submit to the release suite

Retain both raw journals and both summaries. Pass the separate, same-candidate G5 framing logs according to `RELEASE.md`. Supply the four paths below as the Mac and ROG logs of the direct and forced-relay G5 cases.

```sh
KRNL_SYNC_SOAK_MANIFEST="$soak_result/frozen-build.json" \
KRNL_SYNC_SOAK_LOCAL_EVIDENCE="$soak_result/local" \
KRNL_SYNC_SOAK_PHYSICAL_EVIDENCE="$soak_result/physical" \
python3 -B krnl/tools/sync-two-cores.py --case release-evidence \
  --build-head "$SOAK_FREEZE_HEAD" --core "$soak_mac_bin/krnl-serve" \
  --profile-probe "$soak_mac_bin/profile-probe" --scratch "$soak_scratch" \
  --out "$soak_result/release-evidence.json" \
  --direct-path-log "$G5_DIRECT_MAC" --direct-path-log "$G5_DIRECT_ROG" \
  --relay-path-log "$G5_RELAY_MAC" --relay-path-log "$G5_RELAY_ROG"
```

The release suite recomputes the accepted-head, queue, growth, cleanup, and path checks from the journals. Check the two G6 rows in its JSON alongside the other release prerequisites.
