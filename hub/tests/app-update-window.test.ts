// @vitest-environment happy-dom
// The whole page has the window that a look opens (src/shell/UpdateStatus.tsx). It is in a file of its own, as `boot` starts a page
// that nothing ends.
import { act } from 'react';
import { expect, test, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Found by the review: the window was inside the open home, so over a server that does not answer the Mac's menu did nothing.
test('the whole app has the window, also while its open home cannot be opened', async () => {
  vi.doMock('../src/app/App', () => ({ App: () => null }));
  const home = { id: 'home_away', name: 'Away', hostType: 'vps', endpointUrl: 'https://away.example.com', authMode: 'token', authRef: 'ref_away0000', addedAt: 1 };
  localStorage.setItem('krnl.homes.v1', JSON.stringify([home]));
  localStorage.setItem('krnl.homes.last', home.id);
  document.body.innerHTML = '<div id="root"></div>';
  const invoke = vi.fn(async (command: string): Promise<unknown> => (command === 'update_status' ? { current: '0.1.6', answered: 1, is: 'upToDate' } : null));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.assign(window, { __KRNL_LOCAL__: { windowLabel: 'main-0' }, __TAURI_INTERNALS__: { invoke } });
  const { boot } = await import('../src/boot');
  await act(async () => boot());
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(document.querySelector('[data-home-gate]')).not.toBeNull();
  });
  await act(async () => void window.dispatchEvent(new Event('krnl:check-for-updates')));
  const { UpdateDialog } = await import('../src/lib/lazyPages');
  await act(() => UpdateDialog.warm());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('KRNL OS 0.1.6');
  expect(invoke.mock.calls.map(([command]) => command)).toContain('look_for_update');
});
