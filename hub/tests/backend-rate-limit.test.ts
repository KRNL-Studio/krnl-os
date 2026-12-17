// QH-05: over the per-minute limit the page sat on the bare logo for up to a minute. Each query retried on its own
// timer (1 s, 2 s, 4 s and on to 30 s), so the page sent refused calls that the server counted all the same, and came
// back up to 30 s after the server would have taken it again, saying nothing. The client now reads the server's wait
// (Retry-After), sends nothing until it is over, then asks once for every query shown. And a sign-in the server
// refuses is fetched afresh before it is given up on. Time and chance are pinned, so the waits pass without waiting.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ConvexReactClient, retryAfterSeconds } from '../src/backend/client';
import type { HomeTransport } from '../src/homes/transport';
import { rateLimitedText, secondsUntil } from '../src/shell/barText';

vi.mock('@supabase/realtime-js', () => ({
  REALTIME_SUBSCRIBE_STATES: { SUBSCRIBED: 'SUBSCRIBED', CHANNEL_ERROR: 'CHANNEL_ERROR' },
  RealtimeClient: class {},
}));

const START = Date.UTC(2026, 11, 16, 9, 0, 20);
const TOO_MANY = 'Too many requests. Wait a moment and try again.';

type Answer = { status: number; receipts?: boolean; headers?: Record<string, string>; result?: (call: { path: string }) => unknown };

/** A server that answers with what `answer` says for each request (status 0: the connection fails), and keeps every
 *  request and call it was sent. */
function server(answer: (n: number, calls: { path: string; kind: string }[]) => Answer) {
  const seen = { requests: [] as { at: number; calls: string[]; token: string | null }[] };
  const transport: HomeTransport = {
    homeId: 'local',
    remote: false,
    origin: '',
    realtime: () => null,
    fetch: async (_path, init) => {
      const { calls } = JSON.parse(String(init?.body)) as { calls: { path: string; kind: string }[] };
      const auth = new Headers(init?.headers).get('authorization');
      seen.requests.push({
        at: Date.now(),
        calls: calls.map((c) => c.path),
        token: auth?.replace(/^Bearer /, '') ?? null,
      });
      const a = answer(seen.requests.length, calls);
      if (a.status === 0) throw new TypeError('Failed to fetch');
      if (a.status === 429) {
        const results = calls.map(() => ({ status: 'error', errorMessage: TOO_MANY, code: 'rate_limited' }));
        return Response.json({ results }, { status: 429, headers: a.headers });
      }
      if (a.status === 401)
        return Response.json(
          { status: 'error', errorMessage: 'Unauthenticated', code: 'unauthenticated' },
          { status: 401 },
        );
      return Response.json({
        receipts: a.receipts,
        results: calls.map((c) => ({ status: 'success', value: a.result?.(c) ?? { path: c.path } })),
      });
    },
  };
  const client = new ConvexReactClient('', { transport });
  clients.push(client);
  const calls = () => seen.requests.reduce((n, r) => n + r.calls.length, 0);
  return { client, seen, calls };
}

