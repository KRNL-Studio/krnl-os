// "/" decides between the landing page and the app before any code loads (src/main.tsx). Someone
// coming back from Google or GitHub has the server's hint cookie but no localStorage flag yet.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { hasSession, markSession } from '../src/lib/session';

let store: Record<string, string>;
let cookie: string;

beforeEach(() => {
  store = {};
  cookie = '';
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store[k] ?? null,
    setItem: (k: string, v: string) => void (store[k] = v),
    removeItem: (k: string) => void delete store[k],
  });
  vi.stubGlobal('document', {
    get cookie() {
      return cookie;
    },
    set cookie(v: string) {
      const [pair] = v.split(';');
      cookie = /Max-Age=0/.test(v) ? cookie.replace(/(^|; )krnl_signed_in=[^;]*/, '') : pair;
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

test('the server cookie alone counts as a session, so a fresh sign-in boots the app at "/"', () => {
  expect(hasSession()).toBe(false);
  cookie = 'other=1; krnl_signed_in=1';
  expect(hasSession()).toBe(true);
});

test('the localStorage flag still counts, and signing out clears both', () => {
  markSession(true);
  expect(hasSession()).toBe(true);
  cookie = 'krnl_signed_in=1';
  markSession(false);
  expect(store).toEqual({});
  expect(hasSession()).toBe(false);
});
