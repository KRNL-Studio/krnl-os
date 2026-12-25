// @vitest-environment happy-dom
// The library posts a broadcast over HTTP while its channel is not joined. So a page left open on a home that sleeps
// asked it four times a minute, to tell nobody that it was there. It says "here" on a joined channel or not at all.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import usePresence from '../src/backend/presence';
import { useBoardPresence } from '../src/boards/useBoardPresence';

const hooks = vi.hoisted(() => {
  let status = (_: string) => {};
  const channel = {
    state: 'closed',
    on: () => {},
    subscribe: (cb: (status: string) => void) => (status = cb),
    send: vi.fn(),
  };
  const realtime = { channel: () => channel, removeChannel: vi.fn() };
  const client = { whenLive: (begin: (rt: typeof realtime) => () => void) => begin(realtime) };
  const joined = () => {
    channel.state = 'joined';
    status('SUBSCRIBED');
  };
  const dropped = () => {
    channel.state = 'errored';
    status('CHANNEL_ERROR');
  };
  return { channel, client, joined, dropped };
});
const room = { topic: 'room', memberId: 'me', name: 'Me', pass: 'mine', key: {} };
vi.mock('../src/backend/react', () => ({ useConvex: () => hooks.client, useQuery: () => room }));
vi.mock('convex/react', () => ({ useConvex: () => hooks.client, useQuery: () => room }));

let point: (at: { x: number; y: number }) => void;
const nobody = () => {};
const pages = {
  room: function Room() {
    usePresence(null, 'room', 'me');
    return null;
  },
  board: function Board() {
    const { send } = useBoardPresence('board' as never, nobody);
    point = send;
    return null;
  },
};

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const said = () => hooks.channel.send.mock.calls.splice(0).map(([m]) => m.event);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  hooks.channel.state = 'closed';
  said();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test.each(['room', 'board'] as const)('a %s is told "here" only while its channel is joined', async (kind) => {
  const Page = pages[kind];
  const root = createRoot(document.createElement('div'));
  await act(() => root.render(<Page />));
  await advance(16_000);
  expect(said()).toEqual([]);
  hooks.joined();
  expect(said()).toEqual(['here']);
  await advance(15_000);
  expect(said()).toEqual(['here']);

  hooks.dropped();
  document.dispatchEvent(new Event('visibilitychange'));
  await advance(5 * 60_000);
  expect(said()).toEqual([]);

  // Joined again: the others hear at once.
  hooks.joined();
  expect(said()).toEqual(['here']);
  // A page that closes says so whatever its channel does.
  hooks.dropped();
  await act(() => root.unmount());
  expect(said()).toEqual(['bye']);
});

test('a pointer that moves on a board is sent only while its channel is joined, and is told with the next "here"', async () => {
  const root = createRoot(document.createElement('div'));
  await act(() => root.render(<pages.board />));
  hooks.joined();
  said();
  hooks.dropped();
  point({ x: 1, y: 2 });
  await advance(1_000);
  expect(said()).toEqual([]);
  hooks.joined();
  expect(hooks.channel.send.mock.calls[0][0]).toMatchObject({ event: 'here', payload: { x: 1, y: 2 } });
  said();
  point({ x: 3, y: 4 });
  await advance(100);
  expect(said()).toEqual(['at']);
  await act(() => root.unmount());
});
