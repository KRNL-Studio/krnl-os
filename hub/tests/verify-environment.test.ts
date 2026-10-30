import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveConfig } from 'vite';
import { fixtureSecret, serverEnvironment } from '../../.claude/skills/verify/environment.mjs';

const settings = { database: 'postgres://postgres:postgres@127.0.0.1:54329/postgres', schema: 'atlas_verify_test', user: 'verify|test', port: 5512, key: 'test' };
const parent = {
  PATH: '/usr/bin', HOME: '/tmp/verify-home', CHOKIDAR_USEPOLLING: 'true',
  ATLAS_DATABASE_URL: 'postgres://production.invalid/live', R2_SECRET_ACCESS_KEY: 'sentinel',
  WORKOS_API_KEY: 'sentinel', SUPABASE_SERVICE_ROLE_KEY: 'sentinel', VITE_API_URL: 'https://live.invalid',
  ATLAS_REALTIME_JWT_SECRET: 'sentinel', VITE_SUPABASE_URL: 'https://live.invalid',
  GITHUB_APP_PRIVATE_KEY: 'sentinel', WHAT_CHANGED_ENCRYPTION_KEY: 'sentinel',
  WHAT_CHANGED_ORIGINS: 'https://live.invalid', NODE_EXTRA_CA_CERTS: '/synthetic-parent-ca.pem', NODE_TLS_REJECT_UNAUTHORIZED: '0',
  GITHUB_TOKEN: 'sentinel', UNRECOGNISED_FUTURE_SERVICE_KEY: 'sentinel', ATLAS_DEVMODE_KEYS: 'sentinel',
  NODE_OPTIONS: '--import=/tmp/do-not-load.mjs', CRON_SECRET: 'sentinel', VERCEL: '1',
};

test('the local API receives runtime settings and synthetic configuration, never inherited service credentials', () => {
  const env = serverEnvironment(parent, settings);
  expect(env).toEqual({
    PATH: parent.PATH, HOME: parent.HOME, CHOKIDAR_USEPOLLING: 'true',
    ATLAS_DATABASE_URL: settings.database, ATLAS_SCHEMA: settings.schema, ATLAS_TOPIC_SECRET: 'verify-test',
    ATLAS_REALTIME: 'local', ATLAS_REALTIME_JWT_SECRET: expect.stringMatching(/^[0-9a-f]{64}$/),
    ATLAS_DEV_AS: settings.user, ATLAS_PUBLIC_URL: 'http://127.0.0.1:5512', WORKOS_CLIENT_ID: 'client_verify',
    ATLAS_DEVMODE_KEYS: expect.any(String),
  });
});

test('dev mode passes are signed with a synthetic key for this instance, kept across restarts', async () => {
  const keys = serverEnvironment(parent, settings).ATLAS_DEVMODE_KEYS!;
  expect(keys).not.toContain('sentinel');
  expect(serverEnvironment(parent, settings).ATLAS_DEVMODE_KEYS).toBe(keys);
  expect(serverEnvironment(parent, { ...settings, key: 'other' }).ATLAS_DEVMODE_KEYS).not.toBe(keys);
  const { devmodeKeys } = await import('../convex/lib/devmodePass');
  const parsed = await devmodeKeys(keys);
  expect(parsed?.signing.kid).toBe('verify-test');
  expect(parsed?.jwks.keys).toHaveLength(1);
});

test('design preview inherits no credentials or backend configuration either', () => {
  expect(serverEnvironment(parent, { ...settings, schema: null })).toEqual({ PATH: parent.PATH, HOME: parent.HOME, CHOKIDAR_USEPOLLING: 'true' });
});

test('a non-loopback database cannot reach the verification server', () => {
  expect(() => serverEnvironment(parent, { ...settings, database: parent.ATLAS_DATABASE_URL })).toThrow(/loopback/);
});

