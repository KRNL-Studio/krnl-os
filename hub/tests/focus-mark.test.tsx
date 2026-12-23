// @vitest-environment happy-dom
// The way someone works, by key or by pointer, used to be written on <html> with the focus rules hanging from it. The first key after a
// click then made the browser work out every style on the page again: 160 to 208 ms for the first letter of a comment on a slow laptop.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useInputModality } from '../src/hooks/use-input-modality';

const src = join(import.meta.dirname, '../src');
const sheets = (readdirSync(src, { recursive: true }) as string[]).filter((file) => file.endsWith('.css'));

/** What a rule may hang on <html>: the look, the window, and moments the page changes shape anyway. None of them comes with a key press
 *  or a click. */
const ON_ROOT = ['art', 'density', 'frame', 'keyboard', 'layout', 'rail', 'rise', 'side', 'theme-still'];

test('no rule hangs on <html> for how someone works', () => {
  const found = sheets.flatMap((file) =>
    [...readFileSync(join(src, file), 'utf8').matchAll(/(?::root|\bhtml)((?:\[[^\]]*\]|:(?:not|is|where|has)\((?:[^()]|\([^()]*\))*\))+)/g)].flatMap(([, on]) =>
      [...on.matchAll(/\[data-([\w-]+)/g)].map(([, name]) => name),
    ),
  );
  expect(found).toContain('art');
  expect([...new Set(found)].filter((name) => !ON_ROOT.includes(name))).toEqual([]);
});

let leave = () => {};
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  document.body.innerHTML = '<main></main><input><button aria-haspopup="menu">More</button>';
  const root = createRoot(document.querySelector('main')!);
  const Page = () => (useInputModality(), null);
  act(() => root.render(<Page />));
  leave = () => act(() => root.unmount());
});
afterEach(() => {
  leave();
  vi.unstubAllGlobals();
});

const press = (el: Element) => el.dispatchEvent(new Event('pointerdown', { bubbles: true }));
const type = (el: Element) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));

test('the mark is on what has the focus, and nothing round it changes', () => {
  const [field, more] = [document.querySelector('input')!, document.querySelector('button')!];
  const others = () => [document.documentElement, document.body].map((el) => el.getAttributeNames().join());
  const before = others();
  field.focus();
  expect(field.matches('[data-pointed]')).toBe(false);
  press(field);
  expect(field.matches('[data-pointed]')).toBe(true);
  type(field);
  expect(field.matches('[data-pointed]')).toBe(false);
  // A sheet that a click opened puts the focus somewhere itself.
  press(document.body);
  more.focus();
  expect(more.matches('[data-pointed]')).toBe(true);
  type(more);
  expect(more.matches('[data-pointed]')).toBe(false);
  expect(others()).toEqual(before);
});

test('a menu opened by a click shows no ring on its button, in Safari too, which does not focus it', () => {
  const more = document.querySelector('button')!;
  press(more);
  expect(more.matches('[data-pointed]')).toBe(true);
  expect(document.activeElement).toBe(document.body);
});

test('nothing in the text of an editor is marked, or the editor draws the line again and the click is lost', () => {
  document.body.insertAdjacentHTML(
    'beforeend',
    `<div class="ProseMirror" tabindex="0"><div><input type="checkbox"></div><div data-node-view-wrapper><button>Open</button></div></div>`,
  );
  const [text, tick, block] = ['.ProseMirror', '[type=checkbox]', '[data-node-view-wrapper] button'].map((s) => document.querySelector<HTMLElement>(s)!);
  press(tick);
  tick.focus();
  expect(tick.matches('[data-pointed]')).toBe(false);
  for (const el of [text, block]) {
    el.focus();
    expect(el.matches('[data-pointed]')).toBe(true);
  }
});
