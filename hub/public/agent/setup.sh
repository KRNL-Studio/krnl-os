#!/bin/sh
# Connect this machine to KRNL OS. Agents in KRNL OS then run here through Claude
# Code and Codex, signed in with your own subscriptions.
#
#   curl -fsSL <site>/agent/setup.sh | sh -s -- <site> <code>
#
# Agents → Connect a device in KRNL OS shows the command with both filled in. A site whose API is
# served from another address (a local build) takes that address between the two:
# setup.sh <site> <api url> <code>.
set -eu

case $# in
  2) WEB=$1; SITE=$1; CODE=$2 ;;
  3) WEB=$1; SITE=$2; CODE=$3 ;;
  *) WEB=; SITE=; CODE= ;;
esac
[ -n "$WEB" ] && [ -n "$SITE" ] && [ -n "$CODE" ] || { echo "usage: setup.sh <site url> <code>" >&2; exit 1; }
DIR="$HOME/.atlas"

command -v node >/dev/null 2>&1 || { echo "KRNL OS needs Node 18+. Install it from https://nodejs.org and run this again." >&2; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] || { echo "Node $(node -v) is too old; KRNL OS needs 18+." >&2; exit 1; }

mkdir -p "$DIR" && chmod 700 "$DIR"
# Verify the pinned signature and bootstrap modules before executing downloaded code.
# atlas-tools.mjs and atlas-knowledge.mjs come from the verified signed manifest.
node --input-type=module - "$WEB" "$DIR" <<'ATLAS_BOOTSTRAP'
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const PINNED_KEY = 'MCowBQYDK2VwAyEAhgBx5x5sTa+HPYtEc4OwZ+antMMIZt2CVfShOqCRQY8=';
const [web, dir] = process.argv.slice(2);
const base = String(web).replace(/\/+$/, '');
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-verified-kit-'));
async function download(name) {
  const response = await fetch(base + '/agent/' + name, { redirect: 'error', signal: AbortSignal.timeout(60000), headers: { 'cache-control': 'no-cache' } });
  if (!response.ok) throw new Error(name + ': HTTP ' + response.status);
  if (Number(response.headers.get('content-length')) > 2097152) throw new Error(name + ' exceeds 2 MiB');
  const reader = response.body?.getReader(), chunks = []; let size = 0;
  if (!reader) throw new Error(name + ' has no body');
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    size += value.length;
    if (size > 2097152) { await reader.cancel(); throw new Error(name + ' exceeds 2 MiB'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
try {
  const [bytes, signature] = await Promise.all([download('kit.json'), download('kit.sig')]);
  const key = createPublicKey({ key: Buffer.from(PINNED_KEY, 'base64'), format: 'der', type: 'spki' });
  if (!verify(null, bytes, key, Buffer.from(signature.toString().trim(), 'base64'))) throw new Error('kit.json is not signed by KRNL OS; nothing installed');
  const manifest = JSON.parse(bytes.toString());
  for (const name of ['atlas-kit-recover.mjs', 'atlas-kit.mjs']) {
    const expected = manifest.files?.[name];
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) throw new Error('Signed kit is missing ' + name);
    const body = await download(name);
    if (createHash('sha256').update(body).digest('hex') !== expected) throw new Error(name + ' does not match the signed kit; nothing installed');
    fs.writeFileSync(path.join(stage, name), body, { mode: 0o600, flag: 'wx' });
  }
  // A stdin bootstrap has no executable file. Older signed kit modules test
  // argv[1] with realpathSync, so suppress their standalone CLI entry point.
  const entry = process.argv[1]; process.argv[1] = undefined;
  let kit;
  try { kit = await import(pathToFileURL(path.join(stage, 'atlas-kit.mjs')).href); }
  finally { process.argv[1] = entry; }
  const checked = await kit.checkForUpdate({ url: base }, { dir, publicKey: PINNED_KEY });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const applied = await kit.applyUpdate({ url: base }, checked.manifest, { dir });
  console.log('✓ verified kit ' + applied.version);
} finally { fs.rmSync(stage, { recursive: true, force: true }); }
ATLAS_BOOTSTRAP

# Live updates need nothing installed: atlas-live.mjs speaks Realtime over Node's own WebSocket.
# An older kit installed the Convex client here; it is no longer used.
rm -rf "$DIR/node_modules" "$DIR/package-lock.json"

node "$DIR/atlas-runner.mjs" --pair "$SITE" "$CODE"

# The folder edit runs work in (KOB-11), asked for with no default: without one, every run works in an empty folder of
# its own. The answer comes from the terminal, since this script arrives on stdin; with no terminal it is left for later.
CURRENT=$(node "$DIR/atlas-runner.mjs" --projects || true)
if ( : </dev/tty ) 2>/dev/null; then
  echo
  echo "Which folder are your projects in? Runs that you, or people you let edit, start can change files there."
  if [ -n "$CURRENT" ]; then echo "Leave it empty to keep $CURRENT."; else echo "Leave it empty for none: every run then works in an empty folder of its own."; fi
  TRIES=0
  while [ "$TRIES" -lt 3 ]; do
    printf 'Projects folder: '
    read -r PROJECTS </dev/tty || PROJECTS=
    [ -z "$PROJECTS" ] && break
    node "$DIR/atlas-runner.mjs" --projects "$PROJECTS" && break
    TRIES=$((TRIES + 1))
  done
fi

# The KRNL OS tools in your own Claude Code and Codex sessions too, not only in runs. They are added as
# "krnl-os"; the "atlas" entry an older setup made is swapped for it, but only when it is ours. Anything
# else called "atlas" or "krnl-os" is left alone. This never fails the setup.
node "$DIR/atlas-mcp-register.mjs" || true

# Hooks that tell KRNL OS which Claude Code or Codex session is calling, so two sessions on this device keep apart
# inboxes and claims, and Codex hears what waits for it at each turn. They send no prompt text. Codex runs them once
# you trust them with /hooks. This never fails the setup.
node "$DIR/atlas-hook.mjs" install || true

sh "$DIR/install.sh"
echo
echo "Done. Mention an agent in KRNL OS and it starts here."
PROJECTS=$(node "$DIR/atlas-runner.mjs" --projects || true)
if [ -n "$PROJECTS" ]; then
  echo "Edit runs work in $PROJECTS. Chat-only runs, and runs about nothing there, work in an empty folder of their own."
else
  echo "No projects folder: every run works in an empty folder of its own. To choose one: node \"$DIR/atlas-runner.mjs\" --projects <folder>"
fi
