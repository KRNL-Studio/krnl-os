// <Ago> shows when something happened. Its clock ticks once a minute, so an event written since the last tick (or
// stamped by a server whose clock runs ahead) is ahead of it, and read "in 1 minute". The clock is pinned.
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const NOW = new Date(2026, 11, 1, 14, 5, 30).getTime();

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.resetModules();
});

afterEach(() => {
  vi.useRealTimers();
});

const say = async (at: number) => {
  const { Ago } = await import('../src/lib/Ago');
  return renderToString(createElement(Ago, { at }));
};

test('an event ahead of the clock is just now, never "in 1 minute"', async () => {
  expect(await say(NOW + 90_000)).toBe('just now');
  expect(await say(NOW + 3 * 60_000)).toBe('just now');
});

test('a past event still says how long ago', async () => {
  expect(await say(NOW - 20_000)).toBe('just now');
  expect(await say(NOW - 3 * 3_600_000)).toBe('3 hours ago');
});
