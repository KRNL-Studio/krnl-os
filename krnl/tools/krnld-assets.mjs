/* krnld's release files, laid out to upload (KOB-190), and krnld.json, the manifest krnld's
 * self-update reads (krnld/src/update.rs, MANIFEST_URL).
 *
 *   node krnl/tools/krnld-assets.mjs --version 0.1.1 --base URL --out DIR [--pubkey FILE] ARCHIVES_DIR...
 *
 * It finds one archive for each platform krnld is released for in the ARCHIVES_DIRs, each named as
 * the release job makes it, krnld-<version>-<target>.tar.gz, with its signature beside it (.sig, from
 * `tauri signer sign --app-version`). Before writing anything it checks each one as krnld's update
 * will take it: a gzipped tar holding `krnld` and nothing else, signed by the key the desktop app
 * pins (tauri.conf.json, which krnld's PUBLIC_KEY equals), over this very archive, for this version
 * (release-signature.mjs). Then it copies them into DIR and writes DIR/krnld.json naming each by
 * krnld's platform keys, `<os>-<arch>` as Tauri names them. URL is where the assets will be downloaded
 * from: a release's download address, ending in its tag. --pubkey FILE checks against another key
 * instead (a .pub file as `tauri signer generate` writes it), for release-files-test.sh.
 */
import { copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { idOf, keyFrom, signatureOf } from './release-signature.mjs';

// Each refusal is one line naming the file and what is wrong with it.
process.on('uncaughtException', (e) => {
  console.error(`krnld-assets: ${e.message}`);
  process.exit(1);
});

/** Each Rust target krnld is built for, and its key in krnld.json. */
const TARGETS = {
  'x86_64-unknown-linux-gnu': 'linux-x86_64',
  'aarch64-unknown-linux-gnu': 'linux-aarch64',
  'aarch64-apple-darwin': 'darwin-aarch64',
  'x86_64-apple-darwin': 'darwin-x86_64',
};

const argv = process.argv.slice(2);
const usage = (why) => {
  console.error(`${why}\nusage: krnld-assets.mjs --version X.Y.Z --base URL --out DIR [--pubkey FILE] ARCHIVES_DIR...`);
  process.exit(2);
};
const flags = {};
const dirs = [];
for (let i = 0; i < argv.length; i++) {
  if (['--version', '--base', '--out', '--pubkey'].includes(argv[i])) {
    if (argv[i + 1] === undefined) usage(`${argv[i]} needs a value`);
    flags[argv[i]] = argv[++i];
  } else if (argv[i].startsWith('--')) usage(`unknown option ${argv[i]}`);
  else dirs.push(argv[i]);
}
const version = flags['--version'];
const base = flags['--base']?.replace(/\/+$/, '');
const out = flags['--out'];
if (!version || !base || !out || !dirs.length) usage('--version, --base, --out and an archives folder are needed');
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) usage(`${version} is not a version`);

const files = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
const found = dirs.flatMap(files).filter((f) => f.endsWith('.tar.gz'));
const stray = found.filter((f) => !Object.keys(TARGETS).some((t) => basename(f) === `krnld-${version}-${t}.tar.gz`));
if (stray.length) throw new Error(`not a krnld ${version} archive: ${stray.join(', ')}`);

/**
 * That a gzipped tar holds one regular file, `krnld`, as krnld's update reads it (`unpack`): pax
 * headers are passed over, and anything else, a second file, a folder, a link or another name, is
 * refused there, so it is refused here first.
 */
function checkHoldsKrnld(file) {
  const name = basename(file);
  let tar;
  try {
    tar = gunzipSync(readFileSync(file));
  } catch {
    throw new Error(`${name} is not gzipped`);
  }
  const text = (from, to) => tar.subarray(from, to).toString('latin1').replace(/\0.*$/s, '');
  let at = 0;
  let size = null;
  while (at + 512 <= tar.length) {
    if (tar.subarray(at, at + 512).every((b) => b === 0)) break;
    const header = text(at + 257, at + 263);
    if (header !== 'ustar' && header !== 'ustar ') throw new Error(`${name} is not a tar archive`);
    // A POSIX header may split a long name, its start in the prefix field; GNU's keeps times there.
    const prefix = header === 'ustar' ? text(at + 345, at + 500) : '';
    const path = prefix ? `${prefix}/${text(at, at + 100)}` : text(at, at + 100);
    const length = parseInt(text(at + 124, at + 136).trim() || '0', 8);
    const kind = String.fromCharCode(tar[at + 156]);
    if (!Number.isFinite(length)) throw new Error(`${name} is not a tar archive`);
    if (kind !== 'x' && kind !== 'g') {
      if (!['krnld', './krnld'].includes(path) || !['0', '\0'].includes(kind) || size !== null) throw new Error(`${name} holds ${path}: krnld's update takes an archive holding krnld alone`);
      size = length;
    }
    at += 512 + Math.ceil(length / 512) * 512;
  }
  if (size === null) throw new Error(`${name} has no krnld in it`);
  if (size === 0) throw new Error(`${name}'s krnld is empty`);
  return size;
}

const pinned = keyFrom(flags['--pubkey']);
const archives = Object.entries(TARGETS).map(([target, platform]) => {
  const named = `krnld-${version}-${target}.tar.gz`;
  const matches = found.filter((f) => basename(f) === named);
  if (matches.length !== 1) throw new Error(`expected one ${named}, found ${matches.length}: ${matches.join(', ') || 'none'}`);
  const from = matches[0];
  const size = checkHoldsKrnld(from);
  return { from, to: named, platform, size, signature: signatureOf(from, version, pinned) };
});

mkdirSync(out, { recursive: true });
const platforms = {};
for (const a of archives) {
  copyFileSync(a.from, join(out, a.to));
  writeFileSync(join(out, `${a.to}.sig`), a.signature);
  platforms[a.platform] = { url: `${base}/${a.to}`, signature: a.signature };
}
const manifest = { version, notes: `krnld ${version}`, pub_date: new Date().toISOString(), platforms };
writeFileSync(join(out, 'krnld.json'), `${JSON.stringify(manifest, null, 2)}\n`);
for (const a of archives) console.log(`${a.to}  (${a.platform}, krnld ${a.size} bytes)  from ${a.from}`);
console.log(`krnld.json: version ${version}, ${Object.keys(platforms).length} platform keys, each signed by the pinned key ${idOf(pinned.id)}`);
