// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

// Every query answers with nothing: a workspace with no device, no agent, no run and no question.
vi.mock('../src/backend/react', () => ({ useMutation: () => vi.fn(), useQuery: () => [], useConvex: () => ({ refresh: vi.fn() }) }));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({
    workspace: { _id: 'w' },
    projects: [],
    me: { role: 'owner' },
    perms: { agents: 'edit' },
  }),
}));

const { AgentsPage } = await import('../src/agents/AgentsPage');

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

test('with nothing connected the page is one line and one Connect a device, and the header repeats none of it', () => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(createElement(MemoryRouter, null, createElement(AgentsPage))));
  expect(host.textContent).toContain('No devices connected');
  const connect = [...host.querySelectorAll('button')].filter((b) => /Connect a device/.test(b.textContent ?? ''));
  expect(connect).toHaveLength(1);
  // No duplicate Connect icon, no New agent and no disabled Start a run above an empty page.
  expect(host.querySelector('button[aria-label="Connect a device"]')).toBeNull();
  expect(host.querySelector('button[aria-label="New agent"]')).toBeNull();
  expect(host.querySelector('button[aria-label="Start a run"]')).toBeNull();
  // Nothing waits on the viewer, so nothing is orange.
  expect(host.querySelector('[data-slot=waiting-dot]')).toBeNull();
});
