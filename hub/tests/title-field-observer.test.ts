// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TitleField } from '../src/components/TitleField';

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
  for (const value of ['R', 'Ro', 'Roa', 'Road', 'Roadm', 'Roadmap']) {
    await act(async () => root.render(createElement(TitleField, { value, onChange: () => {} })));
  }
  expect(made).toBe(1);
  expect(live).toBe(1);
  await act(async () => root.unmount());
  expect(live).toBe(0);
  root = createRoot(host);
});
