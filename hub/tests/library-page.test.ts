// @vitest-environment happy-dom
/* The library as a person uses it: only the cards on screen are drawn, keys and ticks work, New offers what the reader may
   make, and what was picked in one folder is not there in the next. */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getFunctionName } from 'convex/server';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { LibraryItem } from '../shared/api';

type Folder = { _id: string; name: string; projectId: string; parentId?: string; order: number };
const folders: Folder[] = [
  { _id: 'fa', name: 'Research', projectId: 'p1', order: 0 },
  { _id: 'fb', name: 'Notes', projectId: 'p1', parentId: 'fa', order: 0 },
];
const card = (id: string, title: string, folderId?: string) =>
  ({ kind: 'page', id, title, folderId, projectId: 'p1', docType: 'note', status: 'draft', revision: 1, editedAt: 1, madeAt: 1, by: { id: 'me', name: 'Ada' } }) as unknown as LibraryItem;

type Asked = { folderIds?: string[]; folderId?: null; status?: string; kinds?: string[]; sort: string };
let all: LibraryItem[] = [];
let asked: Asked;
let editable = true;
let phone = false;
const calls: [string, unknown][] = [];
let answers: Record<string, unknown> = {};
const openImport = vi.fn();
const refreshEach = vi.fn();
const newAppPage = vi.fn();
vi.mock('../src/backend/react', () => {
  const run = (ref: Parameters<typeof getFunctionName>[0]) => {
    const send = (args: unknown) => {
      calls.push([getFunctionName(ref), args]);
      return Promise.resolve('made');
    };
    return Object.assign(send, { withOptimisticUpdate: () => send });
  };
  return {
    useQuery: (ref: Parameters<typeof getFunctionName>[0], args: unknown) => (args === 'skip' ? undefined : answers[getFunctionName(ref)]),
    useMutation: run,
    useAction: run,
    useConvex: () => ({ refreshEach }),
    usePaginatedQuery: (_: unknown, args: Asked) => {
      asked = args;
      const results = all.filter((i) => (args.folderIds ? args.folderIds.includes(i.folderId as string) : args.folderId !== null || !i.folderId));
      return { results, status: 'Exhausted', loadMore: () => {} };
    },
  };
});
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => phone }));
vi.mock('../src/lib/prefetch', () => ({ warmDocs: () => {} }));
// Each card asks for its picture once each time it is drawn.
const drawn: string[] = [];
vi.mock('../src/knowledge/pictures', async (original) => {
  const real = await original<typeof import('../src/knowledge/pictures')>();
  return {
    ...real,
    usePicture: (item: LibraryItem) => {
      drawn.push(item.id);
      return real.usePicture(item);
    },
  };
});
vi.mock('../src/appPages/useAppPages', () => ({ useAppPagesAvailable: () => true }));
vi.mock('../src/knowledge/ImportDocument', () => ({ useImportDocument: () => ({ open: openImport }) }));
vi.mock('../src/chat/ChatPage', () => ({ NewChannel: () => null }));
vi.mock('../src/issues/NewIssue', () => ({ NewIssueDialog: () => null }));
vi.mock('../src/shell/ProjectTabs', () => ({ SectionMenu: () => null }));
vi.mock('../src/shell/workspace', async (original) => ({
  ...(await original<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({
    workspace: { _id: 'w1', name: 'W' },
    me: { _id: 'me', role: 'owner' },
    projects: [{ project: { _id: 'p1', name: 'Alpha', color: '#663399' }, perms: { docs: editable ? 'edit' : 'view', boards: 'view' } }],
    folders,
  }),
  useProject: () => ({ project: { _id: 'p1', name: 'Alpha' }, perms: {} }),
  useShellActions: () => ({ newAppPage }),
  isAdmin: () => editable,
  useCan: () => editable,
}));

const { ProjectApps, ProjectDocs, WorkspaceDocs } = await import('../src/docs/DocsPage');
const { FolderPage } = await import('../src/folders/FolderPage');
const { LibraryIndex } = await import('../src/knowledge/LibraryIndex');
const { Regions } = await import('../src/shell/useIndexBesidePage');

let root: Root;
let host: HTMLDivElement;
let navigate: NavigateFunction;
let where = '';
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // happy-dom lays nothing out: a window 1,200 wide and 900 high, with rows of cards 300 high.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1200);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('papers-row') ? 300 : 900;
  });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  all = [];
  editable = true;
  phone = false;
  calls.length = 0;
  answers = { 'aboutMe:get': { lines: [], waiting: [] }, 'decisions:list': { decisions: [], more: false } };
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  openImport.mockReset();
  newAppPage.mockReset();
});

