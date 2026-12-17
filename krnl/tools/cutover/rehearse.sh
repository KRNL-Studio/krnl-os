#!/usr/bin/env bash
# The cutover rehearsed end to end on this machine, with no production data, account or secret
# (docs/cutover.md, "Rehearsing it"). It runs the same cutover.sh steps as the real move:
#
#   1. the verify skill's legacy app on the local test Postgres, seeded with something of everything
#      (krnl/tools/export/seed.mjs); then restarted with its writes frozen, checked through /api/health,
#      the API and a browser (frozen-journey.mjs, 1440 light and dark, 390)
#   2. export, import, verify (counts and spot checks), rebind (to a token sign-in standing in for WorkOS),
#      and backup when an object store is set (KRNL_BLOB_BACKEND=s3 and KRNL_S3_*, such as a local MinIO)
#   3. the moved database served as production serves it (a hosted core, its kit signed as the image signs it),
#      smoke-checked, then opened in a browser signed in as the owner (rehearse-core.mjs)
#   4. the rollback: the core fenced so it takes no more writes, the legacy app unfrozen, and a write
#      that goes through again
#
#   krnl/tools/cutover/rehearse.sh OUT_DIR
#
# Needs the test Postgres (docker start atlas-test-pg, or .github/ci/postgres.sh), hub's node_modules with
# Playwright's Chromium, curl, and krnl-import and krnl-serve in $KRNL_BIN (built here otherwise), and the
# desktop UI in $KRNL_UI (hub/dist-desktop, built here otherwise). Refuses a running verify instance, so it
# never seeds over someone's session. Every key and token here is made for the run and thrown away.
set -euo pipefail

