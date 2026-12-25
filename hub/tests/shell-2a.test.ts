// @vitest-environment happy-dom
// Wave 2a, the shell (docs/design/kernel-ui-spec.md 3.3, 3.4, 3.18, 4.1 to 4.4): the sidebar a person sees in a
// local and a hosted workspace, the trail, the header, the title bar's room for a Mac's lights, not-found and the
// error panel.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { ConvexError } from 'convex/values';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import type { Perms } from '../src/shell/access';

const home = vi.hoisted(() => ({ answering: true }));
vi.mock('../src/backend/react', () => ({
  useQuery: () => undefined,
  useMutation: () => async () => '',
  useConvex: () => ({ subscribe: () => () => {}, current: () => ({ value: undefined, error: null, loaded: false }) }),
  useHomeAnswering: () => ({ answering: home.answering, retry: () => {} }),
}));
const signOut = vi.fn();
vi.mock('../src/auth', () => ({ useAuth: () => ({ signOut, user: null }) }));

const { ShellBody, ShellView } = await import('../src/shell/Regions');
const { projectRoom, Rail } = await import('../src/shell/Rail');
const { roomFor } = await import('../src/shell/useRail');
const { PhoneBar } = await import('../src/shell/PhoneBar');
const { TOAST_CLEAR } = await import('../src/shell/toastRoom');
const { AccountMenu } = await import('../src/shell/AccountMenu');
const { WorkspaceMenu } = await import('../src/shell/WorkspaceMenu');
const { CustomiseRail } = await import('../src/shell/CustomiseRail');
const { AisGlyph } = await import('../src/shell/glyphs');
const { ThemeProvider } = await import('../src/lib/theme');
const { SidebarProvider } = await import('../src/components/ui/sidebar');
const { HomesContext } = await import('../src/homes/context');
const { PageBar } = await import('../src/components/PageBar');
const { PageHeading, PageSection } = await import('../src/shell/PageBody');
const { PanelBoundary, isMissingRecord, errorCode, errorDetails } = await import('../src/shell/PanelBoundary');
const { chunkLine } = await import('../src/shell/chunkLine');
const { RouteNotFound } = await import('../src/shell/NotFound');
const { routeTrail } = await import('../src/shell/routeTrail');
const { desktopPlatform, titleRow, CHROME, readFullscreen, resetTitleBarForTests } =
  await import('../src/shell/desktopWindow');

const FULL: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };

function workspace(role = 'owner', more: Partial<WorkspaceData> = {}): WorkspaceData {
  return {
    ...more,
    workspace: { _id: 'w1', name: 'Northwind', color: '#888888' },
    me: { role, name: 'Maya Chen' },
    perms: FULL,
    projects: [{ project: { _id: 'p1', name: 'Website relaunch', color: '#b45309' }, perms: FULL }],
    channels: [{ _id: 'c1', name: 'general' }],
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
  resetTitleBarForTests();
  localStorage.clear();
  sessionStorage.clear();
});

async function render(node: ReactNode, path = '/w/w1/p/p1/issues') {
  await act(() => root.render(h(MemoryRouter, { initialEntries: [path] }, node)));
}

type Badge = { count?: number; waiting: boolean; label?: string };

/** The sidebar as the person sees it, in the Local home of the desktop window or hosted. */
async function sidebar(where: 'local' | 'hosted', w = workspace(), path?: string, inbox: Badge = { waiting: false }) {
  if (where === 'local') vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'macos' });
  const home = {
    home: { id: 'local', hostType: 'local', name: 'Local' },
    registry: null,
    env: { bridge: null },
    client: null,
  };
  await render(
    h(
      ThemeProvider,
      null,
      h(
        HomesContext.Provider,
        { value: home as never },
        h(
          WorkspaceContext,
          { value: w },
          h(SidebarProvider, null, h(ShellBody, { navigation: h(Rail, { data: w, inbox }), children: null })),
        ),
      ),
    ),
    path,
  );
}

const open = async (name: RegExp | string) => {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
    typeof name === 'string' ? b.getAttribute('aria-label') === name : name.test(b.getAttribute('aria-label') ?? ''),
  )!;
  await act(async () => {
    button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    button.click();
    await new Promise((r) => setTimeout(r, 0));
  });
  return document.body.textContent ?? '';
};

const menuRow = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((r) => r.textContent!.includes(name))!;
/** Opens the workspace menu, and what is under its Add…. */
const openAdd = async () => {
  await open(/^Workspace:/);
  await act(async () => {
    menuRow('Add…').click();
    await new Promise((r) => setTimeout(r, 0));
  });
  return document.body.textContent ?? '';
};

