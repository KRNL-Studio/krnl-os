// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest';
import { overflowState, tableCues } from '../src/docs/tableCue';
import { MENU_Z_INDEX, phoneMenuOptions } from '../src/docs/phoneMenu';

/**
 * F40: at phone width a wide table scrolls inside its own box. A fade on the right edge alone
 * read as a table cut short, so a round arrow shows on that edge while there is more to see.
 * BlockNoteRender sets data-more on the scrolling box; editor.css draws the cue from it.
 */
const src = (path: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src', path), 'utf8');
const css = src('docs/editor.css');

/** The body of the first `@media` block whose query mentions `query`. */
function media(query: string) {
  const at = css.indexOf(`@media (${query})`);
  expect(at, `editor.css has @media (${query})`).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = css.indexOf('{', at); i < css.length; i++) {
    if (css[i] === '{') depth++;
    if (css[i] === '}' && --depth === 0) return css.slice(at, i + 1);
  }
  throw new Error('unclosed @media block');
}

/** Each rule of a block as its selectors and declarations, comments dropped. */
function rules(block: string) {
  const body = block.slice(block.indexOf('{') + 1).replace(/\/\*[\s\S]*?\*\//g, '');
  return [...body.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: m[1].split(',').map((s) => s.trim()),
    body: m[2],
  }));
}

/** The declarations of the rule whose selectors are exactly `selectors`. */
function rule(block: string, ...selectors: string[]) {
  const found = rules(block).find((r) => r.selectors.join('|') === selectors.join('|'));
  expect(found, `a rule for ${selectors.join(', ')}`).toBeDefined();
  return found!.body;
}

test('one table rule lets a narrow table fill the page and a wide one keep its width', () => {
  const table = rules(`{\n${css}\n}`).filter((r) => r.selectors.includes(".document-editor [data-content-type='table'] table"));
  expect(table).toHaveLength(1);
  expect(table[0].body).toContain('width: max-content;');
  expect(table[0].body).toContain('min-width: 100%;');
});

