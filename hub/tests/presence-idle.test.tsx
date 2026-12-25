// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import usePresence from '../src/backend/presence';

const hooks = vi.hoisted(() => {
  const events = new Map<string, (msg: unknown) => void>();
  const channel = {
    state: 'joined',
    on: (_: string, { event }: { event: string }, cb: (msg: unknown) => void) => events.set(event, cb),
    subscribe: (cb: (status: string) => void) => cb('SUBSCRIBED'),
    send: vi.fn(),
  };
  const realtime = { channel: () => channel, removeChannel: vi.fn() };
  const client = { whenLive: (begin: (rt: typeof realtime) => () => void) => begin(realtime) };
  return { events, channel, client };
});
vi.mock('../src/backend/react', () => ({
  useConvex: () => hooks.client,
  useQuery: () => ({ topic: 'room', memberId: 'me', pass: 'mine', key: {} }),
}));
vi.mock('../shared/presence', () => ({ verifyPresence: async () => true }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('presence only repaints when membership changes and expires silent tabs after the latest beat', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const host = document.createElement('div');
  const root = createRoot(host);
  const paint = vi.fn();
  function Room() {
    const people = usePresence(null, 'room', 'me');
    paint();
    return <span>{people?.filter((p) => p.online).length}</span>;
  }
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const beat = () =>
    act(async () => {
      hooks.events.get('here')!({ payload: { userId: 'bea', tab: 'one', pass: 'hers' } });
    });
  try {
    await act(() => root.render(<Room />));
    await advance(10_000);
    expect.soft(paint).toHaveBeenCalledTimes(1);
    await beat();
    expect(host.textContent).toBe('2');
    paint.mockClear();
    await advance(15_000);
    await beat();
    expect.soft(paint).not.toHaveBeenCalled();
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    paint.mockClear();
    await advance(41_000);
    expect.soft(paint).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    await act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(host.textContent).toBe('1');
    await beat();
    await advance(39_999);
    expect(host.textContent).toBe('2');
    await advance(1);
    expect(host.textContent).toBe('1');
  } finally {
    await act(() => root.unmount());
  }
});
