// The library behind live changes comes with the first answers, not with the app. Until it is there a topic waits for it, and one
// that was left meanwhile is never joined.
import { afterEach, expect, test, vi } from 'vitest';
import { ConvexReactClient } from '../src/backend/client';
import { realtimeLibrary } from '../src/backend/realtime';
import type { HomeTransport } from '../src/homes/transport';

type Library = typeof import('@supabase/realtime-js');
const made = vi.hoisted(() => ({ topics: [] as string[], connections: 0 }));
const waiting: ((library: Library) => void)[] = [];
const signals: AbortSignal[] = [];
vi.mock('../src/backend/realtime', async (original) => ({
  ...(await original<typeof import('../src/backend/realtime')>()),
  realtimeLibrary: vi.fn((signal: AbortSignal) => {
    signals.push(signal);
    return new Promise((come) => waiting.push(come as never));
  }),
}));
const library = {
  RealtimeClient: class {
    constructor() {
      made.connections++;
    }
    channel(topic: string) {
      made.topics.push(topic);
      const channel = { on: () => channel, subscribe: (told: (status: string) => void) => told('SUBSCRIBED') };
      return channel;
    }
    setAuth = async () => {};
    removeChannel = async () => {};
    disconnect = async () => {};
  },
} as unknown as Library;

const topicOf: Record<string, string> = { 'issues:list': 'issues', 'docs:list': 'docs' };
const asked: string[] = [];
function home() {
  const transport: HomeTransport = {
    homeId: 'local',
    remote: false,
    origin: '',
    realtime: () => null,
    fetch: async (path, init) => {
      asked.push(path);
      if (path === '/api/realtime-token') return Response.json({ pass: null });
      const { calls } = JSON.parse(String(init?.body)) as { calls: { path: string }[] };
      return Response.json({
        results: calls.map((call) => ({
          status: 'success',
          value: null,
          deps: topicOf[call.path] ? [{ topic: topicOf[call.path], tables: ['x'] }] : [],
        })),
      });
    },
  };
  return new ConvexReactClient('', { transport, realtimeUrl: 'https://realtime.test', realtimeKey: 'test' });
}
/** Shows `name`, and resolves with what stops it once the first answer is in. */
const watch = (client: ConvexReactClient, name: string) =>
  new Promise<() => void>((shown) => {
    const stop = client.subscribe(name, {}, () => shown(stop));
  });

afterEach(() => {
  vi.mocked(realtimeLibrary).mockClear();
  waiting.length = signals.length = made.topics.length = asked.length = 0;
  made.connections = 0;
});

test('the library is asked for once, when an answer first names a topic, and the pass travels beside it', async () => {
  const client = home();
  client.setAuth(async () => 'token');
  await watch(client, 'users:me');
  expect(realtimeLibrary).not.toHaveBeenCalled();
  await watch(client, 'issues:list');
  await watch(client, 'docs:list');
  await vi.waitFor(() => expect(asked).toContain('/api/realtime-token'));
  expect(realtimeLibrary).toHaveBeenCalledTimes(1);
  expect(made).toEqual({ connections: 0, topics: [] });
  waiting[0](library);
  await vi.waitFor(() => expect(made).toEqual({ connections: 1, topics: ['issues', 'docs'] }));
  await client.close();
});

test('what was left, or closed, before the library came is never joined', async () => {
  const client = home();
  const leave = await watch(client, 'issues:list');
  await watch(client, 'docs:list');
  leave();
  // The answer is let go of at once, and its topic with it.
  client.refresh('issues:list', {});
  const begun = vi.fn(() => () => {});
  client.whenLive(begun)();
  const stopped = vi.fn();
  const stop = client.whenLive(() => stopped);
  waiting[0](library);
  await vi.waitFor(() => expect(made.topics).toContain('docs'));
  expect(begun).not.toHaveBeenCalled();
  stop();
  expect(stopped).toHaveBeenCalledTimes(1);
  await client.close();

  const closed = home();
  await watch(closed, 'issues:list');
  await closed.close();
  expect(signals[1].aborted).toBe(true);
  waiting[1](library);
  await Promise.resolve();
  expect(made.connections).toBe(1);
});
