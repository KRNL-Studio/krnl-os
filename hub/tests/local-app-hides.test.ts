// @vitest-environment happy-dom
// What the local desktop app hides because it cannot work there (docs/design/kernel-ui-spec.md 4.2, checklist 16
// and 17; owner decision D4: hide). Each gate is rendered twice, in the Local home of the desktop window
// (`__KRNL_LOCAL__` set) and hosted, so the hosted screens are shown to stay as they were.
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Doc, Id } from '../shared/api';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import type { Perms } from '../src/shell/access';

const setAccess = vi.fn(async (_: unknown) => null);
const answers: Record<string, unknown> = {};
vi.mock('../src/backend/react', () => ({
  useQuery: (ref: FunctionReference<'query'>, args: unknown) =>
    args === 'skip' ? undefined : answers[getFunctionName(ref)],
  useMutation: (ref: FunctionReference<'mutation'>) =>
    getFunctionName(ref) === 'folders:setAccess' ? setAccess : vi.fn(async () => null),
  useAction: () => vi.fn(async () => null),
  useConvex: () => ({ subscribe: () => () => {}, current: () => ({ value: undefined, error: null, loaded: false }) }),
}));
vi.mock('../src/auth', () => ({ useAuth: () => ({ signOut: vi.fn(), user: null }) }));

const { HomesContext } = await import('../src/homes/context');
const { useProjectTools } = await import('../src/pages/projectTools');
const { ReleasesPage } = await import('../src/releases/ReleasesPage');
const { ReleaseDetail } = await import('../src/releases/ReleaseDetail');
const { ProductDocsPage } = await import('../src/productDocs/ProductDocsPage');
const { useFolderActions } = await import('../src/folders/FolderUI');
const { FormBuilder } = await import('../src/databases/Forms');
const { GetStarted } = await import('../src/inbox/Inbox');

const FULL: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const FOLDER = { _id: 'f1', projectId: 'p1', name: 'Plans', restrictedTo: undefined as string[] | undefined };

function workspace(folder = FOLDER): WorkspaceData {
  return {
    workspace: { _id: 'w1', name: 'Northwind', color: '#888888' },
    me: { role: 'owner', name: 'Maya Chen' },
    perms: FULL,
    projects: [{ project: { _id: 'p1', name: 'Website relaunch', color: '#b45309' }, perms: FULL }],
    channels: [{ _id: 'c1', name: 'general' }],
    folders: [folder],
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
  vi.clearAllMocks();
  for (const k of Object.keys(answers)) delete answers[k];
});

type Where = 'local' | 'hosted';

/** A page in the Local home of the desktop window, or hosted (os.krnl.studio, a VPS, Cloud). */
async function render(where: Where, node: ReactNode, opts: { path?: string; route?: string; w?: WorkspaceData } = {}) {
  if (where === 'local') vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'macos' });
  const home = {
    home: { id: where === 'local' ? 'local' : 'vps-1', hostType: where === 'local' ? 'local' : 'vps', name: 'Home' },
  };
  const path = opts.path ?? '/w/w1/p/p1';
  const page = h(Routes, null, h(Route, { path: opts.route ?? '*', element: node }));
  await act(() =>
    root.render(
      h(
        HomesContext.Provider,
        { value: home as never },
        h(WorkspaceContext, { value: opts.w ?? workspace() }, h(MemoryRouter, { initialEntries: [path] }, page)),
      ),
    ),
  );
  return host.textContent ?? '';
}

function Tools() {
  const tools = useProjectTools('p1' as Id<'projects'>, '/w/w1/p/p1', FULL, true);
  return h('ul', null, ...tools.map((t) => h('li', { key: t.key }, t.label)));
}

function FolderItems({ folder }: { folder: typeof FOLDER }) {
  const { items, dialogs } = useFolderActions(folder as never);
  const named = items.filter((i): i is { id: string; label: string; onSelect?: () => void } => 'label' in i);
  return h(
    'div',
    null,
    h(
      'ul',
      null,
      ...named.map((i) =>
        h('li', { key: i.id }, h('button', { 'type': 'button', 'data-id': i.id, 'onClick': i.onSelect }, i.label)),
      ),
    ),
    dialogs,
  );
}

describe('project tools (spec 4.2, D4)', () => {
  test('hosted lists Product docs, Releases, Dev mode, Changelog and GitHub', async () => {
    await render('hosted', h(Tools));
    const labels = [...host.querySelectorAll('li')].map((li) => li.textContent);
    expect(labels).toEqual(['Product docs', 'Releases', 'Dev mode', 'Changelog', 'GitHub']);
  });

  test('the local app lists no Product docs or Releases, and keeps Dev mode, Changelog and GitHub', async () => {
    await render('local', h(Tools));
    const labels = [...host.querySelectorAll('li')].map((li) => li.textContent);
    expect(labels).toEqual(['Dev mode', 'Changelog', 'GitHub']);
  });

  test('a remote home in the desktop window is hosted, and keeps every tool', async () => {
    vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'macos' });
    await render('hosted', h(Tools));
    expect([...host.querySelectorAll('li')].map((li) => li.textContent)).toContain('Releases');
  });
});

const routeOf = (path: string) => `/w/:workspaceId/p/:projectId/${path.replace('/r1', '/:releaseId')}`;

