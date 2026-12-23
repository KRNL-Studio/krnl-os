import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, test } from 'vitest';

/* Card places and sizes go into the canvas's markup (each card's style attribute and
   its arrows' SVG points), and any editor or agent can write them. This runs the
   canvas's own clean-up, read out of public/canvas/app.js unchanged, on hostile values. */
const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(resolve(here, '../public/canvas/app.js'), 'utf8');
const safety = readFileSync(resolve(here, '../public/canvas/safety.js'), 'utf8');

function slice(from: string, to: string): string {
  const a = app.indexOf(from);
  const b = app.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`app.js no longer has ${from} ... ${to}`);
  return app.slice(a, b + to.length);
}

// The canvas's own change types (OPS), by which safeShapes tells a change from a board, and no board open.
const opNames = new Set([...slice('const OPS = {', '\n};').matchAll(/^ {2}(\w+)[(:]/gm)].map((m) => m[1]));
const sandbox: Record<string, unknown> = { URL, Atlas: { board: null }, opFor: (t: string) => (opNames.has(t) ? {} : null) };
runInNewContext(safety, sandbox, { filename: 'safety.js' });
runInNewContext(
  slice('const ID_OK =', 'function safeStored(x) { return safeShapes(safePlaces(safeIds(x))); }') +
    '\nglobalThis.safeStored = safeStored;',
  sandbox,
  { filename: 'app.js (safeStored)' },
);
const safeStored = sandbox.safeStored as <T>(x: T) => T;

const STYLE = '0;position:fixed;inset:0;z-index:99;background:url(https://evil.example/p)';
const MARKUP = '0"/><foreignObject><a href="https://evil.example">x</a></foreignObject><x y="';

describe('card places and sizes from disk or another person', () => {
  test('a board whose card places are strings is made numeric', () => {
    const board = safeStored({
      cards: [
        {
          id: 'c1',
          x: STYLE,
          y: MARKUP,
          width: { mode: 'fixed', value: '10px;background:red' },
          height: { mode: 'fixed', value: 120 },
          children: [
            { id: 'c2', x: { toString: 'x' }, y: Number.NaN, width: { mode: 'hug' }, height: { mode: 'hug' } },
          ],
        },
      ],
      frames: [{ id: 'f1', x: 'a', y: 4, w: Infinity, h: '9' }],
    });
    const [card] = board.cards;
    expect(card.x).toBe(0);
    expect(card.y).toBe(0);
    expect(card.width).toEqual({ mode: 'fixed', value: 0 });
    expect(card.height).toEqual({ mode: 'fixed', value: 120 });
    expect(card.children[0].y).toBe(0);
    expect(board.frames[0]).toEqual({ id: 'f1', x: 0, y: 4, w: 0, h: 0 });
    expect(card.children[0].x).toBe(0);
    expect(JSON.stringify(board)).not.toContain('evil.example');
  });

  test("a text field's marks keep their print, on a card and in a patch", () => {
    const marks = { h: 'k3x9a', r: [[0, 4, 'b']] };
    const board = safeStored({
      cards: [{ id: 'c1', x: 10, y: 20, components: [{ id: 'k1', kind: 'text', text: 'Bold', marks: { ...marks } }] }],
    });
    expect(board.cards[0].components[0].marks).toEqual(marks);
    const op = safeStored({ type: 'patchComponent', cardId: 'c1', cmpId: 'k1', patch: { text: 'Bold', marks: { ...marks } } });
    expect(op.patch.marks).toEqual(marks);
  });

  test('moves and resizes from another person are made numeric', () => {
    const op = safeStored({ type: 'moveCards', moves: [{ cardId: 'a b', x: STYLE, y: 5 }] });
    expect(op.moves[0]).toEqual({ cardId: 'a_b', x: 0, y: 5 });
    const resize = safeStored({ type: 'resizeCard', cardId: 'c1', width: { mode: 'fixed', value: MARKUP } });
    expect(resize.width.value).toBe(0);
  });

  test('ordinary places are kept, and a missing place stays missing', () => {
    const board = safeStored({
      cards: [
        { id: 'c1', x: -40.5, y: 1200, width: { mode: 'fixed', value: 320 } },
        { id: 'c2', x: null },
      ],
    });
    expect(board.cards[0]).toMatchObject({ id: 'c1', x: -40.5, y: 1200, width: { mode: 'fixed', value: 320 } });
    expect(board.cards[1].x).toBeNull();
    expect(board.cards[1].y).toBeUndefined();
  });
});

describe("a part's size and every id, from disk or another person", () => {
  const HTML = '"><b id=pwn>x</b>';

  test("a widget's height that is not a number is made one, in a board and in a patch", () => {
    const board = safeStored({
      cards: [{ id: 'c1', x: 0, y: 0, components: [{ id: 'w1', kind: 'widget', height: HTML, width: [HTML] }] }],
    });
    const [widget] = board.cards[0].components;
    expect(widget.height).toBe(0);
    expect(widget.width).toBe(0);
    const op = safeStored({ type: 'patchComponent', cardId: 'c1', cmpId: 'w1', patch: { height: HTML } });
    expect(op.patch.height).toBe(0);
    const add = safeStored({ type: 'addComponent', cardId: 'c1', component: { id: 'w1', kind: 'widget', height: '300' } });
    expect(add.component.height).toBe(0);
  });

  test("a widget's height that is a number is kept", () => {
    const op = safeStored({ type: 'patchComponent', cardId: 'c1', cmpId: 'w1', patch: { height: 420 } });
    expect(op.patch.height).toBe(420);
  });

  test('an id that is not a string becomes a safe one', () => {
    const board = safeStored({
      arrows: [{ id: [HTML], from: { cardId: { x: HTML } }, to: { cardId: 7 } }],
      cards: [{ id: 'c1', parentId: null, components: [{ id: true, kind: 'text' }] }],
    });
    const [arrow] = board.arrows;
    expect(arrow.id).toBe('_');
    expect(arrow.from.cardId).toBe('_');
    expect(arrow.to.cardId).toBe('7');
    expect(board.cards[0].parentId).toBeNull();
    expect(board.cards[0].components[0].id).toBe('_');
    expect(JSON.stringify(board)).not.toContain('pwn');
  });

  test('ids written straight into markup are escaped where they are written', () => {
    // An arrow's id once went into its SVG unescaped. Nothing in a template may write an id raw.
    // A selector passed to querySelector is not markup, so those lines are left out.
    const markup = app.split('\n').filter((line) => !line.includes('querySelector'));
    expect(markup.filter((line) => /="\$\{[A-Za-z_.]*\.id\}"/.test(line))).toEqual([]);
  });
});

describe("a card's measured size, the arrows' points and the canvas's own changes", () => {
  const HTML = '1"/><foreignObject><b id=pwn>x</b></foreignObject><path d="';

  test("a card's measured size that is not a number is made one", () => {
    const board = safeStored({ cards: [{ id: 'c1', x: 0, y: 0, children: [{ id: 'n1', _w: 'x', _h: HTML }] }] });
    expect(board.cards[0].children[0]._w).toBe(0);
    expect(board.cards[0].children[0]._h).toBe(0);
  });

  test("an arrow's path and head hold only numbers, whatever its points are", () => {
    const box: Record<string, unknown> = { Safe: sandbox.Safe };
    runInNewContext(
      slice('const place = v =>', ';') +
        slice('function wirePath(points) {', "  return d + ` L ${last.x} ${last.y}`;\n}") +
        slice('function head(end) {', '  return `${q.x},${q.y} ${p1[0]},${p1[1]} ${p2[0]},${p2[1]}`;\n}') +
        '\nglobalThis.wirePath = wirePath; globalThis.head = head;',
      box,
      { filename: 'app.js (arrows)' },
    );
    const wirePath = box.wirePath as (p: unknown[]) => string;
    const head = box.head as (q: unknown) => string;
    const path = wirePath([{ x: 0, y: 0 }, { x: HTML, y: 40 }, { x: 80, y: HTML }]);
    expect(path).toMatch(/^[MLQ0-9 .e+-]+$/);
    expect(head({ x: HTML, y: 2e7, dir: 'e' })).toMatch(/^[0-9 .,e+-]+$/);
  });

  test('a place beyond the bound the server takes is brought within it', () => {
    const op = safeStored({ type: 'resizeCard', cardId: 'c1', width: { mode: 'fixed', value: 2e7 }, height: 99_999_999 });
    expect(op.width.value).toBe(1e7);
    expect(op.height).toBe(1e7);
    expect(safeStored({ type: 'moveCard', cardId: 'c1', x: -2e7, y: 10_000_030 })).toMatchObject({ x: -1e7, y: 1e7 });
  });

  test("the canvas's own changes go through the same clean-up before they are applied and before they are sent", () => {
    const apply = slice('  apply(op, {', 'const inverse = runOp(this, op);');
    expect(apply).toContain('safePlaces(op);');
    const own = slice('  appendOwn(entry, holder', 'Store.appendHistory(entry);');
    expect(own).toMatch(/safePlaces\(entry\.op\);\s*safePlaces\(entry\.inv\);/);
    // Undo and redo apply an inverse read off the board, and a rebase rewrites inverses.
    expect(slice('  takeBack(e) {', 'const back = runOp(this, e.inverse);')).toContain('safePlaces(e.inverse);');
    expect(slice('  redo() {', 'const back = runOp(this, e.inverse);')).toContain('safePlaces(e.inverse);');
    expect(slice('reapplied: (item, inverse) => {', 'if (item.hid')).toContain('safePlaces(inverse);');
    // The snapshot is kept to the same bound.
    const store = readFileSync(resolve(here, '../public/canvas/store-embed.js'), 'utf8');
    const flush = store.slice(store.indexOf('async flushBoard()'), store.indexOf("Bridge.call('board.save'"));
    expect(flush).toContain('safePlaces(board);');
  });
});
