// @vitest-environment happy-dom
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, test } from 'vitest';

/* A card's id comes from the board. The canvas page has its own elements with ids (#hint, #side,
   #viewport) and named globals (window.READONLY), and no element on the canvas takes its id from the
   board: a card is found by its data-c attribute inside #viewport. */
const here = dirname(fileURLToPath(import.meta.url));
const dir = resolve(here, '../public/canvas');
const scripts = readdirSync(dir)
  .filter((f) => f.endsWith('.js'))
  .map((f) => ({ name: f, lines: readFileSync(resolve(dir, f), 'utf8').split('\n') }));
const app = readFileSync(resolve(dir, 'app.js'), 'utf8');

const where = (test: (line: string) => boolean) =>
  scripts.flatMap(({ name, lines }) => lines.flatMap((line, i) => (test(line) ? [`${name}:${i + 1}: ${line.trim()}`] : [])));

describe('element ids on the canvas', () => {
  test('no markup takes an element id, or a label for one, from a value other than a list position', () => {
    // `find-${i}` and `in-${i}` are a list's own numbering, not the board's.
    expect(where((line) => /(?<![\w-])(id|for)="[^"]*\$\{(?!i\})/.test(line))).toEqual([]);
  });

  test('every lookup by element id names one of the page\u2019s own elements', () => {
    // These four read a fixed list of the page's own ids; findEl is only called with a literal.
    expect(where((line) => /getElementById\((?!'[\w-]+'\))/.test(line))).toEqual([
      "app.js:" + (app.split('\n').findIndex((l) => l.includes("for (const id of ['talk', 'people'])")) + 1) +
        ": for (const id of ['talk', 'people']) unzoomed(document.getElementById(id));",
      "app.js:" + (app.split('\n').findIndex((l) => l.startsWith('const findEl =')) + 1) + ': const findEl = id => document.getElementById(id);',
      expect.stringMatching(/^dock\.js:\d+: const node = document\.getElementById\(id\);$/),
      expect.stringMatching(/^selbar\.js:\d+: const el = document\.getElementById\(id\);$/),
    ]);
    expect(where((line) => /findEl\((?!'[\w-]+'\))/.test(line) && !line.includes('const findEl ='))).toEqual([]);
    expect(where((line) => /querySelector(All)?\(`#\$\{/.test(line))).toEqual([]);
  });
});

describe('a board whose card ids are the page\u2019s own names', () => {
  test('each card is found by its data-c, and the page keeps its own elements and flags', () => {
    document.body.innerHTML = '<div id="hint">Page hint</div><div id="side"></div><div id="viewport"></div>';
    const viewport = document.getElementById('viewport')!;
    for (const id of ['hint', 'READONLY', 'viewport', 'side', 'find', 'stage']) {
      const card = document.createElement('div');
      card.className = 'card';
      card.dataset.c = id;
      viewport.appendChild(card);
    }
    const at = app.indexOf('const cardElement =');
    const box = { document, CSS: { escape: (s: string) => s.replace(/["\\]/g, '\\$&') }, String } as Record<string, unknown>;
    runInNewContext(`${app.slice(at, app.indexOf('\n', at))}\nglobalThis.cardElement = cardElement;`, box);
    const cardElement = box.cardElement as (id: string) => HTMLElement | null;
    for (const id of ['hint', 'READONLY', 'viewport', 'side', 'find', 'stage']) {
      const el = cardElement(id);
      expect(el?.classList.contains('card'), id).toBe(true);
      expect(el?.dataset.c).toBe(id);
    }
    expect(document.getElementById('hint')?.textContent).toBe('Page hint');
    expect(cardElement('gone')).toBeNull();
  });

  test('view only is the page\u2019s own flag from the start', () => {
    expect(app).toMatch(/^window\.READONLY = false;$/m);
    expect(app.indexOf('window.READONLY = false;')).toBeLessThan(app.indexOf('const OPS = {'));
  });
});
