import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, test } from 'vitest';
import { core } from './core';

type BoardNode = Record<string, unknown>;
const BOARD_OP_TYPES = new Set(core('Ops'));
const replayBoard = (board: string, ops: string[]) => JSON.parse(core('Replay', [board, ops]));
function applyBoardOp(board: BoardNode, op: BoardNode) {
  const [[changed, inverse]] = core('Apply', [JSON.stringify(board), [JSON.stringify(op)]]);
  for (const key of Object.keys(board)) delete board[key];
  Object.assign(board, JSON.parse(changed));
  return inverse && JSON.parse(inverse);
}

/*
 * The server replays a board's ops for search, board_read and agents' edits (krnl-api functions/board_ops.rs).
 * It must build the board the canvas builds, or an agent reads and edits a board nobody sees. This
 * runs the canvas's own OPS table, read out of public/canvas/app.js unchanged, next to the server's,
 * on the same boards and the same ops, and compares the boards and the inverses they return.
 */
const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(resolve(here, '../public/canvas/app.js'), 'utf8');
// OPS merge text with rebase.js's mergeText, loaded before app.js on the page.
const rebase = readFileSync(resolve(here, '../public/canvas/rebase.js'), 'utf8');

/** The source from `start` to the end of the block it opens, skipping strings and comments. */
function block(start: string): string {
  const at = app.indexOf(start);
  if (at < 0) throw new Error(`app.js no longer has ${start}`);
  let i = app.indexOf('{', at);
  let depth = 0;
  for (; i < app.length; i++) {
    const c = app[i];
    if (c === '/' && app[i + 1] === '/') i = app.indexOf('\n', i);
    else if (c === '/' && app[i + 1] === '*') i = app.indexOf('*/', i) + 1;
    else if (c === "'" || c === '"' || c === '`') {
      for (i++; app[i] !== c; i++) if (app[i] === '\\') i++;
    } else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return app.slice(at, i + 1);
  }
  throw new Error(`unbalanced ${start}`);
}

type Op = Record<string, unknown> & { type: string };
const canvas: {
  OPS: Record<string, (A: unknown, op: Op) => Op>;
  Atlas: { board: BoardNode; sel: object; picked: Set<string> };
  Rebase: { mergeText: (base: string, theirs: string, mine: string) => string };
} = {} as never;
runInNewContext(
  [
    rebase,
    block('function findCmp('),
    block('function allCmps('),
    block('function unsetting('),
    app.slice(app.indexOf('const plain ='), app.indexOf('\n', app.indexOf('const plain ='))),
    app.slice(app.indexOf('const endOk ='), app.indexOf('\n', app.indexOf('const endOk ='))),
    app.slice(app.indexOf('const arrowOk ='), app.indexOf('\n', app.indexOf('const arrowOk ='))),
    `const Atlas = { board: null, sel: { cardId: null, cmpId: null, arrowId: null }, picked: new Set(),
      ${block('  find(id, list = this.board.cards, parent = null) {').trim()},
      ${block('  card(id) {').trim()},
      ${block('  component(cardId, cmpId) {').trim()} };`,
    block('const OPS = {') + ';',
    'globalThis.OPS = OPS; globalThis.Atlas = Atlas;',
  ].join('\n'),
  canvas,
  { filename: 'app.js (OPS)' },
);

const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x));

/** Apply one op on each side. Where the canvas throws, its op is skipped (rebase.js), so the server
 *  must skip it too and leave the board as it was. */
