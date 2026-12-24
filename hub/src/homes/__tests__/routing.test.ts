// @vitest-environment happy-dom
// The backend client on one home at a time: where each request goes and with which sign-in, how a remote
// home's file links are read and written, and that closing a client (switching homes) leaves nothing of
// that home behind: no cached query, no Realtime channel or socket, no late answer, no listener.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { convexToJson } from 'convex/values';
import { CLOSED, CLOSED_UNCERTAIN, ConvexReactClient, HomeClosedError } from '../../backend/client';
import { postBye } from '../../backend/farewell';
import { HOME_BEARER, localTransport, nativeTransport, remotePath } from '../transport';
import type { WorkspaceHome } from '../types';
import { clientFor, createHomeEnv, remoteAuth } from '../connection';
import { isLinkKey } from '../links';
import { fakeNative, type FakeNative } from './fakes';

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

/** The native side with VPS's token saved and accepted, answering RPC with `value`. */
function nativeWithVps(value: FakeNative['value'] = () => null): FakeNative {
  const native = fakeNative();
  native.records.set(VPS.authRef!, { endpoint: VPS.endpointUrl, token: TOKEN });
  native.accepted.add(TOKEN);
  native.value = value;
  return native;
}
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
    client.whenLive(() => () => {});
    await vi.waitFor(() => expect(rt.clients[0].url).toBe('ws://127.0.0.1:4321/realtime/v1'));
    await client.close();

    servers(() => 'x');
    const based = new ConvexReactClient('https://api.example.com/');
    await based.query('items:list', {});
    expect((globalThis.fetch as any).mock.calls[0][0]).toBe('https://api.example.com/api/rpc');
    await based.close();
  });

  test('a remote home goes through the native side, which holds the token, naming its address every time', async () => {
    const native = nativeWithVps(() => ({ url: LINK }));
    const pageFetch = vi.fn();
    vi.stubGlobal('fetch', pageFetch);
    const env = createHomeEnv(native);
    const auth = remoteAuth(VPS, env);
    expect((await auth.check()).status).toBe('ready');
    const client = clientFor(VPS, env);
    client.setAuth(auth.fetchAccessToken);
    const value = await client.query('items:get', {});
    // The page's own fetch is never used for a remote home.
    expect(pageFetch).not.toHaveBeenCalled();
    const sent = native.calls.find((c) => c.command === 'remote_home_fetch')!;
    expect(sent.args).toMatchObject({
      authRef: VPS.authRef,
      endpoint: VPS.endpointUrl,
      method: 'POST',
      path: '/api/rpc',
    });
    // No bearer crosses IPC: the stand-in is dropped and the native side adds the keychain's.
    expect(sent.args.headers.map(([k]: [string]) => k)).not.toContain('authorization');
    expect(JSON.stringify(sent.args)).not.toContain(HOME_BEARER);
    // Every native call for the home names its address (#5).
    for (const call of native.calls.filter((c) => c.args.authRef))
      expect(call.args.endpoint, call.command).toBe(VPS.endpointUrl);
    // A relative file link from the home is read against the home.
    expect(value).toEqual({ url: `https://vps.example.com${LINK}` });
    // Realtime goes through the native socket too, and its open names the page and the address.
    client.whenLive(() => () => {});
    await vi.waitFor(() => expect(rt.clients).toHaveLength(1));
    const Socket = rt.clients[0].opts.transport as new (url: string) => unknown;
    expect(Socket).toBeTypeOf('function');
    new Socket('wss://vps.example.com/realtime/v1/websocket?vsn=2.0.0');
    await settle();
    const open = native.calls.find((c) => c.command === 'remote_home_socket_open')!;
    expect(open.args).toMatchObject({ authRef: VPS.authRef, endpoint: VPS.endpointUrl });
    expect(open.args.page).toMatch(/^page_[0-9a-f]{32}$/);
    await client.close();
  });

  test('a remote home is asked only for the paths and methods the app uses, checked before they leave (#6)', async () => {
    const native = nativeWithVps();
    const client = clientFor(VPS, createHomeEnv(native));
    for (const refused of [
      '/auth/sign-in',
      '/realtime/v1/api/broadcast',
      '/api/mcp',
      '/api/storage/%2e%2e/rpc',
      '/api/storage/a%2fb',
      '/api/storage/a\\b',
      '/api/storage/a\u0000b',
      '/api/storage/a?x=%0d%0a',
      '/api/storage/../rpc',
      '/api/rpc#x',
    ])
      await expect(client.fetch(refused), refused).rejects.toThrow(TypeError);
    await expect(client.fetch('/api/rpc', { method: 'GET' })).rejects.toThrow(/method GET/);
    await expect(client.fetch('/api/storage/abc?storageId=x', { method: 'DELETE' })).rejects.toThrow(/method DELETE/);
    await expect(client.fetch('https://evil.example.com/api/rpc')).rejects.toThrow(/Not a link on this home/);
    expect(native.calls.filter((c) => c.command === 'remote_home_fetch')).toHaveLength(0);
    expect(remotePath('/api/storage/upload?token=a', 'POST')).toBe('/api/storage/upload?token=a');
    expect(remotePath('/api/attachments/u1/chunk/0', 'PUT')).toBe('/api/attachments/u1/chunk/0');
    await client.close();
  });

  test("the desktop app reaches the person's other spaces on KRNL Cloud, and only by a space's own id", () => {
    const space = '/api/spaces/0b9f4c1e-7a52-4d0e-9c57-3f1a2b4c5d6e';
    for (const [path, ...methods] of [
      ['/api/spaces', 'GET'],
      ['/api/spaces/ais', 'GET', 'POST'],
      [`${space}/rpc`, 'POST'],
    ])
      for (const method of ['GET', 'POST', 'PUT', 'DELETE'])
        if (methods.includes(method)) expect(remotePath(path, method)).toBe(path);
        else expect(() => remotePath(path, method), `${method} ${path}`).toThrow(/is not sent to this path/);
    for (const other of [space, `${space}/files`, `${space}/rpc/x`, `${space.toUpperCase()}/rpc`, '/api/spaces/x/rpc'])
      expect(() => remotePath(other, 'POST'), other).toThrow(/Not a path the app asks/);
  });

  test("a remote home's file link fields are absolute on the way in and as the home gave them on the way out (#10)", async () => {
    const native = nativeWithVps((_, call) =>
      call.path === 'media:url'
        ? LINK
        : {
            url: LINK,
            nested: [{ href: LINK }],
            imageUrl: LINK,
            // Text that happens to look like a link is not a link field.
            title: LINK,
            tags: [LINK],
            other: '/api/rpc',
            external: 'https://cdn.example.com/x.png',
          },
    );
    const client = clientFor(VPS, createHomeEnv(native));
    client.setAuth(async () => HOME_BEARER);
    const got = await client.query('docs:get', {});
    expect(got).toEqual({
      url: `https://vps.example.com${LINK}`,
      nested: [{ href: `https://vps.example.com${LINK}` }],
      imageUrl: `https://vps.example.com${LINK}`,
      title: LINK,
      tags: [LINK],
      other: '/api/rpc',
      external: 'https://cdn.example.com/x.png',
    });
    // An answer that is a link, whole, is one.
    expect(await client.query('media:url', {})).toBe(`https://vps.example.com${LINK}`);
    expect(client.resolveUrl(LINK)).toBe(`https://vps.example.com${LINK}`);
    await client.mutation('docs:save', {
      blocks: [{ src: got.url }, { src: 'https://cdn.example.com/x.png' }],
      note: got.url,
    });
    const write = native.calls.filter((c) => c.command === 'remote_home_fetch').slice(-1)[0];
    const args = JSON.parse(decodeURIComponent(escape(atob(write.args.body)))).calls[0].args;
    expect(args).toEqual({
      blocks: [{ src: LINK }, { src: 'https://cdn.example.com/x.png' }],
      note: `https://vps.example.com${LINK}`,
    });
    expect(['url', 'src', 'href', 'imageUrl', 'downloadUrl'].every(isLinkKey)).toBe(true);
    expect(['title', 'body', 'urls', 'name'].some(isLinkKey)).toBe(false);
    await client.close();

    // The Local home's values are left exactly as they come.
    servers(() => ({ url: LINK }));
    const local = new ConvexReactClient('', { transport: localTransport('') });
    expect(await local.query('docs:get', {})).toEqual({ url: LINK });
    expect(local.resolveUrl(LINK)).toBe(LINK);
    await local.close();
  });

  test("presence's farewell to a remote home is signed with the Realtime pass, through the native side (#8)", async () => {
    const native = nativeWithVps();
    const transport = nativeTransport(VPS, native);
    const pageFetch = vi.fn(() => Promise.resolve(new Response(null, { status: 202 })));
    vi.stubGlobal('fetch', pageFetch);
    const realtime = { accessTokenValue: 'realtime-pass-0123456789', apiKey: 'local' } as any;
    const channel = {
      subTopic: 'presence:w1',
      broadcastEndpointURL: 'https://vps.example.com/realtime/v1/api/broadcast',
    } as any;
    postBye(realtime, channel, { userId: 'u1' }, transport);
    await settle();
    const sent = native.calls.find((c) => c.command === 'remote_home_broadcast')!;
    expect(sent.args).toMatchObject({
      authRef: VPS.authRef,
      endpoint: VPS.endpointUrl,
      pass: 'realtime-pass-0123456789',
    });
    expect(JSON.parse(sent.args.body)).toEqual({
      messages: [{ topic: 'presence:w1', event: 'bye', payload: { userId: 'u1' }, private: true }],
    });
    expect(native.calls.some((c) => c.command === 'remote_home_fetch')).toBe(false);
    expect(pageFetch).not.toHaveBeenCalled();

    // The Local home's is the browser's own request, as it always was.
    postBye(
      realtime,
      { ...channel, broadcastEndpointURL: 'http://127.0.0.1:4321/realtime/v1/api/broadcast' },
      {},
      localTransport(''),
    );
    expect(pageFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4321/realtime/v1/api/broadcast',
      expect.objectContaining({ keepalive: true }),
    );
  });
});

