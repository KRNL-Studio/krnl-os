/* A release file's minisign signature, checked as the installed app (tauri-plugin-updater, with
 * `requireSignedVersion`) and krnld (krnld/src/update.rs) check it: made by the pinned key, over this
 * very file, for this version. release-assets.mjs (the desktop app's files) and krnld-assets.mjs
 * (krnld's) both check every file with it before laying anything out, so a release the installed apps
 * would refuse is never published.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

/** minisign shows a key id as its 8 bytes in reverse, as `tauri signer generate` printed it. */
export const idOf = (bytes) => Buffer.from(bytes).reverse().toString('hex').toUpperCase();

/** Base64 as the updaters read it: padded, nothing else in it. Node's own decoder skips what it can't read. */
export const strict = (b64, what) => {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || Buffer.from(b64, 'base64').toString('base64') !== b64) throw new Error(`${what} is not base64`);
  return Buffer.from(b64, 'base64');
};

/**
 * A public key as `tauri signer generate` writes it: base64 of minisign's public key file, as
 * tauri.conf.json's `plugins.updater.pubkey` and krnld's PUBLIC_KEY hold it.
 */
export function publicKeyOf(text, what) {
  const raw = Buffer.from(strict(text.trim(), what).toString('utf8').split('\n')[1] ?? '', 'base64');
  if (raw.length !== 42 || raw.subarray(0, 2).toString() !== 'Ed') throw new Error(`${what} is not a minisign Ed25519 key`);
  const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw.subarray(10)]), format: 'der', type: 'spki' });
  return { id: raw.subarray(2, 10), key };
}

/** The key the desktop app pins (tauri.conf.json), which krnld pins too: one key signs both. */
export function pinnedKey() {
  const conf = JSON.parse(readFileSync(new URL('../crates/krnl-desktop/tauri.conf.json', import.meta.url), 'utf8'));
  return publicKeyOf(conf.plugins.updater.pubkey, "tauri.conf.json's updater pubkey");
}

/** The key to check against: `--pubkey FILE` (a .pub file `tauri signer generate` wrote) for a test, else the pinned one. */
export const keyFrom = (pubkeyFile) => (pubkeyFile ? publicKeyOf(readFileSync(pubkeyFile, 'utf8'), pubkeyFile) : pinnedKey());

/** The signature beside `file` (`file`.sig), checked for `version` against `pinned`. Returns its text (base64). */
export function signatureOf(file, version, pinned) {
  const text = readFileSync(`${file}.sig`, 'utf8').trim();
  const name = basename(file);
  const lines = strict(text, `${name}.sig`).toString('utf8').split('\n');
  // The four lines minisign writes, each as the updaters' parser (minisign-verify) requires.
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
  const marker = sig.subarray(0, 2).toString();
  if (marker !== 'ED' && marker !== 'Ed') throw new Error(`${name}.sig uses algorithm ${JSON.stringify(marker)}, which the updaters do not read`);
  if (!sig.subarray(2, 10).equals(pinned.id)) throw new Error(`${name} is signed by key ${idOf(sig.subarray(2, 10))}, not the pinned ${idOf(pinned.id)}`);
  const data = readFileSync(file);
  // 'ED' signs the file's BLAKE2b-512, the legacy 'Ed' the file itself.
  const signed = marker === 'ED' ? createHash('blake2b512').update(data).digest() : data;
  if (!verify(null, signed, pinned.key, sig.subarray(10))) throw new Error(`${name}'s signature does not match its bytes`);
  if (!verify(null, Buffer.concat([sig.subarray(10), Buffer.from(comment)]), pinned.key, global)) throw new Error(`${name}'s signed comment was changed`);
  const fields = Object.fromEntries(comment.split('\t').map((f) => [f.slice(0, f.indexOf(':')), f.slice(f.indexOf(':') + 1)]));
  if (fields.file !== name) throw new Error(`${name}'s signature is for ${fields.file}`);
  if (fields.version !== version) throw new Error(`${name} is signed for version ${fields.version ?? 'none'}, not ${version}`);
  return text;
}