out=${1:?usage: rehearse.sh OUT_DIR}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
verify="$root/.claude/skills/verify/atlas-verify.mjs"
cut="$here/cutover.sh"
mkdir -p "$out"
out=$(cd "$out" && pwd)
evidence="$out/evidence"
mkdir -p "$evidence"
database=${ATLAS_TEST_DATABASE_URL:-postgres://postgres:postgres@127.0.0.1:54329/postgres}
step() { printf '\n== %s\n' "$*"; }
json() { node -e 'const v = process.argv[2].split(".").reduce((o, k) => o[k], JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))); process.stdout.write(String(v))' "$1" "$2"; }
random_hex() { od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'; }

if [ -z "${KRNL_BIN:-}" ]; then
  (cd "$root/krnl" && cargo build -p krnl-import -p krnl-api --bin krnl-import --bin krnl-serve --locked)
  KRNL_BIN=${CARGO_TARGET_DIR:-$root/krnl/target}/debug
fi
export KRNL_BIN
ui=${KRNL_UI:-}
if [ -z "$ui" ]; then
  (cd "$root/hub" && npm run build:desktop > "$out/ui-build.log" 2>&1)
  ui="$root/hub/dist-desktop"
fi

# `info` prints the running instance's state, with its pid, or `"running": false`.
if node "$verify" info | node -e 'let t = ""; process.stdin.on("data", (c) => (t += c)).on("end", () => { const s = JSON.parse(t); let up = false; try { up = !!s.pid && process.kill(s.pid, 0); } catch {} process.exit(up ? 0 : 1); })'; then
  echo "a verify instance is already running in this checkout: stop it (atlas-verify.mjs down) first" >&2
  exit 1
fi
servers=()
fixture=$(mktemp -d "$out/fixture.XXXXXX")
cleanup() {
  rm -rf "$fixture"
  for pid in ${servers[@]+"${servers[@]}"}; do kill "$pid" 2> /dev/null || true; done
  node "$verify" down > "$out/down.log" 2>&1 || echo "atlas-verify.mjs down failed: see $out/down.log" >&2
}
trap cleanup EXIT

step '1. the legacy app, seeded, then frozen'
node "$verify" up > "$out/up.json"
legacy=$(json "$out/up.json" url)
EXPORT_SEED_OUT="$out/ids.json" node "$verify" run "$root/krnl/tools/export/seed.mjs" > "$out/seed.log"
MOVE_FIXTURE="$fixture/keys" node "$verify" run "$here/hosted-move.mjs" > /dev/null
export KRNL_CUTOVER_DIR="$out/work"
rm -rf "$KRNL_CUTOVER_DIR"
export KRNL_CUTOVER_WORKSPACE KRNL_CUTOVER_SCHEMA
KRNL_CUTOVER_WORKSPACE=$(json "$out/ids.json" verify)
KRNL_CUTOVER_SCHEMA=$(json "$out/ids.json" schema)
export KRNL_CUTOVER_OWNER_EMAIL=verify@atlas.test
export KRNL_CUTOVER_OWNER_SIGN_IN='token|owner'
export KRNL_EXPORT_DATABASE_URL="$database"
KRNL_DB_KEY_HEX=$(random_hex 32)
export KRNL_DB_KEY_HEX
if "$cut" frozen "$legacy" > "$out/frozen-before.txt" 2>&1; then
  echo 'cutover.sh frozen passed before the freeze' >&2
  exit 1
fi
echo 'ok       before the freeze, cutover.sh frozen fails'
node "$here/rehearse-legacy.mjs" freeze
"$cut" frozen "$legacy"
for look in '' --dark --phone; do
  ATLAS_VERIFY_OUT="$evidence" node "$verify" run "$here/frozen-journey.mjs" $look > "$out/frozen-journey${look:-}.json"
done
echo "ok       a person reads, and a write is refused with the move's message (frozen-journey*.json)"

step '2. the data'
"$cut" preflight
"$cut" export
"$cut" import
"$cut" verify
"$cut" rebind
# A step done is not done again, and redone with --again it sets aside what the later steps made from it.
"$cut" export > "$out/export-again.txt"
grep -q 'export was done already' "$out/export-again.txt"
"$cut" import --again
for later in verify rebind; do
  if [ -e "$KRNL_CUTOVER_DIR/$later.done" ]; then
    echo "import --again left $later done" >&2
    exit 1
  fi
done
"$cut" verify
"$cut" rebind
echo 'ok       import --again set verify and rebind aside, and both ran anew'
if [ "${KRNL_BLOB_BACKEND:-}" = s3 ]; then
  "$cut" backup
else
  echo 'SKIPPED  backup: no object store is set (KRNL_BLOB_BACKEND=s3 and KRNL_S3_*). The restore drill covers it.'
fi

step '3. the core, as production serves it'
core="$out/core"
rm -rf "$core" && mkdir -p -m 0700 "$core"
cp "$KRNL_CUTOVER_DIR/krnl.db" "$core/krnl.db"
# The kit signed as the image signs it (krnl/Dockerfile.serve), with a key made for this run and pinned in a
# copy of the UI as the real key is in the real one.
cp -R "$ui" "$core/ui"
node --input-type=module - "$core" <<'JS'
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
const dir = process.argv[2];
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const kit = `${dir}/ui/agent/atlas-kit.mjs`;
const pinned = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const text = fs.readFileSync(kit, 'utf8').replace(/KIT_PUBLIC_KEY = '[^']*'/, `KIT_PUBLIC_KEY = '${pinned}'`);
fs.writeFileSync(kit, text);
fs.writeFileSync(`${dir}/kit-key`, privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), { mode: 0o600 });
JS
(cd "$root/hub" && node scripts/kit-sign.mjs --dir "$core/ui/agent" --key-file "$core/kit-key")
owner_token=$(random_hex 24)
admin_token=$(random_hex 24)
printf '%s' "$owner_token" > "$core/owner-token" && chmod 600 "$core/owner-token"
# Starts the core on the copy and waits for its line; $1 is its public origin, $2 its allowed host, $3 its address.
start_core() {
  local log=$1
  shift
  env -u KRNL_BLOB_BACKEND -u KRNL_BACKUP_INTERVAL_SECS -u ATLAS_PUBLIC_URL \
    KRNL_DB="$core/krnl.db" KRNL_AUTH_MODE=token KRNL_UI_DIR="$core/ui" \
    KRNL_AUTH_TOKENS="[{\"token\":\"$owner_token\",\"id\":\"owner\",\"name\":\"Verify Owner\",\"admin\":true}]" \
    KRNL_ADMIN_TOKEN="$admin_token" \
    KRNL_PUBLIC_ORIGIN="$1" KRNL_ALLOWED_HOSTS="$2" KRNL_LISTEN="$3" \
    "$KRNL_BIN/krnl-serve" serve > "$core/$log.json" 2> "$core/$log.log" &
  server=$!
  servers+=("$server")
  while [ ! -s "$core/$log.json" ]; do
    kill -0 $server 2> /dev/null || { cat "$core/$log.log" >&2; exit 1; }
    sleep 0.2
  done
}
stop_core() { kill -TERM "$server" && wait "$server" || true; }

start_core smoke https://os.example.test os.example.test 127.0.0.1:0
KRNL_CUTOVER_SMOKE_URL="http://$(json "$core/smoke.json" listen)" KRNL_CUTOVER_KIT_SCRIPT="$core/ui/agent/atlas-kit.mjs" \
  KRNL_CUTOVER_SMOKE_BLOBS=sqlite "$cut" smoke https://os.example.test
stop_core

port=$(node -e 'const s = require("net").createServer().listen(0, "127.0.0.1", () => { process.stdout.write(String(s.address().port)); s.close(); })')
start_core browser "http://127.0.0.1:$port" 127.0.0.1 "127.0.0.1:$port"
node "$here/rehearse-core.mjs" --url "http://127.0.0.1:$port" --token-file "$core/owner-token" \
  --export "$KRNL_CUTOVER_DIR/workspace.jsonl.gz" --out "$evidence" --fixture "$fixture/keys"

step '4. the rollback'
curl -fsS -X POST -H "Authorization: Bearer $admin_token" -H 'content-type: application/json' \
  -d '{"readOnly":true}' "http://127.0.0.1:$port/api/admin/fence" > "$core/fence.json"
write=$(curl -sS -X POST -H "Authorization: Bearer $owner_token" -H 'content-type: application/json' \
  -d '{"calls":[{"kind":"mutation","path":"workspaces:create","args":{"name":"After the fence"}}]}' \
  -w '\nHTTP %{http_code}' "http://127.0.0.1:$port/api/rpc")
printf '%s\n' "$write" > "$core/fenced-write.txt"
if printf '%s' "$write" | grep -q '"status":"success"'; then
  echo 'the fenced core still took a write' >&2
  exit 1
fi
echo "ok       the fenced core refuses a write ($(tail -n 1 "$core/fenced-write.txt"))"
# An address that reaches the core by mistake never passes for the unfrozen legacy app.
if "$cut" unfrozen "http://127.0.0.1:$port" > "$out/unfrozen-core.txt" 2>&1; then
  echo 'cutover.sh unfrozen passed against the core' >&2
  exit 1
fi
echo 'ok       cutover.sh unfrozen fails against the core'
stop_core
node "$here/rehearse-legacy.mjs" unfreeze
"$cut" unfrozen "$legacy"
node "$verify" rpc mutation workspaces:create '{"name":"After the rollback"}' > "$out/after-rollback.json"
echo 'ok       the legacy app takes writes again'

step 'rehearsed: every step passed'
echo "evidence in $evidence, the steps' own output in $KRNL_CUTOVER_DIR"