describe("a remote home's sign-in (#12)", () => {
  test('no token, a refused token, an unreachable server and a ready one are told apart', async () => {
    const native = fakeNative();
    const env = createHomeEnv(native);
    expect((await remoteAuth(VPS, env).check()).status).toBe('needs-token');

    native.records.set(VPS.authRef!, { endpoint: VPS.endpointUrl, token: TOKEN });
    // A token saved for another address is not this home's.
    expect((await remoteAuth({ ...VPS, endpointUrl: 'https://evil.example.com' }, env).check()).status).toBe(
      'needs-token',
    );
    // Saved, but the server refuses it: the gate asks for a new one, it does not just say "ready".
    const refused = await remoteAuth(VPS, env).check();
    expect(refused).toMatchObject({ status: 'auth-invalid' });
    const probe = native.calls.filter((c) => c.command === 'remote_home_probe').slice(-1)[0];
    expect(probe.args).toEqual({ endpoint: VPS.endpointUrl, token: null, authRef: VPS.authRef });

    native.health.set(VPS.endpointUrl, { ok: false, kind: 'unreachable', message: 'Could not reach the server.' });
    expect(await remoteAuth(VPS, env).check()).toEqual({ status: 'offline', message: 'Could not reach the server.' });
    native.health.clear();
    native.accepted.add(TOKEN);
    expect((await remoteAuth(VPS, env).check()).status).toBe('ready');

    const workos = await remoteAuth({ ...VPS, authMode: 'workos' }, env).check();
    expect(workos.status).toBe('ready');
    native.accepted.clear();
    expect((await remoteAuth({ ...VPS, authMode: 'workos' }, env).check()).status).toBe('needs-browser');
  });

  test('a token revoked while the home is open opens the gate on the next 401', async () => {
    const native = nativeWithVps(() => 'ok');
    const env = createHomeEnv(native);
    const auth = remoteAuth(VPS, env);
    await auth.check();
    const client = clientFor(VPS, env);
    client.setAuth(auth.fetchAccessToken);
    expect(await client.query('items:list', {})).toBe('ok');
    native.accepted.clear();
    await expect(client.query('items:other', {})).rejects.toThrow(/Unauthenticated/);
    expect(auth.get().status).toBe('auth-invalid');
    await client.close();
  });
});

