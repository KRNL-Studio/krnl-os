// The browser client's transport on the real engine: a lost response must not run a write
// twice, a dropped connection must not throw into the page, writes keep their order, and a
// subscription that comes up late still picks up what it missed. Only HTTP and Realtime are replaced.
import { afterEach, expect, test, vi } from 'vitest';
import { convexToJson, jsonToConvex } from 'convex/values';
import { api } from '../convex/_generated/api';
import { ConvexReactClient, nameOf } from '../src/backend/client';
import { depsOf, pathOf, runMutation, runQuery, writesOf } from '../server/engine/runtime';
import { setup, signIn } from './setup';

// Each channel's status listener, so a test decides when a subscription becomes live.
const statusOf = vi.hoisted(() => new Map<string, (status: string) => void>());
vi.mock('@supabase/realtime-js', () => ({
  REALTIME_SUBSCRIBE_STATES: { SUBSCRIBED: 'SUBSCRIBED' },
  RealtimeClient: class {
    channel(topic: string) {
      return {
        on() {
          return this;
        },
        subscribe(callback: (status: string) => void) {
          statusOf.set(topic, callback);
        },
      };
    }
    setAuth() {
      return Promise.resolve();
    }
    removeChannel() {}
    disconnect() {}
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  statusOf.clear();
});

/** `receipts`: the server keeps write receipts and says so, as /api/rpc does. */
async function world({ receipts = false } = {}) {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'ROG Coordination' });
  const requests: string[] = [];
  // The server, as /api/rpc runs it: every call in its own root.
  const serve = async (_url: unknown, init: any) => {
    const { calls } = JSON.parse(init.body as string);
    const results = [];
    for (const call of calls) {
      requests.push(call.path);
      await owner.withEngine(async (root) => {
        const args = jsonToConvex(call.args) as Record<string, any>;
        const receipt = receipts && call.opId ? { owner: root.identity!.tokenIdentifier, opId: call.opId as string } : undefined;
        const value = call.kind === 'query' ? await runQuery(root, pathOf(call.path), args) : await runMutation(root, pathOf(call.path), args, undefined, receipt);
        results.push({ status: 'success', value: convexToJson(value), deps: await depsOf(root), writes: await writesOf(root) });
      });
    }
    return Response.json(receipts ? { results, receipts: true } : { results });
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(serve as any);
  const client = new ConvexReactClient('', { realtimeUrl: 'https://realtime.test', realtimeKey: 'test' });
  return { t, owner, workspaceId, projectId, client, requests, serve };
}

test('a write whose response is lost is not sent again to a server without receipts', async () => {
  const { workspaceId, client, requests, serve } = await world();
  const name = nameOf(api.channels.create);
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    await serve(url, init); // the server commits the write...
    throw new TypeError('Failed to fetch'); // ...and the response never arrives
  });
  await expect(client.mutation(api.channels.create, { workspaceId, name: 'Once' })).rejects.toThrow(/may or may not/);
  expect(requests.filter((p) => p === name)).toHaveLength(1);
  await client.close();
});

test('with receipts, a write whose response is lost is sent again and runs once', async () => {
  const { t, workspaceId, client, requests, serve } = await world({ receipts: true });
  const name = nameOf(api.channels.create);
  await client.query(api.workspaces.mine, {}); // the server says it keeps receipts
  const ids: string[] = [];
  let lost = 1;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    ids.push(JSON.parse(init!.body as string).calls[0].opId);
    const response = await serve(url, init); // the server commits the write...
    if (lost-- > 0) throw new TypeError('Failed to fetch'); // ...and the first response never arrives
    return response;
  });
  const channelId = await client.mutation(api.channels.create, { workspaceId, name: 'Twice' });
  expect(requests.filter((p) => p === name)).toHaveLength(2);
  expect(new Set(ids).size).toBe(1);
  const channels = await t.run(async (ctx) => (await ctx.db.query('channels').take(1000)).filter((c) => c.workspaceId === workspaceId && c.name !== 'general'));
  expect(channels.map((c) => c._id)).toEqual([channelId]);
  await client.close();
});

test('a lost write refused on resend because the sign-in ran out says it may have been saved', async () => {
  const { workspaceId, client, requests, serve } = await world({ receipts: true });
  const name = nameOf(api.channels.create);
  await client.query(api.workspaces.mine, {}); // the server says it keeps receipts
  let first = true;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (first) {
      first = false;
      await serve(url, init); // the server commits the write...
      throw new TypeError('Failed to fetch'); // ...and the response never arrives
    }
    return new Response('{}', { status: 401 }); // every resend: signed out
  });
  await expect(client.mutation(api.channels.create, { workspaceId, name: 'Saved?' })).rejects.toThrow(/signed out before the server confirmed/);
  expect(requests.filter((p) => p === name)).toHaveLength(1);
  await client.close();
});

