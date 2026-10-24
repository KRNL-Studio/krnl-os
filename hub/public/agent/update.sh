#!/bin/sh
# Bring this machine's KRNL OS kit up to date, and move it to KRNL OS's current address,
# without connecting the device again:
#
#   curl -fsSL https://os.krnl.studio/agent/update.sh | sh
#
# It downloads the current scripts, records the kit's version when they match the signed
# kit.json (after that the runner keeps the kit up to date itself; see atlas-kit.mjs), points
# agent.json at KRNL OS if it still names the old Convex address, and restarts the runner and
# history watcher if they are installed.
set -eu

WEB=${1:-https://os.krnl.studio}
DIR="$HOME/.atlas"
CONFIG="$DIR/agent.json"
[ -f "$CONFIG" ] || { echo "No $CONFIG here. Connect this device from KRNL OS → Agents → Connect a device." >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "KRNL OS needs Node 18+." >&2; exit 1; }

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

node -e '
const fs = require("fs");
const [file, web] = process.argv.slice(1);
const c = JSON.parse(fs.readFileSync(file, "utf8"));
if (/\.convex\.(site|cloud)/.test(String(c.url))) {
  c.url = web;
  delete c.cloud;
  fs.writeFileSync(file, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  console.log("✓ agent.json now points at " + web);
} else console.log("✓ agent.json already points at " + c.url);
' "$CONFIG" "$WEB"

# The Convex client an older kit installed is no longer used.
rm -rf "$DIR/node_modules" "$DIR/package-lock.json"

case "$(uname -s)" in
  Darwin)
    for label in dev.atlas.runner dev.atlas.history; do
      launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1 && launchctl kickstart -k "gui/$(id -u)/$label" && echo "✓ restarted $label"
    done ;;
  Linux)
    for unit in atlas-runner atlas-history-watch; do
      systemctl --user is-enabled "$unit" >/dev/null 2>&1 && systemctl --user restart "$unit" && echo "✓ restarted $unit"
    done ;;
esac
# Feeds started by atlas-watch restart themselves with the new scripts.
pkill -f "$DIR/atlas-feed.mjs" 2>/dev/null || true
echo "Done. Restart open Claude Code and Codex sessions to reload the KRNL OS tools."
