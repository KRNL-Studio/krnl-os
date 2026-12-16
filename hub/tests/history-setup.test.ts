// @vitest-environment happy-dom
// History > Import > Claude Code (M13): the watcher is part of the device kit, so an admin is sent to Connect a device
// first, and anyone else is told why they cannot set it up, with no command that could not work.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

const me = vi.hoisted(() => ({ role: 'owner' }));
vi.mock('../src/backend/react', () => ({ useQuery: () => null }));
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({ workspace: { _id: 'w' }, projects: [], me: { _id: 'me', role: me.role }, perms: {} }),
}));

const { ClaudeCodeSetup } = await import('../src/history/HistorySetup');

let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLElement;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});
function show(role: string) {
  me.role = role;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(createElement(MemoryRouter, null, createElement(ClaudeCodeSetup))));
}

test('an admin is sent to Connect a device for the kit, then given the watcher command', () => {
  show('owner');
  expect(host.querySelector('a')?.getAttribute('href')).toBe('/w/w/settings/agents');
  expect(host.textContent).toContain('choose the device kit command there, not krnld');
  expect(host.querySelector('pre[aria-label="command that turns the history watcher on"]')?.textContent).toBe(
    'sh ~/.atlas/install.sh history',
  );
});

test('a member, who cannot connect a computer, gets the reason and no command', () => {
  show('member');
  expect(host.querySelector('a')).toBeNull();
  expect(host.textContent).toContain('Only an owner or admin can connect a computer here');
  expect(host.querySelector('pre')).toBeNull();
});
