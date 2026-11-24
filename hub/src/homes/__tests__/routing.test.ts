// @vitest-environment happy-dom
// The backend client on one home at a time: where each request goes and with which sign-in, how a remote
// home's file links are read and written, and that closing a client (switching homes) leaves nothing of
// that home behind: no cached query, no Realtime channel or socket, no late answer, no listener.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { convexToJson } from 'convex/values';
import { ConvexReactClient } from '../../backend/client';
import type { NativeBridge } from '../native';
import { directTransport, HOME_BEARER, localTransport } from '../transport';
import { memoryVault } from '../vault';
import type { WorkspaceHome } from '../types';
import { clientFor, createHomeEnv, remoteAuth } from '../connection';

type Channel = { topic: string; removed: boolean; status?: (s: string) => void };
const rt = vi.hoisted(() => ({
  clients: [] as { url: string; opts: any; channels: Channel[]; disconnected: boolean }[],
}));
vi.mock('@supabase/realtime-js', () => ({
  REALTIME_SUBSCRIBE_STATES: { SUBSCRIBED: 'SUBSCRIBED' },
  RealtimeClient: class {
    me: (typeof rt.clients)[number];
    constructor(url: string, opts: any) {
      this.me = { url, opts, channels: [], disconnected: false };
      rt.clients.push(this.me);
    }
    channel(topic: string) {
      const c: Channel = { topic, removed: false };
      this.me.channels.push(c);
      return {
        c,
        on() {
          return this;
        },
        subscribe(cb: (s: string) => void) {
          c.status = cb;
        },
      };
    }
    setAuth() {
      return Promise.resolve();
    }
    removeChannel(ch: { c: Channel }) {
      ch.c.removed = true;
      return Promise.resolve('ok');
    }
    disconnect() {
      this.me.disconnected = true;
      return Promise.resolve();
    }
  },
}));

const VPS: WorkspaceHome = {
  id: 'home_vps',
  name: 'Work VPS',
  hostType: 'vps',
  endpointUrl: 'https://vps.example.com',
  authMode: 'token',
  authRef: 'ref_000000000001',
  addedAt: 1,
};
const TOKEN = 'vps-admin-token-0123456789abcdefghij';
const LOCAL_TOKEN = 'local-launch-token';
const LINK = '/api/storage/abc?storageId=kg2abc&token=signed';

type Seen = { url: string; auth: string | null; body: any; credentials?: RequestCredentials };

/** A server for each origin: answers every call with `value(origin, call)`, with one topic dependency. */
function servers(value: (origin: string, call: any) => unknown) {
  const seen: Seen[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init.headers);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    seen.push({ url, auth: headers.get('authorization'), body, credentials: init.credentials });
    const origin = url.startsWith('http') ? new URL(url).origin : 'local';
    if (url.endsWith('/api/realtime-token')) return Response.json({ pass: null });
    const results = (body?.calls ?? []).map((call: any) => ({
      status: 'success',
      value: convexToJson(value(origin, call) as any),
      deps: [{ topic: `atlas-w${origin === 'local' ? 'L' : 'R'}-items`, tables: ['items'] }],
    }));
    return Response.json({ results });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { seen, fetchMock };
}

const settle = () => new Promise((r) => setTimeout(r, 0));
async function until(check: () => boolean) {
  for (let i = 0; i < 50 && !check(); i++) await settle();
  expect(check()).toBe(true);
}

