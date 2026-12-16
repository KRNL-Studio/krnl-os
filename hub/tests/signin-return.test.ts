// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { returnPath } from '../src/pages/returnPath';
import { SignIn } from '../src/pages/SignIn';

vi.mock('../src/auth', () => ({ useAuth: () => ({ user: { email: 'me@example.com' }, accept: vi.fn() }) }));
vi.mock('../src/auth/api', () => ({ authPost: vi.fn() }));

// Each is a link a stranger could send. The browser reads a backslash as a slash and drops tabs and line
// breaks, so the backslash, tab and line break cases led to https://evil.example after a real sign-in.
const elsewhere = [
  '/%5Cevil.example',
  '/%5Cevil.example/login',
  '/%09/evil.example',
  '/%0A/evil.example',
  '/%0D/evil.example',
  '//evil.example',
  'https://evil.example',
  '/%E3%80%80/evil.example',
  // Dot segments: the URL parser tidies each of these to //evil.example.
  '/.//evil.example',
  '/..//evil.example',
  '/x/..//evil.example',
  '/%2e%2e//evil.example',
  '/%2e//evil.example',
  '/.%2e//evil.example',
];

const returnOf = (query: string) => returnPath(new URLSearchParams(query));

afterEach(() => {
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

test.each(elsewhere)('return=%s goes home instead', (asked) => {
  window.history.replaceState(null, '', '/signin');
  expect(returnOf(`return=${asked}`)).toBe('/');
});

test('no return address ever starts with two slashes', () => {
  window.history.replaceState(null, '', '/signin');
  for (const asked of [...elsewhere, '/./x', '/a/../b', '/%2e/w/abc']) expect(returnOf(`return=${asked}`)).not.toMatch(/^\/\//);
  expect(returnOf('return=/a/../w/abc')).toBe('/w/abc');
});

test('a path on this site comes back unchanged', () => {
  window.history.replaceState(null, '', '/signin');
  expect(returnOf(`return=${encodeURIComponent('/w/abc?x=1#y')}`)).toBe('/w/abc?x=1#y');
  expect(returnOf('return=/w/abc?x=1#y')).toBe('/w/abc?x=1#y');
  expect(returnOf(`return=${encodeURIComponent('/settings?reopen=delete')}`)).toBe('/settings?reopen=delete');
});

test('with no return it goes back to the page that asked for sign-in', () => {
  window.history.replaceState(null, '', '/signin');
  expect(returnOf('')).toBe('/');
  window.history.replaceState(null, '', '/w/abc/inbox?view=all');
  expect(returnOf('')).toBe('/w/abc/inbox?view=all');
});

test.each([
  ['/%5Cevil.example/login', '/'],
  [encodeURIComponent('/settings?reopen=delete'), '/settings?reopen=delete'],
])('Not now on signing in again with return=%s leads to %s', async (asked, href) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const path = `/signin?again=1&return=${asked}`;
  window.history.replaceState(null, '', path);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: [path] },
          createElement(
            Routes,
            {},
            createElement(Route, { path: '/signin', element: createElement(SignIn, { again: true }) }),
          ),
        ),
      );
    });
    const notNow = [...container.querySelectorAll('a')].find((a) => a.textContent?.includes('Not now'));
    expect(notNow?.getAttribute('href')).toBe(href);
  } finally {
    await act(() => root.unmount());
  }
});