function both(canvasBoard: BoardNode, serverBoard: BoardNode, op: Op, stream?: string[][]) {
  canvas.Atlas.board = canvasBoard;
  canvas.Atlas.sel = { cardId: null, cmpId: null, arrowId: null };
  canvas.Atlas.picked = new Set();
  let want: string | null = null;
  const before = JSON.stringify(canvasBoard);
  try {
    want = JSON.stringify(canvas.OPS[op.type](canvas.Atlas, copy(op)));
  } catch {
    expect(JSON.stringify(canvasBoard), `canvas changed the board, then threw on ${JSON.stringify(op)}`).toBe(before);
  }
  if (stream) {
    stream.push([before, JSON.stringify(op), JSON.stringify(canvasBoard), want]);
    return want && JSON.parse(want);
  }
  const got = applyBoardOp(serverBoard, copy(op));
  expect(got === null ? null : JSON.stringify(got), JSON.stringify(op)).toBe(want);
  expect(JSON.stringify(serverBoard), JSON.stringify(op)).toBe(JSON.stringify(canvasBoard));
  return got;
}

// A small seeded generator, so a failure names a seed that repeats.
function random(seed: number) {
  let s = seed >>> 0;
  const next = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)];
  return { next, pick, int: (n: number) => Math.floor(next() * n) };
}

function makeBoard(r: ReturnType<typeof random>) {
  let n = 0;
  const part = (depth: number): BoardNode => {
    const kind = r.pick(depth < 2 ? ['text', 'title', 'bullets', 'checklist', 'toggle'] : ['text', 'title']);
    const k: BoardNode = { id: `k${n++}`, kind };
    if (kind === 'bullets' || kind === 'checklist') k.items = ['one', 'two'];
    if (kind === 'checklist') k.done = [false, true];
    if (kind === 'toggle') k.children = Array.from({ length: r.int(3) }, () => part(depth + 1));
    else k.text = `words ${n}`;
    return k;
  };
  const card = (depth: number): BoardNode => {
    const c: BoardNode = {
      id: `c${n++}`,
      width: { mode: 'fixed', value: 380 },
      height: { mode: 'hug' },
      components: Array.from({ length: 1 + r.int(3) }, () => part(0)),
      children: depth < 1 && r.next() < 0.3 ? [card(depth + 1)] : [],
    };
    if (r.next() < 0.85) c.chrome = { background: true, border: true, fill: 'white' };
    if (r.next() < 0.7) Object.assign(c, { x: r.int(900), y: r.int(900) });
    return c;
  };
  const cards = Array.from({ length: 2 + r.int(4) }, () => card(0));
  const ids = cards.flatMap((c) => [c.id as string, ...(c.children as BoardNode[]).map((k) => k.id as string)]);
  const arrows = Array.from({ length: r.int(4) }, (_, i) => ({
    id: `a${i}`,
    from: { cardId: r.pick(ids) },
    to: { cardId: r.pick(ids) },
  }));
  return { id: 'b1', name: 'Board', links: [], cards, ...(r.next() < 0.8 ? { arrows } : {}) };
}

function cardIds(board: BoardNode): string[] {
  const out: string[] = [];
  const walk = (cards: unknown) => {
    for (const c of (cards as BoardNode[]) ?? []) {
      out.push(c.id as string);
      walk(c.children);
    }
  };
  walk(board.cards);
  return out;
}
function partIds(board: BoardNode): string[] {
  const out: string[] = [];
  const walk = (parts: unknown) => {
    for (const k of (parts as BoardNode[]) ?? []) {
      out.push(k.id as string);
      walk(k.children);
    }
  };
  const cards = (c: unknown) => {
    for (const x of (c as BoardNode[]) ?? []) {
      walk(x.components);
      cards(x.children);
    }
  };
  cards(board.cards);
  return out;
}

const INDEXES = [undefined, null, -2, -1, 0, 1, 2, 3, 99, '1', 1.5];

