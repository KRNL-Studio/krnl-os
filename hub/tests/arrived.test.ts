// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { Lines, type Line } from '../src/inbox/Lines';
import { useArrived } from '../src/lib/useArrived';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

test('the first answer comes in a render React can pause, and what changes later shows at once', async () => {
  const seen: (string | undefined)[] = [];
  const Page = ({ data }: { data?: string }) => {
    const arrived = useArrived(data);
    seen.push(arrived);
    return createElement('p', null, arrived ?? 'loading');
  };
  const box = document.createElement('div');
  const root = createRoot(box);
  await act(async () => root.render(createElement(Page)));
  await act(async () => {
    flushSync(() => root.render(createElement(Page, { data: 'one' })));
    // The urgent render keeps what was there. The page is drawn in the one behind it.
    expect(box.textContent).toBe('loading');
  });
  expect(box.textContent).toBe('one');
  await act(async () => {
    flushSync(() => root.render(createElement(Page, { data: 'two' })));
    expect(box.textContent).toBe('two');
  });
  await act(async () => root.unmount());
});

test('the Inbox draws its first screen of rows with the page, before it knows how tall its list is', () => {
  const drawn = vi.fn((n: number) => createElement('p', null, `Row ${n}`));
  const lines: Line[] = Array.from({ length: 200 }, (_, n) => ({ key: `${n}`, draw: () => drawn(n) }));
  const html = renderToStaticMarkup(createElement(Lines, { label: 'Open inbox items', lines, left: { current: undefined } }));
  expect(html).toContain('Row 0');
  expect(drawn.mock.calls.length).toBeGreaterThan(5);
  expect(drawn.mock.calls.length).toBeLessThan(40);
});
