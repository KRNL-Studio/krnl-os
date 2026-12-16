// @vitest-environment happy-dom
// Project settings > Archive waits for every list it asks for. For an owner or admin that includes archived
// channels; it used to say "Nothing archived" while they were still on their way, then show them.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const answers = vi.hoisted(() => ({ channels: undefined as unknown, core: false }));
vi.mock('../src/appPages/useOptionalQuery', () => ({
  useOptionalQuery: (ref: FunctionReference<'query'>, args: { projectId: string }) => {
    if (!answers.core) return { status: 'missing' };
    expect(getFunctionName(ref)).toBe('archive:projectItems');
    expect(args).toEqual({ workspaceId: 'w1', projectId: 'p1' });
    return { status: 'ok', value: { hasBoards: true, canEdit: true, docs: [], channels: answers.channels } };
  },
}));
vi.mock('../src/backend/react', () => ({
  useConvex: () => ({}),
  useMutation: () => vi.fn(),
  useQuery: (ref: FunctionReference<'query'>, args: unknown) => {
    if (args === 'skip') return undefined;
    const name = getFunctionName(ref);
    if (answers.core && name === 'channels:archived') throw new Error('The workspace limit would hide this channel');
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
  answers.core = false;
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

test('the core asks for channels in this project before applying the limit', async () => {
  answers.core = true;
  answers.channels = [{ _id: 'c1', name: 'finance', projectId: 'p1', archivedAt: 1 }];
  await show();
  expect(host.textContent).toContain('#finance');
});
