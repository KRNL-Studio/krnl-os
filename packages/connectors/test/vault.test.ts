// Acceptance 5: a vault entry copied from workspace A into workspace B does not decrypt — even with
// the same master key — because the HKDF salt and the AAD both name the workspace.

import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { envKeyProvider, fileKeyProvider, keychainKeyProvider, memoryKeychain, resolveKeyProvider } from '../src/runtime/keys.js';
import { Redactor } from '../src/runtime/redact.js';
import { Vault, VaultError } from '../src/runtime/vault.js';
import { keyProvider, MASTER_HEX, tempDir } from './helpers/setup.js';

let tmp: ReturnType<typeof tempDir>;
beforeEach(() => {
  tmp = tempDir();
});
afterEach(() => tmp.cleanup());

const open = (workspaceId: string, hex = MASTER_HEX, redactor?: Redactor) => Vault.open({ dataDir: tmp.dir, workspaceId, keyProvider: keyProvider(hex), redactor });
const fileOf = (v: Vault) => JSON.parse(readFileSync(v.path, 'utf8'));

describe('vault isolation', () => {
  it('refuses to decrypt an entry copied from another workspace', async () => {
    const a = await open('ws_a');
    const b = await open('ws_b');
    await a.set('github', 'pat', 'ghp_workspace_a_secret_value');
    await b.set('github', 'pat', 'ghp_workspace_b_secret_value');

    const stolen = fileOf(a).entries['github/pat'];
    const bFile = fileOf(b);
    bFile.entries['github/pat'] = stolen;
    writeFileSync(b.path, JSON.stringify(bFile));

    await expect(b.get('github', 'pat')).rejects.toThrow(VaultError);
    await expect(b.get('github', 'pat')).rejects.toThrow('cannot be decrypted in this workspace');
    // A still reads its own.
    expect(await a.get('github', 'pat')).toBe('ghp_workspace_a_secret_value');
    // Opening B with a redactor (which decrypts everything) fails loudly rather than leaking.
    await expect(open('ws_b', MASTER_HEX, new Redactor())).rejects.toThrow(VaultError);
  });

  it('refuses an entry renamed to another connector or secret', async () => {
    const a = await open('ws_a');
    await a.set('github', 'pat', 'ghp_secret_value_for_rename');
    const f = fileOf(a);
    f.entries['webhooks/pat'] = f.entries['github/pat'];
    f.entries['github/other'] = f.entries['github/pat'];
    writeFileSync(a.path, JSON.stringify(f));
    await expect(a.get('webhooks', 'pat')).rejects.toThrow(VaultError);
    await expect(a.get('github', 'other')).rejects.toThrow(VaultError);
    expect(await a.get('github', 'pat')).toBe('ghp_secret_value_for_rename');
  });

  it('refuses a different master key and tampered ciphertext', async () => {
    const a = await open('ws_a');
    await a.set('github', 'pat', 'ghp_secret_value_for_keys');
    await expect((await open('ws_a', 'b2'.repeat(32))).get('github', 'pat')).rejects.toThrow(VaultError);
    const f = fileOf(a);
    const ct = Buffer.from(f.entries['github/pat'].ct, 'base64');
    ct[0] = ct[0]! ^ 1;
    f.entries['github/pat'].ct = ct.toString('base64');
    writeFileSync(a.path, JSON.stringify(f));
    await expect(a.get('github', 'pat')).rejects.toThrow(VaultError);
  });

  it('keeps the file private, encrypted, and replaced atomically', async () => {
    const a = await open('ws_a');
    for (let i = 0; i < 5; i++) await a.set('github', 'pat', `ghp_value_number_${i}_padding`);
    expect(statSync(a.path).mode & 0o777).toBe(0o600);
    expect(statSync(join(tmp.dir, 'connectors', 'ws_a')).mode & 0o777).toBe(0o700);
    expect(readFileSync(a.path, 'utf8')).not.toContain('ghp_value_number');
    expect(readdirSync(join(tmp.dir, 'connectors', 'ws_a')).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(await a.get('github', 'pat')).toBe('ghp_value_number_4_padding');
    expect(a.refs()).toEqual(['github/pat']);
    expect(await a.delete('github', 'pat')).toBe(true);
    expect(await a.get('github', 'pat')).toBeUndefined();
    // Every IV is fresh.
    await a.set('x', 'y', 'same-value-twice');
    const iv1 = fileOf(a).entries['x/y'].iv;
    await a.set('x', 'y', 'same-value-twice');
    expect(fileOf(a).entries['x/y'].iv).not.toBe(iv1);
  });

  it('rejects path-like names and empty values', async () => {
    const a = await open('ws_a');
    await expect(a.set('../x', 'pat', 'value-123456')).rejects.toThrow(VaultError);
    await expect(a.set('github', 'a/b', 'value-123456')).rejects.toThrow(VaultError);
    await expect(a.set('github', 'pat', '')).rejects.toThrow(VaultError);
    await expect(a.set('github', 'pat', 'short')).rejects.toThrow('at least 6');
    await expect(open('../escape')).rejects.toThrow('Invalid workspace id');
  });

  it('registers stored values with the redactor on open', async () => {
    const a = await open('ws_a');
    await a.set('github', 'pat', 'ghp_known_at_boot_value');
    const r = new Redactor();
    await open('ws_a', MASTER_HEX, r);
    expect(r.scrub('x ghp_known_at_boot_value y')).toBe('x [REDACTED] y');
  });
});

describe('key providers', () => {
  it('reads 64 hex characters from the environment', async () => {
    expect((await envKeyProvider({ env: { KRNL_CONNECTORS_KEY_HEX: MASTER_HEX } }).getKey()).toString('hex')).toBe(MASTER_HEX);
    await expect(envKeyProvider({ env: {} }).getKey()).rejects.toThrow('not set');
    await expect(envKeyProvider({ env: { KRNL_CONNECTORS_KEY_HEX: 'abcd' } }).getKey()).rejects.toThrow('64 hex');
  });

  it('reads a key file, refusing one others can read', async () => {
    const path = join(tmp.dir, 'key');
    writeFileSync(path, MASTER_HEX + '\n', { mode: 0o600 });
    expect((await fileKeyProvider({ path }).getKey()).toString('hex')).toBe(MASTER_HEX);
    chmodSync(path, 0o644);
    await expect(fileKeyProvider({ path }).getKey()).rejects.toThrow('chmod 600');
    const raw = join(tmp.dir, 'raw');
    writeFileSync(raw, Buffer.alloc(32, 7), { mode: 0o600 });
    expect((await fileKeyProvider({ path: raw }).getKey()).equals(Buffer.alloc(32, 7))).toBe(true);
  });

  it('finds systemd credentials in CREDENTIALS_DIRECTORY', async () => {
    writeFileSync(join(tmp.dir, 'krnl-connectors-key'), MASTER_HEX, { mode: 0o400 });
    const p = resolveKeyProvider({ CREDENTIALS_DIRECTORY: tmp.dir, KRNL_CONNECTORS_KEY_HEX: 'c3'.repeat(32) });
    expect(p.name).toBe('file');
    expect((await p.getKey()).toString('hex')).toBe(MASTER_HEX);
    expect(resolveKeyProvider({ KRNL_CONNECTORS_KEY_HEX: MASTER_HEX }).name).toBe('env');
    expect(() => resolveKeyProvider({})).toThrow('No connectors key');
  });

  it('creates a key once in a pluggable keychain and reuses it', async () => {
    const kc = memoryKeychain();
    const p = keychainKeyProvider(kc, { account: 'ws_a' });
    const k1 = await p.getKey();
    const k2 = await p.getKey();
    expect(k1.equals(k2)).toBe(true);
    expect(kc.entries.size).toBe(1);
    await expect(keychainKeyProvider(memoryKeychain(), { account: 'x', create: false }).getKey()).rejects.toThrow('No connectors key');
  });
});