describe('an old address to Releases, a release or Product docs', () => {
  for (const [name, page, path] of [
    ['Releases', ReleasesPage, 'releases'],
    ['A release', ReleaseDetail, 'releases/r1'],
    ['Product docs', ProductDocsPage, 'product-docs'],
  ] as const) {
    test(`${name} is not found in the local app, never "not set up"`, async () => {
      answers['whatChanged:status'] = { linked: false, canManage: true, products: [] };
      answers['whatsTrue:status'] = { product: null, canManage: true };
      const text = await render('local', h(page), { path: `/w/w1/p/p1/${path}`, route: routeOf(path) });
      expect(text).toContain('This page does not exist');
      expect(text).not.toMatch(/not set up|Set up/);
      expect(host.querySelector('[data-slot="not-found"] a')?.getAttribute('href')).toBe('/w/w1/p/p1');
      expect(host.querySelector('[data-slot="not-found"] a')?.textContent).toBe('Go to the project');
    });

    test(`${name} is still a page when hosted`, async () => {
      const text = await render('hosted', h(page), { path: `/w/w1/p/p1/${path}`, route: routeOf(path) });
      expect(text).not.toContain('This page does not exist');
    });
  }
});

describe('restricted folders (spec 4.2, checklist 17)', () => {
  test('hosted, an admin is offered "Who can see it"', async () => {
    await render('hosted', h(FolderItems, { folder: FOLDER }));
    expect(host.textContent).toContain('Who can see it');
    expect(host.textContent).not.toContain('Remove restriction');
  });

  test('the local app offers no way to restrict a folder', async () => {
    await render('local', h(FolderItems, { folder: FOLDER }));
    expect(host.textContent).toContain('Rename');
    expect(host.textContent).not.toContain('Who can see it');
    expect(host.textContent).not.toContain('Remove restriction');
  });

  test('a folder that came restricted can be opened to everyone in the local app, after a question', async () => {
    const restricted = { ...FOLDER, restrictedTo: ['m1'] };
    await render('local', h(FolderItems, { folder: restricted }), { w: workspace(restricted) });
    expect(host.textContent).not.toContain('Who can see it');
    const remove = host.querySelector<HTMLButtonElement>('button[data-id="unrestrict"]')!;
    expect(remove.textContent).toBe('Remove restriction');
    await act(async () => remove.click());
    // It cannot be restricted again here, so it asks first.
    expect(setAccess).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Remove the restriction on Plans?');
    const confirm = [...document.body.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(
      (b) => b.textContent?.trim() === 'Remove restriction',
    )!;
    await act(async () => confirm.click());
    expect(setAccess).toHaveBeenCalledWith({ folderId: 'f1', members: null });
  });
});

describe('a form link (F15)', () => {
  const database = {
    _id: 'db1',
    workspaceId: 'w1',
    properties: [{ id: 'title', name: 'Name', type: 'title' }],
  } as unknown as Doc<'databases'>;
  const form = (extra: object = {}) =>
    ({
      _id: 'form1',
      databaseId: 'db1',
      name: 'Lead capture',
      fields: [{ propertyId: 'title', label: 'Name', help: '', required: true }],
      defaults: {},
      thankYou: 'Thanks',
      enabled: true,
      token: 'tok123',
      ...extra,
    }) as unknown as Doc<'databaseForms'>;
  const builder = (f: Doc<'databaseForms'>) => h(FormBuilder, { database, form: f, saved: () => {} });
  const linkField = () => host.querySelector<HTMLInputElement>('input[aria-label="Public form URL"]');

  test('hosted shows the public link to copy', async () => {
    await render('hosted', builder(form()));
    expect(linkField()?.value).toBe(`${location.origin}/api/forms/tok123`);
    expect(host.textContent).toContain('Public link: On');
    expect(host.textContent).not.toContain('Only this computer can open this form');
  });

  test('the local app never shows its own address as a link: only this computer can open it', async () => {
    await render('local', builder(form()));
    expect(linkField()).toBeNull();
    expect(host.textContent).toContain('Only this computer can open this form.');
    expect(host.textContent).toContain('Link: On');
    expect(host.textContent).not.toContain('Public link');
    await act(() => root.unmount());
    root = createRoot(host);
    await render('local', builder(form({ enabled: false })));
    expect(host.textContent).toContain('Turn link on');
    expect(host.textContent).not.toContain('Turn public link on');
  });

  test('the local app shows the link when the core publishes the form to the internet', async () => {
    await render('local', builder(form({ publicationUrl: 'https://forms.example.test/api/forms/tok123' })));
    expect(linkField()?.value).toBe('https://forms.example.test/api/forms/tok123');
    expect(host.textContent).not.toContain('Only this computer can open this form');
  });
});

describe('Get started in the Inbox (U61)', () => {
  test('a Cloud guest with no projects sees how to ask for access', async () => {
    const w = workspace();
    w.cloudPlan = 'team';
    w.me.role = 'guest';
    w.projects = [];
    w.channels = [];
    const text = await render('hosted', h(GetStarted), { w });
    expect(text).toBe('No projects are shared with you. Ask an owner or admin for access.');
  });

  test('hosted offers to invite people and to say hello', async () => {
    const text = await render('hosted', h(GetStarted));
    expect(text).toContain('Say hello in #general');
    expect(text).toContain('Invite people');
  });

  test('the local app invites no one', async () => {
    const text = await render('local', h(GetStarted));
    expect(text).toContain('Say hello in #general');
    expect(text).not.toMatch(/invite/i);
  });
});