const clients: ConvexReactClient[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  // No spread unless a test asks for it.
  vi.spyOn(Math, 'random').mockReturnValue(0);
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const QUERIES = Array.from({ length: 20 }, (_, i) => `q:${i}`);

test('a refusal for too many requests holds every call until the server’s wait is over, then asks once', async () => {
  const { client, seen, calls } = server((n) =>
    n === 1 ? { status: 429, headers: { 'retry-after': '40' } } : { status: 200 },
  );
  for (const q of QUERIES) client.subscribe(q, {}, () => {});
  await vi.advanceTimersByTimeAsync(10);
  expect(seen.requests).toHaveLength(1);
  expect(client.retryingAt).toBe(START + 40_000);
  // Nothing is thrown into the page, and nothing more is sent while the server would refuse it.
  expect(client.current('q:0', {})).toMatchObject({ loaded: false, error: null });
  await vi.advanceTimersByTimeAsync(39_000);
  expect(seen.requests).toHaveLength(1);
  // When the wait is over, one request carries every query the page shows.
  await vi.advanceTimersByTimeAsync(1_000);
  expect(seen.requests).toHaveLength(2);
  // The batch goes on the next tick after the wait ends, which fake timers put 1 ms later.
  expect(seen.requests[1].at - START).toBeGreaterThanOrEqual(40_000);
  expect(seen.requests[1].at - START).toBeLessThanOrEqual(40_001);
  expect(seen.requests[1].calls.sort()).toEqual([...QUERIES].sort());
  expect(client.retryingAt).toBeNull();
  expect(client.current('q:7', {})).toMatchObject({ loaded: true, error: null, value: { path: 'q:7' } });
  expect(calls()).toBe(40);
});

test('a page refused for a whole minute sends its queries twice, not once a second', async () => {
  const { client, calls } = server((n) =>
    n === 1 ? { status: 429, headers: { 'retry-after': '60' } } : { status: 200 },
  );
  for (const q of QUERIES) client.subscribe(q, {}, () => {});
  // A refresh asked for meanwhile (a change heard on realtime, the tab coming back) is held back too.
  await vi.advanceTimersByTimeAsync(5_000);
  for (const q of QUERIES) client.refresh(q, {});
  await vi.advanceTimersByTimeAsync(54_000);
  expect(calls()).toBe(20);
  await vi.advanceTimersByTimeAsync(1_100);
  expect(calls()).toBe(40);
});

test('pages refused together come back spread over a quarter of the wait, at most three seconds', async () => {
  vi.mocked(Math.random).mockReturnValue(0.5);
  const { client, seen } = server((n) =>
    n === 1 ? { status: 429, headers: { 'retry-after': '40' } } : { status: 200 },
  );
  client.subscribe('q:0', {}, () => {});
  await vi.advanceTimersByTimeAsync(10);
  expect(client.retryingAt).toBe(START + 40_000 + 1_500);
  await vi.advanceTimersByTimeAsync(41_400);
  expect(seen.requests).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(200);
  expect(seen.requests).toHaveLength(2);

  vi.mocked(Math.random).mockReturnValue(0.5);
  const short = server((n) => (n === 1 ? { status: 429, headers: { 'retry-after': '2' } } : { status: 200 }));
  short.client.subscribe('q:0', {}, () => {});
  await vi.advanceTimersByTimeAsync(10);
  expect(short.client.retryingAt! - Date.now()).toBe(2_000 + 250 - 10);
});

test('a refusal again after the wait waits again, as long as the server now says', async () => {
  const { client, seen } = server((n) =>
    n === 1
      ? { status: 429, headers: { 'retry-after': '10' } }
      : n === 2
        ? { status: 429, headers: { 'retry-after': '25' } }
        : { status: 200 },
  );
  client.subscribe('q:0', {}, () => {});
  await vi.advanceTimersByTimeAsync(10_010);
  expect(seen.requests).toHaveLength(2);
  // The new wait counts from the second refusal, sent on the tick after the first wait ended.
  expect(seen.requests[1].at - START).toBeLessThanOrEqual(10_001);
  expect(client.retryingAt).toBe(seen.requests[1].at + 25_000);
  await vi.advanceTimersByTimeAsync(24_900);
  expect(seen.requests).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(200);
  expect(seen.requests).toHaveLength(3);
  expect(client.current('q:0', {})).toMatchObject({ loaded: true });
});

test('Try again asks at once, during the wait', async () => {
  const { client, seen } = server((n) =>
    n === 1 ? { status: 429, headers: { 'retry-after': '40' } } : { status: 200 },
  );
  client.subscribe('q:0', {}, () => {});
  await vi.advanceTimersByTimeAsync(5_000);
  client.retryNow();
  await vi.advanceTimersByTimeAsync(10);
  expect(seen.requests).toHaveLength(2);
  expect(client.retryingAt).toBeNull();
  expect(client.current('q:0', {})).toMatchObject({ loaded: true });
  // The wait it cut short sets nothing off later.
  await vi.advanceTimersByTimeAsync(60_000);
  expect(seen.requests).toHaveLength(2);
});

test('a write during the wait is refused here with the server’s words, and never sent', async () => {
  const { client, seen } = server((n) =>
    n === 1 ? { status: 429, headers: { 'retry-after': '40' } } : { status: 200 },
  );
  client.subscribe('q:0', {}, () => {});
  await vi.advanceTimersByTimeAsync(10);
  await expect(client.mutation('issues:create', { title: 'x' })).rejects.toThrow(TOO_MANY);
  await expect(client.action('ai:ask', {})).rejects.toThrow(TOO_MANY);
  expect(seen.requests).toHaveLength(1);
});

test('the bar hears of the wait and of its end', async () => {
  const { client } = server((n) => (n === 1 ? { status: 429, headers: { 'retry-after': '3' } } : { status: 200 }));
  const heard: (number | null)[] = [];
  client.onAnswering(() => heard.push(client.retryingAt));
  client.subscribe('q:0', {}, () => {});
  await vi.advanceTimersByTimeAsync(3_100);
  expect(heard).toEqual([START + 3_000, null]);
});

test('Retry-After is read as seconds or as a date, and a refusal without it waits a minute', async () => {
  expect(retryAfterSeconds('40', START)).toBe(40);
  expect(retryAfterSeconds(' 7 ', START)).toBe(7);
  expect(retryAfterSeconds(new Date(START + 12_300).toUTCString(), START)).toBe(12);
  expect(retryAfterSeconds(new Date(START - 5_000).toUTCString(), START)).toBe(0);
  expect(retryAfterSeconds('soon', START)).toBeNull();
  expect(retryAfterSeconds(null, START)).toBeNull();
  const { client } = server((n) => (n === 1 ? { status: 429 } : { status: 200 }));
  client.subscribe('q:0', {}, () => {});
  await vi.advanceTimersByTimeAsync(10);
  expect(client.retryingAt).toBe(START + 60_000);
  // A wait of more than ten minutes is not believed.
  const long = server((n) => (n === 1 ? { status: 429, headers: { 'retry-after': '86400' } } : { status: 200 }));
  long.client.subscribe('q:0', {}, () => {});
  await vi.advanceTimersByTimeAsync(10);
  expect(long.client.retryingAt! - Date.now()).toBe(600_000 - 10);
});

test('the bar counts down whole seconds and never says 0', () => {
  expect(rateLimitedText(secondsUntil(START + 40_000, START))).toBe('Too many requests. Trying again in 40 s.');
  expect(secondsUntil(START + 40_000, START + 100)).toBe(40);
  expect(secondsUntil(START + 40_000, START + 39_001)).toBe(1);
  expect(secondsUntil(START + 40_000, START + 41_000)).toBe(1);
});

/* ------------------------------------------------------------ a sign-in the server refuses */

test('a refused sign-in is fetched afresh, and the page goes on with the new token', async () => {
  const { client, seen } = server((n) => (n === 1 ? { status: 401 } : { status: 200 }));
  let refreshes = 0;
  client.setAuth(async ({ forceRefreshToken }) => (forceRefreshToken ? `fresh-${++refreshes}` : 'held'));
  client.subscribe('users:me', {}, () => {});
  await vi.advanceTimersByTimeAsync(10);
  expect(seen.requests.map((r) => r.token)).toEqual(['held', 'fresh-1']);
  expect(client.current('users:me', {})).toMatchObject({ loaded: true, error: null });
});

test('a sign-in refused even when fetched afresh ends the sign-in, and nothing is thrown into the page', async () => {
  const { client, seen } = server(() => ({ status: 401 }));
  const refused = vi.fn();
  client.setAuth(async ({ forceRefreshToken }) => (forceRefreshToken ? 'fresh' : 'held'), undefined, refused);
  client.subscribe('users:me', {}, () => {});
  await vi.advanceTimersByTimeAsync(10);
  expect(seen.requests.map((r) => r.token)).toEqual(['held', 'fresh']);
  expect(refused).toHaveBeenCalled();
  expect(client.current('users:me', {})).toMatchObject({ loaded: false, error: null });
  // And it is not asked for again and again.
  await vi.advanceTimersByTimeAsync(60_000);
  expect(seen.requests).toHaveLength(2);
});

test('without a way to end the sign-in, a refused one is an error, as before', async () => {
  const { client } = server(() => ({ status: 401 }));
  client.setAuth(async () => 'held');
  client.subscribe('users:me', {}, () => {});
  await vi.advanceTimersByTimeAsync(10);
  expect(client.current('users:me', {}).error?.message).toBe('Unauthenticated');
});

test('a request lost on the way is sent again with the token held, not a fresh one', async () => {
  let n = 0;
  const transport: HomeTransport = {
    homeId: 'local',
    remote: false,
    origin: '',
    realtime: () => null,
    fetch: async (_path, init) => {
      if (n++ < 2) throw new TypeError('Failed to fetch');
      const { calls } = JSON.parse(String(init?.body)) as { calls: unknown[] };
      return Response.json({ results: calls.map(() => ({ status: 'success', value: 1 })) });
    },
  };
  const client = new ConvexReactClient('', { transport });
  clients.push(client);
  const asked: boolean[] = [];
  client.setAuth(async ({ forceRefreshToken }) => {
    asked.push(forceRefreshToken);
    return 'held';
  });
  client.subscribe('users:me', {}, () => {});
  await vi.advanceTimersByTimeAsync(2_000);
  expect(client.current('users:me', {})).toMatchObject({ loaded: true });
  expect(asked).not.toContain(true);
});

test('a sign-in token that cannot be fetched afresh is tried again later, not taken for a sign-in that ended', async () => {
  // The held token is refused and the sign-in service is away, so no fresh token comes: the page neither stalls
  // nor signs out, and loads once a token comes again.
  let away = true;
  const { client, seen } = server(() => (seen.requests.at(-1)?.token === 'fresh' ? { status: 200 } : { status: 401 }));
  const refused = vi.fn();
  client.setAuth(
    async ({ forceRefreshToken }) => (forceRefreshToken ? (away ? null : 'fresh') : 'held'),
    undefined,
    refused,
  );
  client.subscribe('users:me', {}, () => {});
  await vi.advanceTimersByTimeAsync(10);
  expect(seen.requests.map((r) => r.token)).toEqual(['held', null]);
  expect(refused).not.toHaveBeenCalled();
  away = false;
  await vi.advanceTimersByTimeAsync(1_100);
  expect(seen.requests.map((r) => r.token)).toEqual(['held', null, 'held', 'fresh']);
  expect(client.current('users:me', {})).toMatchObject({ loaded: true, error: null });
});

test('a request waiting to try again when the limit begins is held back, not sent', async () => {
  // A query's connection fails and it waits 300 ms to try again; meanwhile a write is refused for too many requests.
  const { client, seen } = server((n) =>
    n === 1 ? { status: 0 } : n === 2 ? { status: 429, headers: { 'retry-after': '30' } } : { status: 200 },
  );
  client.subscribe('q:1', {}, () => {});
  await vi.advanceTimersByTimeAsync(1);
  expect(seen.requests).toHaveLength(1);
  await expect(client.mutation('issues:create' as never, {} as never)).rejects.toThrow(TOO_MANY);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(seen.requests).toHaveLength(2);
  // Once the wait is over the query is asked for, once.
  await vi.advanceTimersByTimeAsync(10_100);
  expect(seen.requests).toHaveLength(3);
  expect(client.current('q:1', {})).toMatchObject({ loaded: true });
});

test('a query still fetching its token when a write hits the limit stays here', async () => {
  const { client, seen } = server((n) => n === 1 ? { status: 429, headers: { 'retry-after': '10' } } : { status: 200 });
  const token = Promise.withResolvers<string>();
  let fetched = 0;
  client.setAuth(async () => {
    if (++fetched !== 2) return 'ready';
    return token.promise;
  });
  client.subscribe('q:0', {}, () => {});
  await vi.advanceTimersByTimeAsync(1);
  await expect(client.mutation('issues:create', {})).rejects.toThrow(TOO_MANY);
  token.resolve('ready');
  await vi.advanceTimersByTimeAsync(1);
  expect(seen.requests).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(seen.requests).toHaveLength(2);
  expect(client.current('q:0', {})).toMatchObject({ loaded: true });
});

test('a limit on a repeat attempt cannot tell us whether the first write was saved', async () => {
  const { client, seen } = server((n) => n === 1 ? { status: 200, receipts: true } : n === 2 ? { status: 0 } : { status: 429 });
  client.subscribe('q:0', {}, () => {});
  await vi.advanceTimersByTimeAsync(1);
  const change = client.mutation('issues:create', {}).catch((error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(301);
  expect(await change).toContain('may or may not have been saved');
  expect(seen.requests).toHaveLength(3);
});
