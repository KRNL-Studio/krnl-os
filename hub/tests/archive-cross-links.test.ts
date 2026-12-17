// @vitest-environment happy-dom
// One story for the archive (F28, F36): Settings, Archive keeps archived projects and workspace channels, and each
// project's settings keep its own pages, boards and channels. The workspace's page lists each project that holds
// archived things, with what it holds, so it never points at an empty archive; a project's page links back.
import { act, createElement as h, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';

/** What each project holds archived: pages (one with a child archived with it), boards and channels. */
const held = vi.hoisted(() => ({
  docs: {} as Record<string, { _id: string; parentId?: string }[]>,
  boards: {} as Record<string, { _id: string }[]>,
  channels: [] as { _id: string; name: string; projectId?: string }[],
}));
/** Pages are asked once through the client, as the page does; boards and channels are watched. `counts` is the
 *  core's answer to archive:projectCounts; without it the backend is the legacy one, which has no such function. */
const client = vi.hoisted(() => ({
  asked: [] as string[],
  counted: 0,
  failed: false,
  failedPage: false,
  counts: null as null | { projectId: string; name?: string; cap?: number; pages: number; boards: number; channels: number }[],
  query: async (ref: unknown, args: { projectId: string }) => {
    if (typeof ref === 'object' && ref && getFunctionName(ref as never) === 'archive:projectCounts') {
      client.counted += 1;
      if (client.failed) throw new Error('Timed out');
      if (!client.counts) throw new Error("Could not find public function for 'archive:projectCounts'");
      return client.counts;
    }
    client.asked.push(args.projectId);
    if (client.failedPage) throw new Error('Read failed');
    return { docs: held.docs[args.projectId] ?? [], canEdit: true };
  },
}));
vi.mock('../src/appPages/useOptionalQuery', () => ({ useOptionalQuery: () => ({ status: 'missing' }) }));
vi.mock('../src/backend/react', () => ({
  useConvex: () => client,
  useMutation: () => vi.fn(),
  useAction: () => vi.fn(),
  useQuery: (ref: FunctionReference<'query'>, args: { projectId?: string } | 'skip') => {
    if (args === 'skip') return undefined;
    const name = getFunctionName(ref);
    if (name === 'docs:list') return { docs: held.docs[args.projectId ?? ''] ?? [], canEdit: true };
    if (name === 'boards:archived') return held.boards[args.projectId ?? ''] ?? [];
    if (name === 'channels:archived') return held.channels;
    return undefined;
  },
}));

const { SettingsArchive } = await import('../src/pages/SettingsArchive');
const { forgetMissing } = await import('../src/appPages/missing');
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
  held.docs = {};
  held.boards = {};
  held.channels = [];
  client.asked = [];
  client.counted = 0;
  client.failed = false;
  client.failedPage = false;
  client.counts = null;
  forgetMissing();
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
  // The one call's answer (or its "not here"), then what the page asks after it.
  await act(async () => {});
  await act(async () => {});
  return host.querySelector('[data-slot="archive-elsewhere"]');
}

const links = (el: Element | null) =>
  [...(el?.querySelectorAll('a') ?? [])].map((a) => [a.textContent, a.getAttribute('href')]);

