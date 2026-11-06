/* A desktop release's files, laid out to upload (KOB-190), and app.json, the manifest the app's updater
 * reads (krnl-desktop/src/update.rs).
 *
 *   node krnl/tools/release-assets.mjs --version 0.1.1 --base URL --out DIR PACKAGES_DIR...
 *
 * It finds the packages in the PACKAGES_DIRs by kind: the .deb and the AppImage (Linux, x86-64), and
 * the .app.tar.gz and the .dmg (one universal Mac build). It copies them into DIR under names with no
 * spaces (GitHub turns a space in an asset's name into a dot, which would break app.json's links),
 * with the three update packages' signatures beside them, and writes DIR/app.json naming each update
 * package by the updater's platform keys. URL is where the assets will be downloaded from: a release's
 * download address, ending in its tag.
 *
 * Before writing anything it checks each signature as the app will: made by the key pinned in
 * tauri.conf.json, over this very file, for this version (`requireSignedVersion`). So a release whose
 * packages the installed apps would refuse is never published.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

// Each refusal is one line naming the file and what is wrong with it.
process.on('uncaughtException', (e) => {
  console.error(`release-assets: ${e.message}`);
  process.exit(1);
});

const argv = process.argv.slice(2);
const usage = (why) => {
  console.error(`${why}\nusage: release-assets.mjs --version X.Y.Z --base URL --out DIR PACKAGES_DIR...`);
  process.exit(2);
};
const flags = {};
const dirs = [];
for (let i = 0; i < argv.length; i++) {
  if (['--version', '--base', '--out'].includes(argv[i])) {
    if (argv[i + 1] === undefined) usage(`${argv[i]} needs a value`);
    flags[argv[i]] = argv[++i];
  } else if (argv[i].startsWith('--')) usage(`unknown option ${argv[i]}`);
  else dirs.push(argv[i]);
}
const version = flags['--version'];
const base = flags['--base']?.replace(/\/+$/, '');
const out = flags['--out'];
if (!version || !base || !out || !dirs.length) usage('--version, --base, --out and a packages folder are needed');
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) usage(`${version} is not a version`);

const files = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
const found = dirs.flatMap(files);
const one = (what, test) => {
  const matches = found.filter((f) => test(basename(f)));
  if (matches.length !== 1) throw new Error(`expected one ${what}, found ${matches.length}: ${matches.join(', ') || 'none'}`);
  return matches[0];
};

// The key the app pins: minisign's public key file, base64 in tauri.conf.json.
const conf = JSON.parse(readFileSync(new URL('../crates/krnl-desktop/tauri.conf.json', import.meta.url), 'utf8'));
const pinned = Buffer.from(Buffer.from(conf.plugins.updater.pubkey, 'base64').toString('utf8').split('\n')[1], 'base64');
if (pinned.length !== 42 || pinned.subarray(0, 2).toString() !== 'Ed') throw new Error('the pinned key is not a minisign Ed25519 key');
const keyId = pinned.subarray(2, 10);
// minisign shows a key id as its 8 bytes in reverse, as `tauri signer generate` printed it.
const idOf = (bytes) => Buffer.from(bytes).reverse().toString('hex').toUpperCase();
const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pinned.subarray(10)]), format: 'der', type: 'spki' });

/** Base64 as the app reads it: padded, nothing else in it. Node's own decoder skips what it can't read. */
const strict = (b64, what) => {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || Buffer.from(b64, 'base64').toString('base64') !== b64) throw new Error(`${what} is not base64`);
  return Buffer.from(b64, 'base64');
};

/** The signature beside `file`, checked as the app's updater checks it. Returns its text (base64). */
function signatureOf(file) {
  const text = readFileSync(`${file}.sig`, 'utf8').trim();
  const lines = strict(text, `${basename(file)}.sig`).toString('utf8').split('\n');
  const name = basename(file);
  // The four lines minisign writes, each as the app's parser (minisign-verify) requires.
  const shaped =
    lines.length >= 4 &&
    lines[0].startsWith('untrusted comment: ') &&
    lines[2].startsWith('trusted comment: ') &&
    lines.slice(4).every((l) => l === '');
  if (!shaped) throw new Error(`${name}.sig is not a minisign signature`);
  const sig = strict(lines[1], `${name}.sig's signature`);
  const comment = lines[2].slice('trusted comment: '.length);
  const global = strict(lines[3], `${name}.sig's global signature`);
  if (sig.length !== 74 || global.length !== 64) throw new Error(`${name}.sig is not a minisign signature`);
  if (!sig.subarray(2, 10).equals(keyId)) throw new Error(`${name} is signed by key ${idOf(sig.subarray(2, 10))}, not the pinned ${idOf(keyId)}`);
  const data = readFileSync(file);
  // 'ED' signs the file's BLAKE2b-512, the legacy 'Ed' the file itself.
  const signed = sig.subarray(0, 2).toString() === 'ED' ? createHash('blake2b512').update(data).digest() : data;
  if (!verify(null, signed, publicKey, sig.subarray(10))) throw new Error(`${name}'s signature does not match its bytes`);
  if (!verify(null, Buffer.concat([sig.subarray(10), Buffer.from(comment)]), publicKey, global)) throw new Error(`${name}'s signed comment was changed`);
  const fields = Object.fromEntries(comment.split('\t').map((f) => [f.slice(0, f.indexOf(':')), f.slice(f.indexOf(':') + 1)]));
  if (fields.file !== name) throw new Error(`${name}'s signature is for ${fields.file}`);
  if (fields.version !== version) throw new Error(`${name} is signed for version ${fields.version ?? 'none'}, not ${version}`);
  return text;
}

const packages = [
  { from: one('.deb', (n) => n.endsWith('.deb')), to: `krnl-os_${version}_amd64.deb`, keys: ['linux-x86_64-deb'] },
  { from: one('AppImage', (n) => n.endsWith('.AppImage')), to: `krnl-os_${version}_amd64.AppImage`, keys: ['linux-x86_64', 'linux-x86_64-appimage'] },
  {
    from: one('.app.tar.gz', (n) => n.endsWith('.app.tar.gz')),
    to: `krnl-os_${version}_universal.app.tar.gz`,
    keys: ['darwin-aarch64', 'darwin-x86_64', 'darwin-aarch64-app', 'darwin-x86_64-app'],
  },
  { from: one('.dmg', (n) => n.endsWith('.dmg')), to: `krnl-os_${version}_universal.dmg` },
];
for (const p of packages.filter((p) => p.keys)) {
  if (/_\d+\.\d+\.\d+/.test(basename(p.from)) && !basename(p.from).includes(`_${version}_`)) throw new Error(`${basename(p.from)} is not version ${version}`);
  p.signature = signatureOf(p.from);
}

mkdirSync(out, { recursive: true });
const platforms = {};
for (const p of packages) {
  copyFileSync(p.from, join(out, p.to));
  if (!p.keys) continue;
  writeFileSync(join(out, `${p.to}.sig`), p.signature);
  for (const key of p.keys) platforms[key] = { url: `${base}/${p.to}`, signature: p.signature };
}
const manifest = { version, notes: `KRNL OS ${version}`, pub_date: new Date().toISOString(), platforms };
writeFileSync(join(out, 'app.json'), `${JSON.stringify(manifest, null, 2)}\n`);
for (const p of packages) console.log(`${p.to}${p.keys ? `  (${p.keys.join(', ')})` : ''}  from ${p.from}`);
console.log(`app.json: version ${version}, ${Object.keys(platforms).length} platform keys, each signed by the pinned key ${idOf(keyId)}`);
