// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { listedProjects, offersAgents, offersKnowledge } from '../src/shell/projectPages';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import type { Perms } from '../src/shell/access';

// The palette's search is a live query; these tests are about what it offers before anyone types.
// The client's own reads (App Pages ask whether the backend has them) never answer either.
vi.mock('../src/backend/react', () => ({
  useQuery: () => undefined,
  useMutation: () => async () => '',
  useConvex: () => ({ subscribe: () => () => {}, current: () => ({ value: undefined, error: null, loaded: false }) }),
  useHomeAnswering: () => ({ answering: true, retry: () => {} }),
}));

const { CommandMenu } = await import('../src/shell/CommandMenu');
const { ThemeProvider } = await import('../src/lib/theme');
await (await import('../src/lib/lazyPages')).Find.warm();
const { PanelBoundary } = await import('../src/shell/PanelBoundary');
const { SidebarProvider } = await import('../src/components/ui/sidebar');

const FULL: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const NONE: Perms = { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' };

function project(id: string, name: string, perms: Perms, status?: 'archived') {
  return { project: { _id: id, name, color: '#888888', status }, perms };
}

function workspace(perms: Perms, projects: ReturnType<typeof project>[], role = 'member') {
  return {
    workspace: { _id: 'w1', name: 'Verify', color: '#888888' },
    me: { role },
    perms,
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
  vi.unstubAllGlobals();
});

/** The rows the palette shows, as "label · context". With `q`, what it shows once that is typed. */
async function paletteFor(w: WorkspaceData, q = '') {
  await act(() =>
    root.render(
      createElement(
        ThemeProvider,
        null,
        createElement(
          MemoryRouter,
          null,
          createElement(
            WorkspaceContext,
            { value: w },
            createElement(
              SidebarProvider,
              null,
              createElement(CommandMenu, {
                open: true,
                onOpenChange: () => {},
                onNewProject: () => {},
                onNewAppPage: () => {},
              }),
            ),
          ),
        ),
      ),
    ),
  );
  if (q) await type(q);
  // To the end of the list, as it is drawn a few rows at a time.
  const list = document.querySelector('.finder ul')!;
  for (let seen = 0; seen !== rows().length; ) {
    seen = rows().length;
    await act(async () => list.dispatchEvent(new Event('scroll')));
  }
  return rows();
}

const rows = () =>
  [...document.querySelectorAll('[data-slot="finder-row"]')].map((item) =>
    ['finder-label', 'finder-note']
      .map((slot) => item.querySelector(`[data-slot="${slot}"]`)?.textContent?.trim())
      .filter(Boolean)
      .join(' · '),
  );

async function type(q: string) {
  const input = document.querySelector<HTMLInputElement>('.finder input')!;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    set.call(input, q);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

test('the sidebar and the palette list the same projects: an archived one is in Settings, Archive', () => {
  const w = workspace(FULL, [project('p1', 'Launch', FULL), project('p2', 'Old site', FULL, 'archived')]);
  expect(listedProjects(w).map((p) => p.project.name)).toEqual(['Launch']);
});

test('Docs is offered to someone who can read docs in the workspace or in one project', () => {
  expect(offersKnowledge(workspace(FULL, []))).toBe(true);
  expect(offersKnowledge(workspace(NONE, []))).toBe(false);
  expect(offersKnowledge(workspace(NONE, [project('p1', 'Launch', { ...NONE, docs: 'view' })]))).toBe(true);
  expect(offersAgents(workspace({ ...FULL, agents: 'none' }, []))).toBe(false);
});

test('the palette leaves out archived projects', async () => {
  const items = await paletteFor(
    workspace(FULL, [project('p1', 'Launch', FULL), project('p2', 'Old site', FULL, 'archived')]),
  );
  expect(items).toContain('Launch · Project');
  expect(items.filter((i) => i?.includes('Old site'))).toEqual([]);
  // Typed, a project offers its own pages too, but never an archived one.
  const typed = await paletteFor(workspace(FULL, [project('p1', 'Launch', FULL), project('p2', 'Old site', FULL, 'archived')]), 'docs');
  expect(typed).toContain('Docs · Launch');
  expect(typed.filter((i) => i?.includes('Old site'))).toEqual([]);
});

test('the palette offers only the pages the sidebar offers this person', async () => {
  const guest: Perms = { ...NONE, chat: 'edit', issues: 'view' };
  const w = workspace({ ...NONE, chat: 'edit' }, [project('p1', 'Launch', guest)]);
  const items = await paletteFor(w);
  // Before anyone types, a project is listed once; typed, so are the pages this person may open: the Now page, the tabs and the
  // tools they can see, and never docs, boards or releases they cannot.
  expect(items.filter((i) => i?.includes('Launch'))).toEqual(['Launch · Project']);
  expect((await paletteFor(w, 'launch')).filter((i) => i?.endsWith('· Launch'))).toEqual([
    'Now · Launch',
    'Issues · Launch',
    'Chat · Launch',
    'Dev mode · Launch',
    'Changelog · Launch',
  ]);
  expect(items).not.toContain('Docs · Go');
  expect(items).not.toContain('Your AIs · Go');
  expect(items).toContain('History · Go');
});

test('Your AIs is offered to a guest who can see agents in one project only, as the page lists its runs', async () => {
  const guest = workspace(NONE, [project('p1', 'Launch', { ...NONE, chat: 'edit', agents: 'view' })], 'guest');
  expect(offersAgents(guest)).toBe(true);
  expect(await paletteFor(guest)).toContain('Your AIs · Go');
  expect(offersAgents(workspace(NONE, [project('p1', 'Launch', { ...NONE, chat: 'edit' })], 'guest'))).toBe(false);
});

test('a page that cannot load offers the way back to a workspace, as a link', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 204 })));
  const Broken = () => {
    throw new Error('Validator error at .workspaceId');
  };
  const at = async (path: string) => {
    await act(() =>
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: [path], key: path },
          createElement(PanelBoundary, { label: 'page', home: true }, createElement(Broken)),
        ),
      ),
    );
    return host.querySelector<HTMLAnchorElement>('a');
  };
  const link = await at('/w/doesnotexist/inbox');
  expect(host.textContent).toContain('This page could not load');
  expect(host.textContent).not.toContain('Validator error');
  expect(link?.textContent).toBe('Go to your workspace');
  expect(link?.getAttribute('href')).toBe('/');
  // At the start already, the link would lead back to the same failure.
  expect(await at('/')).toBeNull();
  vi.restoreAllMocks();
});