function Nav() {
  navigate = useNavigate();
  const { pathname, search } = useLocation();
  where = pathname + search;
  return null;
}
async function open(at: string) {
  await act(async () =>
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: [at] },
        createElement(Nav),
        createElement(
          Routes,
          null,
          createElement(Route, { path: '/w/:workspaceId/docs', element: createElement(WorkspaceDocs) }),
          createElement(Route, { path: '/w/:workspaceId/apps', element: createElement(WorkspaceDocs) }),
          createElement(Route, { path: '/w/:workspaceId/p/:projectId/docs', element: createElement(ProjectDocs) }),
          createElement(Route, { path: '/w/:workspaceId/p/:projectId/apps', element: createElement(ProjectApps) }),
          createElement(Route, { path: '/w/:workspaceId/p/:projectId/f/:folderId', element: createElement(FolderPage) }),
          createElement(Route, { path: '*', element: null }),
        ),
      ),
    ),
  );
}
const cards = () => [...host.querySelectorAll<HTMLElement>('.paper-link')];
const names = () => cards().map((c) => c.querySelector('.paper-name')!.textContent);
const button = (name: string) => [...document.querySelectorAll<HTMLElement>('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name);
const item = (text: string) => [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find((i) => i.textContent?.includes(text));
async function click(el: HTMLElement | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => el!.click());
}
async function key(el: HTMLElement, name: string) {
  await act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })));
}

test('of 2,000 pages only the ones near the screen are drawn, and a long name is kept whole', async () => {
  const long = 'Visitor access and travel information for the evening preview, as it was pasted from an email';
  all = Array.from({ length: 2000 }, (_, i) => card(`d${i}`, i ? `Page ${i}` : long));
  await open('/w/w1/docs');
  expect(cards().length).toBeGreaterThan(8);
  expect(cards().length).toBeLessThan(40);
  expect(names().slice(0, 2)).toEqual(['About me', long]);
});

test('About me and the decisions come first, each saying what is in it, and make room for a search', async () => {
  all = [card('d0', 'Launch plan')];
  answers['decisions:list'] = { decisions: [{ what: 'Tickets are free', stands: true }, { what: 'Tickets cost four pounds', stands: false }], more: false };
  await open('/w/w1/docs');
  expect(names()).toEqual(['About me', 'Decisions', 'Launch plan']);
  const said = () => [...host.querySelectorAll('.paper')].map((c) => c.querySelector('.paper-said')?.textContent);
  expect(said().slice(0, 2)).toEqual(['Every AI reads this first', '1 so far']);
  expect(cards()[0].getAttribute('href')).toBe('/w/w1/about');
  // An About me is a person's own, so a project has only its decisions.
  await act(async () => navigate('/w/w1/p/p1/docs'));
  expect(names()).toEqual(['Decisions', 'Launch plan']);
  expect(cards()[0].getAttribute('href')).toBe('/w/w1/p/p1/decided');
  await act(async () => navigate('/w/w1/p/p1/docs?kind=page'));
  expect(names()).toEqual(['Launch plan']);
});

test('the cards wait for one another, so none of them moves once it is drawn', async () => {
  all = [card('d0', 'Launch plan')];
  delete answers['aboutMe:get'];
  await open('/w/w1/docs');
  expect(names()).toEqual([]);
});

test('arrows, J and K move between cards, and X picks the one the keyboard is on', async () => {
  all = Array.from({ length: 9 }, (_, i) => card(`d${i}`, `Page ${i}`));
  await open('/w/w1/p/p1/docs');
  const at = () => document.activeElement?.querySelector('.paper-name')?.textContent;
  await act(async () => cards()[0].focus());
  await key(cards()[0], 'ArrowRight');
  expect(at()).toBe('Page 1');
  await key(document.activeElement as HTMLElement, 'j');
  expect(at()).toBe('Page 2');
  await key(document.activeElement as HTMLElement, 'k');
  await key(document.activeElement as HTMLElement, 'x');
  expect(host.querySelectorAll('[data-picked]')).toHaveLength(1);
  expect(host.querySelector('[data-picked] .paper-name')?.textContent).toBe('Page 1');
  // One card is in the tab order, not nine.
  expect(cards().filter((c) => c.tabIndex === 0)).toHaveLength(1);
});

