// @vitest-environment happy-dom
// Each search of a table is a question to the server, and the table is made anew for it. Typing a word used to do both for every
// letter.
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { SearchTool, type RowSearch } from '../src/databases/ViewControls';
import { TooltipProvider } from '../src/components/ui/tooltip';

let root: Root;
let host: HTMLDivElement;
let asked: string[];
let draws: number;
/** What "Clear filters" does, on the page that says no rows match. */
let clear: () => void;

function Table() {
  const [search, setSearch] = useState<RowSearch>({ words: '' });
  draws++;
  clear = () => setSearch({ words: '' });
  if (asked.at(-1) !== search.words) asked.push(search.words);
  return createElement(SearchTool, { search, setSearch });
}
const field = () => host.querySelector<HTMLInputElement>('input[type="search"]');
const pause = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
const press = (key: string) =>
  act(async () => void field()!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
function put(text: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field()!, text);
  field()!.dispatchEvent(new Event('input', { bubbles: true }));
}
const type = (text: string) => act(async () => put(text));
const open = () => act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Search rows"]')!.click());

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  asked = [];
  draws = 0;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root.render(createElement(TooltipProvider, null, createElement(Table))));
  await open();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('a word is searched for once, when the typing pauses, and until then its table stays as it was', async () => {
  const before = draws;
  for (const text of ['l', 'la', 'lau', 'laun']) {
    await type(text);
    await pause(100);
  }
  expect(field()!.value).toBe('laun');
  expect(draws).toBe(before);
  await pause(250);
  expect(asked).toEqual(['', 'laun']);
});

test('Escape clears the search at once, and the same word can be searched for again', async () => {
  await type('venue');
  await pause(250);
  await press('Escape');
  expect(field()).toBeNull();
  expect(asked).toEqual(['', 'venue', '']);
  await open();
  await type('venue');
  await pause(250);
  expect(asked).toEqual(['', 'venue', '', 'venue']);
});

test('Escape before the pause searches for nothing', async () => {
  await type('venue');
  await press('Escape');
  await pause(1000);
  expect(asked).toEqual(['']);
});

test('a search cleared from outside stays cleared, and the field is empty', async () => {
  await type('zebra');
  await pause(250);
  await act(async () => clear());
  await pause(1000);
  expect(field()!.value).toBe('');
  expect(asked).toEqual(['', 'zebra', '']);
});

test('cleared from outside before the pause is over, nothing is searched for', async () => {
  await type('zebra');
  await pause(100);
  // The search was empty and still is, so only that it was set says that the field is to be cleared.
  await act(async () => clear());
  await pause(1000);
  expect(field()!.value).toBe('');
  expect(asked).toEqual(['']);
});

test('more words typed after a search are dropped too when it is cleared from outside', async () => {
  await type('zebra');
  await pause(250);
  await type('zebra crossing');
  await pause(100);
  await act(async () => clear());
  await pause(1000);
  expect(field()!.value).toBe('');
  expect(asked).toEqual(['', 'zebra', '']);
});

test('a key typed while the search before it is on its way is not lost', async () => {
  await type('ven');
  await act(async () => {
    vi.advanceTimersByTime(250);
    put('venu');
  });
  expect(field()!.value).toBe('venu');
  await pause(250);
  expect(asked.at(-1)).toBe('venu');
  expect(field()!.value).toBe('venu');
});
