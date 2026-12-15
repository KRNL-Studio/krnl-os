// @vitest-environment happy-dom
// The headings in a page's right margin show from 1280 px only. Below that the list was hidden but still measured
// every heading on every scroll anywhere in the app. And with fewer than two headings left, the last marked one
// stayed marked.
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DocToc, useCurrentHeading } from '../src/docs/DocContextRail';

let root: Root;
let host: HTMLDivElement;
let wide = false;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('min-width: 1280px') ? wide : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const items = [
  { id: 'a', level: 1, text: 'One' },
  { id: 'b', level: 1, text: 'Two' },
  { id: 'c', level: 2, text: 'Three' },
];
const scrollListeners = (spy: ReturnType<typeof vi.spyOn>) =>
  spy.mock.calls.filter((c: unknown[]) => c[0] === 'scroll').length;

describe('the margin headings', () => {
  test('below 1280 px the hidden list does not listen to scrolling', async () => {
    wide = false;
    const spy = vi.spyOn(document, 'addEventListener');
    await act(async () => root.render(h(DocToc, { items, onJump: () => {} })));
    expect(scrollListeners(spy)).toBe(0);
  });

  test('from 1280 px it follows the scroll', async () => {
    wide = true;
    const spy = vi.spyOn(document, 'addEventListener');
    await act(async () => root.render(h(DocToc, { items, onJump: () => {} })));
    expect(scrollListeners(spy)).toBe(1);
  });

  test('with fewer than two headings left, none stays marked', async () => {
    let seen: string | undefined = 'unset';
    function Probe({ list }: { list: typeof items }) {
      seen = useCurrentHeading(list);
      return null;
    }
    await act(async () => root.render(h(Probe, { list: items })));
    await act(async () => await new Promise((r) => requestAnimationFrame(() => r(null))));
    expect(seen).toBe('a');
    await act(async () => root.render(h(Probe, { list: items.slice(0, 1) })));
    expect(seen).toBeUndefined();
  });
});
