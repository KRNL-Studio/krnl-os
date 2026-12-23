// A trial in KRNL Cloud sleeps while nobody uses it (krnl-cloud gateway/idle.rs). A tab left open must neither keep
// it awake nor wake it, and somebody who comes back must notice little. Time is faked.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('@supabase/realtime-js', () => ({
  REALTIME_SUBSCRIBE_STATES: { SUBSCRIBED: 'SUBSCRIBED', CHANNEL_ERROR: 'CHANNEL_ERROR' },
  RealtimeClient: class {},
}));

const MINUTE = 60_000;
type Client = import('../src/backend/client').ConvexReactClient;

let page: EventTarget & { document: EventTarget & { hidden: boolean } };
let client: Client;
let home: {
  asleep: boolean;
  /** How many requests of a person it takes to wake it. */
  wakes: number;
  asked: { path: string; background: boolean; kinds: string[] }[];
};

/** Something only a person does. */
const touch = (type = 'keydown') => page.dispatchEvent(new Event(type));
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const asked = () => home.asked.splice(0);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  page = Object.assign(new EventTarget(), { document: Object.assign(new EventTarget(), { hidden: false }) });
  vi.stubGlobal('window', Object.assign(page, { setInterval, clearInterval }));
  vi.stubGlobal('document', page.document);
  const { ConvexReactClient } = await import('../src/backend/client');
  home = { asleep: false, wakes: 1, asked: [] };
  client = new ConvexReactClient('', {
    transport: {
      homeId: 'local',
      remote: false,
      origin: '',
      realtime: () => null,
      fetch: async (path, init) => {
        const background = new Headers(init?.headers).has('x-krnl-background');
        const calls = init?.body ? (JSON.parse(String(init.body)) as { calls: { kind: string }[] }).calls : [];
        home.asked.push({ path, background, kinds: calls.map((c) => c.kind) });
        if (home.asleep && !background && --home.wakes <= 0) home.asleep = false;
        if (home.asleep) return new Response('{}', { status: 503, headers: { 'x-krnl-asleep': '1' } });
        return Response.json({ results: calls.map(() => ({ status: 'success', value: { n: 1 } })) });
      },
    },
  });
});

afterEach(async () => {
  await client.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('a tab nobody is at says that its requests are its own', async () => {
  client.subscribe('issues:list', {}, () => {});
  const stop = client.watchGuestProjects();
  await pass(4 * MINUTE);
  expect(asked().every((r) => !r.background)).toBe(true);
  await pass(2 * MINUTE);
  asked();
  await pass(10 * MINUTE);
  const left = asked();
  expect(left.length).toBeGreaterThan(30);
  expect(left.every((r) => r.background)).toBe(true);
  // Whatever writes, somebody asked for.
  await client.mutation('issues:update', {});
  await client.action('runs:start', {});
  expect(
    asked()
      .filter((r) => r.kinds[0] !== 'query')
      .every((r) => !r.background),
  ).toBe(true);
  stop();
});

test('a tab rests with a sleeping workspace and shows nothing wrong, then asks for everything when somebody is back', async () => {
  client.subscribe('issues:list', {}, () => {});
  client.subscribe('users:me', {}, () => {});
  await pass(10);
  await pass(20 * MINUTE);
  asked();
  home.asleep = true;
  client.refresh('issues:list', {});
  await pass(30 * MINUTE);
  // One question, no retries, no bar, and the page as it was.
  expect(asked()).toEqual([{ path: '/api/rpc', background: true, kinds: ['query'] }]);
  expect(client.isAnswering).toBe(true);
  expect(client.current('issues:list', {})).toMatchObject({ loaded: true, value: { n: 1 }, error: null });
  touch('pointerdown');
  await pass(10);
  expect(asked()).toEqual([{ path: '/api/rpc', background: false, kinds: ['query', 'query'] }]);
  expect(home.asleep).toBe(false);
});

test('somebody who only reads or types keeps it awake with one query every four minutes', async () => {
  client.subscribe('issues:list', {}, () => {});
  client.subscribe('users:me', {}, () => {});
  await pass(10);
  asked();
  for (let second = 0; second < 20 * 60; second += 10) {
    touch(second % 20 ? 'keydown' : 'wheel');
    await pass(10_000);
  }
  const kept = asked();
  expect(kept.length).toBeGreaterThanOrEqual(4);
  expect(kept.length).toBeLessThanOrEqual(5);
  expect(kept.every((r) => !r.background && r.kinds.length === 1)).toBe(true);
});

test('a change made while it wakes slowly is sent until it is taken, and is never called lost', async () => {
  home.asleep = true;
  home.wakes = 4;
  const saved = client.mutation('issues:update', { title: 'Kept' });
  await pass(10_000);
  await expect(saved).resolves.toEqual({ n: 1 });
  expect(asked()).toHaveLength(4);

  home.asleep = true;
  home.wakes = Infinity;
  const refused = expect(client.mutation('issues:update', {})).rejects.toThrow('was not sent');
  await pass(30_000);
  await refused;
});

test('a pointer that lies still is nobody', async () => {
  const { somebodyHere } = await import('../src/lib/attention');
  const move = (x: number) => page.dispatchEvent(Object.assign(new Event('pointermove'), { screenX: x, screenY: 5 }));
  move(1);
  await pass(6 * MINUTE);
  expect(somebodyHere()).toBe(false);
  move(1);
  expect(somebodyHere()).toBe(false);
  move(2);
  expect(somebodyHere()).toBe(true);
});