test('a page that changes is drawn again by itself, and a range is picked in the order of now', async () => {
  all = Array.from({ length: 8 }, (_, i) => card(`d${i}`, `Page ${i}`));
  await open('/w/w1/p/p1/docs');
  drawn.length = 0;
  all = all.map((item) => (item.id === 'd4' ? card('d4', 'Renamed') : item));
  await open('/w/w1/p/p1/docs');
  expect(names()).toContain('Renamed');
  expect([...new Set(drawn)]).toEqual(['d4']);

  // The last one comes to the front: from it to the third are d7, d0 and d1.
  all = [all[7], ...all.slice(0, 7)];
  await open('/w/w1/p/p1/docs');
  const pick = (id: string, shiftKey: boolean) =>
    act(async () => {
      const link = host.querySelector(`[data-menu="${id}"] .paper-link`)!;
      link.dispatchEvent(new KeyboardEvent('keydown', { key: shiftKey ? 'X' : 'x', shiftKey, bubbles: true, cancelable: true }));
    });
  await pick('d7', false);
  await pick('d1', true);
  expect([...host.querySelectorAll<HTMLElement>('[data-picked]')].map((c) => c.dataset.menu)).toEqual(['d7', 'd0', 'd1']);
});

test('a project shows what is in no folder, and a filter shows everything it finds', async () => {
  all = [card('d1', 'Loose'), card('d2', 'Filed', 'fb')];
  await open('/w/w1/p/p1/docs');
  expect(names()).toEqual(['Loose']);
  expect(host.querySelector('a[href="/w/w1/p/p1/f/fa"]')?.textContent).toContain('Research');
  await open('/w/w1/p/p1/docs?type=note');
  await act(async () => void navigate('/w/w1/p/p1/docs?type=note'));
  expect(names()).toEqual(['Loose', 'Filed']);
  expect(asked).not.toHaveProperty('folderId');
});

test('Page in the New menu makes a blank page and opens it, ready for its title', async () => {
  await open('/w/w1/p/p1/f/fa');
  await click(button('New'));
  await click(item('Page'));
  expect(calls).toEqual([['docs:create', { workspaceId: 'w1', projectId: 'p1', folderId: 'fa' }]]);
  expect(where).toBe('/w/w1/p/p1/docs/made?new=1');
});

test.each([false, true])('New holds Import on a desktop and on a phone (%s)', async (mobile) => {
  phone = mobile;
  all = [card('d1', 'Plan')];
  await open('/w/w1/docs');
  await click(button('New'));
  await click(item('Markdown or JSON file') ?? button('Markdown or JSON file'));
  expect(openImport).toHaveBeenCalledOnce();
});

test('someone who may only read is offered nothing to make, pick or move', async () => {
  editable = false;
  all = [card('d1', 'Plan')];
  await open('/w/w1/p/p1/docs');
  expect(names()).toEqual(['Plan']);
  expect(button('New')).toBeUndefined();
  expect(host.querySelector('[aria-label="Select Plan"]')).toBeNull();
  await click(button('More actions for Plan'));
  expect(item('Copy link')).toBeTruthy();
  for (const gone of ['Move to', 'Archive', 'Select']) expect(item(gone)).toBeUndefined();
});

test('a table, which has no archive, is deleted for good from its menu, by its name', async () => {
  all = [{ ...card('t1', 'Suppliers'), kind: 'table', count: 2 } as unknown as LibraryItem, card('d1', 'Plan')];
  answers['deleteForever:whatGoes'] = { name: 'Suppliers', files: 0, kind: 'database', goes: [{ count: 2, words: 'rows' }], more: false, pages: [], stays: [] };
  await open('/w/w1/p/p1/docs');
  await click(button('More actions for Plan'));
  expect([item('Archive'), item('Delete forever')].map(Boolean)).toEqual([true, false]);
  await click(item('Copy link'));
  await click(button('More actions for Suppliers'));
  expect(item('Archive')).toBeUndefined();
  await click(item('Delete forever'));
  const dialog = document.querySelector<HTMLElement>('[role=alertdialog]')!;
  expect(dialog.textContent).toContain('Suppliers');
  expect(dialog.textContent).not.toMatch(/archiv/i);
  const field = dialog.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Suppliers');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => void dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(calls).toContainEqual(['deleteForever:remove', { target: { kind: 'database', id: 't1' }, confirm: 'Suppliers' }]);
  expect(document.querySelector('[role=alertdialog]')).toBeNull();
});

