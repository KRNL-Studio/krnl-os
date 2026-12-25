// @vitest-environment happy-dom
// A window that nobody is at tries its live connection less and less often, and at once when somebody is back. This runs
// the real library: it keeps a socket that failed, so a mocked one would not notice a `connect()` that does nothing.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ConvexReactClient } from '../src/backend/client';

const MINUTE = 60_000;
const TOPIC = 'atlas-wW1-0123';

/** The home: whether it is up, when each socket was tried, and those that are open. */
const home = { up: true, tries: [] as number[], open: new Set<Socket>() };

class Socket {
  readyState = 0;
  bufferedAmount = 0;
  onopen?: (e: object) => void;
  onerror?: (e: object) => void;
  onclose?: (e: object) => void;
  onmessage?: (e: { data: string }) => void;
  constructor() {
    home.tries.push(Date.now());
    setTimeout(() => {
      if (this.readyState) return;
      if (!home.up) return this.drop();
      this.readyState = 1;
      home.open.add(this);
      this.onopen?.({});
    }, 100);
  }
  /** The home takes every join, leave and heartbeat. */
  send(message: string) {
    const [join, ref, topic] = JSON.parse(message) as (string | null)[];
    const data = JSON.stringify([join, ref, topic, 'phx_reply', { status: 'ok', response: {} }]);
    setTimeout(() => this.onmessage?.({ data }), 10);
  }
  drop() {
    this.close(1006);
  }
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    home.open.delete(this);
    if (code === 1006) this.onerror?.({});
    this.onclose?.({ code });
  }
}

let client: ConvexReactClient;
let lists = 0;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Something only a person does. */
const touch = () => window.dispatchEvent(new Event('pointerdown'));
const goAway = () => {
  home.up = false;
  home.tries = [];
  for (const socket of [...home.open]) socket.drop();
};
/** The home is back a few seconds after a try, so the next one by itself is far away. */
const justTried = async () => {
  for (home.tries = []; !home.tries.length;) await pass(1_000);
  await pass(5_000);
  home.up = true;
  home.tries = [];
};
const show = (visible: boolean) => {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(!visible);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(visible ? 'visible' : 'hidden');
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
};

beforeEach(async () => {
  vi.useFakeTimers();
  home.up = true;
  home.tries = [];
  lists = 0;
  touch();
  client = new ConvexReactClient('', {
    transport: {
      homeId: 'local',
      remote: false,
      origin: '',
      realtime: () => ({ url: 'http://home.test', key: 'made-up', transport: Socket as never }),
      fetch: async (path) => {
        if (!home.up) return new Response('{}', { status: 503, headers: { 'x-krnl-asleep': '1' } });
        if (path === '/api/realtime-token') {
          const claims = btoa(JSON.stringify({ atlas_workspaces: { W1: true } }));
          return Response.json({ pass: { token: `head.${claims}.sign`, expiresAt: Date.now() + 10 * MINUTE } });
        }
        lists++;
        return Response.json({
          results: [{ status: 'success', value: lists, deps: [{ topic: TOPIC, tables: ['issues'] }] }],
        });
      },
    },
  });
  client.setAuth(async () => 'made-up');
  client.subscribe('issues:list', {}, () => {});
  await vi.waitFor(() => expect(home.open.size).toBe(1));
  await pass(1_000);
});

afterEach(async () => {
  await client.close();
  for (const socket of [...home.open]) socket.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test('a window nobody is at tries about once a minute while its home is away', async () => {
  await pass(6 * MINUTE);
  goAway();
  await pass(60 * MINUTE);
  expect(home.tries.length).toBeGreaterThan(50);
  expect(home.tries.length).toBeLessThanOrEqual(65);
  // It still finds a home that is back by itself, within a minute.
  home.up = true;
  await pass(MINUTE + 500);
  expect(home.open.size).toBe(1);
});

test('somebody who comes back is connected within a second, once, and sees what changed', async () => {
  await pass(6 * MINUTE);
  goAway();
  await pass(60 * MINUTE);
  await justTried();
  const before = lists;
  // The pointer goes on moving while the socket opens.
  for (let i = 0; i < 20; i++) {
    touch();
    await pass(50);
  }
  expect(home.open.size).toBe(1);
  expect(home.tries).toHaveLength(1);
  expect(lists).toBeGreaterThan(before);
  await pass(4 * MINUTE);
  expect(home.tries).toHaveLength(1);
});

test('a window nobody is at connects as soon as its network is back', async () => {
  await pass(6 * MINUTE);
  goAway();
  await pass(60 * MINUTE);
  await justTried();
  window.dispatchEvent(new Event('online'));
  await pass(1_000);
  expect(home.open.size).toBe(1);
  expect(home.tries).toHaveLength(1);
});

test('a tab that is hidden asks nothing, and connects once when it is shown', async () => {
  await pass(6 * MINUTE);
  goAway();
  await pass(10 * MINUTE);
  show(false);
  await pass(2 * MINUTE);
  home.tries = [];
  await pass(60 * MINUTE);
  expect(home.tries).toHaveLength(0);
  home.up = true;
  show(true);
  await pass(1_000);
  expect(home.open.size).toBe(1);
  expect(home.tries).toHaveLength(1);
});

test('a client that closes as somebody comes back opens nothing', async () => {
  await pass(6 * MINUTE);
  goAway();
  await pass(60 * MINUTE);
  home.up = true;
  home.tries = [];
  touch();
  void client.close();
  await pass(2 * MINUTE);
  expect(home.tries).toHaveLength(0);
  expect(home.open.size).toBe(0);
});

test('somebody at the window waits no longer than before', async () => {
  touch();
  const left = Date.now();
  goAway();
  await pass(50_000);
  const at = [left, ...home.tries];
  const waits = at.slice(1).map((t, i) => Math.round((t - at[i]) / 1000));
  expect(waits.slice(0, 6)).toEqual([1, 2, 5, 10, 10, 10]);
});
