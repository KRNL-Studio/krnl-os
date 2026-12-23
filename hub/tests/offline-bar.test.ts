// @vitest-environment happy-dom
// The offline bar (docs/design/kernel-ui-spec.md 3.18) says what is true where the data lives. A hosted workspace's
// changes wait for the network; the desktop app's Local home keeps its data on this computer, so "Changes will sync
// when you reconnect" was wrong there.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { HomesContext } from '../src/homes/context';
import { OfflineBar } from '../src/shell/OfflineBar';
import { offlineLine } from '../src/shell/offlineLine';

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function bar(where: 'local' | 'remote' | 'browser', online = false) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online);
  if (where !== 'browser') vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'linux' });
  // A browser opens the Local home too (os.krnl.studio has only that one), but without the desktop window's marker.
  const home = {
    home:
      where === 'remote'
        ? { id: 'vps-1', hostType: 'vps', name: 'Home' }
        : { id: 'local', hostType: 'local', name: 'Home' },
  };
  await act(async () => root.render(h(HomesContext.Provider, { value: home as never }, h(OfflineBar))));
  return host.querySelector('[data-slot="offline-bar"]')?.textContent ?? null;
}

describe('the offline bar', () => {
  test('in the Local home of the desktop app it says the work is kept on this computer', async () => {
    expect(await bar('local')).toBe('You are offline. Your work here is saved on this computer.');
  });

  test('in a hosted workspace it says what is being written is kept', async () => {
    expect(await bar('browser')).toBe('You are offline. What you write stays here.');
    // A remote home opened in the desktop window is hosted too: its data is on the server.
    expect(await bar('remote')).toBe('You are offline. What you write stays here.');
  });

  test('shows nothing while online', async () => {
    expect(await bar('local', true)).toBeNull();
  });

  test('never promises a sync for local data', () => {
    expect(offlineLine('local')).not.toMatch(/sync|reconnect/i);
    // Nothing but the words being written waits: every other change needs the network.
    expect(offlineLine('hosted')).not.toMatch(/sync/i);
  });
});
