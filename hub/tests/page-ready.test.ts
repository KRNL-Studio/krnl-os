// @vitest-environment happy-dom
// A page or a window whose code is here already is drawn at once. React held each back for a moment on its first visit, and Command K
// came a third of a second after its key.
import { createElement, Suspense } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('../src/shell/find/Find', () => ({ Find: () => 'Find is here' }));
vi.mock('../src/issues/MyIssues', () => ({ MyIssues: () => 'My issues are here' }));
vi.mock('../src/pages/Settings', () => ({}));
const pages = await import('../src/lib/lazyPages');

const host = document.body.appendChild(document.createElement('div'));
const root = createRoot(host);
const draw = (what: unknown) =>
  flushSync(() => root.render(createElement(Suspense, { fallback: 'Coming' }, createElement(what as 'div'))));
afterEach(() => flushSync(() => root.render(null)));

test('code that was loaded ahead of time is not waited for', async () => {
  await pages.Find.warm();
  draw(pages.Find);
  expect(host.textContent).toBe('Find is here');
});

test('code that is not here yet is waited for, and stays the page it was once it comes', async () => {
  draw(pages.MyIssues);
  expect(host.textContent).toBe('Coming');
  await vi.waitFor(() => expect(host.textContent).toBe('My issues are here'));
  const [words] = host.childNodes;
  await pages.MyIssues.warm();
  draw(pages.MyIssues);
  expect(host.childNodes[0]).toBe(words);
});

test('code that came without its page never counts as here', async () => {
  await pages.Settings.warm();
  draw(pages.Settings);
  expect(host.textContent).toBe('Coming');
  flushSync(() => root.render(null));
});
