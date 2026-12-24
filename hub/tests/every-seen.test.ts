// @vitest-environment happy-dom
// A window that is put away keeps every frame it draws until it is shown again. The clocks behind "3 minutes ago" went on
// ticking there, and a hidden chat page grew by 20 MB in a minute with nobody to read the time. They hold still now.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { everySeen } from '../src/lib/everySeen';
import { Ago } from '../src/lib/Ago';

const START = Date.UTC(2026, 11, 11, 9, 0, 0);
let hidden = false;

beforeEach(() => {
  hidden = false;
  vi.useFakeTimers({ now: START });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const look = (away: boolean) => {
  hidden = away;
  document.dispatchEvent(new Event('visibilitychange'));
};

test('a clock ticks while the page is seen, holds still while it is not, and catches up once', () => {
  const tick = vi.fn();
  const stop = everySeen(tick, 1000);
  vi.advanceTimersByTime(3000);
  expect(tick).toHaveBeenCalledTimes(3);
  look(true);
  vi.advanceTimersByTime(3_600_000);
  expect(tick).toHaveBeenCalledTimes(3);
  look(false);
  expect(tick).toHaveBeenCalledTimes(4);
  look(false);
  expect(tick).toHaveBeenCalledTimes(4);
  stop();
  vi.advanceTimersByTime(3000);
  look(false);
  expect(tick).toHaveBeenCalledTimes(4);
});

test('a glance away shorter than a tick draws nothing on the way back', () => {
  const tick = vi.fn();
  const stop = everySeen(tick, 60_000);
  look(true);
  vi.advanceTimersByTime(5000);
  look(false);
  expect(tick).not.toHaveBeenCalled();
  stop();
});

test('a time on a hidden page is written again only when the page is back', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await act(() => root.render(createElement(Ago, { at: START - 60_000 })));
  const drawn = vi.fn();
  const watch = new MutationObserver(drawn);
  watch.observe(host, { childList: true, characterData: true, subtree: true });
  look(true);
  await act(async () => void vi.advanceTimersByTime(5 * 60_000));
  expect(drawn).not.toHaveBeenCalled();
  expect(host.textContent).toBe('1 minute ago');
  await act(async () => look(false));
  expect(host.textContent).toBe('6 minutes ago');
  watch.disconnect();
  await act(() => root.unmount());
  host.remove();
});

test('every clock that only draws the time holds still while hidden', () => {
  const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src');
  const clocks = [
    'lib/useMinute.ts',
    'shell/useNow.ts',
    'chat/WorkingLine.tsx',
    'issues/IssuesPage.tsx',
    'issues/IssueBody.tsx',
    'pages/people.ts',
  ];
  for (const file of clocks) {
    const text = readFileSync(path.join(src, file), 'utf8');
    expect(text, file).toContain('everySeen(');
    expect(text, file).not.toContain('setInterval(');
  }
});