test('after a rollback to a server without receipts, a lost write is not sent again', async () => {
  const { workspaceId, projectId, client, requests, serve } = await world({ receipts: true });
  const name = nameOf(api.channels.create);
  await client.query(api.workspaces.mine, {}); // the new server says it keeps receipts
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const { results } = (await (await serve(url, init)).json()) as { results: unknown[] };
    if (JSON.parse(init!.body as string).calls[0].kind === 'query') return Response.json({ results }); // the old server is back
    throw new TypeError('Failed to fetch'); // it commits the write, and the response never arrives
  });
  await client.query(api.issues.list, { projectId });
  await expect(client.mutation(api.channels.create, { workspaceId, name: 'Once only' })).rejects.toThrow(/may or may not/);
  expect(requests.filter((p) => p === name)).toHaveLength(1);
  await client.close();
});

test('a request that never answers ends in an error, and the writes behind it still go out (KOB-34)', async () => {
  const { t, workspaceId, client, serve } = await world();
  // The first request stalls until its own timeout fires; later ones are answered.
  const stalled = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(stalled.signal);
  let first = true;
  vi.mocked(fetch).mockImplementation((url, init) => {
    if (!first) return serve(url, init);
    first = false;
    return new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
  });
  const hung = client.mutation(api.channels.create, { workspaceId, name: 'Hung' });
  const behind = client.mutation(api.channels.create, { workspaceId, name: 'Behind' });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  stalled.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  await expect(hung).rejects.toThrow(/may or may not/);
  await behind;
  const names = await t.run(async (ctx) => (await ctx.db.query('channels').take(10)).map((c) => c.name));
  expect(names).toContain('behind');
  expect(names).not.toContain('hung');
});

test('a write made as the page closes asks the browser to keep the request alive', async () => {
  const { workspaceId, client, serve } = await world();
  const kept: (boolean | undefined)[] = [];
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (JSON.parse(init!.body as string).calls[0].kind === 'mutation') kept.push(init!.keepalive);
    return serve(url, init);
  });
  await client.mutation(api.channels.create, { workspaceId, name: 'Closing' }, { keepalive: true });
  await client.mutation(api.channels.create, { workspaceId, name: 'Staying' });
  expect(kept).toEqual([true, undefined]);
  await client.close();
});

test('a query that loses one response is sent again', async () => {
  const { projectId, client, serve } = await world();
  let failures = 1;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (failures-- > 0) throw new TypeError('Failed to fetch');
    return serve(url, init);
  });
  await expect(client.query(api.issues.list, { projectId })).resolves.toMatchObject({ rows: [] });
  await client.close();
});

test('a dropped connection shows no error and the query loads again when it returns', async () => {
  const { projectId, client, serve } = await world();
  const query = nameOf(api.issues.list);
  const args = { projectId };
  let down = true;
  let attempts = 0;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    attempts++;
    if (down) throw new TypeError('Failed to fetch');
    return serve(url, init);
  });
  const off = client.subscribe(query, args, () => {});
  await expect.poll(() => attempts, { timeout: 10_000 }).toBeGreaterThanOrEqual(4);
  // Nothing is thrown into the UI: the query is simply not loaded yet.
  expect(client.current(query, args).error).toBeNull();
  expect(client.current(query, args).loaded).toBe(false);
  down = false;
  await expect.poll(() => client.current(query, args).loaded, { timeout: 10_000 }).toBe(true);
  off();
  await client.close();
});

test('a query refused for too many requests shows no error and loads again after a pause', async () => {
  const { projectId, client, serve } = await world();
  const query = nameOf(api.issues.list);
  const args = { projectId };
  let refusals = 2;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (refusals-- > 0) {
      const { calls } = JSON.parse((init as RequestInit).body as string);
      const results = calls.map(() => ({ status: 'error', errorMessage: 'Too many requests. Wait a moment and try again.', code: 'rate_limited' }));
      return Response.json({ results }, { status: 429, headers: { 'retry-after': '1' } });
    }
    return serve(url, init);
  });
  const off = client.subscribe(query, args, () => {});
  await expect.poll(() => refusals, { timeout: 10_000 }).toBeLessThanOrEqual(0);
  // A board open in several tabs can go over the limit for a moment (KOB-109); the page must not fall over.
  expect(client.current(query, args).error).toBeNull();
  await expect.poll(() => client.current(query, args).loaded, { timeout: 10_000 }).toBe(true);
  expect(client.current(query, args).error).toBeNull();
  off();
  await client.close();
});

