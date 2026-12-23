// scripts/kit-sign.mjs as krnl-serve's image runs it: over the kit it built (--dir), with the key in a
// file (--key-file, a BuildKit secret), never from the environment or the repository.
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain JS script
import { KIT_FILES, manifestFor } from '../scripts/kit-sign.mjs';

const SCRIPT = path.resolve(import.meta.dirname, '../scripts/kit-sign.mjs');
const AGENT = path.resolve(import.meta.dirname, '../public/agent');
const dirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-sign-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A built kit, its atlas-kit.mjs pinning `pinned` (the real pinned key when not given). */
function builtKit(pinned?: string) {
  const dir = tmp();
  for (const f of KIT_FILES as string[]) fs.copyFileSync(path.join(AGENT, f), path.join(dir, f));
  if (pinned) {
    const file = path.join(dir, 'atlas-kit.mjs');
    fs.writeFileSync(
      file,
      fs.readFileSync(file, 'utf8').replace(/KIT_PUBLIC_KEY = '[A-Za-z0-9+/=]+'/, `KIT_PUBLIC_KEY = '${pinned}'`),
    );
  }
  return dir;
}

function key() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const file = path.join(tmp(), 'ATLAS_KIT_SIGNING_KEY');
  fs.writeFileSync(file, `${privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')}\n`);
  return { file, publicKey, pinned: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}

function run(...args: string[]) {
  const env = { ...process.env };
  delete env.ATLAS_KIT_SIGNING_KEY;
  return spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8' });
}

describe('signing a built kit', () => {
  it('signs the folder it is given with the key in the file, as devices check it', () => {
    const k = key();
    const dir = builtKit(k.pinned);
    const r = run('--dir', dir, '--key-file', k.file);
    expect(r.status, r.stderr).toBe(0);
    const json = fs.readFileSync(path.join(dir, 'kit.json'));
    const sig = Buffer.from(fs.readFileSync(path.join(dir, 'kit.sig'), 'utf8').trim(), 'base64');
    expect(verify(null, json, k.publicKey, sig)).toBe(true);
    const manifest = JSON.parse(json.toString());
    expect({ ...manifest, signedAt: '' }).toEqual({ ...manifestFor(dir), signedAt: '' });
    // Nothing else was written, and the key is in nothing it wrote or printed.
    expect(fs.readdirSync(dir).sort()).toEqual([...(KIT_FILES as string[]), 'kit.json', 'kit.sig'].sort());
    const secret = fs.readFileSync(k.file, 'utf8').trim();
    expect(r.stdout + r.stderr + json.toString()).not.toContain(secret);
    // The repository's own kit is not touched.
    expect(
      fs.existsSync(path.join(AGENT, 'kit.json')) && fs.readFileSync(path.join(AGENT, 'kit.json')).equals(json),
    ).toBe(false);
  });

  it('refuses a key that is not the one the kit pins, and a key file that is missing or empty', () => {
    const k = key();
    const dir = builtKit();
    const wrong = run('--dir', dir, '--key-file', k.file);
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain('does not match the public key atlas-kit.mjs pins');
    const empty = path.join(tmp(), 'empty');
    fs.writeFileSync(empty, '\n');
    expect(run('--dir', dir, '--key-file', empty).stderr).toContain('is empty');
    expect(run('--dir', dir, '--key-file', path.join(tmp(), 'missing')).stderr).toContain(
      'could not read the key file',
    );
    expect(run('--dir', dir, '--key-file').stderr).toContain('--key-file needs a value');
    expect(fs.existsSync(path.join(dir, 'kit.json')) || fs.existsSync(path.join(dir, 'kit.sig'))).toBe(false);
  });
});