describe('explicit synthetic what changed? fixture', () => {
  let root = '';
  let ca: string;
  let key: string;
  let foreignCa: string;
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'atlas-verify-tls-'));
    const certificate = (name: string, san: string) => {
      const cert = path.join(root, `${name}-cert.pem`);
      const privateKey = path.join(root, `${name}-key.pem`);
      const result = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', privateKey,
        '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', `subjectAltName=${san}`], { encoding: 'utf8' });
      expect(result.status).toBe(0);
      return { cert, privateKey };
    };
    ({ cert: ca, privateKey: key } = certificate('synthetic', 'IP:127.0.0.1,DNS:localhost'));
    foreignCa = certificate('foreign', 'IP:127.0.0.1,DNS:external.invalid').cert;
  });
  afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });
  const fixture = (origin = 'https://127.0.0.1:3052', certificate = ca) => ({
    ...parent, ATLAS_VERIFY_WHAT_CHANGED_ORIGIN: origin, ATLAS_VERIFY_WHAT_CHANGED_CA: certificate,
  });

  test.each([3050, 65535])('accepts numeric loopback at port boundary %s with a derived 32-byte synthetic key', (port) => {
    const input = fixture(`https://127.0.0.1:${port}`);
    const env = serverEnvironment(input, settings);
    expect(env.WHAT_CHANGED_ORIGINS).toBe(input.ATLAS_VERIFY_WHAT_CHANGED_ORIGIN);
    expect(env.NODE_EXTRA_CA_CERTS).toBe(ca);
    expect(Buffer.from(env.WHAT_CHANGED_ENCRYPTION_KEY, 'base64')).toHaveLength(32);
    expect(env.WHAT_CHANGED_ENCRYPTION_KEY).not.toBe(parent.WHAT_CHANGED_ENCRYPTION_KEY);
    expect(serverEnvironment(input, settings).WHAT_CHANGED_ENCRYPTION_KEY).toBe(env.WHAT_CHANGED_ENCRYPTION_KEY);
    expect(env).not.toHaveProperty('NODE_TLS_REJECT_UNAUTHORIZED');
    expect(env).not.toHaveProperty('ATLAS_VERIFY_WHAT_CHANGED_ORIGIN');
    expect(env).not.toHaveProperty('ATLAS_VERIFY_WHAT_CHANGED_CA');
  });

  test('Enable releases gets a synthetic shared secret, WorkOS key and address, never the parent\'s', () => {
    const input = { ...fixture('https://127.0.0.1:3052'), WHAT_CHANGED_SECRET: 'sentinel', WHAT_CHANGED_ORIGIN: 'https://live.invalid' };
    const env = serverEnvironment(input, settings);
    expect(env.WHAT_CHANGED_ORIGIN).toBe('https://127.0.0.1:3052');
    expect(env.WHAT_CHANGED_SECRET).toBe(fixtureSecret('https://127.0.0.1:3052'));
    expect(env.WHAT_CHANGED_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(fixtureSecret('https://127.0.0.1:3053')).not.toBe(env.WHAT_CHANGED_SECRET);
    expect(env.WORKOS_API_KEY).not.toBe(parent.WORKOS_API_KEY);
    expect(env.ATLAS_VERIFY_WORKOS_EMAIL).toBe('verify.owner@example.com');
    expect(JSON.stringify(env)).not.toContain('sentinel');
    expect(JSON.stringify(env)).not.toContain('live.invalid');
  });

  test('without the fixture there is no hand-off to what changed? and no WorkOS stand-in', () => {
    const env = serverEnvironment({ ...parent, WHAT_CHANGED_SECRET: 'sentinel', WHAT_CHANGED_ORIGIN: 'https://live.invalid' }, settings);
    for (const name of ['WHAT_CHANGED_ORIGIN', 'WHAT_CHANGED_SECRET', 'WORKOS_API_KEY', 'ATLAS_VERIFY_WORKOS_EMAIL']) expect(env).not.toHaveProperty(name);
  });

  test.each([
    'http://127.0.0.1:3052', 'https://localhost:3052', 'https://127.1:3052', 'https://[::1]:3052',
    'https://external.invalid:3052', 'https://127.0.0.1:3049', 'https://127.0.0.1:65536',
    'https://127.0.0.1', 'https://127.0.0.1:3052/', 'https://127.0.0.1:3052/path',
    'https://user:pass@127.0.0.1:3052', 'https://127.0.0.1:3052?next=external.invalid',
    'https://127.0.0.1:3052#fragment', 'https://127.0.0.1:03052',
  ])('rejects ineligible fixture origin %s', (origin) => {
    expect(() => serverEnvironment(fixture(origin), settings)).toThrow(/loopback HTTPS origin/);
  });

  test('rejects partial configuration, missing/relative/non-certificate paths, bundles and foreign SANs', () => {
    for (const input of [{ ATLAS_VERIFY_WHAT_CHANGED_ORIGIN: 'https://127.0.0.1:3052' }, { ATLAS_VERIFY_WHAT_CHANGED_CA: ca }]) {
      expect(() => serverEnvironment({ ...parent, ...input }, settings)).toThrow(/both origin and CA/);
    }
    const bundle = path.join(root, 'bundle.pem');
    writeFileSync(bundle, readFileSync(ca, 'utf8').repeat(2));
    for (const invalid of ['relative.pem', path.join(root, 'absent.pem'), root, key, bundle, foreignCa]) {
      expect(() => serverEnvironment(fixture(undefined, invalid), settings)).toThrow(/verification fixture CA/);
    }
  });

  test('rejects expired fixture trust and ignores even invalid fixture knobs in design preview', () => {
    try {
      vi.setSystemTime(Date.now() + 3 * 24 * 60 * 60 * 1000);
      expect(() => serverEnvironment(fixture(), settings)).toThrow(/current self-signed/);
    } finally { vi.useRealTimers(); }
    expect(serverEnvironment(fixture('https://external.invalid', '/does-not-exist'), { ...settings, schema: null }))
      .toEqual(serverEnvironment(parent, { ...settings, schema: null }));
  });

  test('a fresh Node process trusts only the explicit generated fixture certificate for real HTTPS', async () => {
    const server = createServer({ cert: readFileSync(ca), key: readFileSync(key) }, (_request, response) => response.end('synthetic fixture'));
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('fixture did not bind a TCP port');
    expect(address.port).toBeGreaterThanOrEqual(3050);
    const origin = `https://127.0.0.1:${address.port}`;
    const probe = (env: Record<string, string>) => new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '--eval',
        'try { console.log(await (await fetch(process.argv[1])).text()); } catch { process.exitCode = 2; }', origin], { env, timeout: 10_000 });
      let stdout = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout }));
    });
    try {
      // An ordinary parent CA and TLS bypass flag are stripped, so this request must fail.
      expect((await probe(serverEnvironment({ ...parent, NODE_EXTRA_CA_CERTS: ca }, settings))).status).not.toBe(0);
      expect(await probe(serverEnvironment(fixture(origin), settings))).toEqual({ status: 0, stdout: 'synthetic fixture\n' });
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  });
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
