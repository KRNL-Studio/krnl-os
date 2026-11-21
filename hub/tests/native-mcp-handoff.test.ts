// The desktop auth module's MCP calls (desktop/authkit.tsx): a browser, which has no launch token, hands a
// connection request to the app's window and waits for the answer there. The routes are krnl-api's
// mcp_handoff.rs, pinned by its own tests; the pages that use these calls are in connect-mcp-desktop.test.ts.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const TOKEN = 'synthetic-launch-token';
const NOT_OPENED = 'KRNL OS could not open this request. Start the connection again from your MCP client.';
const SEARCH = '?response_type=code&client_id=atlas_client_x';
const TO = 'http://127.0.0.1:45678/callback?code=c&state=s';
let fetcher: ReturnType<typeof vi.fn<typeof fetch>>;
let browser: { __KRNL_LOCAL__?: { token: string }; location: { hash: string; pathname: string; search: string } };

beforeEach(() => {
  vi.resetModules();
  browser = { location: { hash: '', pathname: '/connect/mcp', search: SEARCH } };
  fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal('window', browser);
  vi.stubGlobal('sessionStorage', { getItem: vi.fn(() => null), setItem: vi.fn() });
  vi.stubGlobal('history', { state: null, replaceState: vi.fn() });
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const handoff = async () => (await import('../desktop/authkit')).useAuth().mcpHandoff;
const sent = (n = 0) => ({ url: fetcher.mock.calls[n][0], init: fetcher.mock.calls[n][1]! });
const plain = { cache: 'no-store', credentials: 'omit', mode: 'same-origin', redirect: 'error' };

test('the browser hands the request over as JSON, with no token and no cookies', async () => {
  fetcher.mockResolvedValueOnce(Response.json({ ok: true, id: 'the-id' }));
  await expect((await handoff()).start(SEARCH)).resolves.toEqual({ id: 'the-id' });
  expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/native/mcp-handoff', {
    ...plain,
    signal: expect.any(AbortSignal),
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ search: SEARCH }),
  });
});

test('a core with no window says so in its own words, and anything else gets the general line', async () => {
  const message = 'Open this request in the KRNL OS app. This copy of KRNL OS has no window to show it in.';
  fetcher.mockResolvedValueOnce(Response.json({ error: { code: 'unavailable', message } }, { status: 503 }));
  await expect((await handoff()).start(SEARCH)).resolves.toEqual({ message });
  const busy = 'Finish the connection already open in KRNL OS first.';
  fetcher.mockResolvedValueOnce(Response.json({ error: { code: 'busy', message: busy } }, { status: 409 }));
  await expect((await handoff()).start(SEARCH)).resolves.toEqual({ message: busy });
  for (const answer of [
    Response.json({ error: { code: 'forbidden', message: 'Open this request from the page KRNL OS showed you.' } }),
    Response.json({ error: { code: 'unavailable', message: 42 } }, { status: 503 }),
    Response.json({ ok: true }),
    Response.json({ ok: true, id: 'the-id' }, { status: 500 }),
    new Response(`<html>${TOKEN}</html>`),
  ]) {
    fetcher.mockResolvedValueOnce(answer);
    await expect((await handoff()).start(SEARCH)).resolves.toEqual({ message: NOT_OPENED });
  }
  fetcher.mockRejectedValueOnce(new Error('offline'));
  await expect((await handoff()).start(SEARCH)).resolves.toEqual({ message: NOT_OPENED });
});

test('the browser retries an interrupted poll and sends the secret only in a header', async () => {
  vi.useFakeTimers();
  fetcher
    .mockResolvedValueOnce(Response.json({ state: 'waiting' }))
    .mockRejectedValueOnce(new Error('a missed answer'))
    .mockResolvedValueOnce(Response.json({ state: 'done', to: TO }));
  const controller = new AbortController();
  const answer = (await handoff()).wait('an/id', controller.signal);
  await vi.advanceTimersByTimeAsync(999);
  expect(fetcher).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2000);
  await expect(answer).resolves.toBe(TO);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(sent(2)).toEqual({ url: '/api/native/mcp-handoff/poll', init: { ...plain, signal: expect.any(AbortSignal), headers: { 'X-KRNL-MCP-Poll': 'an/id' } } });
});

test('the browser reports sustained failure after a successful start and a healthy poll', async () => {
  vi.useFakeTimers();
  fetcher.mockResolvedValueOnce(Response.json({ ok: true, id: 'the-id' }));
  const calls = await handoff();
  await expect(calls.start(SEARCH)).resolves.toEqual({ id: 'the-id' });
  fetcher.mockRejectedValueOnce(new Error('a missed poll'))
    .mockResolvedValueOnce(Response.json({ state: 'waiting' }))
    .mockRejectedValue(new Error('core stopped'));
  const report = vi.fn();
  void calls.wait('the-id', new AbortController().signal).then(report);
  await vi.advanceTimersByTimeAsync(4000);
  expect(report).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(report).toHaveBeenCalledExactlyOnceWith({ state: 'unavailable' });
});

