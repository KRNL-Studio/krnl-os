// On a slow route every request is a third of a second. A page asked for everything again when its live channels
// joined, and again when it heard of its own write. The core now counts its changes, an answer says how many it has
// seen, and the client asks again only for what an answer does not have.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ConvexReactClient } from '../src/backend/client';
import type { HomeTransport } from '../src/homes/transport';

const live = vi.hoisted(() => ({
  joins: new Map<string, () => void>(),
  tell: new Map<string, (msg: unknown) => void>(),
  channels: new Map<string, { topic: string; leaving: boolean }>(),
  /** Until the core has let go of a channel that is left. */
  letGo: Promise.resolve(),
}));

vi.mock('@supabase/realtime-js', () => ({
  REALTIME_SUBSCRIBE_STATES: { SUBSCRIBED: 'SUBSCRIBED', CHANNEL_ERROR: 'CHANNEL_ERROR' },
  RealtimeClient: class {
    channel(topic: string) {
      // As the library does, one that is on its way out too, and that one joins nothing.
      const have = live.channels.get(topic);
      if (have) return have;
      const channel = {
        topic,
        leaving: false,
        joinPush: { receivedResp: { response: {} as { changed?: number[] } } },
        on(_type: string, _filter: unknown, told: (msg: unknown) => void) {
          live.tell.set(topic, told);
          return channel;
        },
        subscribe(status: (s: string) => void) {
          if (channel.leaving) return channel;
          live.joins.set(topic, () => {
            channel.joinPush.receivedResp.response = { changed: core.counts ? [core.run, core.last] : undefined };
            status('SUBSCRIBED');
          });
          return channel;
        },
      };
      live.channels.set(topic, channel);
      return channel;
    }
    setAuth = () => Promise.resolve();
    removeChannel = async (channel: { topic: string; leaving: boolean }) => {
      channel.leaving = true;
      await live.letGo;
      live.channels.delete(channel.topic);
      return 'ok';
    };
    disconnect = () => Promise.resolve();
  },
}));

const TOPIC = 'atlas-wW1-0123';
/** The core: how many changes it has counted, and the count at the topic's last one. */
const core = { run: 7, count: 0, last: 0, counts: true, ms: undefined as number | undefined };
let asked: string[] = [];
/** Runs on the core after it has read an answer, before the answer arrives. */
let meanwhile = () => {};
let client: ConvexReactClient;

const change = () => (core.last = ++core.count);
const tell = (table = 'issues') => live.tell.get(TOPIC)!({ payload: { tables: [table] }, ...(core.counts ? { at: [core.run, core.last] } : {}) });
const settle = () => vi.advanceTimersByTimeAsync(100);

const transport: HomeTransport = {
  homeId: 'local',
  remote: false,
  origin: '',
  realtime: () => null,
  fetch: async (path, init) => {
    if (path === '/api/realtime-token') return Response.json({ pass: null });
    const { calls } = JSON.parse(String(init?.body)) as { calls: { kind: string; path: string }[] };
    const at = () => (core.counts ? { at: [core.run, core.count] } : {});
    const results = calls.map(({ kind, path: name }) => {
      asked.push(name);
      if (kind === 'query')
        return { status: 'success', value: name.startsWith('files:') ? '/api/storage/a' : core.count, deps: [{ topic: TOPIC, tables: ['issues'] }], ...at(), ms: core.ms };
      change();
      return { status: 'success', value: null, writes: [{ topic: TOPIC, tables: ['issues'] }], ...at() };
    });
    meanwhile();
    return Response.json({ results });
  },
};

/** Shows a query, its channel joined. */
async function show(name = 'issues:list') {
  const stop = client.subscribe(name, {}, () => {});
  await settle();
  live.joins.get(TOPIC)!();
  await settle();
  return stop;
}

const open = () => new ConvexReactClient('', { transport, realtimeUrl: 'https://realtime.test', realtimeKey: 'test' });

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(core, { run: 7, count: 5, last: 3, counts: true, ms: undefined });
  asked = [];
  meanwhile = () => {};
  client = open();
});

