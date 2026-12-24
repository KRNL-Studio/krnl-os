// @vitest-environment happy-dom
// The small prints beside projects wait for the page to have its words. When nothing is left to show one, the wait ends with it:
// a test once failed because the wait went on and looked for a page that was gone.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useStill } from '../src/world/stills';

const Print = ({ name }: { name: string }) => createElement('i', null, useStill(name, '#b45309') ?? 'none');
const root = createRoot(document.createElement('div'));
const show = (...names: string[]) => act(async () => root.render(names.map((name) => createElement(Print, { key: name, name }))));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  // The page is still loading, so the prints wait.
  document.body.innerHTML = '<div data-slot="skeleton"></div>';
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('the prints stop waiting for the page once none is on show, and wait again for the next', async () => {
  await show('Garden', 'Harbour');
  await vi.advanceTimersByTimeAsync(3000);
  expect(vi.getTimerCount()).toBe(1);
  await show('Harbour');
  expect(vi.getTimerCount()).toBe(1);
  await show();
  expect(vi.getTimerCount()).toBe(0);
  await show('Harbour');
  expect(vi.getTimerCount()).toBe(1);
  await show();
  expect(vi.getTimerCount()).toBe(0);
});