const rail = () => host.querySelector<HTMLElement>('[data-slot="rail"]')!;
const railLinks = () => [...rail().querySelectorAll<HTMLAnchorElement>('.rail-list a')];

describe('the sidebar', () => {
  test('the links, then a print for each project, All projects and New project, with no pages of a project', async () => {
    await sidebar('hosted');
    expect(railLinks().map((a) => a.querySelector('.rail-word')!.textContent)).toEqual([
      'Today',
      'Inbox',
      'Issues',
      'Docs',
      'Chat',
      'Your AIs',
      'Website relaunch',
      'All projects',
    ]);
    expect(rail().textContent).toContain('New project');
    for (const page of ['Boards', 'Canvases', 'Apps', 'Product docs', 'Releases', 'Changelog', 'Dev mode', 'Overview', 'History'])
      expect(rail().textContent).not.toContain(page);
  });

  test('the whole top of the sidebar is one button for the workspace menu, and the sidebar stays open under it', async () => {
    await sidebar('hosted');
    const top = rail().querySelector('.rail-panel')!.firstElementChild!;
    expect(top.matches('button')).toBe(true);
    expect([...top.children].map((part) => part.localName)).toEqual(['svg', 'span', 'svg']);
    const name = top.querySelector('span')!;
    expect(name.textContent).toBe('Northwind');
    expect(rail().hasAttribute('data-open')).toBe(false);
    await act(async () => {
      for (const type of ['mousedown', 'mouseup', 'click']) name.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.querySelector('[data-slot="dropdown-menu-content"]')!.textContent).toContain('Invite people');
    expect(rail().hasAttribute('data-open')).toBe(true);
  });

  test('Settings is a row of its own under Find, lit while it is open, and Make it yours is under your name', async () => {
    await sidebar('hosted');
    const foot = () => [...rail().querySelectorAll('.rail-foot > .rail-row')];
    expect(foot().map((row) => row.querySelector('.rail-word')!.textContent)).toEqual(['Find', 'Settings', 'Maya Chen']);
    const settings = () => foot()[1];
    expect(settings().getAttribute('href')).toBe('/w/w1/settings');
    expect(settings().getAttribute('aria-current')).toBeNull();
    expect(rail().textContent).not.toContain('Make it yours');
    expect(await open('Maya Chen: account and settings')).toContain('Make it yours');
    // A project's own settings are the project's.
    for (const [path, current] of [['/w/w1/settings/data', 'page'], ['/w/w1/p/p1/settings', null]] as const) {
      await act(() => root.unmount());
      root = createRoot(host);
      await sidebar('hosted', workspace(), path);
      expect(settings().getAttribute('aria-current'), path).toBe(current);
    }
  });

  test('a line stands over the projects and another over Find, and there are no more', async () => {
    await sidebar('hosted');
    const parts = [...rail().querySelectorAll('hr, .rail-row:not(.rail-home)')].map((el) => (el.matches('hr') ? '|' : el.querySelector('.rail-word')!.textContent!));
    const said = parts.join(' ');
    expect(said).toMatch(/^Today Inbox .* \| Website relaunch All projects New project \| Find Settings Maya Chen$/);
    expect(parts.filter((part) => part === '|')).toHaveLength(2);
  });

  test("the project's print stays lit on every page of the project", async () => {
    await sidebar('hosted');
    const row = rail().querySelector<HTMLAnchorElement>('.rail-project')!;
    expect(row.getAttribute('href')).toBe('/w/w1/p/p1');
    expect(row.closest('[data-surface]')?.getAttribute('data-surface')).toBe('frame');
    // It is the page only on the project's first page; on its Issues it says this is where the page is.
    expect(row.getAttribute('aria-current')).toBe('true');
    await act(() => root.unmount());
    root = createRoot(host);
    await sidebar('hosted', workspace(), '/w/w1/p/p1');
    expect(rail().querySelector('.rail-project')!.getAttribute('aria-current')).toBe('page');
    expect(rail().querySelectorAll('[aria-current]')).toHaveLength(1);
  });

  test('until its print is drawn a project shows its first letter on its own ground', async () => {
    await sidebar('hosted');
    const print = rail().querySelector<HTMLElement>('.project-print')!;
    expect(print.textContent).toBe('W');
    expect(print.style.getPropertyValue('--print-ground')).toMatch(/^#[0-9a-f]{6}$/);
  });

  test('a question that waits puts a dot on the Inbox, and the link says how many', async () => {
    await sidebar('hosted', workspace(), undefined, { count: 4, waiting: true, label: '3 unread, 1 waiting on you' });
    const inbox = railLinks()[1];
    expect(inbox.getAttribute('aria-label')).toBe('Inbox, 3 unread, 1 waiting on you');
    expect(inbox.querySelector('[data-slot="waiting-dot"]')).not.toBeNull();
    await act(() => root.unmount());
    root = createRoot(host);
    await sidebar('hosted', workspace(), undefined, { count: 3, waiting: false, label: '3 unread' });
    expect(railLinks()[1].querySelector('[data-slot="waiting-dot"]')).toBeNull();
    expect(railLinks()[1].querySelector('.rail-count')!.textContent).toBe('3');
  });

  test('it opens to words when the pointer rests on it, and a pointer passing over leaves it shut', async () => {
    vi.useFakeTimers();
    try {
      await sidebar('hosted');
      const over = (type: string) =>
        act(() => void rail().dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', relatedTarget: document.body })));
      // A sidebar drawn under a resting pointer hears that it is there, and stays shut until it moves.
      await over('pointerover');
      await act(() => vi.advanceTimersByTime(400));
      expect(rail().hasAttribute('data-open')).toBe(false);
      await over('pointermove');
      await act(() => vi.advanceTimersByTime(200));
      await over('pointerout');
      await act(() => vi.advanceTimersByTime(400));
      expect(rail().hasAttribute('data-open')).toBe(false);
      await over('pointermove');
      await act(() => vi.advanceTimersByTime(260));
      expect(rail().hasAttribute('data-over')).toBe(true);
      await over('pointerout');
      expect(rail().hasAttribute('data-open')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('sixty projects: as many as there is room for, the open one always, and the rest one step away', async () => {
    const w = workspace();
    w.projects = Array.from({ length: 60 }, (_, i) => ({ ...w.projects[0], project: { ...w.projects[0].project, _id: `p${i}`, name: `Project ${i}` } })) as never;
    await sidebar('hosted', w, '/w/w1/p/p42/issues');
    const prints = [...rail().querySelectorAll('.rail-project')];
    expect(prints).toHaveLength(projectRoom(window.innerHeight, 6));
    expect(prints.at(-1)!.textContent).toContain('Project 42');
    const all = railLinks().at(-1)!;
    expect(all.getAttribute('href')).toBe('/w/w1/projects');
    expect(all.querySelector('.rail-count')!.textContent).toBe('60');
    expect(projectRoom(700, 6)).toBe(3);
    expect(projectRoom(650, 6)).toBe(2);
    expect(projectRoom(400, 6)).toBe(1);
    expect(projectRoom(2000, 6)).toBe(9);
    // The line between two spaces takes its part of the height too.
    expect(projectRoom(700, 6, 3)).toBe(2);
    expect(projectRoom(700, 6, 0)).toBe(3);
  });

  test('groups of projects keep to the room there is, and an empty group has no divider', () => {
    const project = (id: string) => ({ _id: id }) as never;
    const groups = [
      { id: 'a', name: 'Studio', projects: ['1', '2', '3'].map(project) },
      { id: 'b', name: 'Personal', projects: ['4'].map(project) },
      { id: 'c', name: 'Shared', projects: [] },
    ];
    const ids = (room: number, here?: string) => roomFor(groups, room, here).map((g) => g.projects.map((p) => p._id));
    expect(ids(9)).toEqual([['1', '2', '3'], ['4']]);
    // Each space shows one before any shows two.
    expect(ids(2)).toEqual([['1'], ['4']]);
    expect(ids(3)).toEqual([['1', '2'], ['4']]);
    expect(ids(1)).toEqual([['1']]);
    // The one on screen is always there.
    expect(ids(1, '4')).toEqual([['4']]);
    expect(ids(2, '3')).toEqual([['1', '3']]);
    expect(ids(3, '3')).toEqual([['1', '3'], ['4']]);
  });

  test("only a Mac's window keeps room for the lights, and drags by it", async () => {
    await sidebar('local');
    expect(rail().hasAttribute('data-lights')).toBe(true);
    expect(rail().querySelector('[data-tauri-drag-region]')).not.toBeNull();
    await act(() => root.unmount());
    root = createRoot(host);
    vi.unstubAllGlobals();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    resetTitleBarForTests();
    await sidebar('hosted');
    expect(rail().hasAttribute('data-lights')).toBe(false);
    expect(rail().querySelector('[data-tauri-drag-region]')).toBeNull();
    expect(rail().querySelector('[data-krnl-mark]')).not.toBeNull();
  });

  test('a local workspace has no Join, Invite or Sign out', async () => {
    await sidebar('local');
    // With one way to add a workspace there is no menu of them.
    const menu = await open(/^Workspace:/);
    expect(menu).toContain('Create a workspace');
    expect(menu).not.toMatch(/Add…|Join with a code|Invite|room code/);
    await act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    const account = await open('Maya Chen: account and settings');
    expect(account).toContain('Keyboard shortcuts');
    expect(account).not.toContain('Sign out');
  });

  test('a hosted workspace keeps Join, Invite and Sign out for an admin', async () => {
    await sidebar('hosted');
    const menu = await openAdd();
    expect(menu).toContain('Join with a code');
    expect(menu).toContain('Invite people');
    await act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(await open('Maya Chen: account and settings')).toContain('Sign out');
  });

  test('on KRNL Cloud a workspace is made on KRNL Cloud, and a code cannot be used and says why', async () => {
    const gone = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    await sidebar('hosted', workspace('owner', { cloudPlan: 'team' }));
    await openAdd();
    const join = menuRow('Join with a code');
    expect(join.getAttribute('aria-disabled')).toBe('true');
    expect(join.querySelector('[data-slot="menu-why"]')?.textContent).toBe('KRNL Cloud invites people by email.');
    expect(menuRow('Invite people').getAttribute('aria-disabled')).toBeNull();
    // A browser window has one home.
    expect(document.body.textContent).not.toMatch(/remote home|Manage homes/);
    await act(async () => menuRow('Create a workspace').click());
    expect(gone).toHaveBeenCalledWith('https://app.krnlcloud.app');
    gone.mockRestore();
  });

  test('someone who cannot invite is told who can, and a guest is not offered it', async () => {
    await sidebar('hosted', workspace('member'));
    expect(await open(/^Workspace:/)).toContain('Invite peopleAsk an admin to invite them.');
    await act(() => root.unmount());
    document.body.innerHTML = '';
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await sidebar('hosted', workspace('guest'));
    expect(await open(/^Workspace:/)).not.toContain('Invite people');
  });

  test('on a phone what cannot be used says why in the sheet too, and a tap on it does nothing', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) =>
      Object.defineProperty(real.call(window, q), 'matches', { value: true })) as typeof window.matchMedia;
    try {
      const w = workspace('owner', { cloudPlan: 'solo' });
      await render(h(ThemeProvider, null, h(WorkspaceContext, { value: w }, h(WorkspaceMenu, { data: w, trigger: h('button'), children: 'Northwind' }))));
      await openAdd();
      const join = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="menu-sheet"] [role="menuitem"]')].find((r) => r.textContent!.startsWith('Join'))!;
      expect(join.textContent).toBe('Join with a codeKRNL Cloud invites people by email.');
      expect(join.getAttribute('aria-disabled')).toBe('true');
      await act(async () => join.click());
      expect(document.querySelector('[data-slot="menu-sheet"]')).not.toBeNull();
    } finally {
      window.matchMedia = real;
    }
  });

  test('on a phone the account menu, six rows, opens as a bottom sheet', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) =>
      Object.defineProperty(real.call(window, q), 'matches', { value: true })) as typeof window.matchMedia;
    try {
      const w = workspace();
      await render(h(ThemeProvider, null, h(WorkspaceContext, { value: w }, h(AccountMenu, { data: w, trigger: h('button'), children: 'Maya' }))));
      await open('Maya Chen: account and settings');
      const sheet = document.querySelector('[data-slot="menu-sheet"]');
      expect(sheet).not.toBeNull();
      expect(document.querySelector('[data-slot="dropdown-menu-content"]')).toBeNull();
      const rows = [...sheet!.querySelectorAll('[role^="menuitem"]')].map((r) => r.textContent?.trim());
      expect(rows).toEqual([
        'Settings',
        'Your AIs',
        'Make it yours',
        'Keyboard shortcuts',
        'Arrange the sidebar',
        'Sign out',
      ]);
    } finally {
      window.matchMedia = real;
    }
  });

  test("the window that arranges the sidebar has its button's name, and draws each row with the sidebar's own icon", async () => {
    const items = [{ id: 'agents', label: 'Your AIs', icon: AisGlyph }];
    const rail = { items, projects: [], choice: { order: ['agents'], hidden: [] }, save: vi.fn() };
    await render(h('div', { id: 'own' }, h(AisGlyph), h(CustomiseRail, { rail: rail as never, open: true, onOpenChange: () => {} })));
    expect(document.querySelector('[data-slot="sheet-title"]')?.textContent).toBe('Arrange the sidebar');
    const drawn = document.querySelector('[draggable] > svg:first-child')?.innerHTML;
    expect(drawn).toBe(document.querySelector('#own > svg')?.innerHTML);
  });

  test('on a phone the workspace menu opens as a bottom sheet too, not a popup of 28 px rows', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) =>
      Object.defineProperty(real.call(window, q), 'matches', { value: true })) as typeof window.matchMedia;
    try {
      const w = workspace();
      await render(h(ThemeProvider, null, h(WorkspaceContext, { value: w }, h(WorkspaceMenu, { data: w, trigger: h('button'), children: 'Northwind' }))));
      await open(/^Workspace:/);
      const sheet = document.querySelector('[data-slot="menu-sheet"]');
      expect(sheet).not.toBeNull();
      expect(document.querySelector('[data-slot="dropdown-menu-content"]')).toBeNull();
      const rows = () => [...sheet!.querySelectorAll('[role^="menuitem"]')].map((r) => r.querySelector('span:not([aria-hidden])')!.textContent);
      expect(rows()).toEqual(['Northwind', 'Invite people', 'Add…']);
      expect(sheet!.querySelector('[role="menuitemradio"]')!.getAttribute('aria-checked')).toBe('true');
      // What is under it opens in its place, with the way back over it.
      await act(async () => menuRow('Add…').click());
      expect(rows()).toEqual(['Add…', 'Create a workspace', 'Join with a code']);
    } finally {
      window.matchMedia = real;
    }
  });

  test('a phone has four places and Find, and Projects stays lit inside a project', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) =>
      Object.defineProperty(real.call(window, q), 'matches', { value: true })) as typeof window.matchMedia;
    try {
      const lit = async (path: string) => {
        await act(() => root.unmount());
        root = createRoot(host);
        await render(h(PhoneBar, { data: workspace(), inbox: { waiting: true, count: 1, label: '1 waiting on you' } }), path);
        const bar = host.querySelector('nav')!;
        expect([...bar.querySelectorAll('a, button')].map((el) => el.textContent)).toEqual(['Today', 'Inbox', 'Projects', 'Chat', 'Find']);
        expect(bar.querySelector('[data-slot="waiting-dot"]')).not.toBeNull();
        // A notice rises above it rather than lying on it (toastRoom.ts).
        expect(bar.matches(TOAST_CLEAR)).toBe(true);
        return [...bar.querySelectorAll('[aria-current="page"]')].map((el) => el.textContent);
      };
      expect(await lit('/w/w1/today')).toEqual(['Today']);
      expect(await lit('/w/w1/inbox')).toEqual(['Inbox']);
      expect(await lit('/w/w1/chat/c1')).toEqual(['Chat']);
      for (const path of ['/w/w1/projects', '/w/w1/p/p1', '/w/w1/p/p1/chat/c2'])
        expect(await lit(path), path).toEqual(['Projects']);
      for (const path of ['/w/w1/docs/d1', '/w/w1/settings', '/w/w1/agents']) expect(await lit(path), path).toEqual([]);
    } finally {
      window.matchMedia = real;
    }
  });

  test("on a phone a segmented control at the header's end keeps the page's 16 px from the screen's edge", () => {
    // The header keeps 4 px and its buttons a 4 px transparent edge; a segmented control (the Inbox's Open and
    // Done) has no such edge and sat 4 px from the screen's edge.
    const css = readFileSync(join(__dirname, '../src/mobile.css'), 'utf8');
    expect(css).toMatch(/\[data-header-actions\] > \[data-slot='segmented'\]:last-child \{ margin-right: 12px; \}/);
  });

  test("on a phone a dialog's heading stops short of the close button's 44 px target", () => {
    // The heading kept 36 px for the close, and in a dialog that pads its own parts (p-0) the close's target starts
    // 48 px from the edge, so a long title ran under it.
    const css = readFileSync(join(__dirname, '../src/mobile.css'), 'utf8');
    const dialog = readFileSync(join(__dirname, '../src/components/ui/dialog.tsx'), 'utf8');
    const px = (re: RegExp) => Number(css.match(re)?.[1]);
    const TARGET = 44;
    const GAP = 4;
    // A dialog padded by the sheet: 20 px in, and the close at the corner's right-4 (16 px).
    const sheetPad = Number(css.match(/\[data-slot='dialog-content'\] \{[^}]*padding: 24px (\d+)px/)?.[1]);
    expect(dialog).toMatch(/className="absolute top-4 right-4"/);
    const header = px(
      /\[data-slot='dialog-content'\]:has\(> \[data-slot='dialog-close'\]\) \[data-slot='dialog-header'\]:not\(\.sr-only\) \{ padding-right: (\d+)px; \}/,
    );
    expect(sheetPad + header).toBeGreaterThanOrEqual(16 + TARGET + GAP);
    // A p-0 dialog: the header reaches the edge, and the close sits 4 px in.
    const closeRight = px(
      /\[data-slot='dialog-content'\]\.p-0 > \[data-slot='dialog-close'\] \{ top: \d+px; right: (\d+)px; \}/,
    );
    const flush = px(
      /\[data-slot='dialog-content'\]\.p-0:has\(> \[data-slot='dialog-close'\]\) \[data-slot='dialog-header'\]:not\(\.sr-only\) \{ padding-right: (\d+)px; \}/,
    );
    expect(closeRight).toBe(4);
    expect(flush).toBeGreaterThanOrEqual(closeRight + TARGET + GAP);
  });

  test("a menu's checked row says it is chosen on a computer too", async () => {
    const { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } =
      await import('../src/components/ui/dropdown-menu');
    const { MenuItems } = await import('../src/components/ui/context-menu');
    const items = [
      { id: 'list', label: 'List', checked: true, onSelect: () => {} },
      { id: 'board', label: 'Board', checked: false, onSelect: () => {} },
      { separator: true as const },
      { id: 'copy', label: 'Copy link', onSelect: () => {} },
    ];
    await render(
      h(
        DropdownMenu,
        { open: true },
        h(DropdownMenuTrigger, null, 'View'),
        h(DropdownMenuContent, null, h(MenuItems, { items })),
      ),
    );
    const rows = [...document.querySelectorAll('[data-slot="dropdown-menu-content"] [role^="menuitem"]')].map((r) => [
      r.textContent?.trim(),
      r.getAttribute('role'),
      r.getAttribute('aria-checked'),
    ]);
    expect(rows).toEqual([
      ['List', 'menuitemradio', 'true'],
      ['Board', 'menuitemradio', 'false'],
      ['Copy link', 'menuitem', null],
    ]);
  });

  test('a phone has no keyboard, so no menu shows shortcut keys there; a computer does', async () => {
    const { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuShortcut, DropdownMenuTrigger } =
      await import('../src/components/ui/dropdown-menu');
    const { MenuItems } = await import('../src/components/ui/context-menu');
    const { ShortcutKeys } = await import('../src/components/Hint');
    // A short menu stays a popup on a phone, so its rows are the computer's rows: one from data, one written by hand.
    const items = [
      { id: 'shortcuts', label: 'Keyboard shortcuts', shortcut: 'shortcuts.open' as const, onSelect: () => {} },
    ];
    const menu = () =>
      render(
        h(
          DropdownMenu,
          { open: true },
          h(DropdownMenuTrigger, null, 'More'),
          h(
            DropdownMenuContent,
            null,
            h(MenuItems, { items }),
            h(DropdownMenuItem, null, 'Help', h(DropdownMenuShortcut, null, h(ShortcutKeys, { id: 'shortcuts.open' }))),
          ),
        ),
      );
    const keys = () => document.querySelectorAll('[data-slot="dropdown-menu-content"] [data-slot="kbd"]').length;
    await menu();
    expect(keys()).toBeGreaterThanOrEqual(2);
    await act(() => root.unmount());
    root = createRoot(host);
    const real = window.matchMedia;
    window.matchMedia = ((q: string) =>
      Object.defineProperty(real.call(window, q), 'matches', { value: true })) as typeof window.matchMedia;
    try {
      await menu();
      const rows = [...document.querySelectorAll('[data-slot="dropdown-menu-content"] [role="menuitem"]')];
      expect(rows.map((r) => r.textContent?.trim())).toEqual(['Keyboard shortcuts', 'Help']);
      expect(keys()).toBe(0);
    } finally {
      window.matchMedia = real;
    }
  });

  test('a menu sheet opened inside another sheet still dims what is behind it', async () => {
    // Base UI draws no backdrop for a dialog inside another; the account sheet opens from the phone's sidebar sheet.
    const { Sheet, SheetContent, SheetTitle } = await import('../src/components/ui/sheet');
    const { MenuSheet } = await import('../src/components/ui/context-menu');
    const items = [{ id: 'a', label: 'Settings', onSelect: () => {} }];
    await render(
      h(
        Sheet,
        { open: true },
        h(
          SheetContent,
          { side: 'left' },
          h(SheetTitle, null, 'Sidebar'),
          h(MenuSheet, { items, open: true, onOpenChange: () => {} }),
        ),
      ),
    );
    expect(document.querySelector('[data-slot="menu-sheet"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-slot="sheet-overlay"]')).toHaveLength(2);
  });

});

