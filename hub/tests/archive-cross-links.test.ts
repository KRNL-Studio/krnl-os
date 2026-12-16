// @vitest-environment happy-dom
// One story for the archive (F28): Settings, Archive keeps archived projects and workspace channels, and each
// project's settings keep its own pages, boards and channels. Each page says where the other one is, with a link.
import { act, createElement as h, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';

vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(),
  useAction: () => vi.fn(),
  useQuery: (ref: FunctionReference<'query'>, args: unknown) => {
    if (args === 'skip') return undefined;
    const name = getFunctionName(ref);
    if (name === 'docs:list') return { docs: [], canEdit: true };
    if (name === 'boards:archived') return [];
    if (name === 'channels:archived') return [];
    return undefined;
  },
}));

const { SettingsArchive } = await import('../src/pages/SettingsArchive');
const { ProjectArchive } = await import('../src/pages/ProjectArchive');

const FULL = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const project = (id: string, name: string, extra: object = {}) => ({
  project: { _id: id, name, color: '#888888', status: 'active', ...extra },
  perms: FULL,
});

function workspace(projects: ReturnType<typeof project>[], role = 'owner'): WorkspaceData {
  return {
    workspace: { _id: 'w1', name: 'Northwind', color: '#888888' },
    me: { _id: 'm1', role, name: 'Maya Chen' },
    perms: FULL,
    projects,
    channels: [],
    folders: [],
  } as unknown as WorkspaceData;
}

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
});

async function show(w: WorkspaceData, page: ReactElement) {
  await act(() => root.render(h(WorkspaceContext, { value: w }, h(MemoryRouter, null, page))));
  return host.querySelector('[data-slot="archive-elsewhere"]');
}

const links = (el: Element | null) =>
  [...(el?.querySelectorAll('a') ?? [])].map((a) => [a.textContent, a.getAttribute('href')]);

describe('Settings, Archive', () => {
  test("names each project's own archive, even when nothing is archived here", async () => {
    const line = await show(workspace([project('p1', 'Website'), project('p2', 'Mobile')]), h(SettingsArchive));
    expect(host.textContent).toContain('Nothing archived');
    expect(line?.textContent).toBe(
      'Pages, boards and project channels are archived in each project: Website and Mobile.',
    );
    expect(links(line)).toEqual([
      ['Website', '/w/w1/p/p1/settings/archive'],
      ['Mobile', '/w/w1/p/p2/settings/archive'],
    ]);
  });

  test('names the first three live projects and counts the rest, leaving out archived and departing ones', async () => {
    const line = await show(
      workspace([
        project('p1', 'One'),
        project('p2', 'Two'),
        project('px', 'Old', { status: 'archived' }),
        project('pd', 'Going', { deletingAt: 1 }),
        project('p3', 'Three'),
        project('p4', 'Four'),
        project('p5', 'Five'),
      ]),
      h(SettingsArchive),
    );
    expect(line?.textContent).toBe(
      'Pages, boards and project channels are archived in each project: One, Two, Three and 2 more.',
    );
    // The archived project is still listed below, as a row of this archive.
    expect(host.textContent).toContain('Old');
  });

  test('says nothing about projects when there are none to look in', async () => {
    expect(await show(workspace([]), h(SettingsArchive))).toBeNull();
  });
});

describe("a project's Archive", () => {
  test('an owner or admin is sent to Settings, Archive for projects and workspace channels', async () => {
    const line = await show(workspace([project('p1', 'Website')]), h(ProjectArchive, { projectId: 'p1' as never }));
    expect(line?.textContent).toBe('Archived projects and workspace channels are in Settings, Archive.');
    expect(links(line)).toEqual([['Settings, Archive', '/w/w1/settings/archive']]);
    expect(host.textContent).toContain('Nothing archived');
  });

  test('a member, who has no Settings, Archive, is not', async () => {
    expect(
      await show(workspace([project('p1', 'Website')], 'member'), h(ProjectArchive, { projectId: 'p1' as never })),
    ).toBeNull();
    expect(host.textContent).toContain('Nothing archived');
  });
});