describe('Settings, Archive', () => {
  test('with nothing archived anywhere it says so once, and points at no project', async () => {
    const section = await show(workspace([project('p1', 'Website'), project('p2', 'Mobile')]), h(SettingsArchive));
    expect(host.textContent).toContain('No archived projects or workspace channels');
    // The section is there to fill, but has no row, so it does not show (its own CSS hides it).
    expect(section?.querySelectorAll('[data-slot="list-row"]')).toHaveLength(0);
    expect(section?.className).toContain('[&:not(:has([data-slot=list-row]))]:hidden');
  });

  test('lists each project that holds archived things, with what it holds, and links its Archive', async () => {
    held.docs.p2 = [{ _id: 'd1' }, { _id: 'd2', parentId: 'd1' }, { _id: 'd3' }];
    held.boards.p2 = [{ _id: 'b1' }];
    held.channels = [
      { _id: 'c1', name: 'launch', projectId: 'p3' },
      { _id: 'c2', name: 'old' },
    ];
    const section = await show(
      workspace([
        project('p1', 'Website'),
        project('p2', 'Mobile'),
        project('p3', 'Launch'),
        project('px', 'Old', { status: 'archived' }),
        project('pd', 'Going', { deletingAt: 1 }),
      ]),
      h(SettingsArchive),
    );
    const rows = [...(section?.querySelectorAll('[data-slot="list-row"]') ?? [])].map((r) => r.textContent);
    expect(rows).toEqual([expect.stringContaining('Mobile'), expect.stringContaining('Launch')]);
    // A page archived with its parent comes back with it, so it is not counted twice.
    expect(rows[0]).toContain('2 pages · 1 board');
    expect(rows[1]).toContain('1 channel');
    expect(links(section)).toEqual([
      ['Mobile', '/w/w1/p/p2/settings/archive'],
      ['Launch', '/w/w1/p/p3/settings/archive'],
    ]);
    // The archived project and the workspace channel are rows of this archive.
    expect(host.textContent).toContain('Old');
    expect(host.textContent).toContain('old');
  });

  test('past 20 projects it asks the first 20 once each, and says the rest were not checked', async () => {
    const many = Array.from({ length: 23 }, (_, i) => project(`p${i}`, `Project ${i}`));
    const w = workspace(many);
    const section = await show(w, h(SettingsArchive));
    expect(client.asked).toHaveLength(20);
    // Asked, not watched: drawing the page again asks nothing more.
    await show(w, h(SettingsArchive));
    expect(client.asked).toHaveLength(20);
    expect(section?.textContent).toContain(
      '20 of 23 projects checked. Each project has its own Archive in its settings.',
    );
    expect(section?.className).not.toContain(':hidden');
  });

  test('a timeout offers retry without starting legacy reads, including projects beyond the sidebar', async () => {
    client.failed = true;
    await show(workspace([project('p1', 'Launch')]), h(SettingsArchive));
    expect(host.textContent).toContain('The request timed out.');
    expect(client.asked).toEqual([]);
    client.failed = false;
    client.counts = [{ projectId: 'p501', name: 'Finance', pages: 200, boards: 1, channels: 0, cap: 200 }];
    await act(async () => host.querySelector<HTMLButtonElement>('[role=alert] button')!.click());
    expect(client.counted).toBe(2);
    expect(host.textContent).toContain('200+ pages · 1 board');
    expect(links(host)).toContainEqual(['Finance', '/w/w1/settings/archive?project=p501']);
  });

  test('a failed legacy read is never called an empty archive', async () => {
    client.failedPage = true;
    const section = await show(workspace([project('p1', 'Launch')]), h(SettingsArchive));
    expect(section?.textContent).toContain('Could not read the archive for Launch');
    client.failedPage = false;
    held.docs.p1 = [{ _id: 'doc' }];
    await act(async () => host.querySelector<HTMLButtonElement>('[role=alert] button')!.click());
    expect(section?.textContent).toContain('1 page');
  });

  test('a core counts every project in one call, past 20 too, and names only those that hold something', async () => {
    const many = Array.from({ length: 23 }, (_, i) => project(`p${i}`, `Project ${i}`));
    client.counts = [
      { projectId: 'p22', pages: 2, boards: 1, channels: 0 },
      { projectId: 'p3', pages: 0, boards: 0, channels: 1 },
      // A project this person's sidebar does not list (archived itself, say) is not shown.
      { projectId: 'px', pages: 1, boards: 0, channels: 0 },
    ];
    const section = await show(workspace(many), h(SettingsArchive));
    expect(client.counted).toBe(1);
    // Nothing asked project by project, and no line about projects left unchecked.
    expect(client.asked).toEqual([]);
    expect(section?.textContent).not.toContain('projects checked');
    // In the sidebar's order.
    expect(links(section)).toEqual([
      ['Project 3', '/w/w1/p/p3/settings/archive'],
      ['Project 22', '/w/w1/p/p22/settings/archive'],
    ]);
    const rows = [...(section?.querySelectorAll('[data-slot="list-row"]') ?? [])].map((r) => r.textContent);
    expect(rows[0]).toContain('1 channel');
    expect(rows[1]).toContain('2 pages · 1 board');
  });

  test('a backend without the one call is asked it once, then per project as before', async () => {
    held.docs.p1 = [{ _id: 'd1' }];
    const w = workspace([project('p1', 'Website')]);
    await show(w, h(SettingsArchive));
    expect(client.counted).toBe(1);
    expect(client.asked).toEqual(['p1']);
    await act(() => root.render(h('div')));
    await show(w, h(SettingsArchive));
    // Its "not here" is remembered: the next visit goes straight to the per-project way.
    expect(client.counted).toBe(1);
    expect(links(host.querySelector('[data-slot="archive-elsewhere"]'))).toEqual([
      ['Website', '/w/w1/p/p1/settings/archive'],
    ]);
  });

  test('says nothing about projects when there are none to look in', async () => {
    expect(await show(workspace([]), h(SettingsArchive))).toBeNull();
  });
});

describe("a project's Archive", () => {
  test('an owner or admin is sent to Settings, Archive for projects and workspace channels', async () => {
    const line = await show(workspace([project('p1', 'Website')]), h(ProjectArchive, { projectId: 'p1' as never }));
    expect(line?.textContent).toBe("Archived projects and workspace channels are in the workspace's Archive settings.");
    expect(links(line)).toEqual([['Archive settings', '/w/w1/settings/archive']]);
    expect(host.textContent).toContain('Nothing archived');
  });

  test('a member, who has no Settings, Archive, is not', async () => {
    expect(
      await show(workspace([project('p1', 'Website')], 'member'), h(ProjectArchive, { projectId: 'p1' as never })),
    ).toBeNull();
    expect(host.textContent).toContain('Nothing archived');
  });
});
