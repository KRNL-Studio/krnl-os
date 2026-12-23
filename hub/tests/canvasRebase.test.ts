import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, test } from 'vitest';

/* Two canvases apply their own changes at once and learn the server's order afterwards (KOB-33).
   public/canvas/rebase.js decides what each does with that order; this runs that same file,
   unchanged, outside the browser, on a small board of values and lists. */
const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, '../public/canvas/rebase.js'), 'utf8');
const sandbox: { Rebase?: unknown } = {};
runInNewContext(source, sandbox, { filename: 'rebase.js' });

type Op = { type: string; [key: string]: unknown };
type Item = { hid: string; op: Op; inv: Op };
type Entry = { hid?: string; op: Op | null; by?: string };
const { Rebase } = sandbox as {
  Rebase: {
    fold: (args: {
      pending: Item[];
      entries: Array<Entry | null>;
      valid: (op: Op) => boolean;
      apply: (op: Op) => Op;
      reapplied?: (item: Item, inverse: Op) => void;
    }) => {
      fresh: Entry[];
      confirmed: Item[];
      skipped: Array<{ entry: Entry; error: unknown }>;
      dropped: Item[];
      inverses: Map<Entry, Op>;
    };
    makeRoom: <T extends { id: string }>(mine: T[], theirs: T[], overlaps: (a: T, b: T) => boolean) => T[];
  };
};

/** A board of named values and one list. The ops are the kinds the canvas has: set a value,
 *  add and remove a list item. Each returns its exact inverse, as the canvas's OPS do. */
class Board {
  values: Record<string, string> = { text: 'start', title: 'start' };
  list: string[] = [];
  applied = 0;

  apply = (op: Op): Op => {
    this.applied++;
    switch (op.type) {
      case 'set': {
        const key = op.key as string;
        const before = this.values[key];
        this.values[key] = op.value as string;
        return { type: 'set', key, value: before };
      }
      case 'push':
        this.list.push(op.item as string);
        return { type: 'removeAt', at: this.list.length - 1 };
      case 'insert':
        this.list.splice(op.at as number, 0, op.item as string);
        return { type: 'removeAt', at: op.at };
      case 'remove': {
        const at = this.list.indexOf(op.item as string);
        if (at < 0) throw new Error('nothing to remove');
        this.list.splice(at, 1);
        return { type: 'insert', at, item: op.item };
      }
      case 'removeAt': {
        const at = op.at as number;
        if (at < 0 || at >= this.list.length) throw new Error('nothing to remove');
        const [item] = this.list.splice(at, 1);
        return { type: 'insert', at, item };
      }
      case 'noop':
        return { type: 'noop' };
      default:
        throw new Error(`unknown op ${op.type}`);
    }
  };
  valid = (op: Op) => ['set', 'push', 'insert', 'remove', 'removeAt', 'noop'].includes(op.type);
  state = () => JSON.stringify([this.values, this.list]);
}

/** One canvas: it applies its own change at once, keeps it unconfirmed, and folds in what the server sends. */
class Client {
  board = new Board();
  pending: Item[] = [];
  sent = 0;
  constructor(public name: string) {}

  make(op: Op) {
    const hid = `${this.name}${this.sent++}`;
    const inv = this.board.apply(op);
    this.pending.push({ hid, op, inv });
    return { hid, op, by: this.name };
  }
  receive(entries: Entry[]) {
    return Rebase.fold({ pending: this.pending, entries, valid: this.board.valid, apply: this.board.apply });
  }
}

const set = (key: string, value: string): Op => ({ type: 'set', key, value });

