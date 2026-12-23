// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { takePendingCode, takePendingPlace } from '../src/lib/pending';
import type { WayIn } from '../src/lib/wayIn';
import { returnPath } from '../src/pages/returnPath';
import { SignIn } from '../src/pages/SignIn';

const signIn = vi.hoisted(() => vi.fn());
const way = vi.hoisted(() => ({ value: null as WayIn | null }));
vi.mock('../src/auth', () => ({ useAuth: () => ({ signIn }) }));
vi.mock('../src/lib/wayIn', () => ({ useWayIn: () => ({ way: way.value, ask: vi.fn() }), isOwnDoor: vi.fn() }));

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

/** The sign-in page at that address, and what its button does. */
async function page(path: string, joining = false) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  window.history.replaceState(null, '', path);
  const host = document.createElement('div');
  const root = createRoot(host);
  const element = createElement(SignIn, { joining });
  const routes = createElement(
    Routes,
    {},
    createElement(Route, { path: '/join/:code?', element }),
    createElement(Route, { path: '*', element }),
  );
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [path] }, routes)));
  const words = host.textContent;
  const buttons = [...host.querySelectorAll('button')];
  await act(async () => buttons[0]?.click());
  await act(() => root.unmount());
  return { words, button: buttons[0]?.textContent, buttons: buttons.length };
}

test('signing in keeps the page the person was on their way to, and only one on this site', async () => {
  way.value = { signIn: 'account', workspace: 'Northwind' };
  const { words, button, buttons } = await page('/w/abc/inbox?view=all');
  // A workspace's own address says whose it is, and there is one way in.
  expect(words).toContain('Northwind.');
  expect([button, buttons]).toEqual(['Sign in', 1]);
  expect(signIn).toHaveBeenCalledOnce();
  expect(takePendingPlace()).toBe('/w/abc/inbox?view=all');
  for (const [asked, kept] of [
    ['/%5Cevil.example/login', null],
    ['/settings?reopen=delete', '/settings?reopen=delete'],
  ] as const) {
    await page(`/signin?return=${encodeURIComponent(decodeURIComponent(asked))}`);
    expect(takePendingPlace()).toBe(kept);
  }
});

test('an invite code is kept through the sign-in, and the page says where it leads', async () => {
  way.value = { signIn: 'cloud', workspace: 'Northwind' };
  const { words, button } = await page('/join/ABCD1234', true);
  expect(words).toContain('You’re invited.');
  expect(words).toContain('straight in to Northwind');
  expect(button).toBe('Sign in with KRNL Cloud');
  expect(takePendingCode()).toBe('ABCD1234');
  expect(takePendingPlace()).toBeNull();
});

test('a server that is only this computer has no button, and one that does not answer offers to try again', async () => {
  signIn.mockClear();
  way.value = { signIn: 'app' };
  expect((await page('/w/abc')).buttons).toBe(0);
  way.value = null;
  expect((await page('/w/abc')).button).toBe('Try again');
  expect(signIn).not.toHaveBeenCalled();
});
