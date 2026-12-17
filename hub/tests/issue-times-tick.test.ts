// @vitest-environment happy-dom
// The "N minutes ago" on an issue's side sections (triage, reviews, family, pins, GitHub, description history) ages
// while the page stays open. Each was written in place with formatDistanceToNowStrict, so it kept the time of the
// last render and an issue left open said "1 minute ago" for an hour.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const { Ago } = await import('../src/lib/Ago');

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

test('a time ages while the page stays open', async () => {
  await act(() => root.render(createElement(Ago, { at: START - 60_000 })));
  expect(host.textContent).toBe('1 minute ago');
  await act(async () => {
    vi.advanceTimersByTime(5 * 60_000);
  });
  expect(host.textContent).toBe('6 minutes ago');
});

test('a time written since the clock last ticked reads as just now, not as ahead', async () => {
  await act(() => root.render(createElement(Ago, { at: START - 60 * 60_000 })));
  await act(async () => {
    vi.advanceTimersByTime(90_000);
  });
  // The shared clock last ticked at START + 60 s; this row was written 30 s after that.
  await act(() => root.render(createElement(Ago, { at: Date.now() })));
  expect(host.textContent).toBe('just now');
});

test.each([
  'src/issues/IssueTriage.tsx',
  'src/issues/IssueReviews.tsx',
  'src/issues/IssueFamily.tsx',
  'src/issues/DescriptionHistory.tsx',
  'src/devmode/IssuePins.tsx',
  'src/github/IssueGitHub.tsx',
])('%s shows its times with the ageing Ago', (file) => {
  const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', file), 'utf8');
  expect(source).not.toContain('formatDistanceToNow');
  expect(source).toContain('<Ago at=');
});
