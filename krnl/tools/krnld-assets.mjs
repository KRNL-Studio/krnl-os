/* krnld's release files, laid out to upload (KOB-190), and krnld.json, the manifest krnld's
 * self-update reads (krnld/src/update.rs, MANIFEST_URL).
 *
 *   node krnl/tools/krnld-assets.mjs --version 0.1.1 --base URL --out DIR [--pubkey FILE] ARCHIVES_DIR...
 *
 * It finds one archive for each platform krnld is released for in the ARCHIVES_DIRs, each named as
 * the release job makes it, krnld-<version>-<target>.tar.gz, with its signature beside it (.sig, from
 * `tauri signer sign --app-version`). Before writing anything it checks each one as krnld's update
 * will take it: a gzipped POSIX tar of one member holding `krnld` alone, read as krnld-archive.mjs
 * reads it, signed by the key the desktop app pins (tauri.conf.json, which krnld's PUBLIC_KEY equals),
 * over this very archive, for this version (release-signature.mjs). Then it copies them into DIR and
 * writes DIR/krnld.json naming each by
 * krnld's platform keys, `<os>-<arch>` as Tauri names them, and DIR/install.sh, krnld-install.sh with
 * this release's version, address, key and each archive's SHA-256 filled in. URL is where the assets will be downloaded
 * from: a release's download address, ending in its tag. --pubkey FILE checks against another key
 * instead (a .pub file as `tauri signer generate` writes it), for release-files-test.sh.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { krnldIn } from './krnld-archive.mjs';
import { idOf, keyFrom, signatureOf, strict } from './release-signature.mjs';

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

const pinned = keyFrom(flags['--pubkey']);
const archives = Object.entries(TARGETS).map(([target, platform]) => {
  const named = `krnld-${version}-${target}.tar.gz`;
  const matches = found.filter((f) => basename(f) === named);
  if (matches.length !== 1) throw new Error(`expected one ${named}, found ${matches.length}: ${matches.join(', ') || 'none'}`);
  const from = matches[0];
  const size = krnldIn(readFileSync(from), basename(from)).length;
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

// The install script names this release and pins each archive's SHA-256, and the key as minisign's -P
// takes it: the second line of the public key file that the .pub (or tauri.conf.json) holds in base64.
const pubkeyText = flags['--pubkey']
  ? readFileSync(flags['--pubkey'], 'utf8')
  : JSON.parse(readFileSync(new URL('../crates/krnl-desktop/tauri.conf.json', import.meta.url), 'utf8')).plugins.updater.pubkey;
const values = {
  VERSION: version,
  BASE: base,
  KEY_ID: idOf(pinned.id),
  PUBLIC_KEY: strict(pubkeyText.trim(), 'the public key').toString('utf8').split('\n')[1],
};
for (const a of archives) {
  values[`SHA256_${Object.keys(TARGETS).find((t) => TARGETS[t] === a.platform)}`] = createHash('sha256')
    .update(readFileSync(join(out, a.to)))
    .digest('hex');
}
const template = readFileSync(new URL('./krnld-install.sh', import.meta.url), 'utf8');
const script = template.replace(/@([A-Za-z0-9_-]+)@/g, (all, key) => {
  if (!(key in values)) throw new Error(`krnld-install.sh names @${key}@, which no release fills in`);
  if (!/^[A-Za-z0-9+/=:._-]+$/.test(values[key])) throw new Error(`${key} cannot go in the install script: ${values[key]}`);
  return values[key];
});
writeFileSync(join(out, 'install.sh'), script, { mode: 0o755 });
for (const a of archives) console.log(`${a.to}  (${a.platform}, krnld ${a.size} bytes)  from ${a.from}`);
console.log(`krnld.json: version ${version}, ${Object.keys(platforms).length} platform keys, each signed by the pinned key ${idOf(pinned.id)}`);
console.log(`install.sh: krnld ${version} from ${base}, each archive's SHA-256 pinned`);
