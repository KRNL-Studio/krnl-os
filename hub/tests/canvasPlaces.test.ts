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

const sandbox: Record<string, unknown> = { URL };
runInNewContext(safety, sandbox, { filename: 'safety.js' });
runInNewContext(
  slice('const ID_OK =', 'function safeStored(x) { return safePlaces(safeIds(x)); }') +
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
    expect(board.cards[0]).toEqual({ id: 'c1', x: -40.5, y: 1200, width: { mode: 'fixed', value: 320 } });
    expect(board.cards[1].x).toBeNull();
    expect(board.cards[1].y).toBeUndefined();
  });
});
