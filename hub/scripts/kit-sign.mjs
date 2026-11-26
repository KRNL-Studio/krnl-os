// Sign the agent kit, so devices update themselves only to a kit Atlas published (see
// public/agent/atlas-kit.mjs). Writes, next to the kit:
//   public/agent/kit.json  { version, files: { "<name>": "<sha-256 hex>" }, signedAt }
//   public/agent/kit.sig   base64 ed25519 signature over kit.json's exact bytes
// Both are generated at deploy time (scripts/deploy.mjs runs this) and are not committed.
//
//   ATLAS_KIT_SIGNING_KEY=... node scripts/kit-sign.mjs     (vault: Atlas → ATLAS_KIT_SIGNING_KEY)
//
// A build that is not `npm run deploy` (krnl-serve's image) signs the kit it built instead, with the key
// in a file (a BuildKit secret), so the key is in no image layer and no process's environment:
//
//   node scripts/kit-sign.mjs --dir dist-desktop/agent --key-file /run/secrets/ATLAS_KIT_SIGNING_KEY
//
// The key is base64 of a PKCS8 DER ed25519 private key. It is never printed. Its public half must
// be the one atlas-kit.mjs pins, or devices would refuse the kit; --rotate skips that check for
// the one deploy that ships a new pinned key signed by the old private key (docs/go-live.md).
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Every file a device downloads: the same list update.sh fetches. */
export const KIT_FILES = [
  'atlas-runner.mjs',
  'atlas-live.mjs',
  'atlas-push.mjs',
  'atlas-hook.mjs',
  'atlas-feed.mjs',
  'atlas-watch.mjs',
  'atlas-mcp.mjs',
  'atlas-mcp-register.mjs',
  'atlas-tools.mjs',
  'atlas-knowledge.mjs',
  'atlas-history.mjs',
  'atlas-redact.mjs',
  'atlas-history-label.mjs',
  'atlas-kit.mjs',
  'atlas-kit-recover.mjs',
  'install.sh',
  'update.sh',
];

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** The manifest for a folder of kit files. The version is the first 12 hex characters of one
 *  sha-256 over every file's name and contents, in name order. */
export function manifestFor(dir, signedAt = new Date().toISOString()) {
  const names = [...KIT_FILES].sort();
  const all = createHash('sha256');
  const files = {};
  for (const name of names) {
    const body = fs.readFileSync(path.join(dir, name));
    all.update(`${name}\n`).update(body).update('\n');
    files[name] = sha256(body);
  }
  return { version: all.digest('hex').slice(0, 12), files, signedAt };
}

function fail(message) {
  console.error(`kit-sign: ${message}`);
  process.exit(1);
}

/** The value after `--name`, if it was given. */
function option(name) {
  const at = process.argv.indexOf(name);
  if (at < 0) return undefined;
  const value = process.argv[at + 1];
  if (!value || value.startsWith('--')) fail(`${name} needs a value`);
  return value;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = path.resolve(option('--dir') ?? fileURLToPath(new URL('../public/agent/', import.meta.url)));
  const keyFile = option('--key-file');
  let b64 = process.env.ATLAS_KIT_SIGNING_KEY;
  if (keyFile) {
    try {
      b64 = fs.readFileSync(keyFile, 'utf8').trim();
    } catch {
      fail(`could not read the key file ${keyFile}`);
    }
    if (!b64) fail(`the key file ${keyFile} is empty`);
  }
  if (!b64) fail('ATLAS_KIT_SIGNING_KEY is not set. Inject it from the vault: vault inject Atlas .env.deploy --keys ATLAS_DATABASE_URL,ATLAS_KIT_SIGNING_KEY --format shell');
  let key;
  try {
    key = createPrivateKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    fail('ATLAS_KIT_SIGNING_KEY is not a base64 PKCS8 DER private key');
  }
  if (key.asymmetricKeyType !== 'ed25519') fail('ATLAS_KIT_SIGNING_KEY must be an ed25519 key');
  const pinned = /KIT_PUBLIC_KEY = '([A-Za-z0-9+/=]+)'/.exec(fs.readFileSync(path.join(dir, 'atlas-kit.mjs'), 'utf8'))?.[1];
  const ours = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');
  if (!pinned) fail('could not find KIT_PUBLIC_KEY in atlas-kit.mjs');
  if (ours !== pinned && !process.argv.includes('--rotate')) fail('the signing key does not match the public key atlas-kit.mjs pins; devices would refuse this kit');
  const json = JSON.stringify(manifestFor(dir), null, 2) + '\n';
  fs.writeFileSync(path.join(dir, 'kit.json'), json);
  fs.writeFileSync(path.join(dir, 'kit.sig'), sign(null, Buffer.from(json), key).toString('base64') + '\n');
  const { version, files } = JSON.parse(json);
  console.log(`kit ${version}: ${Object.keys(files).length} files signed${ours !== pinned ? ' (rotating: signed with the previous key)' : ''}`);
}
