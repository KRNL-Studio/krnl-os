// The dev mode Test panel's calls (src/devmode/embed/app.ts) against a real app: @krnl/devmode
// (packages/devmode) mounted in a tiny app, checking passes that KRNL OS mints through the frame's
// "pass" call, against the key set KRNL OS serves. The panel's drawing is checked in a browser
// (.claude/skills/verify/features/devmode/test-panel.mjs).
import { exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { createDevmodeHandler, type DevmodeConfig } from '../../packages/devmode/src/index';
import { api } from '../shared/api';
import { setup, signIn } from './setup';
import { AppError, accessGrid, appDevmode, cleanMount, describeResult } from '../src/devmode/embed/app';
import type { Pass } from '../src/devmode/embed/protocol';

const ISSUER = 'https://os.krnl.test';
const APP = 'https://app.example.com';
/** What the overlay hands the panel: a new pass for each call. */
const tokenOf = (mint: () => Promise<Pass>) => async () => (await mint()).token;

const before = { url: process.env.ATLAS_PUBLIC_URL, keys: process.env.ATLAS_DEVMODE_KEYS };
beforeAll(async () => {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  process.env.ATLAS_DEVMODE_KEYS = JSON.stringify({ keys: [{ ...(await exportJWK(privateKey)), kid: 'k1' }] });
  process.env.ATLAS_PUBLIC_URL = ISSUER;
});
afterAll(() => {
  vi.unstubAllGlobals();
  for (const [k, v] of [['ATLAS_PUBLIC_URL', before.url], ['ATLAS_DEVMODE_KEYS', before.keys]] as const)
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
});

/* The app under test: home for everyone, /app for anyone signed in, /admin for admins. Its bug: every
   signed-in user gets into /admin. */
const appPages: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const user = new Headers(init?.headers).get('cookie')?.match(/session=(\w+)/)?.[1];
  if (url.pathname === '/') return new Response('home');
  if (!user) return new Response(null, { status: 302, headers: { location: '/login' } });
  return new Response(url.pathname === '/app' || url.pathname === '/admin' ? 'ok' : 'boom', {
    status: url.pathname === '/app' || url.pathname === '/admin' ? 200 : 500,
  });
};

let world: Awaited<ReturnType<typeof makeWorld>>;
beforeEach(async () => {
  world = await makeWorld();
});

async function makeWorld() {
  const t = setup();
  await t.configure({ ATLAS_PUBLIC_URL: ISSUER, ATLAS_DEVMODE_KEYS: process.env.ATLAS_DEVMODE_KEYS });
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const res = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'ResumeGuru' });
  const siteId = await owner.mutation(api.devmode.saveSite, { projectId: res, name: 'ResumeGuru app', origins: [APP] });
  const token = await owner.mutation(api.devmode.connect, { siteId, origin: APP });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href !== `${ISSUER}/.well-known/devmode-jwks.json`) throw new Error(`unexpected fetch ${url}`);
    return t.fetch('/.well-known/devmode-jwks.json');
  });

  /** What the frame answers the overlay's "pass" call with. */
  const mint = vi.fn(async (): Promise<Pass> => {
    const r = await t.fetch('/api/devmode/call', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ origin: APP, action: 'pass', args: {} }),
    });
    const body = (await r.json()) as { result?: Pass; error?: { message: string } };
    if (!body.result) throw new Error(body.error?.message);
    return body.result;
  });

  const signInAs = vi.fn(async (account: { id: string }) => [['set-cookie', `session=${account.id}; Path=/; HttpOnly`]] as [string, string][]);
  const reset = vi.fn(async (_account: { id: string }) => {});
  const config: DevmodeConfig = {
    origin: APP,
    site: siteId,
    krnl: { issuer: ISSUER },
    identities: [
      { id: 'test_new', label: 'New user', description: 'Signed up today' },
      { id: 'test_admin', label: 'Admin' },
    ],
    isTestAccount: (id) => id.startsWith('test_'),
    signInAs,
    scenarios: [{ id: 'reset', label: 'Reset to scratch', run: reset }],
    access: {
      pages: ['/', '/app', '/admin'],
      expect: (identity, page) => (page === '/' || (identity && page === '/app') || identity?.id === 'test_admin' ? 'allow' : 'deny'),
      sessionFor: (account) => ({ cookie: `session=${account.id}` }),
    },
    fetch: appPages,
  };
  /** The app, as the overlay reaches it from its own page: same origin, so POSTs carry its Origin. */
  const served = (cfg: DevmodeConfig) => {
    const handler = createDevmodeHandler(cfg);
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (init?.method === 'POST') headers.set('origin', APP);
      return handler(new Request(new URL(String(input), APP), { ...init, headers }));
    });
  };
  const appFetch = served(config);
  const panel = appDevmode({ mount: '/krnl-devmode', pass: tokenOf(mint), fetch: appFetch });
  return { t, owner, siteId, mint, config, served, appFetch, panel, signInAs, reset };
}

