// Another space of the person's on KRNL Cloud, asked from the open one (src/spaces). What is refused, what a space
// that cannot answer looks like, and that nothing of it is mistaken for the open one. The network is replaced.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { CloudSpace, SpaceAnswer } from '../shared/spaces';
import { ConvexReactClient } from '../src/backend/client';
import type { HomeTransport } from '../src/homes/transport';
import { cloudSpaces } from '../src/spaces/cloud';
import { notDone, stateLine } from '../src/spaces/words';

type Call = { kind: string; path: string; args: Record<string, unknown> };
const space = (id: string, over: Partial<CloudSpace> = {}): CloudSpace => ({
  id,
  name: id.toUpperCase(),
  kind: 'team',
  role: 'member',
  address: `https://${id}.krnl.example`,
  state: 'ready',
  here: false,
  count: null,
  ...over,
});

let asked: { path: string; body?: { calls: Call[] } }[];
let spaces: CloudSpace[];
let answer: (id: string, calls: Call[]) => SpaceAnswer | Response | Promise<SpaceAnswer | Response>;
let open: ConvexReactClient;
const ready = (calls: Call[], value: unknown = {}): SpaceAnswer => ({
  state: 'ready',
  results: calls.map(() => ({ status: 'success', value })),
  closed: null,
});

const transport: HomeTransport = {
  homeId: 'local',
  remote: false,
  origin: '',
  realtime: () => null,
  async fetch(path, init) {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    asked.push({ path, body });
    if (path === '/api/spaces') return Response.json({ spaces });
    const id = /^\/api\/spaces\/([^/]+)\/rpc$/.exec(path)?.[1];
    if (!id) return Response.json({ results: [] });
    const got = await answer(id, body.calls);
    return got instanceof Response ? got : Response.json(got);
  },
};

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  spaces = [space('a', { here: true }), space('b')];
  answer = (_, calls) => ready(calls);
  open = new ConvexReactClient('', { transport });
});
afterEach(async () => {
  await open.close();
  vi.useRealTimers();
});
const settle = () => vi.advanceTimersByTimeAsync(1);

test('a read there goes through the open space, a few at a time, and says only what is asked', async () => {
  const there = cloudSpaces(open).client(spaces[1]);
  const reads = Array.from({ length: 10 }, (_, i) => there.query('inbox:list', { workspaceId: '$space', i }));
  await settle();
  await Promise.all(reads);
  expect(asked.map((a) => [a.path, a.body!.calls.length])).toEqual([
    ['/api/spaces/b/rpc', 8],
    ['/api/spaces/b/rpc', 2],
  ]);
  // The core refuses a call with anything else in it.
  expect(Object.keys(asked[0].body!.calls[0])).toEqual(['kind', 'path', 'args']);
  await expect(there.fetch('/api/storage/upload', { method: 'POST' })).rejects.toThrow('Not offered');
  expect(there.realtime).toBeNull();
});

test('a change there is sent once, and what is shown from there is read again before it is over', async () => {
  let done = false;
  answer = (_, calls) => {
    if (calls[0].kind === 'mutation') done = true;
    return ready(calls, { done });
  };
  const there = cloudSpaces(open).client(spaces[1]);
  there.subscribe('inbox:list', {}, () => {});
  await settle();
  expect(there.current('inbox:list', {}).value).toEqual({ done: false });
  const change = there.mutation('inbox:markManyDone', { ids: ['n1'] });
  await settle();
  await change;
  expect(there.current('inbox:list', {}).value).toEqual({ done: true });
  expect(asked.filter((a) => a.body?.calls[0].kind === 'mutation')).toHaveLength(1);
  expect(asked.at(-1)!.body!.calls[0]).not.toHaveProperty('opId');
});

test('a space that cannot answer keeps what is shown, breaks nothing, and says so in the list', async () => {
  const mine = cloudSpaces(open);
  mine.subscribe(() => {});
  await settle();
  const there = mine.client(spaces[1]);
  there.subscribe('inbox:list', {}, () => {});
  await settle();
  answer = () => ({ state: 'asleep', sent: false });
  there.refreshAll();
  await settle();
  expect(there.current('inbox:list', {})).toMatchObject({ value: {}, error: null, loaded: true });
  expect(mine.list().map((s) => s.state)).toEqual(['ready', 'asleep']);
  // It is not asked again and again: a sleeping space answers when it is opened.
  asked = [];
  await vi.advanceTimersByTimeAsync(50_000);
  expect(asked).toEqual([]);
  // A change says that it was not made, or that it may have been.
  await expect(Promise.all([there.mutation('inbox:markManyDone', {}), settle()])).rejects.toThrow('was not sent');
  answer = () => ({ state: 'slow', sent: true });
  await expect(Promise.all([there.mutation('inbox:markManyDone', {}), settle()])).rejects.toThrow('may or may not');
});

test('someone who left a space loses it here with the next answer', async () => {
  const mine = cloudSpaces(open);
  mine.subscribe(() => {});
  await settle();
  const there = mine.client(spaces[1]);
  answer = () => ({ state: 'gone', sent: false });
  there.subscribe('inbox:list', {}, () => {});
  await settle();
  expect(mine.list().map((s) => s.id)).toEqual(['a']);
  spaces = [spaces[0]];
  await mine.reload();
  expect(there.isClosed).toBe(true);
});

test('what is not offered from here is an error at once, and one space’s trouble stays its own', async () => {
  spaces.push(space('c'));
  answer = (id, calls) => (id === 'b' ? new Response('{}', { status: 403 }) : ready(calls, id));
  const mine = cloudSpaces(open);
  const [b, c] = [mine.client(spaces[1]), mine.client(spaces[2])];
  const got = Promise.allSettled([b.query('docs:list', {}), c.query('inbox:list', {})]);
  await settle();
  const [refused, fine] = await got;
  expect(refused).toMatchObject({ status: 'rejected', reason: { message: 'Open B to do this.' } });
  expect(fine).toMatchObject({ status: 'fulfilled', value: 'c' });
  expect(asked.filter((a) => a.path.includes('/b/'))).toHaveLength(1);
});

test('the other spaces’ clients close with the open one, and it is asked for nothing more', async () => {
  const mine = cloudSpaces(open);
  mine.subscribe(() => {});
  await settle();
  const there = mine.client(spaces[1]);
  await open.close();
  expect(there.isClosed).toBe(true);
  asked = [];
  await vi.advanceTimersByTimeAsync(300_000);
  expect(asked).toEqual([]);
});

test('each state has its words', () => {
  expect(stateLine('asleep', { waiting: 3, unread: 1, at: 0 })).toBe('Asleep, with 3 waiting on you, 1 new');
  expect(stateLine('asleep', { waiting: 0, unread: 0, at: 0 })).toBe('Asleep');
  expect(notDone('Vale', 'suspended', false)).toBe('Vale is paused, so this was not sent.');
});
