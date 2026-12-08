/*
 * atlas-kit: keeps this device's Atlas kit (the scripts in ~/.atlas) up to date, safely.
 * Node 18+, no dependencies. The runner, the history watcher and the feed import it.
 *
 * Every deploy publishes two files next to the kit (hub/scripts/kit-sign.mjs):
 *   kit.json  { version, files: { "<name>": "<sha-256 hex>" }, signedAt }
 *   kit.sig   an ed25519 signature over kit.json's exact bytes
 * An update is applied only when the signature verifies against the public key pinned below
 * AND every downloaded file's sha-256 matches kit.json. Files are downloaded (2 MB at most each)
 * to "<name>.new" and flushed to disk, all of them are checked, and only then are they renamed
 * into place; any failure before that removes the .new files and leaves the current kit
 * untouched, to be tried again at the next check. A kit signed earlier than the one installed
 * (or than MIN_SIGNED_AT, with no record of it) is refused, so an old kit cannot be replayed.
 *
 * The renames are journalled (kit.pending, see atlas-kit-recover.mjs) and the runner goes last,
 * so a process that dies part way through leaves a kit the next start finishes swapping in.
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
 *
 * A device paired with KRNL OS on its own computer (the desktop app, at 127.0.0.1) checks a
 * different signature (docs/agent-api.md, "How a device trusts its kit"). That core signs the kit
 * it ships with a key only its install holds, and serves kit-local.json and kit-local.sig. The
 * setup command carries the public half, and agent.json keeps it as kitKey. It counts only for a
 * loopback address: a kit from any other address must be signed with the key pinned below.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { JOURNAL, recoverKit } from './atlas-kit-recover.mjs';

export { recoverKit };

/** The public half of ATLAS_KIT_SIGNING_KEY (SPKI DER, base64). */
export const KIT_PUBLIC_KEY = 'MCowBQYDK2VwAyEAhgBx5x5sTa+HPYtEc4OwZ+antMMIZt2CVfShOqCRQY8=';
/** The folder this kit runs from (~/.atlas once installed). */
export const KIT_DIR = path.dirname(fileURLToPath(import.meta.url));
/** What a restart for new code exits with. systemd, launchd and setup.ps1's task all start it again. */
export const RESTART_CODE = 75;
/** No kit signed before self-updating kits existed is applied, even with no record of the installed one. */
export const MIN_SIGNED_AT = '2026-10-05T00:00:00.000Z';
/** Every kit file is far smaller; a bigger download is refused. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
const RUNNER = 'atlas-runner.mjs';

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
  const tooBig = () => new Error(`${url} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB; not updating`);
  if (Number(res.headers.get('content-length')) > MAX_FILE_BYTES) throw tooBig();
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_FILE_BYTES) {
      await reader.cancel().catch(() => {});
      throw tooBig();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Write a file and flush it to disk, so a crash right after cannot leave it half written. */
function writeDurable(file, data) {
  const fd = fs.openSync(file, 'w', 0o644);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Flush a folder's entries (the renames in it). Not possible on Windows, where it is skipped. */
function syncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* best effort */
  }
}

