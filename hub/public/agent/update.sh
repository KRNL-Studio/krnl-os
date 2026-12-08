#!/bin/sh
# Bring this machine's KRNL OS kit up to date, and move it to KRNL OS's current address,
# without connecting the device again:
#
#   curl -fsSL <site>/agent/update.sh | sh -s -- <site>
#
# The device's card in Agents shows it with the site filled in.
# It downloads the current scripts, records the kit's version when they match the signed
# kit.json (after that the runner keeps the kit up to date itself; see atlas-kit.mjs), points
# agent.json at KRNL OS if it still names the old Convex address, and restarts the runner and
# history watcher if they are installed.
#
# With no address, it updates from the KRNL OS this device is paired with (os.krnl.studio for a
# device still on the old Convex address). A device paired with KRNL OS on this computer checks the
# kit against the key its setup command carried (kitKey in agent.json), for that address only.
set -eu

DIR="$HOME/.atlas"
CONFIG="$DIR/agent.json"
[ -f "$CONFIG" ] || { echo "No $CONFIG here. Connect this device from KRNL OS → Agents → Connect a device." >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "KRNL OS needs Node 18+." >&2; exit 1; }
PAIRED=$(node -e '
const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const url = String(c.url || "").replace(/\/+$/, "");
console.log(/^https?:\/\//.test(url) && !/\.convex\.(site|cloud)/.test(url) ? url : "https://os.krnl.studio");
' "$CONFIG")
WEB=$(printf '%s' "${1:-$PAIRED}" | sed 's|/*$||')
KIT_KEY=$(node -e '
const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (String(c.url || "").replace(/\/+$/, "") === process.argv[2] && typeof c.kitKey === "string") console.log(c.kitKey);
' "$CONFIG" "$WEB")

# Verify the pinned signature and bootstrap modules before executing downloaded code.
# atlas-tools.mjs and atlas-knowledge.mjs come from the verified signed manifest.
node --input-type=module - "$WEB" "$DIR" "$KIT_KEY" <<'ATLAS_BOOTSTRAP'
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { pathToFileURL } from 'node:url';
// A refusal is the message a person acts on: say it, without a stack trace around it.
process.on('uncaughtException', (e) => { console.error('Error: ' + (e?.message ?? e)); process.exit(1); });
const PINNED_KEY = 'MCowBQYDK2VwAyEAhgBx5x5sTa+HPYtEc4OwZ+antMMIZt2CVfShOqCRQY8=';
const [web, dir, localKey = ''] = process.argv.slice(2);
const base = String(web).replace(/\/+$/, '');
// A KRNL OS on this computer signs the kit it ships with a key of its own, whose public half its setup
// command carries (docs/agent-api.md). That key counts only for this computer's own address; a kit from
// anywhere else must carry KRNL OS's signature.
const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname.toLowerCase());
if (localKey && !loopback) throw new Error('a kit key is accepted only from KRNL OS on this computer (127.0.0.1); nothing installed');
const trust = localKey
  ? { key: localKey, json: 'kit-local.json', sig: 'kit-local.sig', who: 'the KRNL OS that showed you this command (is the port right?)' }
  : { key: PINNED_KEY, json: 'kit.json', sig: 'kit.sig', who: 'KRNL OS' };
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
  const [bytes, signature] = await Promise.all([download(trust.json), download(trust.sig)]);
  const key = createPublicKey({ key: Buffer.from(trust.key, 'base64'), format: 'der', type: 'spki' });
  if (!verify(null, bytes, key, Buffer.from(signature.toString().trim(), 'base64'))) throw new Error(trust.json + ' is not signed by ' + trust.who + '; nothing installed');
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
  const cfg = localKey ? { url: base, kitKey: localKey } : { url: base };
  const checked = await kit.checkForUpdate(cfg, { dir, publicKey: trust.key });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const applied = await kit.applyUpdate(cfg, checked.manifest, { dir });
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
