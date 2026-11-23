import { afterEach, expect, test, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { WalkProfileAccount } from '../src/pages/WalkProfileAccount';

afterEach(() => vi.unstubAllGlobals());

test('Settings names the walk profile in the Account section', () => {
  vi.stubGlobal('window', { __KRNL_LOCAL__: { walkProfile: 'walk-rc-1' } });
  const html = renderToStaticMarkup(createElement(WalkProfileAccount));
  expect(html).toContain('>Account</h2>');
  expect(html).toContain('>Walk profile walk-rc-1</p>');
});

test('Settings leaves the account section alone for normal desktop and browser launches', () => {
  vi.stubGlobal('window', { __KRNL_LOCAL__: {} });
  expect(renderToStaticMarkup(createElement(WalkProfileAccount))).toBe('');
  vi.stubGlobal('window', {});
  expect(renderToStaticMarkup(createElement(WalkProfileAccount))).toBe('');
});
