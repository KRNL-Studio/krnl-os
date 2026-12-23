import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function fakeSocket() {
  const sent: any[] = [];
  const sockets: Socket[] = [];
  class Socket {
    readyState = 0;
    onopen?: () => Promise<void>;
    onmessage?: (frame: { data: string }) => void;
    constructor() { sockets.push(this); }
    send(raw: string) { sent.push(JSON.parse(raw)); }
    close() {}
  }
  vi.stubGlobal('WebSocket', Socket);
  return { sent, socket: () => sockets[0] };
}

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

// A run is claimed as soon as the watch names it. Opening a connection for that costs a round trip or more, so the claim
// goes on the one the watch was answered on, and ahead of a question of the watch's own.
test('what an update sets going is asked first, on the connection that is open', async () => {
  const { socket } = fakeSocket();
  const asked: { what: string; from?: number }[] = [];
  let answer = () => {};
  const server = createServer(async (req, res) => {
    req.resume();
    const say = (body: unknown) => res.setHeader('Content-Type', 'application/json').end(JSON.stringify(body));
    if (req.url === '/api/config') return void say({ realtime: { url: 'https://rt.test', key: 'k' } });
    if (req.url === '/api/realtime-token') return void say({ pass: { token: 'pass', expiresAt: Date.now() + 600_000 } });
    const what = req.url === '/claim' ? 'claim' : 'watch';
    asked.push({ what, from: req.socket.remotePort });
    if (asked.length === 1) await new Promise<void>((resolve) => (answer = resolve));
    say({ results: [{ status: 'success', value: 1, deps: [] }] });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { live } = await import('../public/agent/atlas-live.mjs');
  const link = await live({ url, key: 'k' }, () => {});
  let claimed: Promise<unknown> | undefined;
  const claim = async () => {
    await null; // the runner's loop wakes
    await (await fetch(`${url}/claim`)).text();
  };
  link!.watch('agentLive:runnerWatch', {}, () => void (claimed ??= claim()), () => {});
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  await socket().onopen!(); // something changed while it was asking
  answer();
  await vi.waitFor(() => expect(asked).toHaveLength(3));
  await claimed;
  expect(asked.map((q) => q.what)).toEqual(['watch', 'claim', 'watch']);
  expect(asked[1].from).toBe(asked[0].from);
  link!.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

// Channels are private: the device joins with a pass from Atlas, and without one it polls.
test('a live connection joins private channels with its pass, and polls without one', async () => {
  const { sent, socket } = fakeSocket();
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
  socket().readyState = 1;
  await socket().onopen!();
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

test('a refused join retries with a fresh pass while watched and stops when unwatched', async () => {
  vi.useFakeTimers();
  const { sent, socket } = fakeSocket();
  let passes = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (String(url).endsWith('/api/config')) return Response.json({ realtime: { url: 'https://rt.test', key: 'k' } });
    if (String(url).endsWith('/api/realtime-token')) return Response.json({ pass: { token: `pass-${++passes}`, expiresAt: Date.now() + 600_000 } });
    return Response.json({ results: [{ status: 'success', value: 1, deps: [{ topic: 'atlas-wW1-abc', tables: ['runs'] }] }] });
  });
  const { live } = await import('../public/agent/atlas-live.mjs');
  const link = (await live({ url: 'https://hub.test', key: 'k' }, () => {}))!;
  let stop: () => void;
  await new Promise((resolve) => { stop = link.watch('agentLive:runnerWatch', {}, resolve); });
  socket().readyState = 1;
  await socket().onopen!();
  const joins = () => sent.filter((m) => m.event === 'phx_join');
  const refuse = (join: { topic: string; ref: string }) => socket().onmessage!({ data: JSON.stringify({
    event: 'phx_reply', topic: join.topic, ref: join.ref, payload: { status: 'error' },
  }) });
  refuse(joins()[0]);
  await vi.advanceTimersByTimeAsync(999);
  expect(joins()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(joins()).toHaveLength(2);
  expect(joins()[1].payload.access_token).toBe('pass-2');
  refuse(joins()[1]);
  stop!();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(joins()).toHaveLength(2);
  link.close();
});

test('a watch added while the opening socket renews its pass joins once with the renewed pass', async () => {
  const { sent, socket } = fakeSocket();
  let passes = 0;
  let renew: (response: Response) => void;
  vi.stubGlobal('fetch', async (url: string) => {
    if (String(url).endsWith('/api/config')) return Response.json({ realtime: { url: 'https://rt.test', key: 'k' } });
    if (String(url).endsWith('/api/realtime-token')) {
      if (++passes === 1) return Response.json({ pass: { token: 'old', expiresAt: Date.now() + 60_000 } });
      return new Promise<Response>((resolve) => { renew = resolve; });
    }
    return Response.json({ results: [{ status: 'success', value: 1, deps: [{ topic: 'atlas-wW1-abc', tables: ['runs'] }] }] });
  });
  const { live } = await import('../public/agent/atlas-live.mjs');
  const link = (await live({ url: 'https://hub.test', key: 'k' }, () => {}))!;
  try {
    socket().readyState = 1;
    const opening = socket().onopen!();
    await new Promise((resolve) => link.watch('agentLive:runnerWatch', {}, resolve));
    renew!(Response.json({ pass: { token: 'renewed', expiresAt: Date.now() + 600_000 } }));
    await opening;
    expect(sent.filter((m) => m.event === 'phx_join').map((m) => m.payload.access_token)).toEqual(['renewed']);
  } finally {
    link.close();
  }
});

test('an acknowledged join refreshes the read and coalesces signals while it is in flight', async () => {
  const { sent, socket } = fakeSocket();
  const topic = 'atlas-wW1-abc';
  let reads = 0;
  let finish: (() => void) | undefined;
  vi.stubGlobal('fetch', async (url: string) => {
    if (String(url).endsWith('/api/config')) return Response.json({ realtime: { url: 'https://rt.test', key: 'k' } });
    if (String(url).endsWith('/api/realtime-token')) return Response.json({ pass: { token: 'pass', expiresAt: Date.now() + 600_000 } });
    const value = ++reads;
    if (value === 2) await new Promise<void>((resolve) => { finish = resolve; });
    return Response.json({ results: [{ status: 'success', value, deps: [{ topic, tables: ['runs'] }] }] });
  });
  const { live } = await import('../public/agent/atlas-live.mjs');
  const link = (await live({ url: 'https://hub.test', key: 'k' }, () => {}))!;
  try {
    // Join after the first query, so a write between the query and the subscription has no broadcast.
    socket().readyState = 1;
    await socket().onopen!();
    const updates: unknown[] = [];
    link.watch('agentLive:runnerWatch', {}, (value: unknown) => updates.push(value));
    await vi.waitFor(() => expect(updates).toEqual([1]));
    const join = sent.find((m) => m.event === 'phx_join');
    const frame = (m: object) => socket().onmessage!({ data: JSON.stringify({ topic: join.topic, ...m }) });
    frame({ event: 'phx_reply', ref: join.ref, payload: { status: 'ok' } });
    await vi.waitFor(() => expect(reads).toBe(2));
    const broadcast = { event: 'broadcast', payload: { event: 'changed', payload: { tables: ['runs'] } } };
    frame(broadcast);
    frame(broadcast);
    expect(reads).toBe(2);
    finish!();
    await vi.waitFor(() => expect(updates).toEqual([1, 2, 3]));
    expect(sent.filter((m) => m.event === 'phx_join')).toHaveLength(1);
  } finally {
    link.close();
  }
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

test.each(['phx_error', 'phx_close'])('a channel %s rejoins while the socket stays open', async (event) => {
  vi.useFakeTimers();
  const { sent, socket } = fakeSocket();
  const topic = 'atlas-wW1-abc';
  let passes = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/api/config')) return Response.json({ realtime: { url: 'https://rt.test', key: 'k' } });
    if (url.endsWith('/api/realtime-token')) return Response.json({ pass: { token: `pass-${++passes}`, expiresAt: Date.now() + 600_000 } });
    return Response.json({ results: [{ status: 'success', value: 1, deps: [{ topic, tables: ['runs'] }] }] });
  });
  const { live } = await import('../public/agent/atlas-live.mjs');
  const link = (await live({ url: 'https://hub.test', key: 'k' }))!;
  try {
    socket().readyState = 1;
    await socket().onopen!();
    await new Promise((resolve) => link.watch('agentLive:runnerWatch', {}, resolve));
    const joins = () => sent.filter((m) => m.event === 'phx_join');
    const join = joins()[0];
    const frame = (message: object) => socket().onmessage!({ data: JSON.stringify({ topic: join.topic, ...message }) });
    frame({ event: 'phx_reply', ref: join.ref, payload: { status: 'ok' } });
    frame({ event, join_ref: 'old' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(joins()).toHaveLength(1);

    frame(event === 'phx_error' ? { event, join_ref: join.ref } : { event, ref: null });
    await vi.advanceTimersByTimeAsync(1000);
    expect(joins()).toHaveLength(2);
    expect(joins()[1].payload.access_token).toBe('pass-2');
    expect(joins()[1].ref).not.toBe(join.ref);
  } finally {
    link.close();
  }
});

test('a second watch catches up when its first read predates a broadcast on an already joined topic', async () => {
  const { sent, socket } = fakeSocket();
  const topic = 'atlas-wW1-abc';
  let value = 1;
  let release: (() => void) | undefined;
  const read = { a: 0, b: 0 };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/config')) return Response.json({ realtime: { url: 'https://rt.test', key: 'k' } });
    if (url.endsWith('/api/realtime-token')) return Response.json({ pass: { token: 'pass', expiresAt: Date.now() + 600_000 } });
    const watch = JSON.parse(String(init!.body)).calls[0].args.watch as keyof typeof read;
    const snapshot = value;
    if (++read[watch] === 1 && watch === 'b') await new Promise<void>((resolve) => { release = resolve; });
    return Response.json({ results: [{ status: 'success', value: snapshot, deps: [{ topic, tables: ['runs'] }] }] });
  });
  const { live } = await import('../public/agent/atlas-live.mjs');
  const link = (await live({ url: 'https://hub.test', key: 'k' }))!;
  try {
    socket().readyState = 1;
    await socket().onopen!();
    await new Promise((resolve) => link.watch('agentLive:runnerWatch', { watch: 'a' }, resolve));
    const joins = () => sent.filter((m) => m.event === 'phx_join');
    const join = joins()[0];
    const frame = (message: object) => socket().onmessage!({ data: JSON.stringify({ topic: join.topic, ...message }) });
    frame({ event: 'phx_reply', ref: join.ref, payload: { status: 'ok' } });
    const seen: unknown[] = [];
    link.watch('agentLive:runnerWatch', { watch: 'b' }, (result: unknown) => seen.push(result));
    await vi.waitFor(() => expect(release).toBeDefined());
    value = 2;
    frame({ event: 'broadcast', payload: { event: 'changed', payload: { tables: ['runs'] } } });
    release!();
    await vi.waitFor(() => expect(seen).toEqual([1, 2]));
    expect(joins()).toHaveLength(1);
  } finally {
    link.close();
  }
});
