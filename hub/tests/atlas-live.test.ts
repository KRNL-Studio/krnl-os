import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

// A watch whose first query fails has no topics to hear, so nothing would wake it: it must ask again (AG-16).
test('a live watch whose first query fails asks again', async () => {
  // The socket never opens here: the test only exercises the queries the watch makes.
  vi.stubGlobal('WebSocket', class {
    readyState = 0;
    send() {}
    close() {}
  });
  let queries = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (String(url).endsWith('/api/config')) return new Response(JSON.stringify({ realtime: { url: 'https://rt.test', key: 'k' } }));
    if (String(url).endsWith('/api/realtime-token')) return new Response(JSON.stringify({ pass: { token: 'pass', expiresAt: Date.now() + 600_000 } }));
    queries += 1;
    if (queries === 1) return new Response('unavailable', { status: 500 });
    return new Response(JSON.stringify({ results: [{ status: 'success', value: { n: 1 }, deps: [] }] }));
  });
  const { live } = await import('../public/agent/atlas-live.mjs');
  const link = await live({ url: 'http://hub.test', key: 'k' }, () => {});
  expect(link).toBeTruthy();
  const value = await new Promise((resolve) => {
    link!.watch('agentLive:feed', {}, (v: unknown) => resolve(v), () => {});
  });
  expect(value).toEqual({ n: 1 });
  expect(queries).toBe(2);
  link!.close();
}, 20_000);

// Channels are private: the device joins with a pass from Atlas, and without one it polls.
test('a live connection joins private channels with its pass, and polls without one', async () => {
  const sent: any[] = [];
  let socket: any = null;
  vi.stubGlobal('WebSocket', class {
    readyState = 0;
    onopen: (() => unknown) | null = null;
    constructor() {
      socket = this;
    }
    send(raw: string) {
      sent.push(JSON.parse(raw));
    }
    close() {}
  });
  let passes = true;
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/api/config')) return new Response(JSON.stringify({ realtime: { url: 'https://rt.test', key: 'k' } }));
    if (String(url).endsWith('/api/realtime-token')) {
      asked.push(new Headers(init?.headers).get('authorization') ?? '');
      return passes ? new Response(JSON.stringify({ pass: { token: 'pass-1', expiresAt: Date.now() + 600_000 } })) : new Response('{}', { status: 401 });
    }
    return new Response(JSON.stringify({ results: [{ status: 'success', value: 1, deps: [{ topic: 'atlas-wW1-abc', tables: ['runs'] }] }] }));
  });
  const { live } = await import('../public/agent/atlas-live.mjs');
  const link = await live({ url: 'http://hub.test', key: 'atlas_device_key' }, () => {});
  expect(asked).toEqual(['Bearer atlas_device_key']);
  await new Promise((resolve) => link!.watch('agentLive:runnerWatch', {}, resolve, () => {}));
  socket.readyState = 1;
  await socket.onopen();
  const join = sent.find((m) => m.event === 'phx_join');
  expect(join.topic).toBe('realtime:atlas-wW1-abc');
  expect(join.payload.config.private).toBe(true);
  expect(join.payload.access_token).toBe('pass-1');
  link!.close();

  passes = false;
  const none = await live({ url: 'http://hub.test', key: 'atlas_revoked' }, () => {});
  expect(none).toBeNull();
}, 20_000);

// The pass goes over https, or in the clear only to the host the key already goes to in the clear (KOB-505).
test('a pass is not sent in the clear to another host', async () => {
  const { live, maySendPass } = await import('../public/agent/atlas-live.mjs');
  expect(maySendPass('https://hub.test', 'https://rt.test')).toBe(true);
  expect(maySendPass('https://hub.test', 'wss://rt.test')).toBe(true);
  expect(maySendPass('http://127.0.0.1:8787', 'http://127.0.0.1:54321')).toBe(true);
  expect(maySendPass('http://hub.test', 'ws://hub.test:4000')).toBe(true);
  expect(maySendPass('http://hub.test', 'http://rt.test')).toBe(false);
  expect(maySendPass('https://hub.test', 'http://hub.test')).toBe(false);
  expect(maySendPass('https://hub.test', 'ftp://hub.test')).toBe(false);
  expect(maySendPass('https://hub.test', 'not a url')).toBe(false);

  vi.stubGlobal('WebSocket', class {
    constructor() {
      throw new Error('no socket may open');
    }
  });
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    asked.push(new URL(String(url)).pathname);
    return new Response(JSON.stringify({ realtime: { url: 'http://elsewhere.test', key: 'k' } }));
  });
  const said: string[] = [];
  expect(await live({ url: 'https://hub.test', key: 'atlas_device_key' }, (m: string) => said.push(m))).toBeNull();
  // The pass was never asked for, so it could not be sent.
  expect(asked).toEqual(['/api/config']);
  expect(said).toEqual(["this KRNL OS server's live updates are not over https; polling instead"]);
});

test('no call follows a redirect', async () => {
  vi.stubGlobal('WebSocket', class {
    readyState = 0;
    send() {}
    close() {}
  });
  const modes: Record<string, unknown> = {};
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    modes[path] = init?.redirect;
    if (path === '/api/config') return new Response(JSON.stringify({ realtime: { url: 'https://rt.test', key: 'k' } }));
    if (path === '/api/realtime-token') return new Response(JSON.stringify({ pass: { token: 'pass', expiresAt: Date.now() + 600_000 } }));
    return new Response(JSON.stringify({ results: [{ status: 'success', value: 1, deps: [] }] }));
  });
  const { live } = await import('../public/agent/atlas-live.mjs');
  const link = await live({ url: 'https://hub.test', key: 'k' }, () => {});
  await new Promise((resolve) => link!.watch('agentLive:feed', {}, resolve, () => {}));
  expect(modes).toEqual({ '/api/config': 'error', '/api/realtime-token': 'error', '/api/rpc': 'error' });
  link!.close();
});
