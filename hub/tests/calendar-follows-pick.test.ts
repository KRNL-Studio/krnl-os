// @vitest-environment happy-dom
// The calendar shows the month of a day chosen from outside its grid. With a time to pick too, Today leaves the
// popover open, and the calendar stayed on whatever month had been paged to, so the chosen day was out of sight.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

const { Calendar } = await import('../src/components/DateField');

let root: ReturnType<typeof createRoot>;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
});

const month = () => document.querySelector('[role=grid]')?.getAttribute('aria-label');
const draw = (value: string) => act(async () => root.render(createElement(Calendar, { value, onSelect: () => {} })));

test('a day chosen from outside brings its month into view', async () => {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await draw('2026-03-10');
  expect(month()).toBe('March 2026');
  const next = document.querySelector<HTMLButtonElement>('[aria-label="Next month"]')!;
  await act(async () => next.click());
  await act(async () => next.click());
  expect(month()).toBe('May 2026');
  // Today, chosen with the button under the calendar.
  await draw('2026-12-11');
  expect(month()).toBe('December 2026');
});

test('paging months does not jump back to the chosen day', async () => {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await draw('2026-03-10');
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Next month"]')!.click());
  await draw('2026-03-10');
  expect(month()).toBe('April 2026');
});
