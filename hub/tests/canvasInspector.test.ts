// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, test } from 'vitest';

/* The board inspector is built as one string of HTML from the selected card and part, and
   every value in it was written by an editor or an agent. This runs the inspector's own
   builders, read out of public/canvas/app.js unchanged, on hostile parts and parses what
   they return the way drawSidebar does (innerHTML). */
const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(resolve(here, '../public/canvas/app.js'), 'utf8');
const safety = readFileSync(resolve(here, '../public/canvas/safety.js'), 'utf8');

function slice(from: string, to: string): string {
  const a = app.indexOf(from);
  const b = app.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`app.js no longer has ${from} ... ${to}`);
  return app.slice(a, b + to.length);
}

type Part = Record<string, unknown> & { id: string; kind: string };
type Card = Record<string, unknown> & { id: string; components: Part[] };

/** The inspector for one card with one part selected, as markup. */
function inspector(card: Card, part: Part | null) {
  const sandbox: Record<string, unknown> = {
    URL,
    window: { READONLY: false },
    Atlas: {
      sc: card,
      sk: part,
      sel: { cardId: card.id, cmpId: part?.id ?? null, arrowId: null },
      picked: new Set(),
      board: { cards: [card], arrows: [], frames: [] },
    },
    Store: { widgets: true, path: 'b1' },
    UI: { lib: { index: [] } },
    framesOf: () => [],
    memberIds: () => [],
    frameName: () => 'Frame',
    actedOn: () => [card],
  };
  runInNewContext(safety, sandbox, { filename: 'safety.js' });
  runInNewContext(
    'const esc = Safe.text; const attrEsc = Safe.attr;\n' +
      slice('const FILLS = {', 'const isTextKind = k => TEXT_KINDS.has(k);') +
      '\n' +
      slice('function allCmps(', '  return out;\n}') +
      '\n' +
      slice('const switchHTML =', "return KINDS.find(x => x[0] === k.kind)?.[1] ?? k.kind;\n}") +
      '\nglobalThis.selectionPanel = selectionPanel;',
    sandbox,
    { filename: 'app.js (inspector)' },
  );
  const body = document.createElement('div');
  body.innerHTML = (sandbox.selectionPanel as () => string)();
  return body;
}

const card = (components: Part[]): Card => ({
  id: 'c1',
  x: 0,
  y: 0,
  width: { mode: 'hug' },
  height: { mode: 'hug' },
  chrome: { background: true, border: false, fill: 'white' },
  components,
  children: [],
});

describe('the inspector with a part from another person selected', () => {
  test("a widget's height that is markup is shown as the default number", () => {
    const widget = { id: 'w1', kind: 'widget', file: null, height: '"><b id=pwn>x</b>' };
    const body = inspector(card([widget]), widget);
    expect(body.querySelector('#pwn')).toBeNull();
    const input = body.querySelector<HTMLInputElement>('[data-widgeth]');
    expect(input?.value).toBe('260');
  });

  test("a widget's height that is a number is shown as it is", () => {
    const widget = { id: 'w1', kind: 'widget', file: null, height: 420 };
    const input = inspector(card([widget]), widget).querySelector<HTMLInputElement>('[data-widgeth]');
    expect(input?.value).toBe('420');
  });

  test("a fixed card size that is markup is shown as a number", () => {
    const c = card([]);
    c.width = { mode: 'fixed', value: '"><b id=pwn>x</b>' };
    const body = inspector(c, null);
    expect(body.querySelector('#pwn')).toBeNull();
    expect(body.querySelector<HTMLInputElement>('[data-sizeval="width"]')?.value).not.toContain('<');
  });

  test('text written by others stays text in every field the inspector shows', () => {
    const hostile = '"><b id=pwn>x</b><img src=x>';
    const link = { id: 'k2', kind: 'link', url: hostile, title: hostile, host: hostile };
    const text = { id: 'k1', kind: hostile, text: hostile };
    const body = inspector(card([text, link]), link);
    expect(body.querySelector('#pwn')).toBeNull();
    expect(body.querySelector('img')).toBeNull();
    expect(body.querySelector<HTMLInputElement>('[data-linkaddr]')?.value).toBe(hostile);
  });
});
