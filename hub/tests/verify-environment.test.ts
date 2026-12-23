import { api } from '../shared/api';
import { expect, test, vi } from 'vitest';
import { createPrivateKey } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveConfig } from 'vite';
import { serverEnvironment } from '../../.claude/skills/verify/environment.mjs';

const settings = { preview: false, port: 5512, key: 'test' };
const parent = {
  PATH: '/usr/bin',
  HOME: '/tmp/verify-home',
  CHOKIDAR_USEPOLLING: 'true',
  KRNL_DB_KEY_HEX: 'sentinel',
  R2_SECRET_ACCESS_KEY: 'sentinel',
  KRNL_LISTEN: 'external.invalid',
  WORKOS_API_KEY: 'sentinel',
  GITHUB_TOKEN: 'sentinel',
  ATLAS_DEVMODE_KEYS: 'sentinel',
  VITE_ATLAS_API_URL: 'https://live.invalid',
  NODE_OPTIONS: '--import=/tmp/do-not-load.mjs',
};

test('the local API receives runtime settings and synthetic configuration only', () => {
  expect(serverEnvironment(parent, settings)).toEqual({
    PATH: parent.PATH,
    HOME: parent.HOME,
    CHOKIDAR_USEPOLLING: 'true',
    ATLAS_VERIFY: '1',
    KRNL_PUBLIC_ORIGIN: 'http://127.0.0.1:5512',
    ATLAS_MCP_DEV_ORIGIN: 'http://127.0.0.1:5512',
    ATLAS_DEVMODE_KEYS: expect.any(String),
    ATLAS_RPC_LIMIT: '12000',
  });
});

