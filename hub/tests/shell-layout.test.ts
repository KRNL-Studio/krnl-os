// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import {
  defaultLayout,
  isShellLayout,
  layoutKey,
  layouts,
  paintLayout,
  readLayout,
  resolveLayout,
  saveLayout,
} from '../src/shell/layout';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  delete document.documentElement.dataset.layout;
});

it('accepts every shipped layout and rejects invalid fields', () => {
  expect(layouts.every(isShellLayout)).toBe(true);
  for (const value of [
    null,
    [],
    true,
    'rail',
    {},
    ...Object.entries({ id: ' ', version: 2, name: ' ', navigation: 'tabs', index: 'other', footer: 0 }).map(
      ([key, val]) => ({ ...layouts[0], [key]: val }),
    ),
  ]) {
    expect(isShellLayout(value)).toBe(false);
  }
});
it('resolves registry, workspace, person and device in that order', () => {
  const registry = { layouts, defaultChoice: 'tree' };
  expect(resolveLayout({ registry }).id).toBe('tree');
  expect(resolveLayout({ registry, workspace: 'path' }).id).toBe('path');
  const layers = { registry, workspace: 'path', personal: layouts[0] };
  expect(resolveLayout(layers)).toBe(layouts[0]);
  expect(resolveLayout({ ...layers, device: 'tree' })).toBe(layouts[2]);
  expect(resolveLayout({ ...layers, device: 'unknown' })).toBe(layouts[2]);
  expect(resolveLayout({ registry: { layouts: [], defaultChoice: 'unknown' } }).id).toBe(defaultLayout);
});
it('paints the saved choice synchronously and falls back for broken or blocked storage', () => {
  saveLayout('tree');
  expect(document.documentElement.dataset.layout).toBe('tree');
  expect(readLayout().id).toBe('tree');
  localStorage.setItem(layoutKey, 'missing');
  paintLayout(readLayout());
  expect(document.documentElement.dataset.layout).toBe(defaultLayout);
  vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
    throw Error('blocked');
  });
  expect(readLayout().id).toBe(defaultLayout);
  saveLayout('path');
  expect(document.documentElement.dataset.layout).toBe('path');
});
