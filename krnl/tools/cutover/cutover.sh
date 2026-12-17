#!/usr/bin/env bash
# The move of os.krnl.studio from the legacy app to the Rust core, one checked step at a time.
# docs/cutover.md is the runbook: it says when to run each step, what to look at after it, and what to do
# when a check fails. This script does the data part on a trusted machine, never on a server.
#
#   krnl/tools/cutover/cutover.sh STEP [--again]
#
# Steps, in order:
#   preflight            everything this machine needs is here (names only: no value is printed)
#   frozen URL           URL/api/health says writes are frozen (the legacy app, after the freeze)
#   export               the workspace and its private inbox from the legacy database (read only)
#   import               both into a new database under the production key
#   verify               counts, then a copy served on 127.0.0.1 and read back against the export
#   rebind               the owner's rows to their hosted sign-in, and the sign-ins listed
#   backup               one encrypted backup of the database to the object store, and the list of backups
#   smoke ORIGIN [IP]    the core at ORIGIN (at IP before DNS moves): health, remote MCP, the signed kit
#   unfrozen URL         URL/api/health says writes are no longer frozen (the rollback)
#
# Each step that makes something keeps it, its log and a `.done` mark in $KRNL_CUTOVER_DIR, and refuses to
# run again over it: --again sets that result aside, with whatever later steps made from it, and runs anew.
#
# Settings come from the environment, so no secret is in the process list or the shell history:
#   KRNL_CUTOVER_DIR            the work folder (made 0700); keep it on an encrypted disk, delete it after
#   KRNL_CUTOVER_WORKSPACE      the legacy workspace id
#   KRNL_CUTOVER_OWNER_EMAIL    the email of the person the moved workspace belongs to
#   KRNL_CUTOVER_OWNER_SIGN_IN  their hosted sign-in: workos|<WorkOS user id> (or token|<id> for a rehearsal)
#   KRNL_EXPORT_DATABASE_URL    the legacy Postgres, read only (secret)
#   KRNL_CUTOVER_REMOTE=1       the legacy Postgres is not on this machine (production): export.mts --remote
#   KRNL_CUTOVER_SCHEMA         the legacy schema, atlas unless a rehearsal says otherwise
#   KRNL_DB_KEY_HEX             the production database key, 64 hex digits (secret)
#   KRNL_BIN                    the folder with krnl-import and krnl-serve built from this commit
#   R2_*                        only if the legacy app keeps files in R2 (export.mts reads them)
#   KRNL_BLOB_BACKEND=s3, KRNL_S3_*  for `backup`: the production bucket and prefix (secrets)
# Only a rehearsal (rehearse.sh) sets these:
#   KRNL_CUTOVER_KIT_SCRIPT     the atlas-kit.mjs whose pinned key the kit must verify against (else this
#                               repository's, the key every device holds)
#   KRNL_CUTOVER_SMOKE_URL      where smoke sends its requests, with ORIGIN's host as the Host header
#   KRNL_CUTOVER_SMOKE_BLOBS    the file store smoke expects the core to name (s3 unless set)
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
step=${1:-}
shift || true
again=0
args=()
for a in "$@"; do
  if [ "$a" = --again ]; then again=1; else args+=("$a"); fi
done
dir=${KRNL_CUTOVER_DIR:-}

