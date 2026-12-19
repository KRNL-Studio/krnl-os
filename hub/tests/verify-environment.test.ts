import { expect, test, vi } from 'vitest';
import { createPrivateKey } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveConfig } from 'vite';
import { serverEnvironment } from '../../.claude/skills/verify/environment.mjs';

const settings = { preview: false, port: 5512, key: 'test' };
const parent = {
  PATH: '/usr/bin', HOME: '/tmp/verify-home', CHOKIDAR_USEPOLLING: 'true',
  KRNL_DB_KEY_HEX: 'sentinel', R2_SECRET_ACCESS_KEY: 'sentinel', KRNL_LISTEN: 'external.invalid',
  WORKOS_API_KEY: 'sentinel', GITHUB_TOKEN: 'sentinel', ATLAS_DEVMODE_KEYS: 'sentinel',
  VITE_ATLAS_API_URL: 'https://live.invalid', NODE_OPTIONS: '--import=/tmp/do-not-load.mjs',
};

test('the local API receives runtime settings and synthetic configuration only', () => {
  expect(serverEnvironment(parent, settings)).toEqual({
    PATH: parent.PATH, HOME: parent.HOME, CHOKIDAR_USEPOLLING: 'true',
    ATLAS_VERIFY: '1', ATLAS_PUBLIC_URL: 'http://127.0.0.1:5512', ATLAS_DEVMODE_KEYS: expect.any(String),
  });
});

test('the local core refuses unsupported companion settings', () => {
  expect(() => serverEnvironment({ ...parent, ATLAS_VERIFY_WHAT_CHANGED_CA: 'fixture' }, settings)).toThrow(/adapter/);
});

test('dev mode passes are signed with a synthetic key for this instance, kept across restarts', async () => {
  const keys = serverEnvironment(parent, settings).ATLAS_DEVMODE_KEYS!;
  expect(keys).not.toContain('sentinel');
  expect(serverEnvironment(parent, settings).ATLAS_DEVMODE_KEYS).toBe(keys);
  expect(serverEnvironment(parent, { ...settings, key: 'other' }).ATLAS_DEVMODE_KEYS).not.toBe(keys);
  const parsed = JSON.parse(keys);
  expect(parsed.keys).toHaveLength(1);
  expect(parsed.keys[0].kid).toBe('verify-test');
  expect(createPrivateKey({ key: parsed.keys[0], format: 'jwk' }).asymmetricKeyType).toBe('ec');
});

test('design preview inherits no credentials or backend configuration either', () => {
  expect(serverEnvironment(parent, { ...settings, preview: true })).toEqual({ PATH: parent.PATH, HOME: parent.HOME, CHOKIDAR_USEPOLLING: 'true' });
});

test.each(['vite.verify.config.ts', 'vite.preview.config.ts'])('%s cannot load a client API target or credentials from env files', async (config) => {
  const root = mkdtempSync(path.join(tmpdir(), 'atlas-verify-env-'));
  vi.stubEnv('VITE_ATLAS_API_URL', undefined);
  vi.stubEnv('VITE_SYNTHETIC_SECRET', undefined);
  try {
    writeFileSync(path.join(root, '.env.local'), 'VITE_ATLAS_API_URL=https://synthetic-live.invalid\nVITE_SYNTHETIC_SECRET=synthetic-sentinel\n');
    // Resolve the actual Vite config with a synthetic root. Never inspect this checkout's env files.
    const resolved = await resolveConfig({ configFile: path.resolve(import.meta.dirname, '..', config), root, logLevel: 'silent' }, 'serve');
    expect(resolved.env.VITE_ATLAS_API_URL).toBeUndefined();
    expect(resolved.env.VITE_SYNTHETIC_SECRET).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
