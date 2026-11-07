#!/usr/bin/env bash
# Moving in, end to end (KOB-190). Exports the verify workspace from the test Postgres (test.sh), imports
# the file into a new database with krnl-import, imports it again and checks that is refused (a workspace
# moves in once), then opens the database with krnl-serve and the desktop UI and checks it from outside
# (import-check.mjs): every issue, channel and message read back through the API, and the pages the core
# serves opened in a browser.
#
#   krnl/tools/export/import-test.sh OUT_DIR
#
# Uses krnl-import and krnl-serve from $KRNL_BIN when it is set, and builds them otherwise. Needs what
# test.sh needs. Builds hub's desktop UI into hub/dist-desktop unless $KRNL_UI names one already built.
# The database key is made here and thrown away with the database: nothing goes to a keychain.
set -euo pipefail

out=${1:?usage: import-test.sh OUT_DIR}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
mkdir -p "$out"
out=$(cd "$out" && pwd)
email=verify@atlas.test

if [ -z "${KRNL_BIN:-}" ]; then
  (cd "$root/krnl" && cargo build -p krnl-import -p krnl-api --bin krnl-import --bin krnl-serve --locked)
  KRNL_BIN=${CARGO_TARGET_DIR:-$root/krnl/target}/debug
fi
ui=${KRNL_UI:-}
if [ -z "$ui" ]; then
  (cd "$root/hub" && npm run build:desktop > "$out/ui-build.log" 2>&1)
  ui="$root/hub/dist-desktop"
fi

"$here/test.sh" "$out/export"
file="$out/export/verify.jsonl.gz"

db="$out/krnl.db"
rm -f "$db" "$db-wal" "$db-shm" "$db.krnl-lock"
key=$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')

"$KRNL_BIN/krnl-import" --db "$db" --key-hex "$key" --as "$email" "$file" | tee "$out/import-first.txt"
if "$KRNL_BIN/krnl-import" --db "$db" --key-hex "$key" --as "$email" "$file" > "$out/import-again.txt" 2>&1; then
  echo "importing the same workspace a second time was not refused" >&2
  exit 1
fi
if ! grep -q "a workspace moves in once" "$out/import-again.txt"; then
  cat "$out/import-again.txt" >&2
  exit 1
fi
echo "importing again was refused: $(grep -o 'has been in this database before: a workspace moves in once' "$out/import-again.txt")"

"$KRNL_BIN/krnl-serve" --db "$db" --key-hex "$key" --ui "$ui" --name "Verify Owner" --email "$email" \
  > "$out/serve.json" 2> "$out/serve.log" &
server=$!
trap 'kill $server 2>/dev/null || true' EXIT
for _ in $(seq 150); do
  [ -s "$out/serve.json" ] && break
  if ! kill -0 $server 2>/dev/null; then
    cat "$out/serve.log" >&2
    exit 1
  fi
  sleep 0.2
done
[ -s "$out/serve.json" ] || { echo "krnl-serve did not start" >&2; exit 1; }

node "$here/import-check.mjs" --serve "$out/serve.json" --file "$file" --out "$out"
