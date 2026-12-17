// @vitest-environment happy-dom
import { act, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { getFunctionName } from 'convex/server';
import { ConvexError } from 'convex/values';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { forgetMissing } from '../missing';
import { ShellActions, WorkspaceContext, type WorkspaceData } from '@/shell/workspace';
import type { Perms } from '@/shell/access';

/* The backend as route.test.tsx stands it in; every question nobody answered is a function it lacks. */
type Answer = { value?: unknown; error?: Error };
const answers = new Map<string, Answer>();
const mutations = new Map<string, ReturnType<typeof vi.fn>>();
const keyOf = (name: string, args: unknown) => `${name}|${JSON.stringify(args)}`;
const answer = (name: string, args: unknown, a: Answer) => answers.set(keyOf(name, args), a);
const client = {
  subscribe: () => () => {},
  current: (name: string, args: unknown) => {
    const key = keyOf(name, args);
    if (!answers.has(key)) answers.set(key, { error: new Error(`Could not find public function for '${name}'`) });
    const got = answers.get(key)!;
    return { value: got.value, error: got.error ?? null, loaded: true };
  },
};
vi.mock('convex/react', () => ({
  useConvex: () => client,
  useQuery: (ref: unknown, args: unknown) =>
    args === 'skip' ? undefined : answers.get(keyOf(getFunctionName(ref as never), args))?.value,
  useMutation: (ref: unknown) => {
    const name = getFunctionName(ref as never);
    if (!mutations.has(name))
      mutations.set(
        name,
        vi.fn(async () => ({})),
      );
    return mutations.get(name);
  },
}));

const { CommandMenu } = await import('@/shell/CommandMenu');
const { ThemeProvider } = await import('@/lib/theme');
const { NewAppPageDialog } = await import('../NewAppPageDialog');
const { appPagePlaces } = await import('../places');
const { searchHref } = await import('@/shell/searchHref');
const { AppPagesAvailableProvider } = await import('../available');
const { SidebarProvider } = await import('@/components/ui/sidebar');
const { AppPagesPage } = await import('../AppPagesPage');

const WS = 'w1';
const EDIT: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const VIEW: Perms = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' };
function workspace(perms: Perms, projectPerms: Perms = perms) {
  return {
    workspace: { _id: WS, name: 'Home', color: '#888888' },
    me: { role: 'member' },
    perms,
    projects: [{ project: { _id: 'project1', name: 'Website', color: '#888888' }, perms: projectPerms }],
    channels: [],
    folders: [],
  } as unknown as WorkspaceData;
}
const burn = {
  template: 'burn-tracker@v2',
  key: 'burn-tracker',
  version: 2,
  name: 'Burn tracker',
  description: 'Monthly spend against a cap.',
  databases: 3,
  widgets: 1,
  pages: 1,
};

let root: Root;
let host: HTMLDivElement;
let at = '';
function Where() {
  const { pathname } = useLocation();
  useEffect(() => {
    at = pathname;
  }, [pathname]);
  return null;
}
beforeEach(() => {
  // Each test is a backend of its own: what an earlier one lacked says nothing here.
  forgetMissing();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  answers.clear();
  mutations.clear();
  at = '';
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function render(w: WorkspaceData, children: ReactNode, path = '/w/w1/p/project1/docs') {
  await act(async () =>
    root.render(
      <ThemeProvider>
        <MemoryRouter initialEntries={[path]}>
          <WorkspaceContext value={w}>
            <Routes>
              <Route path="*" element={<Where />} />
            </Routes>
            <SidebarProvider>
              <AppPagesAvailableProvider workspaceId={WS}>{children}</AppPagesAvailableProvider>
            </SidebarProvider>
          </WorkspaceContext>
        </MemoryRouter>
      </ThemeProvider>,
    ),
  );
}
const items = () => [...document.querySelectorAll('[cmdk-item]')].map((i) => i.textContent?.trim());
const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label,
  );

describe('making an App Page from the UI', () => {
  test('is offered only where docs can be edited', () => {
    expect(appPagePlaces(workspace(VIEW)).map((p) => p.label)).toEqual([]);
    expect(appPagePlaces(workspace(EDIT)).map((p) => p.label)).toEqual(['All knowledge', 'Website']);
    expect(appPagePlaces(workspace(VIEW, EDIT)).map((p) => p.label)).toEqual(['Website']);
  });

  test('the palette offers New app page to an editor on a backend with App Pages, and to no one else', async () => {
    const menu = (
      <CommandMenu open onOpenChange={() => {}} onNewProject={() => {}} onInvite={() => {}} onNewAppPage={() => {}} />
    );
    await render(workspace(EDIT), menu);
    expect(items()).not.toContain('New app page');

    // Another backend, one with App Pages: what the first lacked is forgotten when the backend may have changed.
    forgetMissing();
    answer('templates:list', { workspaceId: WS }, { value: [burn] });
    await render(workspace(EDIT), menu);
    expect(items()).toContain('New app page');

    await render(workspace(VIEW), menu);
    expect(items()).not.toContain('New app page');
  });

  test('the Apps tab offers New app page in its project to whoever may edit its docs', async () => {
    const newAppPage = vi.fn();
    const actions = { openPalette() {}, newProject() {}, invite() {}, openShortcuts() {}, newAppPage };
    const tab = (
      <ShellActions value={actions}>
        <Routes>
          <Route path="/w/:workspaceId/p/:projectId/apps" element={<AppPagesPage />} />
        </Routes>
      </ShellActions>
    );
    answer('uiPages:list', { workspaceId: WS, projectId: 'project1' }, { value: [] });
    await render(workspace(VIEW), tab, '/w/w1/p/project1/apps');
    expect(document.body.textContent).toContain('No app pages yet');
    expect(button('New app page')).toBeUndefined();

    await render(workspace(VIEW, EDIT), tab, '/w/w1/p/project1/apps');
    const offered = [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'New app page');
    expect(offered.length).toBeGreaterThan(0);
    await act(async () => offered[0].click());
    expect(newAppPage).toHaveBeenCalledWith({ projectId: 'project1' });
  });

  test('on a backend without App Pages the Apps address says so plainly, with nothing to make', async () => {
    const tab = (
      <Routes>
        <Route path="/w/:workspaceId/p/:projectId/apps" element={<AppPagesPage />} />
      </Routes>
    );
    await render(workspace(EDIT), tab, '/w/w1/p/project1/apps');
    expect(document.body.textContent).toContain('App pages are not available in this workspace yet');
    expect(document.body.textContent).not.toMatch(/KRNL OS core|this copy/);
    expect(button('New app page')).toBeUndefined();
  });

  test('a search hit for an App Page opens its route', () => {
    const base = '/w/w1';
    expect(
      searchHref(base, { kind: 'app', id: 'page1', title: 'Spend', sub: 'Website', projectId: 'project1' as never }),
    ).toBe('/w/w1/p/project1/apps/page1');
    expect(searchHref(base, { kind: 'app', id: 'page2', title: 'Spend', sub: 'App page' })).toBe('/w/w1/apps/page2');
  });

  test('installs a template where it was asked for, and opens the new page', async () => {
    answer('templates:list', { workspaceId: WS }, { value: [burn] });
    const onOpenChange = vi.fn();
    mutations.set(
      'templates:install',
      vi.fn(async () => ({
        installed: true,
        template: burn.template,
        pages: [{ id: 'page9', title: 'Burn tracker' }],
      })),
    );
    await render(
      workspace(EDIT),
      <NewAppPageDialog open onOpenChange={onOpenChange} place={{ projectId: 'project1' }} />,
    );
    expect(document.body.textContent).toContain('Burn tracker');
    expect(document.body.textContent).toContain('Makes 3 databases and 1 page.');
    await act(async () => button('Install Burn tracker')!.click());
    expect(mutations.get('templates:install')).toHaveBeenCalledWith({
      workspaceId: WS,
      projectId: 'project1',
      template: 'burn-tracker@v2',
    });
    expect(at).toBe('/w/w1/p/project1/apps/page9');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('a template already installed under its own name is installed again under a name of its own', async () => {
    answer('templates:list', { workspaceId: WS }, { value: [burn] });
    const install = vi
      .fn()
      .mockRejectedValueOnce(
        new ConvexError({ code: 'conflict', message: 'A page called burn-tracker is already here.' }),
      )
      .mockResolvedValueOnce({
        installed: true,
        template: burn.template,
        pages: [{ id: 'page10', title: 'Burn tracker' }],
      });
    mutations.set('templates:install', install);
    await render(workspace(EDIT), <NewAppPageDialog open onOpenChange={() => {}} place={{}} />);
    await act(async () => button('Install Burn tracker')!.click());
    expect(install).toHaveBeenCalledTimes(2);
    expect(install.mock.calls[0][0]).toEqual({ workspaceId: WS, template: 'burn-tracker@v2' });
    expect(install.mock.calls[1][0].slug).toMatch(/^burn-tracker-[a-z0-9]+$/);
    expect(at).toBe('/w/w1/apps/page10');
  });

  test('another refusal is shown and nothing opens', async () => {
    answer('templates:list', { workspaceId: WS }, { value: [burn] });
    mutations.set(
      'templates:install',
      vi.fn().mockRejectedValue(new ConvexError({ code: 'forbidden', message: 'You cannot edit docs here' })),
    );
    await render(workspace(EDIT), <NewAppPageDialog open onOpenChange={() => {}} place={{ projectId: 'project1' }} />);
    await act(async () => button('Install Burn tracker')!.click());
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('You cannot edit docs here');
    expect(at).toBe('/w/w1/p/project1/docs');
  });
});
