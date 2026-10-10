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