test('beside an open table the list deletes the others and leaves that one to its own page', async () => {
  all = [{ ...card('t1', 'Suppliers'), kind: 'table', count: 2 }, { ...card('t2', 'Venues'), kind: 'table', count: 0 }] as unknown as LibraryItem[];
  const column = host.appendChild(document.createElement('div'));
  const beside = document.body.appendChild(document.createElement('div'));
  const list = createRoot(beside);
  const index = createElement(LibraryIndex, { selected: 't2', page: false, children: null });
  await act(async () => list.render(createElement(MemoryRouter, null, createElement(Regions.Provider, { value: { column, inline: false } }, index))));
  await click(button('More actions for Venues'));
  expect([item('Copy link'), item('Delete forever')].map(Boolean)).toEqual([true, false]);
  await click(item('Copy link'));
  await click(button('More actions for Suppliers'));
  expect(item('Delete forever')).toBeTruthy();
  await act(async () => list.unmount());
});

test('what was picked in one folder is not picked when the folder is opened again', async () => {
  all = [card('d1', 'Plan', 'fa'), card('d2', 'Draft', 'fb')];
  await open('/w/w1/p/p1/f/fa');
  await click(host.querySelector<HTMLElement>('[aria-label="Select Plan"]'));
  expect(host.querySelectorAll('[data-picked]')).toHaveLength(1);
  await act(async () => void navigate('/w/w1/p/p1/f/fb'));
  expect(names()).toEqual(['Draft']);
  expect(host.querySelector('[data-picked]')).toBeNull();
  await act(async () => void navigate(-1));
  expect(names()).toEqual(['Plan']);
  expect(host.querySelector('[data-picked]')).toBeNull();
});

test('an empty project says what can be started, and an empty search says nothing matches', async () => {
  await open('/w/w1/p/p1/docs');
  expect(host.querySelectorAll('.new-starts .new-start')).toHaveLength(4);
  await act(async () => void navigate('/w/w1/p/p1/docs?kind=canvas'));
  expect(host.textContent).toContain('Nothing matches');
});

test('Apps lists the apps alone, whatever folder they are in, and making one is one press or N', async () => {
  const app = { ...card('a1', 'Health', 'fb'), kind: 'app' } as unknown as LibraryItem;
  all = [app, { ...app, id: 'a2', title: 'Budget', pinned: true }];
  await open('/w/w1/p/p1/apps');
  expect(host.querySelector('h1')!.textContent).toBe('Apps');
  expect(asked).toMatchObject({ projectId: 'p1', kinds: ['app'] });
  expect('folderId' in asked).toBe(false);
  // The one that is pinned comes first.
  expect(names()).toEqual(['Budget', 'Health']);
  expect(cards()[1].getAttribute('href')).toBe('/w/w1/p/p1/apps/a1');
  // No folders, and no About me or decisions, which are not apps.
  expect(host.querySelector('.shelf')).toBeNull();
  await click(button('New app'));
  expect(newAppPage).toHaveBeenLastCalledWith({ projectId: 'p1', folderId: undefined });
  await key(document.body, 'n');
  expect(newAppPage).toHaveBeenCalledTimes(2);
  expect(calls).toEqual([]);
  await act(async () => navigate('/w/w1/apps'));
  expect(asked).toMatchObject({ kinds: ['app'] });
  expect(names()).toEqual(['Budget', 'Health']);
});

test('with no apps the page says what one is, and offers to make one to those who may', async () => {
  await open('/w/w1/apps');
  expect(host.querySelector('[data-slot=empty]')!.textContent).toMatch(/^No apps yetA tracker, a dashboard, a planner/);
  await click(host.querySelector<HTMLElement>('[data-slot=empty] button'));
  expect(newAppPage).toHaveBeenCalledTimes(1);
  editable = false;
  await act(async () => navigate('/w/w1/p/p1/apps'));
  expect(host.querySelector('[data-slot=empty]')!.textContent).toContain('No apps yet');
  expect(button('New app')).toBeUndefined();
});

test('the list is asked for once more after a canvas in it has changed, and never on a timer otherwise', async () => {
  vi.useFakeTimers();
  try {
    const canvas = (editedAt: number) => ({ ...card('b1', 'Floor plan'), kind: 'canvas', editedAt }) as LibraryItem;
    all = [{ ...card('d1', 'Plan'), editedAt: Date.now() } as LibraryItem, canvas(Date.now() - 600_000)];
    await open('/w/w1/docs');
    await act(async () => void vi.advanceTimersByTime(600_000));
    expect(refreshEach).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    root = createRoot(host);
    all = [canvas(Date.now())];
    await open('/w/w1/docs');
    await act(async () => void vi.advanceTimersByTime(600_000));
    expect(refreshEach).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    refreshEach.mockReset();
  }
});