describe('the trail', () => {
  test('a tab has one title and its tools, with no bar', async () => {
    await render(h(PageHeading, { title: 'Changelog', actions: h('button', null, 'Manage') }));
    expect(host.querySelector('h1')?.textContent).toBe('Changelog');
    expect(host.querySelector('button')?.textContent).toBe('Manage');
    expect(host.querySelector('.page-bar')).toBeNull();
  });

  test('a board keeps its title and one way back', async () => {
    await render(h(PageBar, { up: { label: 'Docs', to: '/docs' }, title: 'Map', heading: true, there: false }));
    expect(host.querySelector('a')?.getAttribute('href')).toBe('/docs');
    expect(host.querySelector('h1[data-shown]')?.textContent).toBe('Map');
  });

  test('a route names its section before any data', () => {
    const w = workspace();
    expect(routeTrail('/w/w1/p/p1/issues/abc', w).map((c) => c.label)).toEqual(['Website relaunch', 'Issues']);
    expect(routeTrail('/w/w1/p/p1/issues/abc', w)[0].markColour).toBe('#b45309');
    expect(routeTrail('/w/w1/docs/xyz', w).map((c) => c.label)).toEqual(['Docs']);
    expect(routeTrail('/w/w1/my-issues', w).map((c) => c.label)).toEqual(['My issues']);
  });
});

