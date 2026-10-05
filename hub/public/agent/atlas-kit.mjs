/*
 * atlas-kit: keeps this device's Atlas kit (the scripts in ~/.atlas) up to date, safely.
 * Node 18+, no dependencies. The runner, the history watcher and the feed import it.
 *
 * Every deploy publishes two files next to the kit (hub/scripts/kit-sign.mjs):
 *   kit.json  { version, files: { "<name>": "<sha-256 hex>" }, signedAt }
 *   kit.sig   an ed25519 signature over kit.json's exact bytes
 * An update is applied only when the signature verifies against the public key pinned below
 * AND every downloaded file's sha-256 matches kit.json. Files are downloaded to "<name>.new",
 * all of them are checked, and only then are they renamed into place; any failure removes the
 * .new files and leaves the current kit untouched, to be tried again at the next check. A kit
 * signed earlier than the one installed is refused, so an old kit cannot be replayed.
 *
 * ~/.atlas/kit-version holds the installed version, written last. Long-running processes
 * (the runner, the history watcher, the feed) watch that file on local disk, which costs
 * nothing, and exit when it changes so their service manager restarts them on the new code.
 *
 * update.sh and the setup scripts download the kit by hand, then run
 *   node ~/.atlas/atlas-kit.mjs record <atlas url>
 * which writes kit-version only when the signed kit.json matches the files they downloaded, so
 * a manual update also leaves the device on a known version.
 *
 * Updates only ever touch an installed kit in ~/.atlas, never a checkout someone runs the
 * scripts from. Rotating the signing key means shipping a kit that pins the new public key,
 * signed by the old private key (docs/go-live.md).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { fileURLToPath } from 'node:url';

/** The public half of ATLAS_KIT_SIGNING_KEY (SPKI DER, base64). */
export const KIT_PUBLIC_KEY = 'MCowBQYDK2VwAyEAhgBx5x5sTa+HPYtEc4OwZ+antMMIZt2CVfShOqCRQY8=';
/** The folder this kit runs from (~/.atlas once installed). */
export const KIT_DIR = path.dirname(fileURLToPath(import.meta.url));
/** What a restart for new code exits with. systemd, launchd and setup.ps1's task all start it again. */
export const RESTART_CODE = 75;

// Kit files are plain names, never paths, and only scripts: an update cannot touch agent.json.
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:mjs|sh|ps1)$/;
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const dirOf = (opts) => opts?.dir ?? KIT_DIR;

