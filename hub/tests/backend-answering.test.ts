// F16: with the core stopped, a page loaded for ever and never said why. The client now notices that its home does
// not answer (a query gave up after its retries), says so through `isAnswering`, keeps asking with growing pauses in
// one request, and is answering again, with every query fetched, as soon as the home is back. Time is faked, so the
// retry pauses pass without waiting.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ConvexReactClient } from '../src/backend/client';
import type { HomeTransport } from '../src/homes/transport';
import { notAnsweringText } from '../src/shell/NotAnsweringBar';

vi.mock('@supabase/realtime-js', () => ({
  REALTIME_SUBSCRIBE_STATES: { SUBSCRIBED: 'SUBSCRIBED', CHANNEL_ERROR: 'CHANNEL_ERROR' },
  RealtimeClient: class {},
}));

/** A home that is down until `up` is set, then answers every query with `{ n }`, n counting its requests. With
 *  `hang`, it takes a request and answers only when `release` is called, as a server behind a dropping network. */
function home() {
  const state = { up: false, requests: 0, refused: false, hang: false, release: () => {}, tries: [] as number[] };
  const transport: HomeTransport = {
    homeId: 'local',
    remote: false,
    origin: '',
    realtime: () => null,
    fetch: async (_path, init) => {
      state.tries.push(Date.now());
      if (!state.up) throw new TypeError('Failed to fetch');
      state.requests++;
      if (state.hang) await new Promise<void>((answer) => (state.release = answer));
      if (state.refused) return new Response('{}', { status: 401 });
      const { calls } = JSON.parse(String(init?.body)) as { calls: unknown[] };
      return Response.json({ results: calls.map(() => ({ status: 'success', value: { n: state.requests } })) });
    },
  };
  const client = new ConvexReactClient('', { transport });
  clients.push(client);
  return { client, state };
}

const clients: ConvexReactClient[] = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  vi.useRealTimers();
});

test('a home that stops answering is said to, and a query that fails once is not enough', async () => {
  const { client } = home();
  const seen: boolean[] = [];
  client.onAnswering(() => seen.push(client.isAnswering));
  client.subscribe('issues:list', {}, () => {});
  expect(client.isAnswering).toBe(true);
  // The query tries four times, 300, 600 and 1200 ms apart: a blip shorter than that says nothing.
  await vi.advanceTimersByTimeAsync(2_000);
  expect(client.isAnswering).toBe(true);
  await vi.advanceTimersByTimeAsync(200);
  expect(client.isAnswering).toBe(false);
  expect(seen).toEqual([false]);
  // The page is still loading what it never had, not showing an error.
  expect(client.current('issues:list', {})).toMatchObject({ loaded: false, error: null });
});

test('the page recovers by itself when the home answers again, with every query fetched', async () => {
  const { client, state } = home();
  client.subscribe('issues:list', {}, () => {});
  client.subscribe('users:me', {}, () => {});
  await vi.advanceTimersByTimeAsync(2_200);
  expect(client.isAnswering).toBe(false);
  state.up = true;
  // The client asks again within a couple of seconds, both queries in one request.
  await vi.advanceTimersByTimeAsync(2_000);
  expect(client.isAnswering).toBe(true);
  const issues = client.current('issues:list', {});
  expect(issues).toMatchObject({ loaded: true, error: null });
  expect(client.current('users:me', {})).toMatchObject({ loaded: true, value: issues.value });
});

test('Try again asks at once, without waiting for the next pause', async () => {
  const { client, state } = home();
  client.subscribe('issues:list', {}, () => {});
  await vi.advanceTimersByTimeAsync(2_200);
  expect(client.isAnswering).toBe(false);
  state.up = true;
  client.retryNow();
  await vi.advanceTimersByTimeAsync(10);
  expect(client.isAnswering).toBe(true);
  expect(client.current('issues:list', {})).toMatchObject({ loaded: true });
});

test('while the home is down the client keeps asking, with pauses that grow to ten seconds', async () => {
  const { client, state } = home();
  client.subscribe('issues:list', {}, () => {});
  await vi.advanceTimersByTimeAsync(60_000);
  expect(client.isAnswering).toBe(false);
  expect(state.requests).toBe(0);
  // Still trying a minute later, and no busier than about one query's retries every ten seconds.
  expect(state.tries.at(-1)!).toBeGreaterThan(Date.now() - 15_000);
  expect(state.tries.length).toBeLessThan(40);
});

test('a refusal is an answer: the home is there', async () => {
  const { client, state } = home();
  client.subscribe('issues:list', {}, () => {});
  await vi.advanceTimersByTimeAsync(2_200);
  expect(client.isAnswering).toBe(false);
  state.up = true;
  state.refused = true;
  client.retryNow();
  await vi.advanceTimersByTimeAsync(10);
  expect(client.isAnswering).toBe(true);
});

test('a home that takes the request and never answers is said not to, long before the request times out', async () => {
  const { client, state } = home();
  state.up = true;
  state.hang = true;
  client.subscribe('issues:list', {}, () => {});
  await vi.advanceTimersByTimeAsync(14_000);
  expect(client.isAnswering).toBe(true);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(client.isAnswering).toBe(false);
  // The answer comes after all: the home is there, and the page has its data.
  state.release();
  await vi.advanceTimersByTimeAsync(10);
  expect(client.isAnswering).toBe(true);
  expect(client.current('issues:list', {})).toMatchObject({ loaded: true });
});

test('a closed client stops asking', async () => {
  const { client, state } = home();
  client.subscribe('issues:list', {}, () => {});
  await vi.advanceTimersByTimeAsync(2_200);
  expect(client.isAnswering).toBe(false);
  await client.close();
  const tries = state.tries.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(state.tries.length).toBe(tries);
});

test('the words name the app on this computer, or the server', () => {
  expect(notAnsweringText('local')).toBe('KRNL OS on this computer is not running, or is still starting.');
  expect(notAnsweringText('hosted')).toBe('Cannot reach the server.');
});