describe('the header and the body', () => {
  test('the header carries no search of its own, and drags only in a Mac window', async () => {
    await render(h(SidebarProvider, null, h(PageHeading, { title: 'Inbox' })));
    const header = host.querySelector<HTMLElement>('header')!;
    expect(header.className).toContain('page-heading');
    expect(header.hasAttribute('data-tauri-drag-region')).toBe(false);
    expect(host.querySelector('[aria-label="Search"]')).toBeNull();
    await act(() => root.unmount());
    root = createRoot(host);
    vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'macos' });
    await render(h(SidebarProvider, null, h(PageHeading, { title: 'Inbox' })));
    expect(host.querySelector('header')?.getAttribute('data-tauri-drag-region')).toBe('deep');
  });

  test('a section with nothing in it is not rendered', async () => {
    await render(
      h(
        'div',
        null,
        h(PageSection, { title: 'Reviews', empty: true }, 'x'),
        h(PageSection, { title: 'Sub-issues', count: 2 }, 'y'),
      ),
    );
    expect(host.textContent).toBe('Sub-issues2y');
  });
});

describe('not found and the error panel', () => {
  test('a path in a workspace that names nothing is Not found, with the way to the Inbox', async () => {
    await render(
      h(
        WorkspaceContext,
        { value: workspace() },
        h(SidebarProvider, null, h(Routes, null, h(Route, { path: '*', element: h(RouteNotFound) }))),
      ),
      '/w/w1/nowhere',
    );
    expect(host.querySelector('h1')?.textContent).toBe('Not found');
    expect(host.textContent).toContain('This page does not exist');
    expect(host.querySelector('a[href="/w/w1/today"]')?.textContent).toBe('Go to Today');
  });

  test('outside a workspace it is a page of its own with the way back', async () => {
    await render(h(Routes, null, h(Route, { path: '*', element: h(RouteNotFound) })), '/nowhere');
    expect(host.textContent).toContain('This page does not exist');
    expect(host.querySelector('a[href="/"]')?.textContent).toBe('Go to your workspace');
  });

  test('offline, a page whose code has not loaded says so, and opens by itself once the connection is back', async () => {
    // Offline it took the failed file for a deploy and reloaded into the browser's own error page. Then it stopped
    // reloading offline at all, and the panel promised "This page opens once you reconnect" and never did.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let online = false;
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (!online) throw new TypeError('Failed to fetch');
        return new Response(null, { status: 204 });
      }),
    );
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
    sessionStorage.clear();
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const boom = () => {
        throw new TypeError('Failed to fetch dynamically imported module: /src/issues/MyIssues.tsx');
      };
      await render(
        h(SidebarProvider, null, h(PanelBoundary, { label: 'page', header: h('header', null, 'My issues') }, h(boom))),
      );
      expect(host.textContent).toContain('My issues');
      expect(host.textContent).toContain('You are offline. This page opens once you reconnect');
      expect(host.textContent).not.toContain('was updated');
      // A reload is already coming, so there is no button: offline it would show the browser's error page.
      expect([...host.querySelectorAll('button')].map((b) => b.textContent)).not.toContain('Reload');
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(reload).not.toHaveBeenCalled();
      expect(sessionStorage.getItem('atlas.chunkReload')).toBeNull();

      online = true;
      await act(async () => void window.dispatchEvent(new Event('online')));
      expect(host.textContent).not.toContain('was updated');
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(reload).toHaveBeenCalledTimes(1);
      // The connection was away, not the version: no "KRNL OS was updated" over the page either.
      expect(document.getElementById('atlas-updating')).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  test('a page whose code has not loaded enables Reload only when a reload can work', () => {
    // Reload offline, or with the home away, lands on the browser's error page.
    expect(chunkLine(true, false, true)).toEqual({
      text: 'You are offline. This page opens once you reconnect',
      reload: false,
    });
    expect(chunkLine(false, false, true)).toEqual({
      text: 'You are offline. Reload once you reconnect',
      reload: false,
    });
    // The home is away: never "KRNL OS was updated".
    for (const reloading of [true, false]) {
      const line = chunkLine(reloading, true, false);
      expect(line.reload).toBe(false);
      expect(line.text).not.toMatch(/updated/);
    }
    // A HEAD request can hang. Leave a manual way out even while it waits.
    expect(chunkLine(true, true, true).reload).toBe(true);
    expect(chunkLine(false, true, true)).toEqual({ text: 'This page could not load. Reload to open it', reload: true });
    // It failed offline within a minute of a reload (so none is coming), and the connection is back: nothing was
    // updated, so it does not say so.
    const back = chunkLine(false, true, true, true);
    expect(back.reload).toBe(true);
    expect(back.text).toBe('This page did not load while you were offline. Reload to open it');
  });

  test('with the home not answering, the panel does not say KRNL OS was updated', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
    home.answering = false;
    try {
      const boom = () => {
        throw new TypeError('Failed to fetch dynamically imported module: /src/docs/DocPage.tsx');
      };
      await render(
        h(SidebarProvider, null, h(PanelBoundary, { label: 'page', header: h('header', null, 'Docs') }, h(boom))),
      );
      expect(host.textContent).toContain('Docs');
      expect(host.textContent).not.toContain('was updated');
      expect([...host.querySelectorAll('button')].map((b) => b.textContent)).not.toContain('Reload');
    } finally {
      home.answering = true;
      vi.restoreAllMocks();
    }
  });

  test('an id refused by the server is Not found; anything else is the error panel, without the raw message', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 204 })));
    const boom = (error: unknown) => () => {
      throw error;
    };
    const at = async (error: unknown) =>
      render(
        h(
          SidebarProvider,
          null,
          h(
            PanelBoundary,
            {
              label: 'page',
              header: h('header', null, 'Issues'),
              notFoundBack: { label: 'Go to Today', href: '/w/w1/inbox' },
            },
            h(boom(error)),
          ),
        ),
      );
    await at(new Error('ArgumentValidationError: Value does not match validator. Path: .issueId'));
    expect(host.textContent).toContain('This page does not exist or was deleted');
    expect(host.textContent).not.toContain('ArgumentValidationError');

    await act(() => root.unmount());
    root = createRoot(host);
    await at(new Error('[Request ID: 3f2a] Server Error'));
    expect(host.textContent).toContain('Issues');
    expect(host.textContent).toContain('This page could not load');
    expect(host.textContent).not.toContain('Server Error');
    const buttons = [...host.querySelectorAll('button')].map((b) => b.textContent);
    expect(buttons).toEqual(['Try again', 'Copy details']);
    vi.restoreAllMocks();
  });

  test('the error panel quotes a short code, and copies the detail', () => {
    expect(isMissingRecord(new Error('x ArgumentValidationError y'))).toBe(true);
    expect(isMissingRecord(new Error('Server Error'))).toBe(false);
    expect(errorCode(new ConvexError({ code: 'rate_limited', message: 'Slow down' }))).toBe('rate_limited');
    expect(errorCode(new ConvexError('plain words'))).toBeNull();
    expect(errorCode(Object.assign(new Error('x'), { code: 'a b c with spaces' }))).toBeNull();
    const details = errorDetails(new TypeError('boom'), 'the page', new Date('2026-12-05T00:00:00Z'));
    expect(details).toContain('TypeError: boom');
    expect(details).toContain('2026-12-05T00:00:00.000Z');
  });
});

