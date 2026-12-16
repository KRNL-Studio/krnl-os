// @vitest-environment happy-dom
// Project settings > Archive waits for every list it asks for. For an owner or admin that includes archived
// channels; it used to say "Nothing archived" while they were still on their way, then show them.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const answers = vi.hoisted(() => ({ channels: undefined as unknown }));
vi.mock('../src/appPages/useOptionalQuery', () => ({ useOptionalQuery: () => ({ status: 'missing' }) }));
vi.mock('../src/backend/react', () => ({
  useConvex: () => ({}),
  useMutation: () => vi.fn(),
  useQuery: (ref: FunctionReference<'query'>, args: unknown) => {
    if (args === 'skip') return undefined;
    const name = getFunctionName(ref);
    if (name === 'docs:list') return { docs: [], canEdit: true };
    if (name === 'boards:archived') return [];
    if (name === 'channels:archived') return answers.channels;
    return undefined;
  },
}));
vi.mock('../src/shell/workspace', () => ({
  useWorkspace: () => ({ workspace: { _id: 'w1' }, me: { _id: 'me', role: 'owner' }, perms: {} }),
  useProject: () => ({ project: { _id: 'p1' }, perms: { docs: 'edit', boards: 'edit' } }),
  isAdmin: () => true,
}));

const { ProjectArchive } = await import('../src/pages/ProjectArchive');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  answers.channels = undefined;
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const show = () =>
  act(() =>
    root.render(createElement(MemoryRouter, null, createElement(ProjectArchive, { projectId: 'p1' as never }))),
  );

test('an admin sees no "Nothing archived" until the archived channels have come', async () => {
  await show();
  expect(host.textContent).not.toContain('Nothing archived');

  answers.channels = [{ _id: 'c1', name: 'launch', projectId: 'p1', archivedAt: Date.now() - 60_000 }];
  await show();
  expect(host.textContent).toContain('#launch');
});
