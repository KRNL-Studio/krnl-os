/**
 * Board operations on their way to the server.
 *
 * The canvas runs in a frame that the page can take down at any moment (navigating
 * away, closing the tab). Anything it has not had confirmed is handed here, to a queue
 * that belongs to the page's module, not the component: it keeps sending after the
 * board is gone. The queue is mirrored to localStorage, so a page unload does not lose
 * it either. The server ignores an op it has already stored (by its id), so resending
 * after a lost reply is safe.
 *
 * A queue is one home's (src/homes): its storage key names the home (the Local home keeps the key it
 * always had), and the queues of a client are dropped when that client closes, so ops queued in one home are
 * never sent to another.
 */
import { homeRemoved, homeScopedKey, safeStorage, saveHomeItem } from '@/homes/scope';

export type QueuedOp = { hid: string; label: string; op: string; inv: string };

/** The write for one batch. Resolves when the server has stored it. */
export type SendBatch = (boardId: string, ops: QueuedOp[]) => Promise<unknown>;

export type OutboxStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const BATCH = 100; // the server accepts 200 per call; leave headroom
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 60_000;
/* How long ops wait before the page says so. A change normally lands in a fraction of a
   second, and announcing every one put a banner above the board for that moment: the
   board jumped down and back on every edit, and a click aimed at a card hit the canvas. */
export const STUCK_MS = 3_000;

export const outboxKey = (boardId: string, homeId?: string) => homeScopedKey(`atlas.canvas.outbox.${boardId}`, homeId);

/** Shape a value the canvas handed over: its op and inverse are objects there, strings on the wire. */
export function toQueued(entry: { hid?: unknown; label?: unknown; op?: unknown; inv?: unknown }): QueuedOp | null {
  if (typeof entry.hid !== 'string' || !entry.hid) return null;
  const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v ?? null));
  return {
    hid: entry.hid,
    label: typeof entry.label === 'string' ? entry.label : 'Change',
    op: text(entry.op),
    inv: text(entry.inv),
  };
}

export class BoardOutbox {
  private queue: QueuedOp[] = [];
  private known = new Set<string>();
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private delay = RETRY_MIN_MS;
  private since: number | null = null;
  lastError: string | null = null;
  private listeners = new Set<() => void>();
  private disposed = false;
  private readonly key: string;

  constructor(
    readonly boardId: string,
    private send: SendBatch,
    private storage: OutboxStorage | null = null,
    readonly homeId?: string,
  ) {
    this.key = outboxKey(boardId, homeId);
    this.restore();
    if (this.queue.length) void this.drain();
  }

  /** Stop: its home closed. What is still queued stays in storage for when that home opens again. */
  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.listeners.clear();
  }

  /** Ops not yet stored on the server. */
  get pending(): number {
    return this.queue.length;
  }

  /** Milliseconds until the waiting ops count as stuck: 0 once they are, null when nothing waits. */
  stuckIn(now = Date.now()): number | null {
    if (!this.queue.length || this.since === null) return null;
    return Math.max(0, this.since + STUCK_MS - now);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private notify() {
    for (const fn of this.listeners) fn();
  }

  private removed(): boolean {
    return homeRemoved(this.key, this.storage ?? safeStorage());
  }

  private drop(): void {
    this.queue.length = 0;
    this.known.clear();
    this.since = null;
    this.lastError = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Add ops and start sending. An op already queued is not queued twice. */
  add(entries: QueuedOp[]): void {
    if (this.disposed) return;
    if (this.removed()) {
      this.drop();
      this.notify();
      return;
    }
    let added = 0;
    if (!this.queue.length) this.since = Date.now();
    for (const e of entries) {
      if (this.known.has(e.hid)) continue;
      this.known.add(e.hid);
      this.queue.push(e);
      added++;
    }
    if (added) this.persist();
    this.notify();
    void this.drain();
  }

  /** Try again now, as if the connection had just come back. */
  retry(): void {
    if (this.disposed) return;
    if (this.removed()) {
      this.drop();
      this.notify();
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.delay = RETRY_MIN_MS;
    void this.drain();
  }

  /** Stored ops left behind by a page that was unloaded before they were sent. */
  private restore(): void {
    if (!this.storage || this.removed()) return;
    try {
      const raw = this.storage.getItem(this.key);
      if (!raw) return;
      const list = JSON.parse(raw) as unknown;
      if (!Array.isArray(list)) return;
      for (const item of list) {
        const e = toQueued(item as Record<string, unknown>);
        if (e && !this.known.has(e.hid)) {
          this.known.add(e.hid);
          this.queue.push(e);
        }
      }
      if (this.queue.length) this.since = Date.now();
    } catch {
      // Unreadable storage is not a reason to stop the page working.
    }
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      if (this.queue.length) saveHomeItem(this.storage, this.key, JSON.stringify(this.queue));
      else this.storage.removeItem(this.key);
    } catch {
      // Full storage: the queue still lives in memory for this page.
    }
  }

  private async drain(): Promise<void> {
    if (this.running || this.disposed || !this.queue.length) return;
    this.running = true;
    try {
      while (this.queue.length && !this.disposed) {
        if (this.removed()) {
          this.drop();
          return;
        }
        const batch = this.queue.slice(0, BATCH);
        try {
          await this.send(this.boardId, batch);
        } catch (err) {
          if (this.disposed) return;
          if (this.removed()) {
            this.drop();
            return;
          }
          this.lastError = err instanceof Error ? err.message : String(err);
          this.schedule();
          return;
        }
        if (this.removed()) {
          this.drop();
          return;
        }
        this.queue.splice(0, batch.length);
        this.since = this.queue.length ? Date.now() : null;
        for (const e of batch) this.known.delete(e.hid);
        this.lastError = null;
        this.delay = RETRY_MIN_MS;
        this.persist();
        this.notify();
      }
    } finally {
      this.running = false;
      this.notify();
    }
  }

  private schedule(): void {
    if (this.timer || this.disposed || this.removed()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.drain();
    }, this.delay);
    this.delay = Math.min(RETRY_MAX_MS, this.delay * 2);
  }
}

/** What a queue belongs to: one home's backend client (src/backend/client.ts). */
export type OutboxOwner = { readonly homeId: string; onClose: (fn: () => void) => () => void };

const boxes = new WeakMap<OutboxOwner, Map<string, BoardOutbox>>();

/** The one queue for a board on `owner`'s home. Created on first use, kept until that home's client closes. */
export function outboxFor(
  owner: OutboxOwner,
  boardId: string,
  send: SendBatch,
  storage: OutboxStorage | null,
): BoardOutbox {
  let mine = boxes.get(owner);
  if (!mine) {
    const made = new Map<string, BoardOutbox>();
    boxes.set(owner, made);
    owner.onClose(() => {
      for (const box of made.values()) box.dispose();
      made.clear();
    });
    mine = made;
  }
  let box = mine.get(boardId);
  if (!box) {
    box = new BoardOutbox(boardId, send, storage, owner.homeId);
    mine.set(boardId, box);
  }
  return box;
}
