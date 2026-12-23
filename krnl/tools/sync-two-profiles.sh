#!/usr/bin/env bash
# Two profiles on one machine, as two processes, sharing a workspace with no KRNL server: they pair
# by invite link, exchange sealed batches over iroh, edit while apart, and converge.
#
#   tools/sync-two-profiles.sh                # n0's public relays and address lookup
#   tools/sync-two-profiles.sh --relay-only   # every packet through a relay, no direct path
set -euo pipefail

NET=${1:-}
BIN=${BIN:-${CARGO_TARGET_DIR:-target}/debug/examples/krnl-sync-demo}
# A folder of its own, made here and removed at the end; a WORK given must not exist yet.
if [ -n "${WORK:-}" ]; then
  # mkdir without -p: it fails if WORK exists, or if a folder on its way does not.
  mkdir "$WORK" || { echo "WORK=$WORK must be a new folder in an existing one"; exit 1; }
else
  WORK=$(mktemp -d)
fi
A=$WORK/profile-a
B=$WORK/profile-b
step() { printf '\n== %s\n' "$*"; }
wait_for() { for _ in $(seq 1 200); do grep -q "$2" "$1" 2>/dev/null && return 0; sleep 0.2; done; echo "timed out waiting for '$2' in $1"; cat "$1"; exit 1; }

step "A makes a workspace"
$BIN init "$A" KRNL Rohan

step "A serves and writes a single-use invite link to a file"
$BIN serve "$A" --invite "$WORK/invite.txt" --for 30 $NET >"$WORK/serve-1.log" 2>&1 &
SERVE=$!
wait_for "$WORK/serve-1.log" "serving"

step "B joins through the link (B dials A by its endpoint id alone)"
$BIN join "$B" "$WORK/invite.txt" Alex $NET

step "B makes an issue and catches up with A"
ID=$($BIN new "$B" "Ship the sync prototype")
echo "issue $ID"
$BIN sync "$B" $NET
wait $SERVE
echo "-- A's side:"
cat "$WORK/serve-1.log"

step "Apart: no process running; A and B edit the same issue"
$BIN set "$A" "$ID" title '"Ship the sync prototype on Friday"'
sleep 0.05
$BIN set "$B" "$ID" status '"in_progress"'
sleep 0.05
$BIN set "$B" "$ID" title '"Ship the sync prototype on Monday"'
ONLY_A=$($BIN new "$A" "Written on A while apart")
echo "A also made $ONLY_A"

step "Together again: A serves, B catches up"
$BIN serve "$A" --for 15 $NET >"$WORK/serve-2.log" 2>&1 &
SERVE=$!
wait_for "$WORK/serve-2.log" "serving"
$BIN sync "$B" $NET
wait $SERVE
echo "-- A's side:"
cat "$WORK/serve-2.log"

step "Each profile's issues, read from its own encrypted database"
$BIN show "$A" >"$WORK/a.txt"
$BIN show "$B" >"$WORK/b.txt"
echo "-- A:"; cat "$WORK/a.txt"
echo "-- B:"; cat "$WORK/b.txt"
if diff "$WORK/a.txt" "$WORK/b.txt" >/dev/null; then echo "CONVERGED: both profiles hold the same rows"; else echo "DIVERGED"; diff "$WORK/a.txt" "$WORK/b.txt"; exit 1; fi
if grep -q 'Ship the sync prototype on Monday' "$WORK/a.txt" && grep -q '"status":"in_progress"' "$WORK/a.txt" && grep -q 'Written on A while apart' "$WORK/b.txt"; then
  echo "the later title, B's status and A's new issue are on both"
else
  echo "MISSING: the later title, B's status or A's new issue"; exit 1
fi

step "Nothing readable on disk: the databases are encrypted"
for f in "$A/krnl.db" "$A/sync.db" "$B/krnl.db" "$B/sync.db"; do
  if grep -q -a 'Ship the sync' "$f"; then echo "PLAINTEXT in $f"; exit 1; else echo "no plaintext in $(basename "$(dirname "$f")")/$(basename "$f")"; fi
done
rm -rf "$WORK"
