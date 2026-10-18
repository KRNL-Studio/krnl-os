import { expect, test, vi } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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

test('a failed schema-drop subprocess fails the real cleanup command and retains retry state', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'atlas-verify-drop-'));
  const skill = path.join(root, '.claude', 'skills', 'verify');
  const source = path.resolve(import.meta.dirname, '../../.claude/skills/verify');
  const stateFile = path.join(root, '.verify', 'state.json');
  try {
    mkdirSync(skill, { recursive: true });
    mkdirSync(path.join(root, 'hub'));
    mkdirSync(path.dirname(stateFile));
    copyFileSync(path.join(source, 'atlas-verify.mjs'), path.join(skill, 'atlas-verify.mjs'));
    copyFileSync(path.join(source, 'environment.mjs'), path.join(skill, 'environment.mjs'));
    writeFileSync(path.join(root, 'hub', 'package.json'), '{"type":"module"}');
    // No database or server is started. The child fails before any connection or DROP.
    writeFileSync(path.join(skill, 'provision.mts'), 'throw new Error("synthetic drop failure");');
    const state = { pid: 2147483647, schema: 'atlas_verify_failure', url: 'http://127.0.0.1:1' };
    writeFileSync(stateFile, JSON.stringify(state));
    const result = spawnSync(process.execPath, [path.join(skill, 'atlas-verify.mjs'), 'down'], {
      cwd: root,
      env: { ...serverEnvironment(process.env, { ...settings, schema: null }), ATLAS_TEST_DATABASE_URL: 'postgres://synthetic:synthetic@127.0.0.1:1/synthetic' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(existsSync(stateFile)).toBe(true);
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toEqual(state);
    expect(result.stderr).toContain('"schemaDropped":false');
    expect(result.stdout).not.toContain('"schemaDropped": true');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
