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
    if (String(url).endsWith('/api/config')) return new Response(JSON.stringify({ realtime: { url: 'http://rt.test', key: 'k' } }));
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
    if (String(url).endsWith('/api/config')) return new Response(JSON.stringify({ realtime: { url: 'http://rt.test', key: 'k' } }));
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