test('writes reach the server one at a time, in the order they were made', async () => {
  const { owner, projectId, client, serve } = await world();
  const { id: issueId } = await owner.mutation(api.issues.create, { projectId, title: 'Priority' });
  const gate = Promise.withResolvers<void>();
  const order: string[] = [];
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const title = JSON.parse(init!.body as string).calls[0].args.title;
    order.push(`start ${title}`);
    const response = await serve(url, init);
    if (title === 'first') await gate.promise; // the earlier write's response is slow
    order.push(`end ${title}`);
    return response;
  });
  const first = client.mutation(api.issues.update, { issueId, title: 'first' });
  const second = client.mutation(api.issues.update, { issueId, title: 'second' });
  await new Promise((r) => setTimeout(r, 200));
  expect(order).toEqual(['start first']);
  gate.resolve();
  await Promise.all([first, second]);
  expect(order).toEqual(['start first', 'end first', 'start second', 'end second']);
  await client.close();
});

test('a write made before a subscription is live still reaches an open query', async () => {
  const { t, owner, projectId, client } = await world();
  const query = nameOf(api.issues.list);
  const args = { projectId };
  const off = client.subscribe(query, args, () => {});
  await expect.poll(() => client.current(query, args).loaded, { timeout: 10_000 }).toBe(true);
  expect(client.current(query, args).value.rows).toEqual([]);
  // The topic is joined but not yet live: a write now is never broadcast to this client.
  t.notices.length = 0;
  await owner.mutation(api.issues.create, { projectId, title: 'Missed broadcast' });
  for (const onStatus of statusOf.values()) onStatus('SUBSCRIBED');
  await expect.poll(() => client.current(query, args).value.rows.length, { timeout: 10_000 }).toBe(1);
  off();
  await client.close();
});

test.each([
  ['whatChanged:command', {
    command: 'entry.create',
    args: { title: 'Saved once', sources: [{ type: 'manual', label: 'Recorded in KRNL OS' }] },
  }],
  ['whatChanged:enable', { workspaceId: 'release-workspace', slug: 'saved-once' }],
  ['whatChanged:unlink', { productId: 'release-product' }],
])('%s keeps its operation ID after a dropped response and client restart', async (path, parameters) => {
  const { projectId, client } = await world();
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => { saved.set(key, value); },
  });
  const ids: string[] = [];
  const manualSourceIds: string[] = [];
  vi.mocked(fetch).mockImplementation(async (_, init) => {
    const { calls } = JSON.parse(String(init?.body));
    ids.push(calls[0].args.operationId);
    if (path === 'whatChanged:command') manualSourceIds.push(calls[0].args.args.sources[0].id);
    if (ids.length === 1) throw new TypeError('reply lost');
    return Response.json({ results: [{ status: 'success', value: { ok: true, data: { id: 'entry' } } }] });
  });
  const args = { projectId, ...parameters };
  try {
    await expect(client.action(path, args)).rejects.toThrow();
    const restarted = new ConvexReactClient('', { realtimeUrl: 'https://realtime.test', realtimeKey: 'test' });
    await expect(restarted.action(path, args)).resolves.toMatchObject({ ok: true });
    await restarted.action(path, args);
    expect(ids[0]).toHaveLength(64);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    if (path === 'whatChanged:command') expect(manualSourceIds).toEqual(ids);
  } finally {
    vi.unstubAllGlobals();
  }
});


test('only a confirmed end clears an interrupted enable operation for the next click', async () => {
  const { projectId, client } = await world();
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => { saved.set(key, value); },
  });
  const ids: string[] = [];
  vi.mocked(fetch).mockImplementation(async (_, init) => {
    ids.push(JSON.parse(String(init?.body)).calls[0].args.operationId);
    const code = ids.length === 1 ? 'outcome_unknown' : 'enable_ended';
    const reply = ids.length <= 2
      ? { status: 'error', errorMessage: code, errorData: { code } }
      : { status: 'success', value: { productId: 'release-product' } };
    return Response.json({ results: [reply] });
  });
  const args = { projectId, workspaceId: 'release-workspace' };
  try {
    await expect(client.action(api.whatChanged.enable, args)).rejects.toMatchObject({ data: { code: 'outcome_unknown' } });
    await expect(client.action(api.whatChanged.enable, args)).rejects.toMatchObject({ data: { code: 'enable_ended' } });
    await client.action(api.whatChanged.enable, args);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  } finally {
    vi.unstubAllGlobals();
    await client.close();
  }
});
