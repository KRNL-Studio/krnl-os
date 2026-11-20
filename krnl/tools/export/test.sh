#!/usr/bin/env bash
# The export tool's test (KOB-190), on the verify skill's local Postgres only: it starts this checkout's
# verify instance, seeds two workspaces with something of everything (seed.mjs), exports both and checks
# the files against the database (test.mts), then stops the instance and drops its schema.
#
#   krnl/tools/export/test.sh OUT_DIR
#
# Needs the test Postgres (docker start atlas-test-pg) and hub's node_modules. Refuses a running verify
# instance, so it never seeds over someone's session.
set -euo pipefail

out=${1:?usage: test.sh OUT_DIR}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
verify="$root/.claude/skills/verify/atlas-verify.mjs"
mkdir -p "$out"
out=$(cd "$out" && pwd)

if node "$verify" info | grep '"running": true' > /dev/null; then
  echo "a verify instance is already running in this checkout: stop it (atlas-verify.mjs down) first" >&2
  exit 1
fi
node "$verify" up > /dev/null
trap 'node "$verify" down > /dev/null' EXIT

EXPORT_SEED_OUT="$out/ids.json" node "$verify" run "$here/seed.mjs" > "$out/seed.log"
cd "$root/hub"
node --import tsx ../krnl/tools/export/test.mts --ids "$out/ids.json" --out "$out"