describe('a wide table at phone width shows that it scrolls', () => {
  const phone = media('max-width: 767px');
  const more = ":has(> .tableWrapper[data-more='true'])";

  it('fades the right edge while there is more table', () => {
    expect(rule(phone, ".document-editor [data-content-type='table'] .tableWrapper[data-more='true']")).toMatch(
      /mask-image:\s*linear-gradient\(to right/,
    );
  });

  it('draws an arrow on that edge, outside the scrolling box, that taps go through', () => {
    const block = ".document-editor .bn-block-content[data-content-type='table']";
    expect(rule(phone, block)).toMatch(/position:\s*relative/);
    const shared = rule(phone, `${block}${more}::after`, `${block}${more}::before`);
    expect(shared).toMatch(/content:\s*''/);
    expect(shared).toMatch(/position:\s*absolute/);
    expect(shared).toMatch(/right:\s*\d+px/);
    expect(shared).toMatch(/pointer-events:\s*none/);
    expect(shared).toMatch(/transition:\s*none/);
    expect(rule(phone, `${block}${more}::after`)).toMatch(/border-radius:\s*9999px/);
    expect(rule(phone, `${block}${more}::before`)).toMatch(/mask:.*var\(--table-more-arrow\)/);
    expect(rule(phone, '.document-editor')).toMatch(/--table-more-arrow:\s*url\("data:image\/svg\+xml/);
  });

  it('only while there is more to see', () => {
    const cues = rules(phone)
      .flatMap((r) => r.selectors)
      .filter((s) => s.includes("data-content-type='table'") && /::(after|before)$/.test(s));
    expect(cues.length).toBeGreaterThan(0);
    for (const s of cues) expect(s).toContain("[data-more='true']");
  });
});

test("the cue covers every width mobile.css treats as a phone, so its table label never shows as well", () => {
  const mobile = src('mobile.css');
  const query = '(max-width: 767px), (max-height: 500px) and (pointer: coarse)';
  expect(mobile).toContain(`@media ${query}`);
  expect(css).toContain(`@media ${query}`);
});

/** Says every watched table has its size, as a browser does after it lays the page out. */
let laidOut = () => {};
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      seen: Element[] = [];
      constructor(done: (entries: { target: Element }[]) => void) {
        laidOut = () => done(this.seen.map((target) => ({ target })));
      }
      observe(el: Element) {
        this.seen.push(el);
      }
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

/** A scrolling box with the sizes a browser would give it. */
function box(sizes: { scrollWidth: number; clientWidth: number; scrollLeft: number }, dir?: 'rtl') {
  const root = document.createElement('div');
  const table = document.createElement('div');
  table.className = 'tableWrapper';
  if (dir) table.style.direction = dir;
  for (const [key, value] of Object.entries(sizes)) {
    Object.defineProperty(table, key, { configurable: true, get: () => value });
  }
  root.append(table);
  document.body.append(root);
  return { root, table };
}

describe('the cue knows how much table is left, either way round', () => {
  it('left to right: more until the box is scrolled to its right end', () => {
    expect(overflowState({ scrollWidth: 900, clientWidth: 360, scrollLeft: 0 }, 'ltr')).toEqual({ more: true, dir: 'ltr' });
    expect(overflowState({ scrollWidth: 900, clientWidth: 360, scrollLeft: 540 }, 'ltr').more).toBe(false);
  });

  it('right to left: the box starts at 0 and scrolls to a negative scrollLeft', () => {
    expect(overflowState({ scrollWidth: 900, clientWidth: 360, scrollLeft: 0 }, 'rtl')).toEqual({ more: true, dir: 'rtl' });
    expect(overflowState({ scrollWidth: 900, clientWidth: 360, scrollLeft: -300 }, 'rtl').more).toBe(true);
    // Fully scrolled to the left end: nothing left to see, so no arrow.
    expect(overflowState({ scrollWidth: 900, clientWidth: 360, scrollLeft: -540 }, 'rtl').more).toBe(false);
  });

  it('a table that fits shows no cue', () => {
    expect(overflowState({ scrollWidth: 360, clientWidth: 360, scrollLeft: 0 }, 'ltr').more).toBe(false);
  });

  it('marks a right-to-left table, and keeps the mark right as it scrolls', () => {
    let left = 0;
    const { root, table } = box({ scrollWidth: 900, clientWidth: 360, scrollLeft: 0 }, 'rtl');
    Object.defineProperty(table, 'scrollLeft', { configurable: true, get: () => left });
    tableCues().watch(root);
    laidOut();
    expect(table.dataset.dir).toBe('rtl');
    expect(table.dataset.more).toBe('true');
    left = -540;
    table.dispatchEvent(new Event('scroll'));
    expect(table.dataset.more).toBe('false');
  });

  it('marks a left-to-right table as such', () => {
    const { root, table } = box({ scrollWidth: 900, clientWidth: 360, scrollLeft: 0 });
    tableCues().watch(root);
    laidOut();
    expect(table.dataset.dir).toBe('ltr');
    expect(table.dataset.more).toBe('true');
  });

  it('measures a table once the browser has its size, never while the page is being written', () => {
    const { root, table } = box({ scrollWidth: 900, clientWidth: 360, scrollLeft: 0 });
    const cues = tableCues();
    cues.watch(root);
    cues.watch(root);
    expect(table.dataset.more).toBeUndefined();
    laidOut();
    expect(table.dataset.more).toBe('true');
    cues.stop();
    Object.defineProperty(table, 'scrollLeft', { configurable: true, get: () => 540 });
    table.dispatchEvent(new Event('scroll'));
    expect(table.dataset.more).toBe('true');
  });

  it('flips the fade and the arrow for a right-to-left table', () => {
    const phone = media('max-width: 767px');
    const block = ".document-editor .bn-block-content[data-content-type='table']";
    const rtl = ":has(> .tableWrapper[data-more='true'][data-dir='rtl'])";
    expect(rule(phone, ".document-editor [data-content-type='table'] .tableWrapper[data-more='true'][data-dir='rtl']")).toMatch(
      /mask-image:\s*linear-gradient\(to left/,
    );
    const side = rule(phone, `${block}${rtl}::after`, `${block}${rtl}::before`);
    expect(side).toMatch(/right:\s*auto/);
    expect(side).toMatch(/left:\s*\d+px/);
    expect(rule(phone, `${block}${rtl}::before`)).toMatch(/transform:\s*scaleX\(-1\)/);
  });
});

describe('a menu opened over a wide table at phone width is drawn above its cue', () => {
  /** What BlockNote's SuggestionMenuController does: its own props, then ours over them. */
  const merged = { onMouseDownCapture: () => {}, style: { zIndex: 80 }, ...phoneMenuOptions.elementProps };

  it("keeps BlockNote's z-index, which our phone sizes used to replace with nothing", () => {
    expect(merged.style.zIndex).toBe(MENU_Z_INDEX);
    const phone = media('max-width: 767px');
    const cue = [...phone.matchAll(/z-index:\s*(\d+)/g)].map((m) => Number(m[1]));
    expect(cue.length).toBeGreaterThan(0);
    for (const z of cue) expect(MENU_Z_INDEX).toBeGreaterThan(z);
  });

  it('keeps the editor focused when the menu itself is pressed', () => {
    const event = new MouseEvent('mousedown', { cancelable: true });
    merged.onMouseDownCapture(event as never);
    expect(event.defaultPrevented).toBe(true);
  });

  it("keeps the cue's z-index inside the table's own block", () => {
    const phone = media('max-width: 767px');
    expect(rule(phone, ".document-editor .bn-block-content[data-content-type='table']")).toMatch(/isolation:\s*isolate/);
  });
});
