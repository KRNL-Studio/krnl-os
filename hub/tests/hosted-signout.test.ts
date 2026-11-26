// A hosted core's sign-out (krnl-api remote_auth/session.rs sign_out) names where WorkOS ends its own
// session; the browser goes there only when it is WorkOS's logout page.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('window', { location: { hash: '', pathname: '/', search: '', assign: vi.fn() } });
  vi.stubGlobal('sessionStorage', { getItem: vi.fn(() => null), setItem: vi.fn() });
  vi.stubGlobal('history', { state: null, replaceState: vi.fn() });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('only WorkOS logout page is followed after signing out', async () => {
  const { workosLogout } = await import('../desktop/authkit');
  const logout = 'https://api.workos.com/user_management/sessions/logout?session_id=session_01ABC';
  expect(workosLogout({ user: null, logoutUrl: logout })).toBe(logout);
  for (const body of [
    null,
    { user: null },
    { logoutUrl: 42 },
    { logoutUrl: 'https://evil.example/user_management/sessions/logout' },
    { logoutUrl: 'http://api.workos.com/user_management/sessions/logout' },
    { logoutUrl: 'https://api.workos.com/user_management/authorize' },
    { logoutUrl: 'javascript:alert(1)' },
    { logoutUrl: 'not a url' },
  ]) {
    expect(workosLogout(body)).toBeNull();
  }
});
