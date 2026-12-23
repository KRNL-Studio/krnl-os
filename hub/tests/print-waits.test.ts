// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

// The code that draws the print came down the line beside a page's own, so on a slow one the first row of the Inbox
// waited for a picture in the sidebar. The page's words come first now.
const asked = vi.hoisted(() => [] as string[]);
vi.mock('../src/print/app/start', () => (asked.push('the print'), { start: () => ({ set() {}, shine() {}, prepare() {}, dispose() {} }) }));
vi.mock('../src/print/app/still', () => (asked.push('the pictures'), { strips: () => [].values() }));

const { LivingPrint } = await import('../src/world/LivingPrint');
const { useStill } = await import('../src/world/stills');
const { ask } = await import('../src/world/stage');

let idle: (() => void)[] = [];
/** The browser has nothing to do, which is also so while it waits for the network. */
const rest = () => act(async () => idle.splice(0).forEach((job) => job()));
const root = createRoot(document.createElement('div'));
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestIdleCallback', (job: () => void) => idle.push(job));
  vi.stubGlobal('cancelIdleCallback', () => {});
});
afterEach(async () => {
  await act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('a page that opens without the print has its own words before any of the code that draws one', async () => {
  const page = ask({});
  const Rail = () => (useStill('Orchard', '#4f46e5'), null);
  document.body.innerHTML = '<main><span data-slot="page-loading"></span></main>';
  await act(() => root.render(h('div', null, h(LivingPrint), h(Rail))));
  await rest();
  document.body.innerHTML = '<div class="inbox-list" aria-busy="true"></div>';
  vi.advanceTimersByTime(250);
  await rest();
  expect(asked).toEqual([]);

  document.body.innerHTML = '<div class="inbox-list">Can you check the venue list?</div>';
  vi.advanceTimersByTime(250);
  await rest();
  await vi.dynamicImportSettled();
  expect(asked.toSorted()).toEqual(['the pictures', 'the print']);
  page.drop();
});