function makeOp(r: ReturnType<typeof random>, board: BoardNode, n: number): Op {
  const card = () => r.pick([...cardIds(board), 'c-gone', null]);
  const part = () => r.pick([...partIds(board), 'k-gone']);
  const index = () => r.pick(INDEXES);
  const fresh = (id: string) => ({ id, kind: 'text', text: `new ${id}` });
  const arrows = ((board.arrows as BoardNode[]) ?? []).map((a) => a.id);
  const frames = ((board.frames as BoardNode[]) ?? []).map((f) => f.id as string);
  const ops: (() => Op)[] = [
    () => ({
      type: 'setChrome',
      cardId: card(),
      patch: r.pick([{ fill: 'butter' }, { border: false }, { background: false, border: false }, {}]),
      ...r.pick([{}, {}, { unset: ['border'] }]),
    }),
    () => ({ type: 'moveCard', cardId: card(), x: r.int(500), y: r.int(500) }),
    () => ({
      type: 'moveCards',
      moves: [
        { cardId: card(), x: 5, y: 6 },
        { cardId: card(), x: 7, y: 8 },
      ],
    }),
    () => ({
      type: 'resizeCard',
      cardId: card(),
      ...r.pick([
        { width: { mode: 'fixed', value: 500 } },
        { height: { mode: 'fixed', value: 200 } },
        { width: { mode: 'hug' }, height: { mode: 'hug' } },
        {},
      ]),
    }),
    () => ({
      type: 'addComponent',
      cardId: card(),
      parentCmpId: r.pick([undefined, null, part(), 'k-gone']),
      index: index(),
      component: fresh(`kn${n}`),
    }),
    () => ({ type: 'removeComponent', cardId: card(), cmpId: part() }),
    () => ({
      type: 'placeComponent',
      cardId: card(),
      cmpId: part(),
      parentCmpId: r.pick([null, part(), 'k-gone']),
      index: index(),
    }),
    () => ({ type: 'moveComponent', cardId: card(), cmpId: part(), to: index() }),
    () => ({
      type: 'patchComponent',
      cardId: card(),
      cmpId: part(),
      patch: r.pick([{ text: `edit ${n}` }, { items: ['x'], done: [true] }, { textSize: 'l' }, { open: false }, {}]),
      ...r.pick([{}, {}, { unset: ['textSize'] }]),
      // Written from an older copy of the text, so it merges with what is there now (KOB-101).
      ...r.pick([{}, {}, { base: { text: `words ${r.int(12)}` } }, { base: { text: 'words', items: 'x' } }]),
    }),
    () => ({
      type: 'createCard',
      parentId: r.pick([null, null, card()]),
      index: index(),
      card: {
        id: `cn${n}`,
        width: { mode: 'fixed', value: 380 },
        height: { mode: 'hug' },
        chrome: { background: true, border: true, fill: 'sky' },
        components: [fresh(`kc${n}`)],
        children: [],
      },
    }),
    () => ({ type: 'deleteCard', cardId: card() }),
    () => ({
      type: 'createArrow',
      index: index(),
      arrow: { id: `an${n}`, from: { cardId: card() }, to: { cardId: card() } },
    }),
    () => ({ type: 'deleteArrow', arrowId: r.pick([...arrows, 'a-gone']) }),
    () => ({ type: 'setTheme', theme: r.pick(['paper', 'marker']) }),
    () => ({
      type: 'setBoard',
      patch: r.pick([{}, { name: 'Renamed' }, { flow: true }]),
      ...r.pick([{}, { unset: ['flow'] }]),
    }),
    // Frames (KOB-105): put, renamed, taken away, and a few that are not frames at all.
    () => ({
      type: 'setFrame',
      frameId: r.pick([...frames, `fn${n}`, 'f-gone']),
      ...r.pick([
        { frame: { name: `Frame ${n}`, members: [{ cardId: card() }, { cardId: card() }] } },
        { frame: { id: 'other', name: 'Renamed', members: [] } },
        {},
        { frame: null },
      ]),
      ...r.pick([{}, {}, { index: index() }]),
    }),
    () =>
      r.pick([
        { type: 'setFrame' },
        { type: 'setFrame', frameId: 3 },
        { type: 'setFrame', frameId: 'f1', frame: 'x' },
        { type: 'setFrame', frameId: 'f1', frame: [] },
      ]),
    () => ({ type: 'noop' }),
  ];
  return r.pick(ops)();
}

