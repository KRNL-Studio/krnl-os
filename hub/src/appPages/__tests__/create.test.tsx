// @vitest-environment happy-dom
import { act, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { getFunctionName } from 'convex/server';
import { ConvexError } from 'convex/values';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { forgetMissing } from '../missing';
import { WorkspaceContext, type WorkspaceData } from '@/shell/workspace';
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
await (await import('@/lib/lazyPages')).Find.warm();
const { ThemeProvider } = await import('@/lib/theme');
const { NewAppPageDialog } = await import('../NewAppPageDialog');
const { appOfTable } = await import('../fromTable');
const { agentPrompt } = await import('../core');
const { appPagePlaces } = await import('../places');
const { searchHref } = await import('@/shell/searchHref');
const { SidebarProvider } = await import('@/components/ui/sidebar');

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
            <SidebarProvider>{children}</SidebarProvider>
          </WorkspaceContext>
        </MemoryRouter>
      </ThemeProvider>,
    ),
  );
}
/** The rows of Command K, down to the end of its list. */
async function items() {
  const list = document.querySelector('.finder ul')!;
  const rows = () => [...list.children].map((row) => row.querySelector('[data-slot="finder-label"]')?.textContent);
  for (let seen = 0; seen !== rows().length; ) {
    seen = rows().length;
    await act(async () => list.dispatchEvent(new Event('scroll')));
  }
  return rows();
}
const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label,
  );

/** Presses a button, and waits for the part of the window that comes with it. */
async function press(label: string) {
  await act(async () => button(label)!.click());
  await act(() => vi.dynamicImportSettled());
}

