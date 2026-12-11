/* A desktop release's files, laid out to upload (KOB-190), and app.json, the manifest the app's updater
 * reads (krnl-desktop/src/update.rs).
 *
 *   node krnl/tools/release-assets.mjs --version 0.1.1 --base URL --out DIR [--pubkey FILE] PACKAGES_DIR...
 *
 * It finds the packages in the PACKAGES_DIRs by kind: the .deb and the AppImage (Linux, x86-64),
 * the .app.tar.gz and the .dmg (one universal Mac build), and, when the release has one, the Windows
 * installer (-setup.exe, x86-64), which is its own update package. It copies them into DIR under names
 * with no spaces (GitHub turns a space in an asset's name into a dot, which would break app.json's
 * links), with the update packages' signatures beside them, and writes DIR/app.json naming each update
 * package by the updater's platform keys. URL is where the assets will be downloaded from: a release's
 * download address, ending in its tag.
 *
 * Before writing anything it checks each signature as the app will: made by the key pinned in
 * tauri.conf.json, over this very file, for this version (`requireSignedVersion`, release-signature.mjs).
 * So a release whose packages the installed apps would refuse is never published. --pubkey FILE checks
 * against another key instead (a .pub file as `tauri signer generate` writes it), for
 * release-files-test.sh.
 */
import { copyFileSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { idOf, keyFrom, signatureOf } from './release-signature.mjs';

// Each refusal is one line naming the file and what is wrong with it.
process.on('uncaughtException', (e) => {
  console.error(`release-assets: ${e.message}`);
  process.exit(1);
});

const argv = process.argv.slice(2);
const usage = (why) => {
  console.error(`${why}\nusage: release-assets.mjs --version X.Y.Z --base URL --out DIR [--pubkey FILE] PACKAGES_DIR...`);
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

const pinned = keyFrom(flags['--pubkey']);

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
// Windows is in a release once its signing is set up (KRNL_WINDOWS_RELEASE, krnl-release.yml). The
// installer updates an installed app in place, so it is the update package too.
const isInstaller = (n) => n.endsWith('-setup.exe');
if (found.some((f) => isInstaller(basename(f)))) {
  packages.push({ from: one('Windows installer', isInstaller), to: `krnl-os_${version}_x64-setup.exe`, keys: ['windows-x86_64', 'windows-x86_64-nsis'] });
}
for (const p of packages.filter((p) => p.keys)) {
  if (/_\d+\.\d+\.\d+/.test(basename(p.from)) && !basename(p.from).includes(`_${version}_`)) throw new Error(`${basename(p.from)} is not version ${version}`);
  p.signature = signatureOf(p.from, version, pinned);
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
console.log(`app.json: version ${version}, ${Object.keys(platforms).length} platform keys, each signed by the pinned key ${idOf(pinned.id)}`);
