// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName } from 'convex/server';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

// A phone, one agent, and one question it put to the viewer in the Launch project.
const answers: Record<string, unknown> = {
  'members:list': [
    { member: { _id: 'me', name: 'Verify Owner', kind: 'human' } },
    { member: { _id: 'a1', name: 'Scout', kind: 'agent', agent: {} } },
  ],
  'runs:list': [],
  'runLimits:releaseHolds': { runs: [], cursor: null },
  'inbox:list': [
    {
      n: { _id: 'n1', _creationTime: Date.now(), kind: 'question', title: 'Scout mentioned you in Launch', preview: '@Verify Owner Which venue do you want for the launch party?' },
      actor: { name: 'Scout', kind: 'agent' },
      projectId: 'p1',
      source: { key: 'agent:a1:question', kind: 'agent', name: 'Scout' },
      older: false,
    },
  ],
};
vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(),
  useQuery: (ref: unknown, args: unknown) => (args === 'skip' ? undefined : (answers[getFunctionName(ref as never)] ?? [])),
  usePaginatedQuery: () => ({ results: [], status: 'Exhausted', loadMore: vi.fn() }),
  useConvex: () => ({ refresh: vi.fn() }),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => true }));
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({
    workspace: { _id: 'w' },
    projects: [{ project: { _id: 'p1', name: 'Launch' } }],
    me: { _id: 'me', role: 'owner' },
    perms: { agents: 'edit' },
  }),
}));

const { AgentsPage } = await import('../src/agents/AgentsPage');
const { McpConnectionsPage } = await import('../src/agents/ConnectMcp');

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

function page() {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(createElement(MemoryRouter, null, createElement(AgentsPage))));
  return host;
}

test('on a phone the header is one named icon and a "⋯", not four bare icons', () => {
  // A phone shows no Hints, so History, Connect a device, New agent and Start a run were four icons to guess at.
  const host = page();
  const header = host.querySelector('[data-header-actions]')!;
  const controls = [...header.querySelectorAll('button, a')];
  expect(controls.map((c) => c.getAttribute('aria-label'))).toEqual(['New agent', 'More actions']);
  for (const c of controls) expect(c.getAttribute('aria-label')).toBeTruthy();
});

test('a waiting question leads with what was asked, with who asked and where on the second line', () => {
  const host = page();
  const list = host.querySelector('[aria-label="Waiting on you"]')!;
  const row = list.querySelector('[data-slot="list-row"]')!;
  expect(row.querySelector('[data-slot="row-title"]')?.textContent).toBe('Which venue do you want for the launch party?Scout · Launch');
  expect(row.textContent).not.toContain('mentioned you');
  expect(row.textContent).not.toContain('@Verify Owner');
  expect(row.hasAttribute('data-waiting')).toBe(true);
});

test('on a phone Connections names its controls: Connect a client, and Copy server URL in the "⋯"', () => {
  // The copy button and the plug were two bare icons beside the title.
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() =>
    root!.render(
      createElement(
        MemoryRouter,
        { initialEntries: ['/w/w/connections'] },
        createElement(Routes, null, createElement(Route, { path: '/w/:workspaceId/connections', element: createElement(McpConnectionsPage) })),
      ),
    ),
  );
  const header = host.querySelector('[data-header-actions]')!;
  expect([...header.querySelectorAll('button, a')].map((c) => c.getAttribute('aria-label'))).toEqual(['Connect a client', 'More actions']);
});
