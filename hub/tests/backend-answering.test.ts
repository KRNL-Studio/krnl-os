// F16: with the core stopped, a page loaded for ever and never said why. The client now notices that its home does
// not answer (a query gave up after its retries), says so through `isAnswering`, keeps asking with growing pauses in
// one request, and is answering again, with every query fetched, as soon as the home is back. Time is faked, so the
// retry pauses pass without waiting.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ConvexReactClient } from '../src/backend/client';
import type { HomeTransport } from '../src/homes/transport';
import { notAnsweringText } from '../src/shell/barText';

vi.mock('@supabase/realtime-js', () => ({
  REALTIME_SUBSCRIBE_STATES: { SUBSCRIBED: 'SUBSCRIBED', CHANNEL_ERROR: 'CHANNEL_ERROR' },
  RealtimeClient: class {},
}));

/** A home that is down until `up` is set, then answers every query with `{ n }`, n counting its requests. With
 *  `hang`, it takes a query and answers only when `release` is called: a slow query, or with `probeHangs` too, a
 *  server behind a network that drops packets. The probe asks for `/api/config`. */
function home() {
  const state = {
    up: false,
    requests: 0,
    probes: 0,
    refused: false,
    hang: false,
    probeHangs: false,
    /** The database is down: the address answers, every rpc answers 503. */
    broken: false,
    release: () => {},
    tries: [] as number[],
  };
  const transport: HomeTransport = {
    homeId: 'local',
    remote: false,
    origin: '',
    realtime: () => null,
    fetch: async (path, init) => {
      state.tries.push(Date.now());
      if (!state.up) throw new TypeError('Failed to fetch');
      if (path === '/api/config') {
        state.probes++;
        if (state.probeHangs)
          await new Promise<void>((_, fail) =>
            init?.signal?.addEventListener('abort', () => fail(new DOMException('stopped', 'AbortError'))),
          );
        return Response.json({ realtime: null });
      }
      state.requests++;
      if (state.broken) return new Response('{}', { status: 503 });
      if (state.hang)
        await new Promise<void>((answer, fail) => {
          state.release = answer;
          init?.signal?.addEventListener('abort', () => fail(new DOMException('stopped', 'AbortError')));
        });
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
  state.probeHangs = true;
  client.subscribe('issues:list', {}, () => {});
  // After 15 s a probe asks whether the home is there, and gets no answer in 5 s either.
  await vi.advanceTimersByTimeAsync(19_000);
  expect(client.isAnswering).toBe(true);
  expect(state.probes).toBe(1);
  await vi.advanceTimersByTimeAsync(1_100);
  expect(client.isAnswering).toBe(false);
  // The home comes back. The request that hung never answers, but within one probe pause the client hears the home,
  // sends the query again, and the page has its data, long before that request would time out.
  state.hang = false;
  state.probeHangs = false;
  await vi.advanceTimersByTimeAsync(2_100);
  expect(client.isAnswering).toBe(true);
  expect(client.current('issues:list', {})).toMatchObject({ loaded: true, error: null });
});

test('a slow query on a home that answers shows no bar', async () => {
  const { client, state } = home();
  state.up = true;
  state.hang = true;
  const seen: boolean[] = [];
  client.onAnswering(() => seen.push(client.isAnswering));
  client.subscribe('issues:list', {}, () => {});
  await vi.advanceTimersByTimeAsync(40_000);
  // The probe was answered at once, so the query is only slow.
  expect(state.probes).toBe(1);
  expect(seen).toEqual([]);
  state.release();
  await vi.advanceTimersByTimeAsync(10);
  expect(client.current('issues:list', {})).toMatchObject({ loaded: true });
});

test('Try again probes at once while a request hangs, and the page recovers without waiting for it', async () => {
  const { client, state } = home();
  state.up = true;
  state.hang = true;
  state.probeHangs = true;
  client.subscribe('issues:list', {}, () => {});
  await vi.advanceTimersByTimeAsync(20_100);
  expect(client.isAnswering).toBe(false);
  state.hang = false;
  state.probeHangs = false;
  const probes = state.probes;
  client.retryNow();
  await vi.advanceTimersByTimeAsync(10);
  expect(state.probes).toBe(probes + 1);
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

test('a home whose address answers while its database is down keeps the bar, and asks less and less often', async () => {
  const { client, state } = home();
  const seen: boolean[] = [];
  client.onAnswering(() => seen.push(client.isAnswering));
  state.up = true;
  state.broken = true;
  client.subscribe('issues:list', {}, () => {});
  await vi.advanceTimersByTimeAsync(2_200);
  expect(client.isAnswering).toBe(false);
  const at = state.requests;
  await vi.advanceTimersByTimeAsync(120_000);
  // The probe answers each time, but the bar never blinks: only an answer to the page ends it.
  expect(seen).toEqual([false]);
  // A probe pause grows to ten seconds, and each probe sends the page once (four tries): about 12 probes, not 30.
  expect(state.requests - at).toBeLessThanOrEqual(14 * 4);
  state.broken = false;
  await vi.advanceTimersByTimeAsync(10_100);
  expect(client.isAnswering).toBe(true);
  expect(seen).toEqual([false, true]);
});

test('a probe that times out on a busy home says nothing when the hung request answered meanwhile', async () => {
  const { client, state } = home();
  state.up = true;
  state.hang = true;
  state.probeHangs = true;
  client.subscribe('issues:list', {}, () => {});
  // The hang timer goes off at 15 s and the probe is sent; the query answers before the probe gives up at 20 s.
  await vi.advanceTimersByTimeAsync(16_000);
  state.release();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(client.isAnswering).toBe(true);
});

test('a recovery probe never interrupts a slow query sent after the outage', async () => {
  const { client, state } = home();
  client.subscribe('issues:list', {}, () => {});
  await vi.advanceTimersByTimeAsync(2_200);
  expect(client.isAnswering).toBe(false);
  state.up = true;
  state.hang = true;
  await vi.advanceTimersByTimeAsync(12_000);
  expect(state.requests).toBe(1);
  state.release();
  state.hang = false;
  await vi.advanceTimersByTimeAsync(10);
  expect(client.isAnswering).toBe(true);
});

test('a query slower than the hang time, sent as the home comes back, is left to finish', async () => {
  const { client, state } = home();
  client.subscribe('issues:list', {}, () => {});
  await vi.advanceTimersByTimeAsync(2_200);
  expect(client.isAnswering).toBe(false);
  state.up = true;
  state.hang = true;
  // The first probe answered sends the query again. It takes longer than the hang time, and probes go on being
  // answered meanwhile: none of them may stop it.
  await vi.advanceTimersByTimeAsync(45_000);
  expect(state.probes).toBeGreaterThan(2);
  expect(state.requests).toBe(1);
  state.release();
  state.hang = false;
  await vi.advanceTimersByTimeAsync(10);
  expect(client.isAnswering).toBe(true);
  expect(client.current('issues:list', {})).toMatchObject({ loaded: true, error: null });
});

test('a query that hangs on a home already marked down is sent again once the home is back', async () => {
  const { client, state } = home();
  client.subscribe('issues:list', {}, () => {});
  await vi.advanceTimersByTimeAsync(2_200);
  expect(client.isAnswering).toBe(false);
  // The address answers once, so the query goes out again. Then the network drops everything: the query and the
  // probes both hang.
  state.up = true;
  state.hang = true;
  await vi.advanceTimersByTimeAsync(4_100);
  expect(state.requests).toBe(1);
  state.probeHangs = true;
  await vi.advanceTimersByTimeAsync(40_000);
  expect(state.requests).toBe(1);
  expect(client.isAnswering).toBe(false);
  // Back for good: the next probe answered stops the dead request and sends the query afresh.
  state.hang = false;
  state.probeHangs = false;
  await vi.advanceTimersByTimeAsync(10_100);
  expect(state.requests).toBe(2);
  expect(client.isAnswering).toBe(true);
  expect(client.current('issues:list', {})).toMatchObject({ loaded: true, error: null });
});