afterEach(async () => {
  await client.close();
  live.joins.clear();
  live.tell.clear();
  live.channels.clear();
  live.letGo = Promise.resolve();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('a page asks once, though its channel joins after the answer', async () => {
  await show();
  expect(asked).toEqual(['issues:list']);
});

test('a change between the answer and the join is asked for', async () => {
  client.subscribe('issues:list', {}, () => {});
  await settle();
  change();
  live.joins.get(TOPIC)!();
  await settle();
  expect(asked).toEqual(['issues:list', 'issues:list']);
  expect(client.current('issues:list', {}).value).toBe(core.count);
});

test('a first answer that a change has just passed by is shown while it is asked for again', async () => {
  const seen: unknown[] = [];
  let shown: unknown[] = [];
  meanwhile = () => {
    meanwhile = () => (shown = [...seen]);
    change();
    client.refreshAll();
  };
  client.subscribe('issues:list', {}, () => seen.push(client.current('issues:list', {}).value));
  await settle();
  expect(shown).toEqual([5]);
  expect(seen).toEqual([5, 6]);
});

test('a core that restarted, or one that does not count, is asked again as before', async () => {
  await show();
  core.run = 8;
  live.joins.get(TOPIC)!();
  await settle();
  expect(asked).toHaveLength(2);
  core.counts = false;
  live.joins.get(TOPIC)!();
  await settle();
  expect(asked).toHaveLength(3);
  tell();
  await settle();
  expect(asked).toHaveLength(4);
});

test("a person's own change is read once, not again when it is announced", async () => {
  await show();
  asked = [];
  // The announcement can come before or after the write's own answer.
  meanwhile = () => {
    meanwhile = () => {};
    tell();
  };
  const saved = client.mutation('issues:update', {});
  await settle();
  await saved;
  tell();
  await settle();
  expect(asked).toEqual(['issues:update', 'issues:list']);
  expect(client.current('issues:list', {}).value).toBe(core.count);
});

test("somebody else's change is read, also one announced while an answer was on its way", async () => {
  await show();
  change();
  tell();
  await settle();
  expect(asked).toHaveLength(2);
  // The second query's answer was read before the change, and arrives after word of it.
  meanwhile = () => {
    meanwhile = () => {};
    change();
    tell();
  };
  client.subscribe('issues:other', {}, () => {});
  await settle();
  expect(client.current('issues:other', {}).value).toBe(core.count);
  expect(client.current('issues:list', {}).value).toBe(core.count);
});

test('going back to a page within the half hour shows it at once, and asks nothing after a moment away unless it changed', async () => {
  const leave = await show();
  leave();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(client.current('issues:list', {}).loaded).toBe(true);
  client.subscribe('issues:list', {}, () => {})();
  await settle();
  expect(asked).toHaveLength(1);
  change();
  tell();
  await settle();
  expect(asked).toHaveLength(1);
  const back = client.subscribe('issues:list', {}, () => {});
  expect(client.current('issues:list', {}).loaded).toBe(true);
  await settle();
  expect(asked).toHaveLength(2);
  back();
  // Its topic is left by now, so whoever comes back sees it at once and the core is asked whether it is the same.
  await vi.advanceTimersByTimeAsync(20 * 60_000);
  expect(client.current('issues:list', {}).loaded).toBe(true);
  client.subscribe('issues:list', {}, () => {})();
  await settle();
  expect(asked).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(client.current('issues:list', {}).loaded).toBe(false);
});

test('a page that is come back to just as its topic is being left hears of changes again', async () => {
  const leave = await show();
  leave();
  let done!: () => void;
  live.letGo = new Promise((resolve) => (done = resolve));
  await vi.advanceTimersByTimeAsync(10_000);
  live.joins.clear();
  client.subscribe('issues:list', {}, () => {});
  await settle();
  done();
  await settle();
  live.joins.get(TOPIC)!();
  await settle();
  asked = [];
  change();
  tell();
  await settle();
  expect(asked).toEqual(['issues:list']);
  expect(client.current('issues:list', {}).value).toBe(core.count);
});

test('an answer with a link to a file is not kept past the time its link is good for', async () => {
  const leave = await show('files:list');
  leave();
  await vi.advanceTimersByTimeAsync(4 * 60_000);
  expect(client.current('files:list', {}).loaded).toBe(true);
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  expect(client.current('files:list', {}).loaded).toBe(false);
});

test('only so many answers are kept, and the oldest goes first', async () => {
  for (let n = 0; n <= 200; n++) client.prefetch(`list:${n}`, {});
  await vi.advanceTimersByTimeAsync(12_000);
  expect(client.current('list:0', {}).loaded).toBe(false);
  expect(client.current('list:1', {}).loaded).toBe(true);
  expect(client.current('list:200', {}).loaded).toBe(true);
});

test('a change to something an answer did not come from is not a reason to ask for it again', async () => {
  await show();
  // Word of a new message comes while the issues are on their way.
  meanwhile = () => {
    meanwhile = () => {};
    change();
    tell('messages');
  };
  client.refreshAll();
  await settle();
  expect(asked).toEqual(['issues:list', 'issues:list']);
});

test("a costly answer rests between other people's changes, and has the last of them", async () => {
  core.ms = 200;
  await show();
  await vi.advanceTimersByTimeAsync(4_000);
  asked = [];
  // The first change after a quiet while is asked for at once. A busy minute then costs a few answers, not one a change.
  for (let n = 0; n < 60; n++) {
    change();
    tell();
    await vi.advanceTimersByTimeAsync(1_000);
    if (!n) expect(asked).toHaveLength(1);
  }
  expect(asked.length).toBeLessThanOrEqual(16);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(client.current('issues:list', {}).value).toBe(core.count);
});

test('changes that never stop do not keep a costly answer being worked out', async () => {
  core.ms = 200;
  await show();
  await vi.advanceTimersByTimeAsync(4_000);
  asked = [];
  // Each answer arrives after word of one more change.
  meanwhile = () => {
    change();
    tell();
  };
  change();
  tell();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(asked).toHaveLength(1);
});

test("a person's own change does not wait for an answer to rest", async () => {
  core.ms = 200;
  await show();
  asked = [];
  await Promise.all([client.mutation('issues:update', {}), settle()]);
  expect(asked).toEqual(['issues:update', 'issues:list']);
  expect(client.current('issues:list', {}).value).toBe(core.count);
});

test('a window nobody sees asks for nothing until it is seen, and then once', async () => {
  const page = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', page);
  vi.stubGlobal('window', new EventTarget());
  const see = (seen: boolean) => {
    page.hidden = !seen;
    page.dispatchEvent(new Event('visibilitychange'));
  };
  await client.close();
  client = open();
  await show();
  asked = [];
  see(false);
  for (let n = 0; n < 20; n++) {
    change();
    tell();
    await vi.advanceTimersByTimeAsync(1_000);
  }
  live.joins.get(TOPIC)!();
  await settle();
  expect(asked).toEqual([]);
  see(true);
  await settle();
  expect(asked).toEqual(['issues:list']);
  expect(client.current('issues:list', {}).value).toBe(core.count);
  // Out of sight for longer, it asks for everything again, once.
  asked = [];
  see(false);
  for (let n = 0; n < 60; n++) {
    change();
    tell();
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(asked).toEqual([]);
  see(true);
  await settle();
  expect(asked).toEqual(['issues:list']);
});
