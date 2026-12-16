// @vitest-environment happy-dom
// F21: a Settings address for a tab this workspace lacks says so (spec 3.18), rather than showing General as if it
// were the page asked for. A tab whose answer is still on its way (Connectors) waits instead of saying no.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';

// A core: it answers attachments:limits, so the Export tab offers the import. Nothing else ever answers.
const client = vi.hoisted(() => ({
  query: (name: string) =>
    name === 'attachments:limits' ? Promise.resolve({ maxBytes: 1, filesAtOnce: 1 }) : new Promise(() => {}),
  subscribe: () => () => {},
  current: () => ({ value: undefined, error: null, loaded: false }),
}));
const answers = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock('../src/backend/react', () => ({
  useQuery: (ref: FunctionReference<'query'>, args: unknown) =>
    args === 'skip' ? undefined : answers[getFunctionName(ref)],
  useMutation: () => vi.fn(async () => null),
  useAction: () => vi.fn(async () => null),
  useConvex: () => client,
}));
vi.mock('../src/auth', () => ({ useAuth: () => ({ signOut: vi.fn(), user: null }) }));
const connectors = vi.hoisted(() => ({
  state: { token: 't', status: undefined as unknown, setStatus: () => {}, refresh: async () => {}, failed: false },
}));
vi.mock('../src/connectors/useConnectorsStatus', () => ({ useConnectorsStatus: () => connectors.state }));

const { HomesContext } = await import('../src/homes/context');
const { Settings } = await import('../src/pages/Settings');
const { ProjectSettings } = await import('../src/pages/ProjectSettings');

const FULL = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const workspace = (role: string) =>
  ({
    workspace: { _id: 'w1', name: 'Northwind', color: '#888888' },
    me: { _id: 'm1', role, name: 'Maya Chen', kind: 'human' },
    perms: FULL,
    projects: [{ project: { _id: 'p1', name: 'Website', key: 'WEB', color: '#888888' }, perms: FULL }],
    channels: [{ _id: 'c1', name: 'general' }],
    folders: [],
  }) as unknown as WorkspaceData;

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  for (const k of Object.keys(answers)) delete answers[k];
});

async function open(path: string, where: 'local' | 'hosted', role = 'owner') {
  if (where === 'local') vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'linux' });
  const home = {
    home: { id: where === 'local' ? 'local' : 'vps-1', hostType: where === 'local' ? 'local' : 'vps', name: 'Home' },
  };
  const page = h(
    Routes,
    null,
    h(Route, { path: '/w/:workspaceId/settings/:tab?', element: h(Settings) }),
    h(Route, { path: '/w/:workspaceId/p/:projectId/settings/:tab?', element: h(ProjectSettings) }),
  );
  await act(() =>
    root.render(
      h(
        HomesContext.Provider,
        { value: home as never },
        h(WorkspaceContext, { value: workspace(role) }, h(MemoryRouter, { initialEntries: [path] }, page)),
      ),
    ),
  );
  return host.textContent ?? '';
}

const back = () => [...host.querySelectorAll('a')].find((a) => a.textContent === 'Go to Settings');

test("a local workspace's Members address says Not found and why, with the way back", async () => {
  const text = await open('/w/w1/settings/members', 'local');
  expect(text).toContain('Not found');
  expect(text).toContain('This workspace is just you, so it has no such page');
  expect(back()?.getAttribute('href')).toBe('/w/w1/settings');
  // Not General dressed as Members.
  expect(host.querySelector('[aria-label="Settings sections"]')).toBeNull();
});

test('a made-up tab says the page does not exist', async () => {
  const text = await open('/w/w1/settings/nope', 'hosted');
  expect(text).toContain('This page does not exist');
  expect(back()).toBeTruthy();
});

test('an admin tab opened by a member says only an admin can open it', async () => {
  expect(await open('/w/w1/settings/archive', 'hosted', 'member')).toContain(
    'Only an admin of this workspace can open these settings',
  );
});

test("a member on a server opening Connectors is told where connectors run, not to ask an admin", async () => {
  connectors.state.status = null;
  const text = await open('/w/w1/settings/connectors', 'hosted', 'member');
  expect(text).toContain("Connectors run only in the desktop app's Local home");
  expect(text).not.toContain('Only an admin');
});

test('Connectors waits for its answer rather than saying no', async () => {
  connectors.state.status = undefined;
  const text = await open('/w/w1/settings/connectors', 'local');
  expect(text).not.toContain('Not found');
  expect(host.querySelector('[aria-label="Settings sections"]')).not.toBeNull();
});

test('Devices offers Connect a device once, and names keys for what they are (F30)', async () => {
  answers['keys:list'] = [];
  answers['members:list'] = [];
  answers['keys:workspaceKeys'] = [];
  const text = await open('/w/w1/settings/agents', 'hosted');
  const connects = [...host.querySelectorAll('button')].filter((b) => b.textContent?.includes('Connect a device'));
  expect(connects).toHaveLength(1);
  expect(text).toContain('No devices connected');
  expect(text).not.toContain('Workspace API keys');
  expect(text).toContain('Keys for bots and scripts');
});

const projectCases: [string, 'local' | 'hosted', string, string][] = [
  ['/w/w1/p/p1/settings/members', 'local', 'owner', 'This workspace is just you, so it has no such page'],
  ['/w/w1/p/p1/settings/danger', 'hosted', 'member', 'Only an admin of this workspace can open these settings'],
  ['/w/w1/p/p1/settings/nope', 'hosted', 'owner', 'This page does not exist'],
];
for (const [path, where, role, line] of projectCases) {
  test(`project settings ${path} (${where}, ${role}) says Not found and why, not General in its place`, async () => {
    const text = await open(path, where, role);
    expect(text).toContain('Not found');
    expect(text).toContain(line);
    expect(back()?.getAttribute('href')).toBe('/w/w1/p/p1/settings');
    expect(host.querySelector('[aria-label="Project settings sections"]')).toBeNull();
  });
}

test('the import under Export says what it does, with a verb, in both shapes', async () => {
  for (const where of ['local', 'hosted'] as const) {
    await open('/w/w1/settings/export', where);
    await act(async () => {});
    const line = [...host.querySelectorAll('p')].find((p) => p.textContent?.includes('from a ZIP') || p.textContent?.includes('export ZIP'));
    expect(line?.textContent).toMatch(/^Makes a new workspace /);
    await act(() => root.unmount());
    root = createRoot(host);
    vi.unstubAllGlobals();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  }
});