describe('making an App Page from the UI', () => {
  test('is offered only where docs can be edited', () => {
    expect(appPagePlaces(workspace(VIEW)).map((p) => p.label)).toEqual([]);
    expect(appPagePlaces(workspace(EDIT)).map((p) => p.label)).toEqual(['All knowledge', 'Website']);
    expect(appPagePlaces(workspace(VIEW, EDIT)).map((p) => p.label)).toEqual(['Website']);
  });

  test('the palette offers New app to whoever may edit docs, and to no one else', async () => {
    const menu = (
      <CommandMenu open onOpenChange={() => {}} onNewProject={() => {}} onNewAppPage={() => {}} />
    );
    await render(workspace(EDIT), menu);
    expect(await items()).toContain('New app');

    await render(workspace(VIEW), menu);
    expect(await items()).not.toContain('New app');
  });

  test('a search hit for an App Page opens its route', () => {
    const base = '/w/w1';
    expect(
      searchHref(base, { kind: 'app', id: 'page1', title: 'Spend', sub: 'Website', projectId: 'project1' as never }),
    ).toBe('/w/w1/p/project1/apps/page1');
    expect(searchHref(base, { kind: 'app', id: 'page2', title: 'Spend', sub: 'App' })).toBe('/w/w1/apps/page2');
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
    await press('Burn tracker');
    // An older core has no preview of it, and can still make it.
    expect(document.body.textContent).toContain('It cannot be tried here. You can still make it.');
    expect(document.body.textContent).toContain('It makes 3 tables, and starts empty.');
    await press('Make this app');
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
    await press('Burn tracker');
    await press('Make this app');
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
    await press('Burn tracker');
    await press('Make this app');
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('You cannot edit docs here');
    expect(at).toBe('/w/w1/p/project1/docs');
  });

  test('a template is tried with its made-up rows, and trying it saves nothing', async () => {
    const list = { ...burn, template: 'jobs@v1', key: 'jobs', name: 'Jobs', databases: 1, widgets: 0, examples: true, colour: '#ff6a55', drawing: 'heart' };
    const properties = [
      { id: 'title', name: 'Job', type: 'title' },
      { id: 'when', name: 'When', type: 'date' },
    ];
    const over = { propertyId: 'when', last: 7, unit: 'day' };
    const spec = {
      specVersion: 1,
      id: 'jobs',
      title: 'Jobs',
      cover: { colour: '#ff6a55', drawing: 'heart', says: [{ say: '{n} this week', line: 'Well done.' }], figures: [{ name: 'n', databaseId: 'jobs', aggregation: 'count', over }] },
      root: {
        type: 'stack',
        id: 'root',
        children: [
          { type: 'kpi_card', id: 'n', title: 'Jobs', databaseId: 'jobs', aggregation: 'count', format: 'number' },
          { type: 'action_button', id: 'add', label: 'Add a job', action: { type: 'db_row_create', databaseId: 'jobs' } },
        ],
      },
    };
    answer('templates:list', { workspaceId: WS }, { value: [list] });
    answer(
      'templates:preview',
      { workspaceId: WS, template: 'jobs@v1' },
      { value: { bundle: { databases: [{ ref: 'jobs', name: 'Jobs', properties }], pages: [{ title: 'Jobs', spec }] }, examples: { jobs: { columns: ['title', 'when'], rows: [['Paint', '@-1'], ['Sand', '@-2'], ['Plan', '@-40']] } } } },
    );
    await render(workspace(EDIT), <NewAppPageDialog open onOpenChange={() => {}} place={{}} />);
    await press('Jobs');
    expect(document.querySelector('.app-draft-cover b')?.textContent).toBe('2 this week');
    expect(document.querySelector('[data-kpi-value]')?.textContent).toBe('3');
    expect(document.body.textContent).toContain('It makes 1 table. The rows here are made up, and yours starts empty.');
    await press('Add a job');
    expect(document.querySelector('[data-kpi-value]')?.textContent).toBe('4');
    for (const save of mutations.values()) expect(save).not.toHaveBeenCalled();

    // Back in the gallery, and nothing was closed.
    await press('All templates');
    expect(document.querySelector('.app-draft-cover')).toBeNull();
    expect(button('Jobs')).toBeTruthy();
  });

  test('a table is made into an app where it was asked for', async () => {
    answer('templates:list', { workspaceId: WS }, { value: [] });
    const deals = { _id: 'db1', name: 'Deals', properties: [{ id: 'title', name: 'Company', type: 'title' }] };
    answer('databases:list', { workspaceId: WS, projectId: 'project1' }, { value: [deals] });
    const create = vi.fn(async () => ({ id: 'page11', version: 1 }));
    mutations.set('uiPages:create', create);
    await render(workspace(EDIT), <NewAppPageDialog open onOpenChange={() => {}} place={{ projectId: 'project1' }} />);
    await press('From a table');
    expect(button('Make this app')!.disabled).toBe(true);
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Choose a table"]')!.click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent === 'Deals')!;
    await act(async () => option.click());
    await act(() => vi.dynamicImportSettled());
    await press('Make this app');
    expect(create).toHaveBeenCalledWith({ workspaceId: WS, projectId: 'project1', title: 'Deals', spec: appOfTable(deals as never) });
    expect(at).toBe('/w/w1/p/project1/apps/page11');
  });

  test('with no AI connected, what the app should do is copied with the words an AI needs', async () => {
    answer('templates:list', { workspaceId: WS }, { value: [] });
    const writeText = vi.fn(async () => {});
    vi.spyOn(navigator, 'clipboard', 'get').mockReturnValue({ writeText } as never);
    await render(workspace(EDIT), <NewAppPageDialog open onOpenChange={() => {}} place={{ projectId: 'project1' }} />);
    document.querySelector<HTMLInputElement>('[aria-label="What should it do?"]')!.value = 'Track my plants';
    await press('Copy for your AI');
    expect(writeText).toHaveBeenCalledExactlyOnceWith(`${agentPrompt('Website', 'project1')}\n\nWhat I want: Track my plants`);
    expect(button('Copied')).toBeTruthy();
  });
});