describe('folding the server order into a canvas with unconfirmed changes', () => {
  test('two canvases that edit the same text converge on what the server kept', () => {
    const a = new Client('a');
    const b = new Client('b');
    // Both edit within a second. The server happens to store A's first.
    const fromA = a.make(set('text', 'A wrote this'));
    const fromB = b.make(set('text', 'B wrote this'));
    const log = [fromA, fromB];

    // Before this fix each canvas skipped its own and applied the other's, so A showed B's and B showed A's.
    a.receive(log);
    b.receive(log);
    expect(a.board.values.text).toBe('B wrote this');
    expect(b.board.values.text).toBe('B wrote this');
    expect(a.pending).toEqual([]);
    expect(b.pending).toEqual([]);
  });

  test('the server keeping the other order is followed just the same', () => {
    const a = new Client('a');
    const b = new Client('b');
    const fromA = a.make(set('text', 'A wrote this'));
    const fromB = b.make(set('text', 'B wrote this'));
    const log = [fromB, fromA];
    a.receive(log);
    b.receive(log);
    expect(a.board.values.text).toBe('A wrote this');
    expect(b.board.values.text).toBe('A wrote this');
  });

  test('a change that is still unconfirmed stays on top while the server catches up', () => {
    const a = new Client('a');
    const b = new Client('b');
    const fromB = b.make(set('text', 'B'));
    const first = a.make(set('text', 'A1'));
    const second = a.make(set('title', 'A2'));
    // Only B's change and A's first have come back. A's second is not confirmed yet.
    const result = a.receive([fromB, first]);
    expect(a.board.values).toEqual({ text: 'A1', title: 'A2' });
    expect(a.pending.map((p) => p.hid)).toEqual([second.hid]);
    expect(result.confirmed.map((p) => p.hid)).toEqual([first.hid]);
    // Its inverse is relative to the board it now sits on, so undoing it gives back the server's title.
    expect(a.pending[0].inv).toEqual(set('title', 'start'));
  });

  test('our changes going back on take the new inverse to whoever keeps it', () => {
    const a = new Client('a');
    const b = new Client('b');
    const theirs = b.make(set('text', 'B'));
    const mine = a.make(set('text', 'A'));
    expect(mine.op).toEqual(set('text', 'A'));
    const told: Array<[string, Op]> = [];
    Rebase.fold({
      pending: a.pending,
      entries: [theirs],
      valid: a.board.valid,
      apply: a.board.apply,
      reapplied: (item, inverse) => told.push([item.hid, inverse]),
    });
    expect(told).toEqual([[mine.hid, set('text', 'B')]]);
  });

  test('undo here puts back what this board had, not what the other canvas had (KOB-112)', () => {
    // Both replace the same paragraph. The server keeps a's first, then b's.
    const a = new Client('a');
    const b = new Client('b');
    const mineA = a.make(set('text', 'A'));
    const theirsB = b.make(set('text', 'B'));
    expect(b.pending[0].inv).toEqual(set('text', 'start')); // what b would put back

    // On a: b's change goes on top of a's. Undoing it must give back A, not the original.
    const onA = Rebase.fold({
      pending: a.pending,
      entries: [mineA, theirsB],
      valid: a.board.valid,
      apply: a.board.apply,
    });
    expect(a.board.values.text).toBe('B');
    expect(onA.inverses.get(onA.fresh[0])).toEqual(set('text', 'A'));

    // On b: its own change is confirmed after a's, so undoing it gives back A as well.
    const told: Array<[string, Op]> = [];
    Rebase.fold({
      pending: b.pending,
      entries: [mineA, theirsB],
      valid: b.board.valid,
      apply: b.board.apply,
      reapplied: (item, inverse) => told.push([item.hid, inverse]),
    });
    expect(b.board.values.text).toBe('B');
    expect(told).toEqual([[theirsB.hid, set('text', 'A')]]);
  });

  test('with nothing of ours pending, each change from others gets its inverse on this board', () => {
    const a = new Client('a');
    const b = new Client('b');
    a.board.values.text = 'here';
    const theirs = b.make(set('text', 'B'));
    const done = Rebase.fold({ pending: [], entries: [theirs], valid: a.board.valid, apply: a.board.apply });
    expect(done.inverses.get(done.fresh[0])).toEqual(set('text', 'here'));
  });

  test('our own change coming back alone is a receipt: the board is not touched', () => {
    const a = new Client('a');
    const mine = a.make(set('text', 'A'));
    const before = a.board.applied;
    const result = a.receive([mine]);
    expect(a.board.applied).toBe(before);
    expect(result.confirmed).toHaveLength(1);
    expect(result.fresh).toEqual([]);
    expect(a.board.values.text).toBe('A');
    expect(a.pending).toEqual([]);
  });

  test('with nothing unconfirmed, others changes go on in order', () => {
    const a = new Client('a');
    const b = new Client('b');
    const log = [b.make(set('text', 'one')), b.make({ type: 'push', item: 'x' }), b.make(set('text', 'two'))];
    const result = a.receive(log);
    expect(result.fresh).toHaveLength(3);
    expect(a.board.state()).toBe(b.board.state());
  });

  test('a change that no longer fits is dropped here, and the rest carry on', () => {
    const a = new Client('a');
    const b = new Client('b');
    const seed = a.make({ type: 'push', item: 'card' });
    b.receive([seed]);
    // B removes the item; A, not yet knowing, removes it too and then edits the title.
    const removal = b.make({ type: 'remove', item: 'card' });
    a.make({ type: 'remove', item: 'card' });
    a.receive([seed]);
    const title = a.make(set('title', 'after'));
    const result = a.receive([removal]);
    expect(result.dropped).toHaveLength(1);
    expect(a.board.values.title).toBe('after');
    expect(a.board.list).toEqual([]);
    expect(a.pending.map((p) => p.hid)).toContain(title.hid);
  });

  test('an entry that cannot be read is reported, and the others in the batch still apply', () => {
    const a = new Client('a');
    const b = new Client('b');
    const good = b.make(set('text', 'fine'));
    const result = a.receive([{ hid: 'x', op: null }, { hid: 'y', op: { type: 'unheard-of' } }, good, null]);
    expect(result.skipped).toHaveLength(2);
    expect(result.fresh).toEqual([good]);
    expect(a.board.values.text).toBe('fine');
  });

  test('an entry of ours that no longer fits is not reported as unreadable', () => {
    const a = new Client('a');
    const b = new Client('b');
    const seed = a.make({ type: 'push', item: 'card' });
    b.receive([seed]);
    a.receive([seed]);
    // Both remove the card; the server keeps B's first, so A's removal has nothing left to remove.
    const first = b.make({ type: 'remove', item: 'card' });
    const second = a.make({ type: 'remove', item: 'card' });
    const result = a.receive([first, second]);
    expect(result.skipped).toEqual([]);
    expect(a.pending).toEqual([]);
    expect(a.board.list).toEqual([]);
  });

  test('fuzz: any number of canvases, any delivery of the log, all end on the server order', () => {
    // A small deterministic generator, so a failure can be replayed from its seed.
    const random = (seed: number) => () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    for (let seed = 1; seed <= 300; seed++) {
      const next = random(seed);
      const pick = (n: number) => Math.floor(next() * n);
      const clients = Array.from({ length: 2 + pick(2) }, (_, i) => new Client(`c${i}`));
      const log: Array<{ hid: string; op: Op; by: string }> = [];
      const outbox = clients.map(() => [] as typeof log);
      const delivered = clients.map(() => 0);
      const items = ['i', 'j', 'k'];
      for (let step = 0; step < 30; step++) {
        const who = pick(clients.length);
        const client = clients[who];
        const roll = next();
        if (roll < 0.4) {
          // A change: made here at once, and on its way to the server.
          const kind = pick(4);
          const op: Op =
            kind === 0
              ? set(pick(2) ? 'text' : 'title', `${client.name}-${step}`)
              : kind === 1
                ? { type: 'push', item: items[pick(3)] }
                : kind === 2
                  ? { type: 'remove', item: items[pick(3)] }
                  : { type: 'insert', at: 0, item: items[pick(3)] };
          try {
            outbox[who].push(client.make(op));
          } catch {
            // Nothing to remove here: the person could not have made that change.
          }
        } else if (roll < 0.65) {
          // The server stores the next change of one canvas. Each canvas's own come in the order it made them.
          const waiting = outbox.map((o, i) => (o.length ? i : -1)).filter((i) => i >= 0);
          if (waiting.length) log.push(outbox[waiting[pick(waiting.length)]].shift()!);
        } else if (delivered[who] < log.length) {
          // The server sends this canvas the next part of its log.
          const upTo = delivered[who] + 1 + pick(log.length - delivered[who]);
          client.receive(log.slice(delivered[who], upTo));
          delivered[who] = upTo;
        }
      }
      for (const o of outbox) log.push(...o.splice(0));
      for (const [i, client] of clients.entries()) {
        client.receive(log.slice(delivered[i]));
        expect(client.pending, `seed ${seed}`).toEqual([]);
      }
      // What every canvas ended on is what a fresh one gets by replaying the log.
      const fresh = new Board();
      for (const entry of log) {
        try {
          fresh.apply(entry.op);
        } catch {
          // An op that does not fit is skipped, as the canvas skips it.
        }
      }
      for (const client of clients) expect(client.board.state(), `seed ${seed}`).toBe(fresh.state());
    }
  });
});

describe('cards made in two canvases at once', () => {
  const overlaps = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.abs(a.x - b.x) < 380 && Math.abs(a.y - b.y) < 120;
  const card = (id: string, x = 0, y = 0) => ({ id, x, y });

  test('exactly one of the two moves, whichever canvas works it out', () => {
    const p = card('c3a');
    const r = card('c9z');
    const inA = Rebase.makeRoom([p], [r], overlaps);
    const inB = Rebase.makeRoom([r], [p], overlaps);
    expect(inA.length + inB.length).toBe(1);
    expect(inB).toEqual([r]);
  });

  test('cards apart are left where they are', () => {
    expect(Rebase.makeRoom([card('b', 0, 0)], [card('a', 900, 900)], overlaps)).toEqual([]);
  });

  test('the earlier id stays and every later one that it covers makes room', () => {
    const covered = Rebase.makeRoom([card('c5'), card('c7', 3000, 0)], [card('c1')], overlaps);
    expect(covered.map((c) => c.id)).toEqual(['c5']);
  });
});