test('the panel lists what the app offers, with a pass KRNL OS just signed', async () => {
  const { panel, appFetch, mint, siteId } = world;
  expect(await panel.offer()).toEqual({
    site: siteId,
    identities: [
      { id: 'test_new', label: 'New user', description: 'Signed up today' },
      { id: 'test_admin', label: 'Admin' },
    ],
    scenarios: [{ id: 'reset', label: 'Reset to scratch' }],
    access: { pages: ['/', '/app', '/admin'] },
  });
  expect(mint).toHaveBeenCalledTimes(1);
  const [url, init] = appFetch.mock.calls[0]!;
  expect(url).toBe('/krnl-devmode');
  expect(new Headers(init?.headers).get('authorization')).toMatch(/^Bearer ey/);
  expect(init).toMatchObject({ credentials: 'same-origin', cache: 'no-store' });
});

test('signing in, running a scenario and checking access all work through the package', async () => {
  const { panel, appFetch, signInAs, reset, mint } = world;
  expect(await panel.signIn('test_new')).toEqual({ ok: true, identity: 'test_new' });
  expect(signInAs.mock.calls[0]![0].id).toBe('test_new');
  const signInResponse = await appFetch.mock.results[0]!.value;
  expect(signInResponse.headers.get('set-cookie')).toBe('session=test_new; Path=/; HttpOnly');

  expect(await panel.scenario('reset', 'test_admin')).toEqual({ ok: true });
  expect(reset.mock.calls[0]![0].id).toBe('test_admin');

  const offer = await panel.offer();
  const report = await panel.checkAccess();
  const grid = accessGrid(offer, report);
  expect(grid.pages).toEqual(['/', '/app', '/admin']);
  expect(grid.rows.map((r) => [r.label, r.cells.map((c) => `${c!.actual}${c!.ok ? '' : '!'}`)])).toEqual([
    ['Signed out', ['allow', 'deny', 'deny']],
    ['New user', ['allow', 'allow', 'allow!']],
    ['Admin', ['allow', 'allow', 'allow']],
  ]);
  expect([grid.checked, grid.wrong]).toEqual([9, 1]);
  expect(describeResult(report.mismatches[0]!, 'New user')).toBe('New user on /admin: should be refused, got in (200)');
  expect(describeResult(report.results[1]!, 'Signed out')).toBe('Signed out on /app: should be refused, was refused (302 to /login)');

  // Each call asked KRNL OS for a pass of its own: signing in, the scenario, the offer, the access check.
  expect(mint).toHaveBeenCalledTimes(4);
});

test('the app takes each pass once, so every call gets a new one', async () => {
  const { mint, appFetch } = world;
  // The same pass twice: the first call works, and the second is refused as a replay, which looks like a 404.
  const token = (await mint()).token;
  const reusing = appDevmode({ mount: '/krnl-devmode', pass: async () => token, fetch: appFetch });
  await expect(reusing.offer()).resolves.toMatchObject({ identities: expect.any(Array) });
  await expect(reusing.offer()).rejects.toMatchObject({ code: 'missing' });
  // The panel never does that: every call asks for its own.
  const asked = mint.mock.calls.length;
  const panel = appDevmode({ mount: '/krnl-devmode', pass: tokenOf(mint), fetch: appFetch });
  for (let i = 0; i < 3; i++) await expect(panel.offer()).resolves.toMatchObject({ identities: expect.any(Array) });
  expect(mint.mock.calls.length - asked).toBe(3);
});

test('the panel tells a missing handler from a refusal', async () => {
  const { config, served, mint } = world;
  // Mounted somewhere else, or set up for another site: both are a plain 404, never a hint.
  for (const cfg of [{ ...config, basePath: '/dev' }, { ...config, site: 'site_other' }]) {
    const panel = appDevmode({ mount: '/krnl-devmode', pass: tokenOf(mint), fetch: served(cfg) });
    const error = await panel.offer().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'missing', message: 'Nothing answered at /krnl-devmode' });
  }
  // A single-page app answers every path with its own page: that is not dev mode either.
  const spa = vi.fn(async () => new Response('<!doctype html><title>App</title>', { headers: { 'content-type': 'text/html' } }));
  const onSpa = appDevmode({ mount: '/krnl-devmode', pass: tokenOf(mint), fetch: spa });
  await expect(onSpa.offer()).rejects.toMatchObject({ code: 'missing' });
  // A mislabelled real account: the app's own guard refuses it, and the panel says why.
  const real = served({ ...config, identities: [{ id: 'real_rohit', label: 'Rohit' }] });
  const panel = appDevmode({ mount: '/krnl-devmode', pass: tokenOf(mint), fetch: real });
  await expect(panel.signIn('real_rohit')).rejects.toMatchObject({ code: 'refused', message: 'Refusing: real_rohit is not a test account' });
  await expect(panel.signIn('nobody')).rejects.toMatchObject({ code: 'failed', message: 'Unknown identity' });
});

test('the mount is a path on the app, never another host', () => {
  expect(cleanMount(undefined)).toBe('/krnl-devmode');
  expect(cleanMount('/dev/tools/')).toBe('/dev/tools');
  for (const bad of ['//evil.test', 'https://evil.test/krnl', 'krnl-devmode', '/a b', '/x?y', ''])
    expect(cleanMount(bad)).toBe('/krnl-devmode');
});
