// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { listedProjects, offersAgents, offersKnowledge } from '../src/shell/projectPages';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import type { Perms } from '../src/shell/access';

// The palette's search is a live query; these tests are about what it offers before anyone types.
vi.mock('../src/backend/react', () => ({ useQuery: () => undefined, useConvex: () => ({}) }));

const { CommandMenu } = await import('../src/shell/CommandMenu');
const { ThemeProvider } = await import('../src/lib/theme');
const { PanelBoundary } = await import('../src/shell/PanelBoundary');

const FULL: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const NONE: Perms = { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' };

function project(id: string, name: string, perms: Perms, status?: 'archived') {
  return { project: { _id: id, name, color: '#888888', status }, perms };
}

function workspace(perms: Perms, projects: ReturnType<typeof project>[]) {
  return {
    workspace: { _id: 'w1', name: 'Verify', color: '#888888' },
    me: { role: 'member' },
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

async function paletteFor(w: WorkspaceData) {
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
            createElement(CommandMenu, {
              open: true,
              onOpenChange: () => {},
              onNewProject: () => {},
              onInvite: () => {},
            }),
          ),
        ),
      ),
    ),
  );
  return [...document.querySelectorAll('[cmdk-item]')].map((item) => item.textContent?.trim());
}

test('the sidebar and the palette list the same projects: an archived one is in Settings, Archive', () => {
  const w = workspace(FULL, [project('p1', 'Launch', FULL), project('p2', 'Old site', FULL, 'archived')]);
  expect(listedProjects(w).map((p) => p.project.name)).toEqual(['Launch']);
});

test('Knowledge is offered to someone who can read docs in the workspace or in one project', () => {
  expect(offersKnowledge(workspace(FULL, []))).toBe(true);
  expect(offersKnowledge(workspace(NONE, []))).toBe(false);
  expect(offersKnowledge(workspace(NONE, [project('p1', 'Launch', { ...NONE, docs: 'view' })]))).toBe(true);
  expect(offersAgents(workspace({ ...FULL, agents: 'none' }, []))).toBe(false);
});

test('the palette leaves out archived projects', async () => {
  const items = await paletteFor(
    workspace(FULL, [project('p1', 'Launch', FULL), project('p2', 'Old site', FULL, 'archived')]),
  );
  expect(items).toContain('Launch · Overview');
  expect(items).toContain('Launch · Boards');
  expect(items.filter((i) => i?.includes('Old site'))).toEqual([]);
});

test('the palette offers only the pages the sidebar offers this person', async () => {
  const guest: Perms = { ...NONE, chat: 'edit', issues: 'view' };
  const items = await paletteFor(workspace({ ...NONE, chat: 'edit' }, [project('p1', 'Launch', guest)]));
  expect(items.filter((i) => i?.startsWith('Launch'))).toEqual([
    'Launch · Overview',
    'Launch · Chat',
    'Launch · Issues',
  ]);
  expect(items).not.toContain('Knowledge');
  expect(items).not.toContain('Agents');
  expect(items).toContain('History');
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
  expect(host.textContent).toContain('This page could not load.');
  expect(link?.textContent).toBe('Go to your workspace');
  expect(link?.getAttribute('href')).toBe('/');
  // At the start already, the link would lead back to the same failure.
  expect(await at('/')).toBeNull();
  vi.restoreAllMocks();
});
