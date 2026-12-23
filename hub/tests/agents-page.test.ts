// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { asDesktopWindow } from '../src/homes/__tests__/fakes';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

// Every query answers with nothing: a workspace with no device, no agent, no run and no question.
vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(),
  useQuery: () => [],
  useConvex: () => ({ refresh: vi.fn() }),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
const viewer = { role: 'owner', cloudPlan: '' };
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({
    workspace: { _id: 'w' },
    projects: [],
    me: { role: viewer.role },
    cloudPlan: viewer.cloudPlan,
    perms: { agents: 'edit' },
  }),
}));

const { Runs: AgentsPage } = await import('../src/agents/Runs');

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  viewer.role = 'owner';
  viewer.cloudPlan = '';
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

test('the empty desktop page offers the bundled runner first and one secondary connection action', async () => {
  const undo = asDesktopWindow({ invoke: async <T>() => ({ state: 'not_installed', keepRunning: false }) as T });
  try {
    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => root!.render(createElement(MemoryRouter, null, createElement(AgentsPage))));
    const buttons = [...host.querySelectorAll('button')]
      .map((b) => b.textContent)
      .filter((t) => /Run agents|Connect a device/.test(t ?? ''));
    expect(buttons).toEqual([expect.stringMatching(/^Run agents on this /), 'Connect a device']);
    expect(host.querySelector('[data-testid=local-runner-state]')?.textContent).toBe('Off');
    expect(host.textContent).not.toContain('No devices connected');
  } finally {
    undo();
  }
});

test('Runs has no private History or agent creation for a Cloud guest', () => {
  viewer.role = 'guest';
  viewer.cloudPlan = 'team';
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(createElement(MemoryRouter, null, createElement(AgentsPage))));
  expect(host.querySelector('a[href$="/history"]')).toBeNull();
  expect(host.querySelector('[aria-label="New agent"]')).toBeNull();
});
