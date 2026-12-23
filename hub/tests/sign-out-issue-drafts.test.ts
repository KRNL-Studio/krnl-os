// @vitest-environment happy-dom
// Signing out forgets what New issue kept on this device (newIssueDraft.ts), as it forgets a staged export, so the next
// person to use the browser cannot read a half-written issue in its storage.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('../src/auth/api', () => ({ authPost: vi.fn(async () => ({ user: null })) }));
vi.mock('../src/export/staging', () => ({ forgetExports: vi.fn(async () => {}) }));

const { AuthProvider, useAuth } = await import('../src/auth');
const { draftPrefix } = await import('../src/issues/newIssueDraft');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.innerHTML = '';
});

test('signing out removes every kept issue draft and leaves the rest', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
  localStorage.setItem(`${draftPrefix('local', 'w1', 'm1')}a`, '{"savedAt":1,"projectId":"p1","title":"Half written"}');
  localStorage.setItem(`${draftPrefix('h2', 'w1', 'm1')}b`, '{"savedAt":1,"projectId":"p1","title":"In another home"}');
  localStorage.setItem('atlas.issues.view', 'board');

  let auth: ReturnType<typeof useAuth> | undefined;
  function Probe() {
    auth = useAuth();
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(createElement(AuthProvider, null, createElement(Probe))));
  await act(async () => auth!.signOut());

  // What is left: the view setting, and the time of the sign-out for the other tabs, which holds nothing typed.
  expect(Object.keys(localStorage).sort()).toEqual(['atlas.issueDraftsForgotten', 'atlas.issues.view', 'atlas.memoryForgotten']);
  expect(localStorage.getItem('atlas.memoryForgotten')).toMatch(/^\d+$/);
  expect(assign).toHaveBeenCalledWith('/');
  await act(() => root.unmount());
});

test('a session that ends on its own keeps the drafts, so signing back in finds the typing', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const key = `${draftPrefix('local', 'w1', 'm1')}a`;
  localStorage.setItem(key, '{"savedAt":1,"projectId":"p1","title":"Half written"}');
  let auth: ReturnType<typeof useAuth> | undefined;
  function Probe() {
    auth = useAuth();
    return null;
  }
  // The server answers the token refresh with no one signed in: the session has expired.
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ user: null }, { status: 401 })));
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(createElement(AuthProvider, null, createElement(Probe))));
  await act(async () => void (await auth!.getAccessToken()));
  expect(auth!.isLoading).toBe(false);
  expect(auth!.user).toBeNull();
  expect(localStorage.getItem(key)).toContain('Half written');
  await act(() => root.unmount());
});