/** Whether an address is this computer's own (127.0.0.1, localhost or [::1]), over http or https. */
export function isLoopbackUrl(url) {
  try {
    const u = new URL(String(url));
    return (u.protocol === 'http:' || u.protocol === 'https:') && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** An ed25519 public key as base64 SPKI DER, the form the setup command carries. */
export function isKitKey(key) {
  if (typeof key !== 'string' || !/^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/.test(key)) return false;
  try {
    return createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519';
  } catch {
    return false;
  }
}

/** Which manifest a device checks, and against which key. A key of the device's own core (cfg.kitKey)
 *  counts only when the device is paired with an address on this computer; anything else is KRNL OS's. */
export function kitTrust(cfg = {}) {
  if (cfg.kitKey && isLoopbackUrl(cfg.url) && isKitKey(cfg.kitKey)) {
    return { manifest: 'kit-local.json', sig: 'kit-local.sig', publicKey: cfg.kitKey, signer: "the KRNL OS on this computer that the device was set up with" };
  }
  return { manifest: 'kit.json', sig: 'kit.sig', publicKey: KIT_PUBLIC_KEY, signer: 'KRNL OS' };
}

/** Check kit.json's bytes against its signature and return the manifest, or throw. */
export function verifyManifest(bytes, sig, publicKey = KIT_PUBLIC_KEY, { name = 'kit.json', signer = 'KRNL OS' } = {}) {
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
  if (!verify(null, bytes, key, Buffer.from(String(sig).trim(), 'base64'))) throw new Error(`${name} is not signed by ${signer}; not updating`);
  const m = JSON.parse(bytes.toString('utf8'));
  const files = m && typeof m.files === 'object' ? Object.entries(m.files) : [];
  if (typeof m?.version !== 'string' || !/^[0-9a-f]{12}$/.test(m.version) || !Date.parse(m.signedAt) || !files.length || files.some(([n, h]) => !FILE_NAME.test(n) || !/^[0-9a-f]{64}$/.test(String(h)))) {
    throw new Error(`${name} is signed but malformed; not updating`);
  }
  return m;
}

/** Is there a newer signed kit? Fetches and verifies kit.json; throws on any failure. */
export async function checkForUpdate(cfg, opts = {}) {
  const dir = dirOf(opts);
  const manifest = await signedManifest(cfg, opts);
  const current = localKitVersion(dir);
  let installedAt = Date.parse(MIN_SIGNED_AT);
  try {
    const installed = JSON.parse(fs.readFileSync(path.join(dir, 'kit.json'), 'utf8'));
    // Only a kit signed with the same key says how old a kit may be: moving a device to another home
    // (from the desktop app to os.krnl.studio, say) is not going back.
    if ((installed.signedBy ?? KIT_PUBLIC_KEY) === manifest.signedBy) installedAt = Math.max(installedAt, Date.parse(installed.signedAt) || 0);
  } catch {
    /* no record of the installed kit: MIN_SIGNED_AT stands */
  }
  if (current !== manifest.version && Date.parse(manifest.signedAt) < installedAt) {
    throw new Error(`kit ${manifest.version} was signed before the installed kit ${current}; not going back`);
  }
  return { current, latest: manifest.version, available: current !== manifest.version, manifest };
}

/** The published kit.json (or, from the device's own core, kit-local.json), verified against its
 *  signature; throws if it does not verify. `signedBy` on the result names the key that signed it. */
export async function signedManifest(cfg, opts = {}) {
  const fetchImpl = opts.fetch ?? fetch;
  const base = String(cfg.url).replace(/\/+$/, '');
  const trust = kitTrust(cfg);
  const publicKey = opts.publicKey ?? trust.publicKey;
  const [bytes, sig] = await Promise.all([download(`${base}/agent/${trust.manifest}`, fetchImpl), download(`${base}/agent/${trust.sig}`, fetchImpl)]);
  return { ...verifyManifest(bytes, sig.toString('utf8'), publicKey, { name: trust.manifest, signer: trust.signer }), signedBy: publicKey };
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
  // The files are whole and current, so an interrupted swap left behind has nothing to finish.
  for (const name of Object.keys(manifest.files)) fs.rmSync(path.join(dir, `${name}.new`), { force: true });
  fs.rmSync(path.join(dir, JOURNAL), { force: true });
  fs.writeFileSync(path.join(dir, 'kit.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'kit-version'), `${manifest.version}\n`);
  return manifest.version;
}

/** Download, verify and swap in the kit a manifest from checkForUpdate describes, then record
 *  its version. The synchronous beforeCommit guard can discard a superseded download.
 *  Throws, with the current kit untouched, if anything does not match. If a rename
 *  fails part way, it throws with `partial` set and the journal left for the next try. */
export async function applyUpdate(cfg, manifest, opts = {}) {
  const dir = dirOf(opts);
  const fetchImpl = opts.fetch ?? fetch;
  const rename = opts.rename ?? fs.renameSync; // tests stand in one that fails part way
  // Finish an interrupted swap first, even when the press that started it has been superseded.
  const recovered = recoverKit(dir);
  if (recovered?.stuck.length) {
    const err = new Error(`could not finish swapping ${recovered.stuck.join(', ')}`);
    err.partial = true;
    throw err;
  }
  if (recovered?.version === manifest.version) return { version: manifest.version, changed: recovered.renamed };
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
      staged.push(name);
      writeDurable(`${file}.new`, body);
    }
    // Every file, as it now sits on disk, must match the signed manifest before any is swapped in.
    for (const name of staged) {
      if (sha256(fs.readFileSync(path.join(dir, `${name}.new`))) !== manifest.files[name]) throw new Error(`${name} does not match kit.json; not updating`);
    }
  } catch (e) {
    for (const name of staged) fs.rmSync(path.join(dir, `${name}.new`), { force: true });
    throw e;
  }
  if (opts.beforeCommit && !opts.beforeCommit()) {
    for (const name of staged) fs.rmSync(path.join(dir, `${name}.new`), { force: true });
    return { superseded: true };
  }
  if (staged.length) {
    // The runner last: until it is swapped, a restart runs the runner that finishes the swap from the journal.
    const order = [...staged].sort((a, b) => Number(a === RUNNER) - Number(b === RUNNER));
    const journal = path.join(dir, JOURNAL);
    writeDurable(`${journal}.tmp`, JSON.stringify({ version: manifest.version, order, files: Object.fromEntries(order.map((n) => [n, manifest.files[n]])), manifest }));
    fs.renameSync(`${journal}.tmp`, journal);
    syncDir(dir);
    for (const name of order) {
      try {
        rename(path.join(dir, `${name}.new`), path.join(dir, name));
      } catch (e) {
        const err = new Error(`could not swap in ${name} (${e.message}); the rest follows at the next try`);
        err.partial = true;
        throw err;
      }
    }
    syncDir(dir);
  }
  writeDurable(path.join(dir, 'kit.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeDurable(path.join(dir, 'kit-version'), `${manifest.version}\n`);
  fs.rmSync(path.join(dir, JOURNAL), { force: true });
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
    const url = String(process.argv[3] || 'https://os.krnl.studio').replace(/\/+$/, '');
    let kitKey;
    try {
      const paired = JSON.parse(fs.readFileSync(path.join(KIT_DIR, 'agent.json'), 'utf8'));
      if (String(paired.url).replace(/\/+$/, '') === url) kitKey = paired.kitKey;
    } catch {
      /* not paired: the kit is KRNL OS's */
    }
    console.log(`✓ kit ${await recordInstalledKit({ url, kitKey })}`);
  } catch (e) {
    console.log(`! kit version not recorded (${e.message}); the runner will update the kit itself`);
  }
}