describe('the server applies board ops exactly as the canvas does', () => {
  test('both sides know the same op types', () => {
    expect(new Set(Object.keys(canvas.OPS).filter((t) => t !== 'batch'))).toEqual(BOARD_OP_TYPES);
  });

  test('random boards and op streams, with every inverse applied as well', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = random(seed);
      const start = makeBoard(r);
      const canvasBoard = copy(start) as BoardNode;
      const serverBoard = copy(start) as BoardNode;
      const undo: Op[] = [];
      const stream: string[][] = [];
      for (let n = 0; n < 40; n++) {
        // Now and then undo the last change, so every inverse is checked as an op too.
        const op = undo.length && r.next() < 0.3 ? undo.pop()! : makeOp(r, canvasBoard, n);
        const inverse = both(canvasBoard, serverBoard, op, stream);
        if (inverse && inverse.type !== 'noop') undo.push(copy(inverse) as Op);
      }
      // One subprocess per seed. Check every intermediate board and every inverse, in order.
      const actual = core('Apply', [JSON.stringify(start), stream.map(([, op]) => op)]);
      expect(actual, 'seed ' + seed).toEqual(stream.map(([, , board, inverse]) => [board, inverse]));
    }
  });

  test('a missing toggle puts a new part on the card, as the canvas does (knowledge.ts used to drop it)', () => {
    const board = {
      cards: [{ id: 'c1', chrome: {}, components: [{ id: 'k1', kind: 'text', text: 'a' }], children: [] }],
    };
    const out = replayBoard(JSON.stringify(board), [
      JSON.stringify({
        type: 'addComponent',
        cardId: 'c1',
        parentCmpId: 'gone',
        component: { id: 'k2', kind: 'text', text: 'b' },
      }),
    ]);
    expect(((out.cards as BoardNode[])[0].components as BoardNode[]).map((k) => k.id)).toEqual(['k1', 'k2']);
  });

  test('a negative index counts from the end for a part, and clamps to the start for a card', () => {
    const board = {
      cards: [
        { id: 'c1', components: [{ id: 'k1' }, { id: 'k2' }], children: [] },
        { id: 'c2', components: [], children: [] },
      ],
    };
    const out = replayBoard(JSON.stringify(board), [
      JSON.stringify({ type: 'addComponent', cardId: 'c1', index: -1, component: { id: 'k3' } }),
      JSON.stringify({
        type: 'createCard',
        parentId: null,
        index: -1,
        card: { id: 'c3', components: [], children: [] },
      }),
    ]);
    const cards = out.cards as BoardNode[];
    expect((cards[1].components as BoardNode[]).map((k) => k.id)).toEqual(['k1', 'k3', 'k2']);
    expect(cards.map((c) => c.id)).toEqual(['c3', 'c1', 'c2']);
  });

  test('moves, sizes and colours are replayed, not ignored', () => {
    const board = {
      cards: [
        {
          id: 'c1',
          x: 0,
          y: 0,
          width: { mode: 'hug' },
          height: { mode: 'hug' },
          chrome: { background: true, border: true, fill: 'white' },
          components: [],
          children: [],
        },
      ],
    };
    const out = replayBoard(JSON.stringify(board), [
      JSON.stringify({ type: 'moveCard', cardId: 'c1', x: 40, y: 50 }),
      JSON.stringify({ type: 'resizeCard', cardId: 'c1', width: { mode: 'fixed', value: 520 } }),
      JSON.stringify({ type: 'setChrome', cardId: 'c1', patch: { fill: 'sage', border: false } }),
    ]);
    expect((out.cards as BoardNode[])[0]).toMatchObject({
      x: 40,
      y: 50,
      width: { mode: 'fixed', value: 520 },
      chrome: { fill: 'sage', border: false },
    });
  });

  test('a field an op unsets is removed, and undoing it puts it back', () => {
    const board = {
      cards: [
        { id: 'c1', chrome: { fill: 'sky' }, components: [{ id: 'k1', kind: 'text', textSize: 'l' }], children: [] },
      ],
    };
    const out = replayBoard(JSON.stringify(board), [
      JSON.stringify({ type: 'patchComponent', cardId: 'c1', cmpId: 'k1', patch: {}, unset: ['textSize'] }),
    ]);
    const part = ((out.cards as BoardNode[])[0].components as BoardNode[])[0];
    expect('textSize' in part).toBe(false);
    // A size set where there was none undoes by unsetting it, not by writing undefined, which JSON drops.
    const inverse = applyBoardOp(out, { type: 'patchComponent', cardId: 'c1', cmpId: 'k1', patch: { textSize: 's' } });
    expect(inverse).toEqual({ type: 'patchComponent', cardId: 'c1', cmpId: 'k1', patch: {}, unset: ['textSize'] });
  });

  test('an id the canvas rewrites on opening is rewritten for replay too, and so are the changes naming it', () => {
    const board = {
      cards: [{ id: 'c.1', chrome: {}, components: [{ id: 'k 1', kind: 'text', text: 'old' }], children: [] }],
    };
    // The canvas opened the board as c_1 and k_1, and a person's edit names those.
    const out = replayBoard(JSON.stringify(board), [
      JSON.stringify({ type: 'patchComponent', cardId: 'c_1', cmpId: 'k_1', patch: { text: 'new' } }),
    ]);
    expect((out.cards as BoardNode[])[0]).toMatchObject({ id: 'c_1', components: [{ id: 'k_1', text: 'new' }] });
  });

  test('text merges the same way on both sides', () => {
    const r = random(7);
    const word = () =>
      Array.from({ length: 1 + r.int(6) }, () => r.pick(['a', 'b', ' ', 'c', 'é', '🌍', '\n'])).join('');
    const edit = (text: string) => {
      const chars = Array.from(text);
      const at = r.int(chars.length + 1);
      chars.splice(at, r.int(4), ...Array.from(r.next() < 0.7 ? word() : ''));
      return chars.join('');
    };
    const cases = [];
    for (let i = 0; i < 2000; i++) {
      const base = Array.from({ length: r.int(6) }, word).join(' ');
      let theirs = edit(base),
        mine = edit(base);
      if (r.next() < 0.3) theirs = edit(theirs);
      if (r.next() < 0.3) mine = edit(mine);
      cases.push([base, theirs, mine]);
    }
    expect(core('Merge', cases)).toEqual(cases.map(([base, theirs, mine]) => canvas.Rebase.mergeText(base, theirs, mine)));
  });

  test('two people adding to one text both keep their words, and each undo takes out only its own', () => {
    const board = () => ({
      cards: [{ id: 'c1', chrome: {}, components: [{ id: 'k1', kind: 'text', text: 'Original' }], children: [] }],
    });
    const cases: Array<[string, string, string]> = [
      ['Original apples', 'Original bananas', 'Original apples bananas'],
      ['Hello Original', 'Original!', 'Hello Original!'],
      ['The Original', 'Original text', 'The Original text'],
    ];
    for (const [a, b, kept] of cases) {
      const canvasBoard = board(),
        serverBoard = board();
      const edit = (text: string): Op => ({
        type: 'patchComponent',
        cardId: 'c1',
        cmpId: 'k1',
        patch: { text },
        base: { text: 'Original' },
      });
      const undoA = both(canvasBoard, serverBoard, edit(a))!;
      const undoB = both(canvasBoard, serverBoard, edit(b))!;
      const text = () => ((serverBoard.cards as BoardNode[])[0].components as BoardNode[])[0].text;
      expect(text()).toBe(kept);
      // A's undo comes after B's change, and takes back only A's words.
      both(canvasBoard, serverBoard, undoA);
      expect(text()).toBe(b);
      both(canvasBoard, serverBoard, undoB);
      expect(text()).toBe('Original');
    }
  });

  test('a card, a part or an arrow that is not an object is skipped on both sides', () => {
    for (const bad of [null, 'card', 3, ['c9'], true]) {
      const start = {
        cards: [{ id: 'c1', chrome: {}, components: [{ id: 'k1', kind: 'text', text: 'a' }], children: [] }],
      };
      const canvasBoard = copy(start) as BoardNode;
      const serverBoard = copy(start) as BoardNode;
      expect(both(canvasBoard, serverBoard, { type: 'createCard', card: bad })).toBeNull();
      expect(both(canvasBoard, serverBoard, { type: 'createCard', parentId: 'gone', card: bad })).toEqual({ type: 'noop' });
      expect(both(canvasBoard, serverBoard, { type: 'addComponent', cardId: 'c1', component: bad })).toBeNull();
      expect(both(canvasBoard, serverBoard, { type: 'addComponent', cardId: 'gone', component: bad })).toEqual({ type: 'noop' });
      expect(both(canvasBoard, serverBoard, { type: 'createArrow', arrow: bad })).toBeNull();
      expect(serverBoard).toEqual(start);
    }
  });

  test('a card with no id, and an arrow that does not join two cards, are skipped on both sides', () => {
    const start = { cards: [{ id: 'c1', chrome: {}, components: [], children: [] }], arrows: [] };
    for (const card of [{}, { id: '' }, { id: 7 }]) {
      const canvasBoard = copy(start) as BoardNode;
      const serverBoard = copy(start) as BoardNode;
      expect(both(canvasBoard, serverBoard, { type: 'createCard', card })).toBeNull();
      expect(serverBoard).toEqual(start);
    }
    for (const arrow of [{ id: 'a9' }, { id: 'a9', from: { cardId: 'c1' } }, { id: 'a9', from: 'c1', to: 'c1' }, { id: 'a9', from: { cardId: 1 }, to: { cardId: 'c1' } }]) {
      const canvasBoard = copy(start) as BoardNode;
      const serverBoard = copy(start) as BoardNode;
      expect(both(canvasBoard, serverBoard, { type: 'createArrow', arrow })).toBeNull();
      expect(serverBoard).toEqual(start);
    }
    // A card that comes back with its arrows: one that does not join two cards stays out, on both sides.
    const good = { id: 'a1', from: { cardId: 'c1' }, to: { cardId: 'c2' } };
    const canvasBoard = copy(start) as BoardNode;
    const serverBoard = copy(start) as BoardNode;
    both(canvasBoard, serverBoard, {
      type: 'createCard',
      card: { id: 'c2', chrome: {}, components: [], children: [] },
      arrows: [{ index: 0, arrow: good }, { index: 0, arrow: { id: 'a2' } }, { id: 'a3' }, null],
    });
    expect(serverBoard.arrows).toEqual([good]);
  });

  test('only op names the canvas defines run: a name every object has is not an op', () => {
    const at = app.indexOf('const opFor =');
    const own = runInNewContext(`${app.slice(at, app.indexOf('\n', at))}\n({ opFor })`, { OPS: canvas.OPS }) as {
      opFor: (t: unknown) => unknown;
    };
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
      expect(own.opFor(name), name).toBeNull();
      expect(() => applyBoardOp({ cards: [] }, { type: name }), name).toThrow();
    }
    expect(own.opFor(3)).toBeNull();
    expect(own.opFor('createCard')).toBe(canvas.OPS.createCard);
  });

  test('a field named __proto__ stays a field', () => {
    const board = { cards: [{ id: 'c1', chrome: {}, components: [{ id: 'k1', kind: 'text' }], children: [] }] };
    const out = replayBoard(JSON.stringify(board), [
      '{"type":"patchComponent","cardId":"c1","cmpId":"k1","patch":{"__proto__":{"polluted":true}}}',
      '{"type":"setChrome","cardId":"c1","patch":{"__proto__":{"polluted":true}}}',
    ]);
    const card = (out.cards as BoardNode[])[0];
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((card.chrome as Record<string, unknown>).polluted).toBeUndefined();
    expect(((card.components as BoardNode[])[0] as Record<string, unknown>).polluted).toBeUndefined();
  });
});