beforeEach(() => {
  rt.clients.length = 0;
  vi.stubEnv('VITE_SUPABASE_URL', 'http://127.0.0.1:4321');
  vi.stubEnv('VITE_SUPABASE_PUBLISHABLE_KEY', 'local');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('routing', () => {
  test('the Local home is the client the app always had: its own origin, its own token', async () => {
    const { seen } = servers(() => 'local value');
    const client = new ConvexReactClient('');
    client.setAuth(async () => LOCAL_TOKEN);
    expect(await client.query('items:list', {})).toBe('local value');
    const rpc = seen.find((s) => s.url.endsWith('/api/rpc'))!;
    expect(rpc.url).toBe('/api/rpc');
    expect(rpc.auth).toBe(`Bearer ${LOCAL_TOKEN}`);
    expect(client.homeId).toBe('local');
    expect(rt.clients[0].url).toBe('ws://127.0.0.1:4321/realtime/v1');
    await client.close();

    servers(() => 'x');
    const based = new ConvexReactClient('https://api.example.com/');
    await based.query('items:list', {});
    expect((globalThis.fetch as any).mock.calls[0][0]).toBe('https://api.example.com/api/rpc');
    await based.close();
  });

  test('a remote home on the web: its https origin, its own token, never the local one', async () => {
    const { seen } = servers((origin) => `value from ${origin}`);
    const vault = memoryVault();
    await vault.save(VPS, TOKEN);
    const client = new ConvexReactClient('', { transport: directTransport(VPS, { kind: 'token', vault }) });
    // Whatever the app passes as its bearer, the transport sets the home's own.
    client.setAuth(async () => LOCAL_TOKEN);
    expect(await client.query('items:list', {})).toBe('value from https://vps.example.com');
    const rpc = seen.find((s) => s.url.endsWith('/api/rpc'))!;
    expect(rpc.url).toBe('https://vps.example.com/api/rpc');
    expect(rpc.auth).toBe(`Bearer ${TOKEN}`);
    expect(rpc.credentials).toBe('omit');
    expect(seen.every((s) => s.auth !== `Bearer ${LOCAL_TOKEN}`)).toBe(true);
    // Realtime connects to the home, not to the build's own Realtime.
    expect(rt.clients.slice(-1)[0].url).toBe('wss://vps.example.com/realtime/v1');
    // Paths the app never asks a home for do not leave the page.
    await expect(client.fetch('/auth/sign-in')).rejects.toThrow(/Not a path/);
    await expect(client.fetch('https://evil.example.com/api/rpc')).rejects.toThrow(/Not a link on this home/);
    await client.close();
  });

  test('a WorkOS home on the web trades its session cookie and sends credentials to its own origin', async () => {
    const seen: Seen[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        seen.push({
          url,
          auth: new Headers(init.headers).get('authorization'),
          body: null,
          credentials: init.credentials,
        });
        if (url.endsWith('/api/auth/token'))
          return Response.json({ accessToken: 'workos-access', expiresAt: Date.now() + 600_000 });
        return Response.json({ results: [{ status: 'success', value: 'cloud value' }] });
      }),
    );
    const cloud: WorkspaceHome = {
      ...VPS,
      id: 'home_cloud',
      hostType: 'cloud',
      authMode: 'workos',
      endpointUrl: 'https://me.krnl.cloud',
    };
    const env = createHomeEnv(null);
    const auth = remoteAuth(cloud, env);
    expect((await auth.check()).status).toBe('ready');
    const client = clientFor(cloud, env);
    client.setAuth(auth.fetchAccessToken);
    expect(await client.query('items:list', {})).toBe('cloud value');
    expect(seen[0]).toMatchObject({ url: 'https://me.krnl.cloud/api/auth/token', credentials: 'include' });
    expect(seen.find((s) => s.url.endsWith('/api/rpc'))).toMatchObject({
      auth: 'Bearer workos-access',
      credentials: 'include',
    });
    await client.close();
  });

  test('a remote home on the desktop goes through the native side, which holds the token', async () => {
    const calls: { command: string; args: any }[] = [];
    const bridge: NativeBridge = {
      invoke: async (command, args) => {
        calls.push({ command, args });
        if (command === 'remote_home_fetch') {
          const body = JSON.stringify({ results: [{ status: 'success', value: { file: LINK } }] });
          return { status: 200, headers: [['content-type', 'application/json']], body: btoa(body) } as any;
        }
        if (command === 'remote_home_status') return { saved: true } as any;
        return null as any;
      },
    };
    const vi_fetch = vi.fn();
    vi.stubGlobal('fetch', vi_fetch);
    const env = createHomeEnv(bridge);
    const auth = remoteAuth(VPS, env);
    expect((await auth.check()).status).toBe('ready');
    const client = clientFor(VPS, env);
    client.setAuth(auth.fetchAccessToken);
    const value = await client.query('items:get', {});
    // The page's own fetch is never used for a remote home on the desktop.
    expect(vi_fetch).not.toHaveBeenCalled();
    const sent = calls.find((c) => c.command === 'remote_home_fetch')!;
    expect(sent.args).toMatchObject({ authRef: VPS.authRef, method: 'POST', path: '/api/rpc' });
    // No bearer crosses IPC: the stand-in is dropped and the native side adds the keychain's.
    expect(sent.args.headers.map(([k]: [string]) => k)).not.toContain('authorization');
    expect(JSON.stringify(sent.args)).not.toContain(HOME_BEARER);
    // A relative file link from the home is read against the home.
    expect(value).toEqual({ file: `https://vps.example.com${LINK}` });
    // Realtime goes through the native socket too.
    expect(rt.clients.slice(-1)[0].opts.transport).toBeTypeOf('function');
    await client.close();
  });

  test("a remote home's file links are absolute on the way in and as the home gave them on the way out", async () => {
    const { seen } = servers(() => ({
      url: LINK,
      nested: [{ href: LINK }],
      other: '/api/rpc',
      external: 'https://cdn.example.com/x.png',
    }));
    const vault = memoryVault();
    await vault.save(VPS, TOKEN);
    const client = new ConvexReactClient('', { transport: directTransport(VPS, { kind: 'token', vault }) });
    client.setAuth(async () => HOME_BEARER);
    const got = await client.query('docs:get', {});
    expect(got).toEqual({
      url: `https://vps.example.com${LINK}`,
      nested: [{ href: `https://vps.example.com${LINK}` }],
      other: '/api/rpc',
      external: 'https://cdn.example.com/x.png',
    });
    expect(client.resolveUrl(LINK)).toBe(`https://vps.example.com${LINK}`);
    await client.mutation('docs:save', { blocks: [{ src: got.url }, { src: 'https://cdn.example.com/x.png' }] });
    const write = seen.filter((s) => s.url.endsWith('/api/rpc')).slice(-1)[0];
    expect(write.body.calls[0].args).toEqual({ blocks: [{ src: LINK }, { src: 'https://cdn.example.com/x.png' }] });
    await client.close();

    // The Local home's values are left exactly as they come.
    servers(() => ({ url: LINK }));
    const local = new ConvexReactClient('', { transport: localTransport('') });
    expect(await local.query('docs:get', {})).toEqual({ url: LINK });
    expect(local.resolveUrl(LINK)).toBe(LINK);
    await local.close();
  });
});

