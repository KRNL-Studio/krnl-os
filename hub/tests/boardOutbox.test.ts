import { describe, expect, test, vi } from 'vitest';
import { BoardOutbox, outboxKey, STUCK_MS, toQueued, type QueuedOp } from '../src/boards/outbox';

function memory(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

const op = (hid: string): QueuedOp => ({ hid, label: 'Edit', op: '{"type":"noop"}', inv: '{"type":"noop"}' });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('board op outbox (BOARD-4, BOARD-7)', () => {
  test('ops are sent in order, and storage is cleared once they are stored', async () => {
    const stored: string[][] = [];
    const storage = memory();
    const box = new BoardOutbox('b1', async (_id, ops) => void stored.push(ops.map((o) => o.hid)), storage);
    box.add([op('a'), op('b')]);
    box.add([op('c')]);
    await vi.waitFor(() => expect(box.pending).toBe(0));
    expect(stored.flat()).toEqual(['a', 'b', 'c']);
    expect(storage.data.has(outboxKey('b1'))).toBe(false);
  });

  test('an op already queued is not queued twice', async () => {
    const sent: string[] = [];
    const box = new BoardOutbox('b1', async (_id, ops) => {
      for (const o of ops) sent.push(o.hid);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }, null);
    box.add([op('a')]);
    box.add([op('a'), op('b')]);
    await vi.waitFor(() => expect(box.pending).toBe(0));
    expect(sent).toEqual(['a', 'b']);
  });

  test('a failed send keeps every op and retries, without waiting for another edit', async () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      const sent: string[] = [];
      const box = new BoardOutbox('b1', async (_id, ops) => {
        if (fail) throw new Error('offline');
        for (const o of ops) sent.push(o.hid);
      }, null);
      box.add([op('a'), op('b')]);
      await vi.advanceTimersByTimeAsync(0);
      expect(box.pending).toBe(2);
      expect(box.lastError).toBe('offline');

      fail = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toEqual(['a', 'b']);
      expect(box.pending).toBe(0);
      expect(box.lastError).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test('retry() sends straight away when the connection comes back', async () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      const box = new BoardOutbox('b1', async () => {
        if (fail) throw new Error('offline');
      }, null);
      box.add([op('a')]);
      await vi.advanceTimersByTimeAsync(0);
      fail = false;
      box.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(box.pending).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('ops left in storage by an unloaded page are restored and sent', async () => {
    const saved = [{ hid: 'old', label: 'Add card', op: { type: 'createCard' }, inv: { type: 'deleteCard' } }];
    const storage = memory({ [outboxKey('b1')]: JSON.stringify(saved) });
    const sent: QueuedOp[] = [];
    const box = new BoardOutbox('b1', async (_id, ops) => void sent.push(...ops), storage);
    await vi.waitFor(() => expect(box.pending).toBe(0));
    expect(sent).toEqual([{ hid: 'old', label: 'Add card', op: '{"type":"createCard"}', inv: '{"type":"deleteCard"}' }]);
  });

  test('a corrupt stored queue is ignored rather than breaking the board', () => {
    const storage = memory({ [outboxKey('b1')]: '{not json' });
    const box = new BoardOutbox('b1', async () => {}, storage);
    expect(box.pending).toBe(0);
  });

  test('large queues go out in batches the server accepts', async () => {
    const sizes: number[] = [];
    const box = new BoardOutbox('b1', async (_id, ops) => void sizes.push(ops.length), null);
    box.add(Array.from({ length: 250 }, (_, i) => op('h' + i)));
    await vi.waitFor(() => expect(box.pending).toBe(0));
    expect(sizes).toEqual([100, 100, 50]);
  });

  test('ops count as stuck only after waiting STUCK_MS, so a normal save never shows the banner', async () => {
    let release = () => {};
    const box = new BoardOutbox('b1', () => new Promise<void>((resolve) => (release = resolve)), null);
    expect(box.stuckIn()).toBeNull();
    const t0 = Date.now();
    box.add([op('a')]);
    expect(box.stuckIn(t0)).toBeGreaterThan(STUCK_MS - 100);
    expect(box.stuckIn(t0 + STUCK_MS + 100)).toBe(0);
    release();
    await vi.waitFor(() => expect(box.pending).toBe(0));
    expect(box.stuckIn(t0 + STUCK_MS + 100)).toBeNull();
  });
});

describe('toQueued', () => {
  test('objects from the canvas become the JSON text the server stores', () => {
    expect(toQueued({ hid: 'x', label: 'Edit', op: { type: 'patchComponent' }, inv: { type: 'noop' } })).toEqual({
      hid: 'x', label: 'Edit', op: '{"type":"patchComponent"}', inv: '{"type":"noop"}',
    });
  });

  test('an entry without an id cannot be deduplicated or acknowledged, so it is refused', () => {
    expect(toQueued({ op: {}, inv: {} })).toBeNull();
  });
});