test('the browser allows delivery past the review deadline and stops on gone or abort', async () => {
  vi.useFakeTimers();
  fetcher.mockResolvedValueOnce(Response.json({ state: 'gone' }, { status: 404 }));
  const gone = (await handoff()).wait('id', new AbortController().signal);
  await vi.advanceTimersByTimeAsync(1000);
  await expect(gone).resolves.toBeNull();

  fetcher.mockReset();
  fetcher.mockImplementation(async () => Response.json(
    fetcher.mock.calls.length > 600 ? { state: 'done', to: TO } : { state: 'waiting' },
  ));
  const late = (await handoff()).wait('id', new AbortController().signal);
  await vi.advanceTimersByTimeAsync(601_000);
  await expect(late).resolves.toBe(TO);

  fetcher.mockClear();
  const controller = new AbortController();
  const stopped = (await handoff()).wait('id', controller.signal);
  const rejected = expect(stopped).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  await rejected;
  await vi.advanceTimersByTimeAsync(5000);
  expect(fetcher).not.toHaveBeenCalled();
});

test('the window reads only the request identified by its launch URL, with its launch token', async () => {
  browser.__KRNL_LOCAL__ = { token: TOKEN };
  fetcher.mockImplementation(async () => Response.json({ review: 'the-review', search: SEARCH }));
  const calls = await handoff();
  const signal = new AbortController().signal;
  expect(calls.inWindow).toBe(true);
  await expect(calls.pending('the-review', signal)).resolves.toEqual({ search: SEARCH });
  expect(sent()).toEqual({
    url: '/api/native/mcp-handoff',
    init: { ...plain, signal: expect.any(AbortSignal), headers: { Authorization: `Bearer ${TOKEN}` } },
  });
  await expect(calls.pending('older-id', signal)).resolves.toBeNull();
  fetcher.mockResolvedValueOnce(Response.json(null));
  await expect(calls.pending('the-review', signal)).resolves.toBeNull();
  fetcher.mockResolvedValueOnce(Response.json({ id: 'the-id', review: 'the-review', search: SEARCH }, { status: 401 }));
  await expect(calls.pending('the-review', signal)).resolves.toBeNull();
  fetcher.mockRejectedValueOnce(new Error('offline'));
  await expect(calls.pending('the-review', signal)).resolves.toBeNull();
});

test('the window sends the decision with its review ID and launch token, and only a literal success counts', async () => {
  browser.__KRNL_LOCAL__ = { token: TOKEN };
  fetcher.mockResolvedValueOnce(Response.json({ ok: true }));
  const calls = await handoff();
  const decision = { decision: 'deny' } as const;
  await expect(calls.answer('the/review', decision)).resolves.toBe('done');
  expect(sent()).toEqual({
    url: '/api/native/mcp-handoff/the%2Freview/done',
    init: {
      ...plain,
      signal: expect.any(AbortSignal),
      method: 'POST',
      headers: { 'Authorization': `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(decision),
    },
  });
  for (const code of ['gone', 'answered']) {
    fetcher.mockResolvedValueOnce(Response.json({ error: { code } }, { status: 404 }));
    await expect(calls.answer('the-id', decision)).resolves.toBe('gone');
  }
  const message = 'You are not in this workspace';
  fetcher.mockResolvedValueOnce(Response.json({ error: { code: 'forbidden', message } }, { status: 400 }));
  await expect(calls.answer('the-id', decision)).resolves.toEqual({ message });
  for (const response of [Response.json({ ok: 'true' }), Response.json({ ok: true }, { status: 400 })]) {
    fetcher.mockResolvedValueOnce(response);
    await expect(calls.answer('the-id', decision)).resolves.toHaveProperty('message');
  }
  fetcher.mockRejectedValueOnce(new Error('offline'));
  await expect(calls.answer('the-id', decision)).resolves.toHaveProperty('message');
});

test('a page with no launch token never reads or answers the request in the window', async () => {
  const calls = await handoff();
  expect(calls.inWindow).toBe(false);
  await expect(calls.pending('the-id', new AbortController().signal)).resolves.toBeNull();
  await expect(calls.answer('the-id', { decision: 'deny' })).resolves.toHaveProperty('message');
  await expect(calls.collected('the-review', new AbortController().signal)).resolves.toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
});

test('the window waits for confirmed OAuth exchange using its review ID and launch token', async () => {
  vi.useFakeTimers();
  browser.__KRNL_LOCAL__ = { token: TOKEN };
  fetcher.mockResolvedValueOnce(Response.json({ state: 'approved' }));
  fetcher.mockResolvedValueOnce(Response.json({ state: 'connected' }));
  const report = vi.fn();
  void (await handoff()).collected('the-review', new AbortController().signal).then(report);
  await vi.advanceTimersByTimeAsync(999);
  expect(report).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(report).toHaveBeenCalledExactlyOnceWith(true);
  expect(sent(1)).toEqual({
    url: '/api/native/mcp-handoff/the-review/done',
    init: { ...plain, signal: expect.any(AbortSignal), headers: { Authorization: `Bearer ${TOKEN}` } },
  });
});

test('an unresponsive poll is aborted so the browser can keep waiting', async () => {
  vi.useFakeTimers();
  fetcher.mockImplementationOnce((_, init) => new Promise((_, reject) => {
    const signal = init!.signal!;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  fetcher.mockResolvedValueOnce(Response.json({ state: 'done', to: TO }));
  const answer = (await handoff()).wait('the-id', new AbortController().signal);
  await vi.advanceTimersByTimeAsync(5000);
  await expect(answer).resolves.toBe(TO);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