describe('switching homes', () => {
  test('closing a home lets go of its cache, channels, socket, retries and listeners, and the next home starts empty', async () => {
    let answer: (v: unknown) => void = () => {};
    const { seen } = servers((origin) => (origin === 'local' ? 'local secret' : 'vps value'));
    const local = new ConvexReactClient('');
    local.setAuth(async () => LOCAL_TOKEN);
    const changes = vi.fn();
    const off = local.subscribe('items:list', {}, changes);
    await until(() => local.current('items:list', {}).loaded);
    expect(local.current('items:list', {}).value).toBe('local secret');
    const localRt = rt.clients[0];
    expect(localRt.channels.map((c) => c.topic)).toEqual(['atlas-wL-items']);

    // A second query is on its way when the home is switched: its answer must land nowhere.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            answer = (v) => resolve(Response.json({ results: [{ status: 'success', value: v }] }));
          }),
      ),
    );
    local.subscribe('items:late', {}, changes);
    await until(() => (globalThis.fetch as any).mock.calls.length === 1);

    await local.close();
    expect(local.isClosed).toBe(true);
    expect(localRt.channels.every((c) => c.removed)).toBe(true);
    expect(localRt.disconnected).toBe(true);
    expect(local.current('items:list', {})).toEqual({ value: undefined, error: null, loaded: false });
    changes.mockClear();
    answer('late local secret');
    await settle();
    await settle();
    expect(local.current('items:late', {}).loaded).toBe(false);
    expect(changes).not.toHaveBeenCalled();

    // Nothing more goes to the closed home: no subscription, query or wake-up refresh.
    const after = vi.fn(() => Promise.resolve(Response.json({ results: [] })));
    vi.stubGlobal('fetch', after);
    expect(local.subscribe('items:list', {}, changes)).toBeTypeOf('function');
    await expect(local.query('items:list', {})).rejects.toThrow(/closed/);
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(after).not.toHaveBeenCalled();
    expect(changes).not.toHaveBeenCalled();
    off();

    // The remote home's client has never seen the local value, and asks its own server.
    const vps = servers((origin) => (origin === 'local' ? 'local secret' : 'vps value'));
    const vault = memoryVault();
    await vault.save(VPS, TOKEN);
    const remote = new ConvexReactClient('', { transport: directTransport(VPS, { kind: 'token', vault }) });
    remote.setAuth(async () => HOME_BEARER);
    expect(remote.current('items:list', {}).loaded).toBe(false);
    remote.subscribe('items:list', {}, () => {});
    await until(() => remote.current('items:list', {}).loaded);
    expect(remote.current('items:list', {}).value).toBe('vps value');
    expect(
      vps.seen.filter((s) => s.url.endsWith('/api/rpc')).every((s) => s.url.startsWith('https://vps.example.com/')),
    ).toBe(true);
    const remoteRt = rt.clients.slice(-1)[0];
    expect(remoteRt).not.toBe(localRt);
    expect(remoteRt.channels.map((c) => c.topic)).toEqual(['atlas-wR-items']);
    expect(seen.length).toBeGreaterThan(0);
    await remote.close();
  });
});