/** The installed kit's version, or null when this kit predates versions. */
export function localKitVersion(dir = KIT_DIR) {
  try {
    return fs.readFileSync(path.join(dir, 'kit-version'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** Whether this kit may update itself: only when it is the one installed in ~/.atlas. */
export function selfUpdating(dir = KIT_DIR) {
  try {
    return fs.realpathSync(dir) === fs.realpathSync(path.join(os.homedir(), '.atlas'));
  } catch {
    return false;
  }
}

async function download(url, fetchImpl) {
  const signal = AbortSignal.timeout(60_000);
  let res;
  try {
    res = await fetchImpl(url, { cache: 'no-store', signal });
  } catch (e) {
    // Some Node 18 builds do not implement fetch's cache option; ask the CDN not to cache instead.
    if (!(e instanceof TypeError && /cache/i.test(e.message))) throw e;
    res = await fetchImpl(url, { headers: { 'cache-control': 'no-cache' }, signal });
  }
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Check kit.json's bytes against its signature and return the manifest, or throw. */
export function verifyManifest(bytes, sig, publicKey = KIT_PUBLIC_KEY) {
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
  if (!verify(null, bytes, key, Buffer.from(String(sig).trim(), 'base64'))) throw new Error('kit.json is not signed by Atlas; not updating');
  const m = JSON.parse(bytes.toString('utf8'));
  const files = m && typeof m.files === 'object' ? Object.entries(m.files) : [];
  if (typeof m?.version !== 'string' || !/^[0-9a-f]{12}$/.test(m.version) || !Date.parse(m.signedAt) || !files.length || files.some(([n, h]) => !FILE_NAME.test(n) || !/^[0-9a-f]{64}$/.test(String(h)))) {
    throw new Error('kit.json is signed but malformed; not updating');
  }
  return m;
}

/** Is there a newer signed kit? Fetches and verifies kit.json; throws on any failure. */
export async function checkForUpdate(cfg, opts = {}) {
  const dir = dirOf(opts);
  const manifest = await signedManifest(cfg, opts);
  const current = localKitVersion(dir);
  let installedAt = 0;
  try {
    installedAt = Date.parse(JSON.parse(fs.readFileSync(path.join(dir, 'kit.json'), 'utf8')).signedAt) || 0;
  } catch {
    /* no record of the installed kit */
  }
  if (current !== manifest.version && Date.parse(manifest.signedAt) < installedAt) {
    throw new Error(`kit ${manifest.version} was signed before the installed kit ${current}; not going back`);
  }
  return { current, latest: manifest.version, available: current !== manifest.version, manifest };
}

/** The published kit.json, verified against its signature; throws if it does not verify. */
export async function signedManifest(cfg, opts = {}) {
  const fetchImpl = opts.fetch ?? fetch;
  const base = String(cfg.url).replace(/\/+$/, '');
  const [bytes, sig] = await Promise.all([download(`${base}/agent/kit.json`, fetchImpl), download(`${base}/agent/kit.sig`, fetchImpl)]);
  return verifyManifest(bytes, sig.toString('utf8'), opts.publicKey);
}

/** After a kit was downloaded by hand (update.sh, setup): record its version if the files on
 *  disk are exactly the signed kit's. Returns the version, or throws naming what differs. */
export async function recordInstalledKit(cfg, opts = {}) {
  const dir = dirOf(opts);
  const manifest = await signedManifest(cfg, opts);
  const off = Object.entries(manifest.files).filter(([name, hash]) => {
    try {
      return sha256(fs.readFileSync(path.join(dir, name))) !== hash;
    } catch {
      return true;
    }
  });
  if (off.length) throw new Error(`these files differ from the published kit: ${off.map(([n]) => n).join(', ')}`);
  fs.writeFileSync(path.join(dir, 'kit.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'kit-version'), `${manifest.version}\n`);
  return manifest.version;
}

/** Download, verify and swap in the kit a manifest from checkForUpdate describes, then record
 *  its version. Throws, with the current kit untouched, if anything does not match. */
export async function applyUpdate(cfg, manifest, opts = {}) {
  const dir = dirOf(opts);
  const fetchImpl = opts.fetch ?? fetch;
  const base = String(cfg.url).replace(/\/+$/, '');
  const names = Object.keys(manifest.files);
  if (!names.length || names.some((n) => !FILE_NAME.test(n))) throw new Error('kit.json names no usable files');
  const staged = [];
  try {
    for (const name of names) {
      const file = path.join(dir, name);
      let have = null;
      try {
        have = fs.readFileSync(file);
      } catch {
        /* a file this kit did not have yet */
      }
      if (have && sha256(have) === manifest.files[name]) continue; // unchanged; nothing to fetch
      const body = await download(`${base}/agent/${name}`, fetchImpl);
      fs.writeFileSync(`${file}.new`, body, { mode: 0o644 });
      staged.push(name);
    }
    // Every file, as it now sits on disk, must match the signed manifest before any is swapped in.
    for (const name of staged) {
      if (sha256(fs.readFileSync(path.join(dir, `${name}.new`))) !== manifest.files[name]) throw new Error(`${name} does not match kit.json; not updating`);
    }
  } catch (e) {
    for (const name of staged) fs.rmSync(path.join(dir, `${name}.new`), { force: true });
    throw e;
  }
  for (const name of staged) fs.renameSync(path.join(dir, `${name}.new`), path.join(dir, name));
  fs.writeFileSync(path.join(dir, 'kit.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'kit-version'), `${manifest.version}\n`);
  return { version: manifest.version, changed: staged };
}

/** For a long-running process: once a minute, look at kit-version on local disk, and when it
 *  differs from the version this process started on, exit with `code` so the service manager
 *  restarts it on the new code. `safe` says when exiting would interrupt nothing. */
export function exitWhenKitChanges(code = RESTART_CODE, { dir = KIT_DIR, safe = () => true, every = 60_000, log = console.error } = {}) {
  const start = localKitVersion(dir);
  const timer = setInterval(() => {
    const now = localKitVersion(dir);
    if (!now || now === start || !safe()) return;
    log(`[atlas-kit] the kit was updated (${start ?? 'unversioned'} -> ${now}); restarting on the new code`);
    process.exit(code);
  }, every);
  timer.unref();
  return () => clearInterval(timer);
}

// node atlas-kit.mjs record <atlas url>: see recordInstalledKit. Never fails the script calling it.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)) && process.argv[2] === 'record') {
  try {
    console.log(`✓ kit ${await recordInstalledKit({ url: process.argv[3] || 'https://atlas.krnl.studio' })}`);
  } catch (e) {
    console.log(`! kit version not recorded (${e.message}); the runner will update the kit itself`);
  }
}
