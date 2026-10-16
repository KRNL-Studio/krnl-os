#!/bin/sh
# Connect this machine to Atlas. Agents in Atlas then run here through Claude
# Code and Codex, signed in with your own subscriptions.
#
#   curl -fsSL <atlas>/agent/setup.sh | sh -s -- <atlas> <atlas api> <code>
#
# Agents → Connect a device in Atlas shows the command with all three filled in.
set -eu

WEB=${1:-}; SITE=${2:-}; CODE=${3:-}
[ -n "$WEB" ] && [ -n "$SITE" ] && [ -n "$CODE" ] || { echo "usage: setup.sh <atlas url> <atlas api url> <code>" >&2; exit 1; }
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

# The Atlas tools in your own Claude Code and Codex sessions too, not only in runs.
if command -v claude >/dev/null 2>&1; then
  claude mcp remove --scope user atlas >/dev/null 2>&1 || true
  claude mcp add --scope user atlas -- node "$DIR/atlas-mcp.mjs" >/dev/null && echo "✓ KRNL OS tools added to Claude Code"
fi
if command -v codex >/dev/null 2>&1; then
  codex mcp remove atlas >/dev/null 2>&1 || true
  codex mcp add atlas -- node "$DIR/atlas-mcp.mjs" >/dev/null && echo "✓ KRNL OS tools added to Codex"
fi

sh "$DIR/install.sh"
echo
echo "Done. Mention an agent in KRNL OS and it starts here."
echo "Agents may work anywhere in your home folder; narrow \"dirs\" in $DIR/agent.json if you like."