describe('switching homes', () => {
  test('a call to a closed client, or one on its way when it closed, is refused, saying whether it was sent (#9)', async () => {
    let answer: () => void = () => {};
    const native = nativeWithVps(() => 'late');
    const env = createHomeEnv(native);
    const client = clientFor(VPS, env);
    client.setAuth(async () => HOME_BEARER);
    const invoke = native.invoke;
    // The home's answer to the next request waits.
    native.invoke = (command, args) =>
      command === 'remote_home_fetch'
        ? new Promise((resolve) => (answer = () => resolve(invoke(command, args))))
        : invoke(command, args);
    const transport = nativeTransport(VPS, native);
    (client as any).transport.fetch = transport.fetch;
    const written = client.mutation('items:add', { name: 'x' });
    await settle();
    await settle();
    let aborted = false;
    client.signal.addEventListener('abort', () => (aborted = true));
    await client.close();
    expect(aborted).toBe(true);
    answer();
    const error = await written.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HomeClosedError);
    expect((error as HomeClosedError).code).toBe(CLOSED_UNCERTAIN);
    expect((error as Error).message).toMatch(/may or may not have been saved/);

    const unsent = await client.mutation('items:add', {}).catch((e: unknown) => e);
    expect((unsent as HomeClosedError).code).toBe(CLOSED);
    expect((unsent as Error).message).toMatch(/before this was sent/);
    await expect(client.fetch('/api/storage/abc')).rejects.toBeInstanceOf(HomeClosedError);
  });

  test('a request on its way through a remote home stops when that home closes', async () => {
    const native = nativeWithVps();
    native.invoke = () => new Promise(() => {});
    const client = clientFor(VPS, createHomeEnv(native));
    const download = client.fetch('/api/storage/abc?storageId=x');
    const closes: string[] = [];
    client.onClose(() => closes.push('closed'));
    await client.close();
    await expect(download).rejects.toBeInstanceOf(HomeClosedError);
    expect(closes).toEqual(['closed']);
    // Asking after it closed runs at once.
    client.onClose(() => closes.push('late'));
    expect(closes).toEqual(['closed', 'late']);
  });

  test('closing a home cancels its calls still waiting on the native side, so none is sent after (R2 #5)', async () => {
    const native = nativeWithVps(() => 'saved');
    native.holdFetches = true;
    const client = clientFor(VPS, createHomeEnv(native));
    client.setAuth(async () => HOME_BEARER);
    const written = client.mutation('items:add', { name: 'after close?' });
    const chunk = client.fetch('/api/storage/upload', { method: 'POST', body: 'chunk' });
    await until(() => native.heldFetches.length === 2);
    const asked = native.calls.filter((c) => c.command === 'remote_home_fetch').map((c) => c.args.request as string);
    expect(new Set(asked).size).toBe(2);
    await client.close();
    // Each call is cancelled by its own id, for this page.
    const cancels = native.calls.filter((c) => c.command === 'remote_home_cancel').map((c) => c.args);
    expect(cancels.map((c) => c.request).sort()).toEqual([...asked].sort());
    expect(cancels.every((c) => /^page_[0-9a-f]{32}$/.test(c.page))).toBe(true);
    // The native side lets the waiting calls go: they are refused, and nothing reaches the server.
    for (const go of native.heldFetches) go();
    await expect(written).rejects.toBeInstanceOf(HomeClosedError);
    await expect(chunk).rejects.toBeInstanceOf(HomeClosedError);
    await settle();
    expect(native.sent).toEqual([]);
  });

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
    await expect(local.query('items:list', {})).rejects.toBeInstanceOf(HomeClosedError);
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(after).not.toHaveBeenCalled();
    expect(changes).not.toHaveBeenCalled();
    off();

    // The remote home's client has never seen the local value, and asks its own server.
    const native = nativeWithVps(() => 'vps value');
    const pageFetch = vi.fn();
    vi.stubGlobal('fetch', pageFetch);
    const remote = clientFor(VPS, createHomeEnv(native));
    remote.setAuth(async () => HOME_BEARER);
    expect(remote.current('items:list', {}).loaded).toBe(false);
    remote.subscribe('items:list', {}, () => {});
    await until(() => remote.current('items:list', {}).loaded);
    expect(remote.current('items:list', {}).value).toBe('vps value');
    expect(pageFetch).not.toHaveBeenCalled();
    expect(
      native.calls.filter((c) => c.command === 'remote_home_fetch').every((c) => c.args.endpoint === VPS.endpointUrl),
    ).toBe(true);
    const remoteRt = rt.clients.slice(-1)[0];
    expect(remoteRt).not.toBe(localRt);
    expect(remoteRt.channels.map((c) => c.topic)).toEqual(['atlas-wR-items']);
    expect(seen.length).toBeGreaterThan(0);
    await remote.close();
  });

  test('settled native fetches detach abort listeners and send zero late cancels on close (R3 #5)', async () => {
    const native = nativeWithVps(() => 'ok');
    const transport = nativeTransport(VPS, native);
    const controller = new AbortController();
    for (let i = 0; i < 64; i++) {
      const res = await transport.fetch('/api/rpc', {
        method: 'POST',
        body: JSON.stringify({ calls: [{ kind: 'query', path: 'items:list', args: {} }] }),
        signal: controller.signal,
      });
      expect(res.ok).toBe(true);
    }
    controller.abort();
    await settle();
    expect(native.calls.filter((c) => c.command === 'remote_home_cancel')).toHaveLength(0);
  });
});