test('on Windows, where they are written Path and SystemRoot, the settings a program needs are kept', () => {
  const windows = { Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', R2_Secret_Access_Key: 'sentinel' };
  expect(serverEnvironment(windows, { ...settings, preview: true })).toEqual({
    Path: windows.Path,
    SystemRoot: windows.SystemRoot,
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
  expect(serverEnvironment(parent, { ...settings, preview: true })).toEqual({
    PATH: parent.PATH,
    HOME: parent.HOME,
    CHOKIDAR_USEPOLLING: 'true',
  });
});

test.each(['vite.verify.config.ts', 'vite.preview.config.ts'])(
  '%s cannot load a client API target or credentials from env files',
  async (config) => {
    const root = mkdtempSync(path.join(tmpdir(), 'atlas-verify-env-'));
    vi.stubEnv('VITE_ATLAS_API_URL', undefined);
    vi.stubEnv('VITE_SYNTHETIC_SECRET', undefined);
    try {
      writeFileSync(
        path.join(root, '.env.local'),
        'VITE_ATLAS_API_URL=https://synthetic-live.invalid\nVITE_SYNTHETIC_SECRET=synthetic-sentinel\n',
      );
      // Resolve the actual Vite config with a synthetic root. Never inspect this checkout's env files.
      const resolved = await resolveConfig(
        { configFile: path.resolve(import.meta.dirname, '..', config), root, logLevel: 'silent' },
        'serve',
      );
      expect(resolved.env.VITE_ATLAS_API_URL).toBeUndefined();
      expect(resolved.env.VITE_SYNTHETIC_SECRET).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.each([
  ['vite.config.ts', false, true],
  ['vite.config.ts', true, false],
  ['vite.verify.config.ts', true, true],
] as const)('%s with preview %s sets local sign-in and the proxy together', async (config, isPreview, local) => {
  const resolved = await resolveConfig(
    { configFile: path.resolve(import.meta.dirname, '..', config), logLevel: 'silent' },
    'serve',
    'development',
    'development',
    isPreview,
  );
  expect(resolved.plugins.some((p) => p.name === 'krnl-local-api')).toBe(local);
  const alias = resolved.resolve.alias.find((a) => a.find instanceof RegExp && a.find.test('@/auth'));
  expect(alias?.replacement).toContain(local ? 'verify/authkit.tsx' : 'desktop/authkit.tsx');
});

test('verify uploads use the browser origin and MCP accepts local registration', async () => {
  const { setup, signIn } = await import('./setup');
  const t = setup();
  const env = serverEnvironment({}, settings);
  await t.configure(env);
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const boardId = await owner.mutation(api.boards.create, { workspaceId, name: 'Board' });
  const upload = await owner.mutation(api.boards.uploadUrl, { boardId });
  expect(new URL(upload).origin).toBe('http://127.0.0.1:5512');
  const registration = await t.fetch('/api/mcp/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:40001/callback'], client_name: 'Verify' }),
  });
  expect(registration.status).toBe(201);
});

test.each(['vite.config.ts', 'vite.verify.config.ts'])(
  '%s uploads a board image through its own origin',
  async (config) => {
    const { createServer } = await import('vite');
    const parentDir = mkdtempSync(path.join(tmpdir(), 'krnl-proxy-'));
    const root = path.join(parentDir, 'hub');
    mkdirSync(root);
    vi.stubEnv('ATLAS_VERIFY', config === 'vite.config.ts' ? undefined : '1');
    vi.stubEnv('KRNL_PUBLIC_ORIGIN', undefined);
    vi.stubEnv('ATLAS_DEVMODE_KEYS', undefined);
    let server;
    try {
      server = await createServer({
        configFile: path.resolve(import.meta.dirname, '..', config),
        root,
        logLevel: 'silent',
        server: { port: 0, watch: null },
        optimizeDeps: { noDiscovery: true },
      });
      await server.listen();
      const address = server.httpServer!.address();
      if (!address || typeof address === 'string') throw new Error('Missing Vite port');
      const origin = 'http://127.0.0.1:' + address.port;
      // The first request can arrive through the other loopback name (#676).
      const alternate = 'http://localhost:' + address.port;
      expect((await fetch(alternate + '/healthz')).ok).toBe(true);
      const keys = await fetch(origin + '/.well-known/devmode-jwks.json');
      const issuer = keys.headers.get('x-verify-issuer');
      if (config === 'vite.verify.config.ts') {
        expect(issuer).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(issuer).not.toBe(origin);
      } else expect(issuer).toBeNull();
      const headers = { authorization: 'Bearer dev', origin };
      async function mutation(path: string, args: object) {
        const response = await fetch(origin + '/api/rpc', {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ calls: [{ kind: 'mutation', path, args }] }),
        });
        expect(response.status).toBe(200);
        const { results } = await response.json();
        expect(results[0].status, path).toBe('success');
        return results[0].value;
      }
      await mutation('users:ensure', {});
      const workspaceId = await mutation('workspaces:create', { name: 'Studio' });
      const boardId = await mutation('boards:create', { workspaceId, name: 'Board' });
      const upload = await mutation('boards:uploadUrl', { boardId });
      expect(new URL(upload).origin).toBe(origin);
      const image = await fetch(upload, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'image/png' },
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          'base64',
        ),
      });
      expect(image.ok).toBe(true);
      expect((await image.json()).storageId).toBeTruthy();
      const page = await fetch(alternate + '/welcome?out', { headers: { accept: 'text/html' }, redirect: 'manual' });
      expect(page.status).toBe(307);
      expect(page.headers.get('location')).toBe(origin + '/welcome?out');
    } finally {
      await server?.close();
      vi.unstubAllEnvs();
      rmSync(parentDir, { recursive: true, force: true });
    }
  },
);

test('a built preview serves pinned overlays from the build and refuses missing versions', async () => {
  const { preview } = await import('vite');
  const { devmodeScripts } = await import('../scripts/vite');
  const root = mkdtempSync(path.join(tmpdir(), 'krnl-pinned-'));
  const dir = path.join(root, 'dist/devmode/v/1.0.0');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'overlay.js'), 'void 0');
  writeFileSync(path.join(root, 'dist/index.html'), 'App');
  const server = await preview({ root, configFile: false, plugins: [devmodeScripts()], preview: { host: '127.0.0.1', port: 0 } });
  try {
    const address = server.httpServer.address();
    if (!address || typeof address === 'string') throw new Error('Missing preview port');
    const base = `http://127.0.0.1:${address.port}/devmode/v`;
    const released = await fetch(`${base}/1.0.0/overlay.js`);
    expect(await released.text()).toBe('void 0');
    expect(released.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(released.headers.get('access-control-allow-origin')).toBe('*');
    expect((await fetch(`${base}/9.9.9/overlay.js`)).status).toBe(404);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
