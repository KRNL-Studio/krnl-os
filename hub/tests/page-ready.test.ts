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
vi.mock('../src/databases/DatabasePage', () => ({ DatabaseView: () => 'The rows are here' }));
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

test('a part that shows its own wait asks for its code once it is wanted, and never makes React wait', async () => {
  const Block = ({ wanted }: { wanted: boolean }) =>
    pages.useReady(pages.DatabaseView, wanted) ? createElement(pages.DatabaseView as unknown as 'div') : 'Rows on their way';
  const show = (wanted: boolean) =>
    flushSync(() => root.render(createElement(Suspense, { fallback: 'Coming' }, createElement(Block, { wanted }))));
  const asked = vi.spyOn(pages.DatabaseView, 'warm');
  show(false);
  expect(asked).not.toHaveBeenCalled();
  show(true);
  expect(host.textContent).toBe('Rows on their way');
  const seen: (string | null)[] = [];
  const watch = new MutationObserver(() => seen.push(host.textContent));
  watch.observe(host, { childList: true, subtree: true, characterData: true });
  await vi.waitFor(() => expect(host.textContent).toBe('The rows are here'));
  watch.disconnect();
  expect(asked).toHaveBeenCalledTimes(1);
  expect(seen).not.toContain('Coming');
});
