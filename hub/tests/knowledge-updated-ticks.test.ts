// @vitest-environment happy-dom
// The updated time on Knowledge, folder and App Pages rows ages while the page stays open. Each row used to keep the
// time it mounted at, so "3m" stayed "3m", and a row changed after the page opened said "now" until a reload.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const { Updated } = await import('../src/knowledge/rows');
const { TooltipProvider } = await import('../src/components/ui/tooltip');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
const START = Date.UTC(2026, 11, 11, 9, 0, 0);

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const show = (...ats: number[]) =>
  act(() =>
    root.render(createElement(TooltipProvider, null, ...ats.map((at) => createElement(Updated, { key: at, at })))),
  );
const shown = () => [...host.querySelectorAll('span')].map((s) => s.textContent);

test('an updated time ages while the page stays open', async () => {
  await show(START - 3 * 60_000);
  expect(shown()).toEqual(['3m']);
  await act(async () => {
    vi.advanceTimersByTime(5 * 60_000);
  });
  expect(shown()).toEqual(['8m']);
});

test('a row changed after the page opened stops saying now', async () => {
  await show(START - 60 * 60_000);
  await act(async () => {
    vi.advanceTimersByTime(30_000);
  });
  // Someone edits a page; its row comes back with the new time.
  const edited = Date.now();
  await show(START - 60 * 60_000, edited);
  expect(shown()).toEqual(['1h', 'just now']);
  await act(async () => {
    vi.advanceTimersByTime(10 * 60_000);
  });
  // The clock ticks each minute: ten minutes after the edit, the last tick came nine and a half minutes after it.
  expect(shown()).toEqual(['1h', '9m']);
});
