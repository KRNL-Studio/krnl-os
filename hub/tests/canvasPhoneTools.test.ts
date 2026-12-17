import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

/* F39 and QH-14: on a phone every tool of the board is in reach and every control is a 44px target. The tool
   bar shows the first tools across a phone, and More holds the rest. This reads public/canvas/index.html and
   chrome.css as they are served. */
const here = dirname(fileURLToPath(import.meta.url));
const read = (name: string) => readFileSync(resolve(here, '../public/canvas', name), 'utf8');
const html = read('index.html');
const css = read('chrome.css');

const values = (text: string, attr: string) => [...text.matchAll(new RegExp(`${attr}="([^"]+)"`, 'g'))].map((m) => m[1]);
const between = (text: string, from: string, to: string) => {
  const a = text.indexOf(from);
  const b = text.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`no ${from} ... ${to}`);
  return text.slice(a, b);
};
/** The body of the first @media block whose condition is `query`. */
const media = (query: string) => {
  const at = css.indexOf(`@media ${query} {`);
  if (at < 0) throw new Error(`chrome.css has no @media ${query}`);
  let depth = 0;
  for (let i = css.indexOf('{', at); i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}' && --depth === 0) return css.slice(at, i);
  }
  throw new Error('unclosed @media');
};

describe('the board tools on a phone', () => {
  const bar = between(html, '<nav id="tools"', '</nav>');
  const tools = values(bar, 'data-tool');
  const more = values(between(html, '<div id="moreMenu"', '</div>'), 'data-more-add');
  const phone = media('(max-width: 640px)');
  const hidden = [...phone.matchAll(/#tools \[data-tool='([a-z]+)'\]/g)].map((m) => m[1]);

  test('what a phone hides from the tool bar is what More holds, so every tool is in reach', () => {
    expect(hidden.length).toBeGreaterThan(0);
    expect([...hidden].sort()).toEqual([...more].sort());
    for (const kind of more) expect(tools).toContain(kind);
    expect(phone).toMatch(/#tools #moreBtn \{ display: grid; \}/);
    expect(css.slice(0, css.indexOf('@media'))).toMatch(/#tools #moreBtn \{ display: none; \}/);
  });

  test('what is left across a phone fits it at 44px a button', () => {
    const shown = tools.filter((t) => !hidden.includes(t)).length + 2; // the Shape and More buttons
    // 44px each, 2px apart, a 9px rule, 8px of padding: inside a 390px phone less 24px.
    expect(shown * 44 + shown * 2 + 9 + 8).toBeLessThanOrEqual(390 - 24);
  });

  test('More is a menu of its own, labelled, that the tool bar opens and closes', () => {
    expect(bar).toMatch(/id="moreBtn"[^>]*aria-label="More to add"[^>]*aria-haspopup="menu"[^>]*aria-controls="moreMenu"/);
    expect(html).toMatch(/<div id="moreMenu" role="menu" aria-label="More to add" hidden>/);
    expect(between(html, '<div id="moreMenu"', '</div>').match(/role="menuitem"/g)).toHaveLength(more.length);
  });
});

describe('controls on a touch screen', () => {
  const touch = media('(pointer: coarse)');
  test('are 44px targets: the tool bar, the inspector toggle, the menus and the bar over a selection', () => {
    for (const rule of [
      '#tools button { width: 44px; height: 44px; }',
      '#toggleSide { width: 44px; height: 44px; }',
      '#shapeMenu button, #moreMenu button { height: 44px; }',
      '#selbar .ico, #selbar .seg button { width: 44px; height: 44px; }',
    ])
      expect(touch).toContain(rule);
    expect(touch).toMatch(/#selbar \.sw \{\s*width: 44px; height: 44px;/);
  });
});

describe('the row that adds a part', () => {
  test('goes above its card when below it would be under the bars at the foot of the window', () => {
    expect(css).toContain('.card.sel > .adder.up { top: auto; bottom: calc(100% + 8px); }');
    const selbar = read('selbar.js');
    expect(selbar).toContain("for (const id of ['tools', 'status'])");
    expect(selbar).toMatch(/const above = placeAdder\(s\);/);
    // Only the selection bar places the row. Its position cannot change the cached card markup.
    expect(read('app.js')).toContain('<div class="adder">');
  });

  test('goes above only when this bar fits over it too, and is let go with the selection', () => {
    const selbar = read('selbar.js');
    expect(selbar).toContain('const room = card.top - gap - r.height - bar.offsetHeight - 10;');
    expect(selbar).toMatch(/&& room >= 8;/);
    expect(selbar).toContain("if (!s) { placeAdder(null); bar.classList.remove('on'); return; }");
  });
});