say() { printf '%s\n' "$*"; }
fail() {
  printf 'FAILED  %s\n' "$*" >&2
  printf 'See docs/cutover.md, step "%s", for what to do now.\n' "$step" >&2
  exit 1
}
need_env() {
  local missing=()
  for name in "$@"; do
    [ -n "${!name:-}" ] || missing+=("$name")
  done
  [ ${#missing[@]} -eq 0 ] || fail "set ${missing[*]} first"
}
workdir() {
  need_env KRNL_CUTOVER_DIR
  mkdir -p -m 0700 "$dir"
  chmod 0700 "$dir"
}
# What each step that makes something leaves in the work folder, in the order the steps run.
STEPS="export import verify rebind backup"
outputs() {
  case $1 in
    export) echo workspace.jsonl.gz workspace.jsonl.gz.partial inbox.jsonl.gz inbox.jsonl.gz.partial export.log footer.txt ;;
    import) echo krnl.db krnl.db-wal krnl.db-shm krnl.db.krnl-lock import.txt inbox-import.json ;;
    verify) echo counts.txt spot.txt verify-serve.log ;;
    rebind) echo rebind.json sign-ins.txt ;;
    backup) echo backup-serve.log backups.txt ;;
  esac
}
# A step already done is not done again over its result. --again sets aside, in one folder named with the
# time, what this step left (done or not) and everything every later step made from it, so each later
# step runs anew. Nothing is deleted.
begin() {
  local name=$1 later=0 left=() f s
  for s in $STEPS; do
    if [ "$s" = "$name" ]; then later=1; fi
    if [ $later -eq 1 ]; then
      for f in "$s.done" $(outputs "$s"); do
        if [ -e "$dir/$f" ]; then left+=("$f"); fi
      done
    fi
  done
  if [ $again -eq 0 ]; then
    if [ -e "$dir/$name.done" ]; then
      say "$name was done already ($(cat "$dir/$name.done")). Its result is kept; run with --again to set it aside and do it anew."
      exit 0
    fi
    if [ ${#left[@]} -gt 0 ]; then
      fail "an earlier $name did not finish, or a later step ran without it: ${left[*]} are in $dir. Run $name --again to set them aside"
    fi
    return 0
  fi
  if [ ${#left[@]} -gt 0 ]; then
    local aside
    aside="$dir/aside-$(date -u +%Y%m%dT%H%M%SZ)-$name"
    mkdir -p "$aside"
    for f in "${left[@]}"; do mv "$dir/$f" "$aside/"; done
    say "set aside in $aside: ${left[*]}"
  fi
}
done_mark() { date -u +%Y-%m-%dT%H:%M:%SZ > "$dir/$1.done"; }
bin() {
  need_env KRNL_BIN
  [ -x "$KRNL_BIN/$1" ] || fail "$KRNL_BIN/$1 is not there: build it from this commit (cargo build --release --locked -p krnl-import -p krnl-api --bin krnl-import --bin krnl-serve)"
  printf '%s' "$KRNL_BIN/$1"
}
check() { node "$here/check.mjs" "$@"; }
# The legacy app's health, saved, then checked frozen or not.
health() {
  local url=${args[0]:-}
  [ -n "$url" ] || fail "give the legacy app's address, such as https://os.krnl.studio"
  workdir
  local out="$dir/health-$step.json"
  curl -fsS --max-time 20 "${url%/}/api/health" > "$out" || fail "${url%/}/api/health did not answer"
  check health --file "$out" "$1" || fail "the legacy app is not in the state this step needs"
}

case "$step" in
  preflight)
    workdir
    problems=0
    for name in KRNL_CUTOVER_WORKSPACE KRNL_CUTOVER_OWNER_EMAIL KRNL_CUTOVER_OWNER_SIGN_IN KRNL_EXPORT_DATABASE_URL KRNL_DB_KEY_HEX KRNL_BIN; do
      if [ -n "${!name:-}" ]; then say "ok       $name is set"; else say "MISSING  $name"; problems=1; fi
    done
    if [[ ! "${KRNL_DB_KEY_HEX:-}" =~ ^[0-9a-fA-F]{64}$ ]]; then say 'MISSING  KRNL_DB_KEY_HEX is not 64 hex digits'; problems=1; fi
    if [[ ! "${KRNL_CUTOVER_OWNER_SIGN_IN:-}" =~ ^(workos|token)\|.+ ]]; then say 'MISSING  KRNL_CUTOVER_OWNER_SIGN_IN is not workos|<id> or token|<id>'; problems=1; fi
    for b in krnl-import krnl-serve; do
      if [ -x "${KRNL_BIN:-/nonexistent}/$b" ]; then say "ok       $b"; else say "MISSING  \$KRNL_BIN/$b"; problems=1; fi
    done
    for tool in node curl; do
      if command -v "$tool" > /dev/null; then say "ok       $tool"; else say "MISSING  $tool"; problems=1; fi
    done
    if [ -d "$root/hub/node_modules/postgres" ]; then say 'ok       hub/node_modules (npm ci in hub/)'; else say 'MISSING  hub/node_modules: run npm ci in hub/'; problems=1; fi
    if [ "${KRNL_BLOB_BACKEND:-}" = s3 ]; then
      for name in KRNL_S3_ENDPOINT KRNL_S3_BUCKET KRNL_S3_PREFIX KRNL_S3_ACCESS_KEY_ID KRNL_S3_SECRET_ACCESS_KEY; do
        if [ -n "${!name:-}" ]; then say "ok       $name is set"; else say "MISSING  $name (backup needs it)"; problems=1; fi
      done
    else
      say 'note     KRNL_BLOB_BACKEND is not s3: the backup step will refuse until the object store is set'
    fi
    say "work folder $dir ($(stat -c %a "$dir" 2> /dev/null || stat -f %Lp "$dir"))"
    [ $problems -eq 0 ] || fail 'preflight found something missing'
    say 'preflight: everything is here.'
    ;;

  frozen) health --frozen ;;
  unfrozen) health --not-frozen ;;

  export)
    workdir
    need_env KRNL_CUTOVER_WORKSPACE KRNL_EXPORT_DATABASE_URL
    begin export
    remote=(--schema "${KRNL_CUTOVER_SCHEMA:-atlas}")
    if [ "${KRNL_CUTOVER_REMOTE:-}" = 1 ]; then remote+=(--remote); fi
    # Chained with &&: inside `if !` the shell does not stop at a failed command, so the inbox export must
    # not run, and pass, after a workspace export that failed.
    if ! (
      cd "$root/hub" \
        && node --import tsx ../krnl/tools/export/export.mts --workspace "$KRNL_CUTOVER_WORKSPACE" \
          --out "$dir/workspace.jsonl.gz" --hosted-move ${remote[@]+"${remote[@]}"} \
        && node --import tsx ../krnl/tools/export/export.mts --workspace "$KRNL_CUTOVER_WORKSPACE" \
          --out "$dir/inbox.jsonl.gz" --inbox ${remote[@]+"${remote[@]}"}
    ) 2>&1 | tee "$dir/export.log"; then
      fail 'the export failed (export.log)'
    fi
    check footer --export "$dir/workspace.jsonl.gz" | tee "$dir/footer.txt" || fail 'the export is not whole (footer.txt)'
    done_mark export
    say "export: done. The workspace is in $dir/workspace.jsonl.gz, its inbox in $dir/inbox.jsonl.gz."
    ;;

  import)
    workdir
    need_env KRNL_CUTOVER_OWNER_EMAIL KRNL_DB_KEY_HEX
    [ -e "$dir/export.done" ] || fail 'run export first'
    begin import
    importer=$(bin krnl-import)
    serve=$(bin krnl-serve)
    # The key is read from KRNL_DB_KEY_HEX, so it is not in the process list.
    "$importer" --hosted-move --db "$dir/krnl.db" --key-env KRNL_DB_KEY_HEX --as "$KRNL_CUTOVER_OWNER_EMAIL" \
      "$dir/workspace.jsonl.gz" | tee "$dir/import.txt" || fail 'krnl-import refused the export (import.txt)'
    # The key is read from KRNL_DB_KEY_HEX here.
    "$serve" inbox import --db "$dir/krnl.db" --in "$dir/inbox.jsonl.gz" | tee "$dir/inbox-import.json" \
      || fail 'the inbox import failed (inbox-import.json)'
    done_mark import
    say 'import: done.'
    ;;

  verify)
    workdir
    [ -e "$dir/import.done" ] || fail 'run import first'
    # Rebind changes the database in place, so verify cannot run again after it: import it anew instead.
    [ ! -e "$dir/rebind.done" ] || fail 'the owner is rebound already, and verify reads as the imported owner. To check again, run import --again (it sets aside verify and rebind too), then verify and rebind'
    begin verify
    check counts --hosted-move --export "$dir/workspace.jsonl.gz" --import "$dir/import.txt" \
      --inbox "$dir/inbox.jsonl.gz" --inbox-import "$dir/inbox-import.json" | tee "$dir/counts.txt" \
      || fail 'the counts do not match (counts.txt)'
    # Served from a copy, so nothing this core does (its scheduled jobs) touches the database that moves.
    copy=$(mktemp -d "$dir/verify-copy.XXXXXX")
    cp "$dir/krnl.db" "$copy/krnl.db"
    for f in krnl.db-wal; do if [ -e "$dir/$f" ]; then cp "$dir/$f" "$copy/$f"; fi; done
    serve=$(bin krnl-serve)
    env -u KRNL_AUTH_MODE -u KRNL_BLOB_BACKEND -u KRNL_BACKUP_INTERVAL_SECS \
      "$serve" serve --db "$copy/krnl.db" --listen 127.0.0.1:0 > "$copy/serve.json" 2> "$dir/verify-serve.log" &
    server=$!
    trap 'kill $server 2> /dev/null || true; wait $server 2> /dev/null || true; rm -rf "$copy"' EXIT
    # Wait for the line it prints once it listens, or for it to stop.
    while [ ! -s "$copy/serve.json" ]; do
      kill -0 $server 2> /dev/null || fail 'the copy did not start (verify-serve.log)'
      sleep 0.2
    done
    url=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).url)' "$copy/serve.json")
    node -e 'require("fs").writeFileSync(process.argv[2], JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).token, { mode: 0o600 })' \
      "$copy/serve.json" "$copy/token"
    check spot --export "$dir/workspace.jsonl.gz" --url "$url" --token-file "$copy/token" | tee "$dir/spot.txt" \
      || fail 'what the core serves does not match the export (spot.txt)'
    done_mark verify
    say 'verify: done. Counts match, and the copy served read back what the export holds.'
    ;;

  rebind)
    workdir
    need_env KRNL_CUTOVER_OWNER_SIGN_IN KRNL_DB_KEY_HEX
    [ -e "$dir/verify.done" ] || fail 'run verify first'
    begin rebind
    serve=$(bin krnl-serve)
    "$serve" auth rebind-owner --db "$dir/krnl.db" --from auto --to "$KRNL_CUTOVER_OWNER_SIGN_IN" | tee "$dir/rebind.json" \
      || fail 'rebind-owner refused (rebind.json)'
    "$serve" auth sign-ins --db "$dir/krnl.db" | tee "$dir/sign-ins.txt" || fail 'the sign-ins could not be listed'
    # The whole sign-in, not a part of another one.
    node -e 'process.exit(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).some((s) => s.tokenIdentifier === process.argv[2]) ? 0 : 1)' \
      "$dir/sign-ins.txt" "$KRNL_CUTOVER_OWNER_SIGN_IN" || fail 'the owner sign-in is not in the list of sign-ins'
    done_mark rebind
    say 'rebind: done.'
    ;;

  backup)
    workdir
    [ -e "$dir/rebind.done" ] || fail 'run rebind first'
    [ "${KRNL_BLOB_BACKEND:-}" = s3 ] || fail 'set KRNL_BLOB_BACKEND=s3 and the KRNL_S3_* settings of the production bucket and prefix'
    need_env KRNL_DB_KEY_HEX KRNL_S3_ENDPOINT KRNL_S3_BUCKET KRNL_S3_PREFIX KRNL_S3_ACCESS_KEY_ID KRNL_S3_SECRET_ACCESS_KEY
    begin backup
    serve=$(bin krnl-serve)
    # A hosted start (token sign-in, with a token made here and thrown away) so it backs up, on this
    # machine only. Its first backup comes on the first tick, a minute after it starts.
    token=$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')
    KRNL_AUTH_MODE=token KRNL_AUTH_TOKENS="[{\"token\":\"$token\",\"id\":\"cutover\",\"name\":\"Cutover\",\"admin\":true}]" \
      KRNL_BACKUP_INTERVAL_SECS=60 KRNL_BACKUP_RETAIN=24 KRNL_BLOB_DELETE_GRACE_SECS=604800 \
      "$serve" serve --db "$dir/krnl.db" --listen 127.0.0.1:0 > /dev/null 2> "$dir/backup-serve.log" &
    server=$!
    unset token
    trap 'kill $server 2> /dev/null || true; wait $server 2> /dev/null || true' EXIT
    # Wait for the backup's own line, or for the core to stop. A failed backup is tried again next tick.
    failures=0
    until grep -q 'BackupInfo' "$dir/backup-serve.log"; do
      kill -0 $server 2> /dev/null || fail 'the core stopped before it made a backup (backup-serve.log)'
      now=$(grep -c 'the backup failed' "$dir/backup-serve.log" || true)
      if [ "$now" -gt "$failures" ]; then
        say 'a backup failed and is tried again in a minute: see backup-serve.log. Ctrl-C to stop.'
        failures=$now
      fi
      sleep 5
    done
    kill -TERM $server
    wait $server || fail 'the core did not stop cleanly after the backup (backup-serve.log)'
    trap - EXIT
    "$serve" backup list | tee "$dir/backups.txt" || fail 'backup list failed'
    [ -s "$dir/backups.txt" ] || fail 'backup list shows no backup'
    done_mark backup
    say "backup: done. The newest key above is what the Fly machine restores (KRNL_RESTORE=1)."
    ;;

  smoke)
    origin=${args[0]:-}
    ip=${args[1]:-}
    [ -n "$origin" ] || fail 'give the core public origin, such as https://os.krnl.studio, and its IP before DNS moves'
    workdir
    host=$(node -e 'process.stdout.write(new URL(process.argv[1]).host)' "$origin")
    resolve=()
    if [ -n "$ip" ]; then resolve=(--resolve "$host:443:$ip"); fi
    if [ -n "${KRNL_CUTOVER_SMOKE_URL:-}" ]; then
      get() { curl -fsS --max-time 20 -H "Host: $host" "${KRNL_CUTOVER_SMOKE_URL%/}$1"; }
    else
      get() { curl -fsS --max-time 20 ${resolve[@]+"${resolve[@]}"} "${origin%/}$1"; }
    fi
    out="$dir/smoke"
    mkdir -p "$out"
    get /healthz > "$out/healthz.json" || fail '/healthz did not answer'
    grep -q '"ready":true' "$out/healthz.json" || fail "/healthz is not ready: $(cat "$out/healthz.json")"
    say "ok       /healthz is ready"
    get /.well-known/oauth-protected-resource/api/mcp > "$out/mcp.json" || fail 'remote MCP is not served (503 means ATLAS_PUBLIC_URL)'
    grep -qF "\"${origin%/}/api/mcp\"" "$out/mcp.json" || fail "remote MCP names another address: $(cat "$out/mcp.json")"
    say "ok       remote MCP is served at ${origin%/}/api/mcp"
    get /agent/kit.json > "$out/kit.json" || fail '/agent/kit.json is not served: the image was built without KRNL_SIGN_KIT=1'
    get /agent/kit.sig > "$out/kit.sig" || fail '/agent/kit.sig is not served'
    # Every file the manifest names, as served, against the key this repository pins (the one devices hold).
    rm -rf "$out/kit" && mkdir -p "$out/kit"
    for f in $(node -e 'process.stdout.write(Object.keys(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).files ?? {}).join("\n"))' "$out/kit.json"); do
      [[ "$f" =~ ^[A-Za-z0-9._-]+$ ]] || fail "kit.json names an odd file: $f"
      get "/agent/$f" > "$out/kit/$f" || fail "/agent/$f is not served"
    done
    check kit --json "$out/kit.json" --sig "$out/kit.sig" --kit-script "${KRNL_CUTOVER_KIT_SCRIPT:-$root/hub/public/agent/atlas-kit.mjs}" --files "$out/kit" \
      || fail 'the kit is not signed so devices accept it'
    get /api/health > "$out/health.json" || fail '/api/health did not answer'
    # Taking changes (not fenced read-only), and keeping files in the object store, not in the database.
    node -e 'const h = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(h.ok === true && h.readOnly === false && h.blobs === process.argv[2] ? 0 : 1)' \
      "$out/health.json" "${KRNL_CUTOVER_SMOKE_BLOBS:-s3}" || fail "the core is not ready to take changes (it must say ok, readOnly false, blobs s3): $(cat "$out/health.json")"
    say "ok       /api/health: taking changes, files in ${KRNL_CUTOVER_SMOKE_BLOBS:-s3}"
    say 'smoke: done.'
    ;;

  *)
    sed -n '2,38p' "$0" | sed 's/^# \{0,1\}//'
    [ -z "$step" ] || { printf '\nno step %s\n' "$step" >&2; exit 2; }
    exit 2
    ;;
esac
