import { expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveConfig } from 'vite';
import { serverEnvironment } from '../../.claude/skills/verify/environment.mjs';

const settings = { database: 'postgres://postgres:postgres@127.0.0.1:54329/postgres', schema: 'atlas_verify_test', user: 'verify|test', port: 5512, key: 'test' };
const parent = {
  PATH: '/usr/bin', HOME: '/tmp/verify-home', CHOKIDAR_USEPOLLING: 'true',
  ATLAS_DATABASE_URL: 'postgres://production.invalid/live', R2_SECRET_ACCESS_KEY: 'sentinel',
  WORKOS_API_KEY: 'sentinel', SUPABASE_SERVICE_ROLE_KEY: 'sentinel', VITE_API_URL: 'https://live.invalid',
  GITHUB_APP_PRIVATE_KEY: 'sentinel', WHAT_CHANGED_ENCRYPTION_KEY: 'sentinel',
  GITHUB_TOKEN: 'sentinel', UNRECOGNISED_FUTURE_SERVICE_KEY: 'sentinel',
  NODE_OPTIONS: '--import=/tmp/do-not-load.mjs', CRON_SECRET: 'sentinel', VERCEL: '1',
};

test('the local API receives runtime settings and synthetic configuration, never inherited service credentials', () => {
  const env = serverEnvironment(parent, settings);
  expect(env).toEqual({
    PATH: parent.PATH, HOME: parent.HOME, CHOKIDAR_USEPOLLING: 'true',
    ATLAS_DATABASE_URL: settings.database, ATLAS_SCHEMA: settings.schema, ATLAS_TOPIC_SECRET: 'verify-test',
    ATLAS_REALTIME: 'off', ATLAS_DEV_AS: settings.user, ATLAS_PUBLIC_URL: 'http://127.0.0.1:5512', WORKOS_CLIENT_ID: 'client_verify',
  });
});

test('design preview inherits no credentials or backend configuration either', () => {
  expect(serverEnvironment(parent, { ...settings, schema: null })).toEqual({ PATH: parent.PATH, HOME: parent.HOME, CHOKIDAR_USEPOLLING: 'true' });
});

test('a non-loopback database cannot reach the verification server', () => {
  expect(() => serverEnvironment(parent, { ...settings, database: parent.ATLAS_DATABASE_URL })).toThrow(/loopback/);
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
