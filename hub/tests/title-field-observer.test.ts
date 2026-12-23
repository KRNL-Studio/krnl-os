// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/** The field, in a browser that gives a field the height of its words, or in one that does not. */
async function fieldIn(sized: boolean) {
  vi.resetModules();
  vi.stubGlobal('CSS', { supports: () => sized });
  return (await import('../src/components/TitleField')).TitleField;
}

let root: Root;
let host: HTMLDivElement;
let made = 0;
let live = 0;

beforeEach(() => {
  made = 0;
  live = 0;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor() {
        made++;
      }
      observe() {
        live++;
      }
      unobserve() {}
      disconnect() {
        live--;
      }
    },
  );
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

test('typing in a title keeps one size observer instead of making one per keystroke', async () => {
  const TitleField = await fieldIn(false);
  for (const value of ['R', 'Ro', 'Roa', 'Road', 'Roadm', 'Roadmap']) {
    await act(async () => root.render(createElement(TitleField, { value, onChange: () => {} })));
  }
  expect(made).toBe(1);
  expect(live).toBe(1);
  await act(async () => root.unmount());
  expect(live).toBe(0);
  root = createRoot(host);
});

test('a browser that sizes the field itself is never asked to measure it', async () => {
  const TitleField = await fieldIn(true);
  await act(async () => root.render(createElement(TitleField, { value: 'Roadmap', onChange: () => {} })));
  expect(made).toBe(0);
  expect(host.querySelector('textarea')!.style.height).toBe('');
});
