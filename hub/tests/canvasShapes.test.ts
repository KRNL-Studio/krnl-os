// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, test } from 'vitest';

/* A board, a change or a history line can be written by any editor or agent. The canvas gives each one the
   shapes it reads before it draws (safeShapes in public/canvas/app.js), and draws a card it still cannot read
   as a quiet placeholder (cardMarkup), so the rest of the board draws. This runs that code, read out of
   app.js unchanged, on odd shapes of each kind. */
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const safeStored = sandbox.safeStored as (x: unknown) => any;

describe('a board with values of the wrong type', () => {
  test('a card with no chrome, width or height gets the ones a new card has', () => {
    const board = safeStored({ cards: [{ id: 'c1', x: 0, y: 0 }] });
    expect(board.cards[0]).toMatchObject({
      chrome: { background: true, border: true, fill: 'white' },
      width: { mode: 'fixed', value: 380 },
      height: { mode: 'hug' },
      components: [],
      children: [],
    });
  });

  test('a size written as a bare number is that fixed size', () => {
    const board = safeStored({ cards: [{ id: 'c1', width: 300, height: '40' }] });
    expect(board.cards[0].width).toEqual({ mode: 'fixed', value: 300 });
    expect(board.cards[0].height).toEqual({ mode: 'fixed', value: 0 });
  });

  test('cards and parts that are not objects are left out, and lists that are not lists are empty', () => {
    const board = safeStored({
      cards: [
        null,
        'card',
        { id: 'c1', components: null, children: 'kids', chrome: 'red' },
        { id: 'c2', components: [null, 3, { id: 'k1', kind: 'text', text: ['a', 'b'] }], children: [null, { id: 'c3' }] },
      ],
      arrows: 'none',
      links: { a: 1 },
    });
    expect(board.cards.map((c: { id: string }) => c.id)).toEqual(['c1', 'c2']);
    expect(board.cards[0].components).toEqual([]);
    expect(board.cards[0].children).toEqual([]);
    expect(board.cards[0].chrome).toEqual({ background: true, border: true, fill: 'white' });
    expect(board.cards[1].components).toEqual([{ id: 'k1', kind: 'text', text: 'a,b' }]);
    expect(board.cards[1].children.map((c: { id: string }) => c.id)).toEqual(['c3']);
    expect(board.arrows).toEqual([]);
    expect(board.links).toEqual([]);
  });

  test('a list part whose items are not a list, or not words, is a list of words', () => {
    const board = safeStored({
      cards: [
        {
          id: 'c1',
          components: [
            { id: 'k1', kind: 'bullets', items: 'one' },
            { id: 'k2', kind: 'checklist', items: [1, null, 'three'], done: 'yes' },
            { id: 'k3', kind: 'toggle', text: 'T', children: { id: 'k4' } },
            { id: 'k5', kind: 'toggle', text: 'T', children: [null, { id: 'k6', kind: 'text', text: 7 }] },
          ],
        },
      ],
    });
    const [list, check, toggle, toggle2] = board.cards[0].components;
    expect(list.items).toEqual([]);
    expect(check.items).toEqual(['1', '', 'three']);
    expect(check.done).toEqual([]);
    expect('children' in toggle).toBe(false);
    expect(toggle2.children).toEqual([{ id: 'k6', kind: 'text', text: '7' }]);
  });

  test('an arrow without two ends is left out, and a label that is not words is dropped', () => {
    const board = safeStored({
      cards: [{ id: 'a' }, { id: 'b' }],
      arrows: [
        { id: 'w1', from: null, to: { cardId: 'b' } },
        { id: 'w2', from: { cardId: 'a' } },
        { id: 'w3', from: { cardId: 'a' }, to: { cardId: 'b' }, label: { text: 'x' } },
        'w4',
      ],
    });
    expect(board.arrows).toEqual([{ id: 'w3', from: { cardId: 'a' }, to: { cardId: 'b' } }]);
  });

  test('a card with no id is given one, the same one each time', () => {
    const one = safeStored({ cards: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
    const two = safeStored({ cards: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
    expect(one.cards.map((c: { id: string }) => c.id)).toEqual(two.cards.map((c: { id: string }) => c.id));
    expect(new Set(one.cards.map((c: { id: string }) => c.id)).size).toBe(2);
  });

  test("a card with no id is never given another card's id", () => {
    const board = safeStored({ cards: [{ id: '_card1' }, { x: 0, y: 0, children: [{ id: '_card2' }, {}] }] });
    const ids = [board.cards[0].id, board.cards[1].id, ...board.cards[1].children.map((c: { id: string }) => c.id)];
    expect(new Set(ids).size).toBe(4);
    expect(ids.slice(0, 1)).toEqual(['_card1']);
  });

  test('a board name that is not words is made words', () => {
    expect(safeStored({ name: ['Plan'], cards: [] }).name).toBe('Plan');
  });

  test('a board that holds a field named type is still read as a board', () => {
    for (const type of ['board', 'createCard', 'setBoard']) {
      const board = safeStored({ type, cards: [{ id: 'a', x: 0, y: 0 }], arrows: 'none' });
      expect(board.cards[0].children, type).toEqual([]);
      expect(board.cards[0].components, type).toEqual([]);
      expect(board.arrows, type).toEqual([]);
    }
    // A type that is no change of the canvas's is a board too, whatever else it holds.
    expect(safeStored({ type: 'nope' }).cards).toEqual([]);
  });

  test('a key named __proto__ is dropped, wherever it is', () => {
    const op = safeStored(JSON.parse('{"type":"patchComponent","cardId":"c1","cmpId":"k1","patch":{"__proto__":{"title":5},"text":"a"}}'));
    expect(Object.keys(op.patch)).toEqual(['text']);
    expect(Object.getPrototypeOf(op.patch)).toBe(Object.getPrototypeOf({}));
    const board = safeStored(JSON.parse('{"cards":[{"id":"c1","chrome":{"__proto__":{"fill":"x"}},"components":[]}]}'));
    expect(Object.keys(board.cards[0].chrome)).toEqual([]);
  });

  test("a part's title that is not words is made words", () => {
    const board = safeStored({ cards: [{ id: 'c1', components: [{ id: 'k1', kind: 'link', title: 5 }] }] });
    expect(board.cards[0].components[0].title).toBe('5');
  });
});

describe('a change of the wrong shape', () => {
  test("a new card, part or arrow is given the canvas's shapes, and an arrow without ends is refused", () => {
    expect(safeStored({ type: 'createCard', card: { id: 'c9', components: null } }).card).toMatchObject({
      components: [],
      children: [],
      chrome: { background: true, border: true, fill: 'white' },
    });
    expect(safeStored({ type: 'addComponent', cardId: 'c1', component: { id: 'k', kind: 'bullets', items: 3 } }).component.items).toEqual([]);
    expect(safeStored({ type: 'createArrow', arrow: { id: 'w', from: null, to: null } }).arrow).toBeNull();
    // A card that is not an object, or names no id, is left for the op to refuse, as the server does.
    expect(safeStored({ type: 'createCard', card: 'c9' }).card).toBe('c9');
    expect(safeStored({ type: 'createCard', card: { x: 0 } }).card).toEqual({ x: 0 });
  });

  test('the arrows a removed card takes back with it are checked too', () => {
    const op = safeStored({
      type: 'createCard',
      card: { id: 'c9' },
      arrows: [{ index: 0, arrow: { id: 'w', from: null } }, { id: 'w2', from: { cardId: 'c9' }, to: { cardId: 'c1' } }],
    });
    expect(op.arrows).toEqual([{ id: 'w2', from: { cardId: 'c9' }, to: { cardId: 'c1' } }]);
  });

  test('a setBoard change keeps only the shapes the canvas reads, and adds no field it did not set', () => {
    const op = safeStored({ type: 'setBoard', patch: { cards: [null, { id: 'c1' }], name: 5 } });
    expect(op.patch.cards.map((c: { id: string }) => c.id)).toEqual(['c1']);
    expect(op.patch.name).toBe('5');
    expect('arrows' in op.patch).toBe(false);
  });

  test('a batch is checked change by change', () => {
    const op = safeStored({ type: 'batch', ops: [{ type: 'createCard', card: { id: 'c1', chrome: null } }] });
    expect(op.ops[0].card.chrome).toEqual({ background: true, border: true, fill: 'white' });
  });

  test('history displays old canvas actions without rewriting other labels', () => {
    const source = app.slice(app.indexOf('function historyTitle('), app.indexOf('function historyPanel('));
    const title = runInNewContext(`${source}\nhistoryTitle`, {}) as (label: string) => string;
    expect(['Board', 'Edit board', 'Tidy board', 'Link to board', 'Add board', 'Board meeting'].map(title)).toEqual([
      'Canvas', 'Edit canvas', 'Tidy canvas', 'Link to canvas', 'Add canvas link', 'Board meeting',
    ]);
  });

  test("a history line's name that is not words is shown as Change", () => {
    const at = app.indexOf('const historyLabel =');
    const box = runInNewContext(`${app.slice(at, app.indexOf('\n', at))}\n({ historyLabel })`, {}) as {
      historyLabel: (v: unknown) => string;
    };
    expect(box.historyLabel(['Move'])).toBe('Change');
    expect(box.historyLabel('')).toBe('Change');
    expect(box.historyLabel(null)).toBe('Change');
    expect(box.historyLabel('Move card')).toBe('Move card');
  });
});

describe("a card's colour", () => {
  test('is one of the note colours, or white: never a name every object has', () => {
    const box = runInNewContext(`${slice('const FILLS = {', '\n};')}\n${slice('const fillVar =', ';\n')}\n({ fillVar })`, {}) as {
      fillVar: (f: unknown) => string;
    };
    expect(box.fillVar('sky')).toBe('--note-blue');
    for (const odd of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'nope', 3, null, ['sky']]) {
      expect(box.fillVar(odd), String(odd)).toBe('--note-white');
    }
  });
});

describe('a card the canvas cannot draw', () => {
  test('is drawn as a quiet placeholder at its place, and the next card draws', () => {
    const box: Record<string, unknown> = {
      console: { warn: () => {} },
      cardHTML: (c: { id: string; bad?: boolean }) => {
        if (c.bad) throw new TypeError('cannot read');
        return `<div class="card" data-c="${c.id}"></div>`;
      },
    };
    runInNewContext(safety, box, { filename: 'safety.js' });
    runInNewContext(
      'const attrEsc = Safe.attr; const place = v => Safe.number(v, -1e7, 1e7, 0);\n' +
        slice('function cardMarkup(', '\n  }\n}') +
        '\nglobalThis.cardMarkup = cardMarkup;',
      box,
      { filename: 'app.js (cardMarkup)' },
    );
    const cardMarkup = box.cardMarkup as (c: unknown) => string;
    const holder = document.createElement('div');
    holder.innerHTML = [{ id: 'c1', bad: true, x: 10, y: '20"><b id=pwn>' }, { id: 'c2' }].map((c) => cardMarkup(c)).join('');
    const [broken, fine] = Array.from(holder.children) as HTMLElement[];
    expect(broken.classList.contains('unshown')).toBe(true);
    expect(broken.dataset.c).toBe('c1');
    expect(broken.textContent).toContain('This card could not be shown');
    expect(broken.style.left).toBe('10px');
    expect(holder.querySelector('#pwn')).toBeNull();
    expect(fine.dataset.c).toBe('c2');
  });
});