describe('the desktop title bar', () => {
  test('a Mac window keeps 80 px for the lights in a 52 px row, until full screen', () => {
    expect(titleRow('macos', false)).toEqual({ height: 52, lights: 80 });
    expect(titleRow('macos', true)).toEqual({ height: 48, lights: 0 });
    expect(titleRow('linux', false)).toEqual({ height: 48, lights: 0 });
    expect(titleRow(null, false)).toEqual({ height: 48, lights: 0 });
  });

  test('the platform comes from the core, and an older core counts as no Mac', () => {
    expect(desktopPlatform()).toBeNull();
    vi.stubGlobal('__KRNL_LOCAL__', { token: 't' });
    expect(desktopPlatform()).toBe('linux');
    vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'macos' });
    expect(desktopPlatform()).toBe('macos');
  });

  test('full screen is read from the window and marks <html>', async () => {
    const invoke = vi.fn(async () => true);
    vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'macos' });
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
    await readFullscreen();
    expect(invoke).toHaveBeenCalledWith('plugin:window|is_fullscreen', undefined);
    expect(document.documentElement.hasAttribute('data-fullscreen')).toBe(true);
  });

  test('the window ground is the chrome colour of each theme', () => {
    expect(CHROME).toEqual({ mixed: '#121210', light: '#dedacb', dark: '#121210' });
  });
});
