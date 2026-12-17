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

/** A tab's label as it shows: the phone's tabs also carry a hidden bold copy that only holds their width. */
const shown = (t: Element) => [...t.querySelectorAll('span')].find((x) => !x.closest('[aria-hidden]') && !x.children.length)?.textContent ?? t.textContent;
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

const { AppSidebar, UserRow, WorkspaceSwitcher } = await import('../src/shell/Shell');
const { ThemeProvider } = await import('../src/lib/theme');
const { SidebarProvider } = await import('../src/components/ui/sidebar');
const { HomesContext } = await import('../src/homes/context');
const { Breadcrumb } = await import('../src/components/ui/breadcrumb');
const { PageHeader, PageSection } = await import('../src/shell/PageHeader');
const { PanelBoundary, isMissingRecord, errorCode, errorDetails } = await import('../src/shell/PanelBoundary');
const { chunkLine } = await import('../src/shell/chunkLine');
const { RouteNotFound } = await import('../src/shell/NotFound');
const { routeTrail } = await import('../src/shell/routeTrail');
const { desktopPlatform, titleRow, CHROME, readFullscreen, resetTitleBarForTests } = await import('../src/shell/desktopWindow');
const { markColour } = await import('../src/shell/projectColour');
const { projectTabAt } = await import('../src/shell/ProjectTabs');

const FULL: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };

function workspace(role = 'owner'): WorkspaceData {
  return {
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

/** The sidebar as the person sees it, in the Local home of the desktop window or hosted. */
async function sidebar(where: 'local' | 'hosted', w = workspace()) {
  if (where === 'local') vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'macos' });
  const home = { home: { id: 'local', hostType: 'local', name: 'Local' }, registry: null, env: { bridge: null }, client: null };
  await render(
    h(
      ThemeProvider,
      null,
      h(
        HomesContext.Provider,
        { value: home as never },
        h(WorkspaceContext, { value: w }, h(SidebarProvider, null, h(AppSidebar, { data: w }))),
      ),
    ),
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

describe('the sidebar', () => {
  test('five workspace links, and one row per project with no sub-links or set-up tools', async () => {
    await sidebar('hosted');
    const groups = host.querySelectorAll('[data-slot="sidebar-group"]');
    const nav = [...groups[0].querySelectorAll('[data-slot="sidebar-menu-button"]')].map((a) => a.textContent);
    // The workspace channel is "Chat", not "general"; History lives in the Agents header (spec 4.2).
    expect(nav).toEqual(['Inbox', 'My issues', 'Chat', 'Knowledge', 'Agents']);
    expect(host.querySelector('[data-slot="sidebar-menu-sub"]')).toBeNull();
    expect(host.querySelector('[data-slot="sidebar-project"] [aria-label$="pages"]')).toBeNull();
    for (const page of ['Issues', 'Boards', 'Product docs', 'Releases', 'Changelog', 'Dev mode', 'Overview', 'History'])
      expect(host.textContent).not.toContain(page);
  });

  test("the project's row stays lit on every page of the project", async () => {
    await sidebar('hosted');
    const row = host.querySelector('[data-slot="sidebar-project"] [data-slot="sidebar-menu-button"]')!;
    expect(row.getAttribute('href')).toBe('/w/w1/p/p1');
    expect(row.getAttribute('data-active')).not.toBeNull();
    // It is the page only on the Overview; on the project's Issues it says this is where the page is.
    expect(row.getAttribute('aria-current')).toBe('true');
  });

  test('the foot of the sidebar carries the amber print, under everything', async () => {
    await sidebar('hosted');
    const foot = host.querySelector<HTMLElement>('[data-texture-field="foot"]')!;
    expect(foot).not.toBeNull();
    expect(foot.style.zIndex).toBe('-1');
    expect(foot.className).toContain('bottom-0');
  });

  test('the project mark is never orange: a stored amber shows mapped', async () => {
    await sidebar('hosted');
    const mark = host.querySelector<HTMLElement>('[data-slot="sidebar-project"] [data-slot="project-mark"]')!;
    // happy-dom drops color-mix from the style, so read the colour the mark says it drew.
    expect(mark.dataset.colour).toBe(markColour('#b45309'));
    expect(mark.dataset.colour).not.toBe('#b45309');
  });

  test('the title row offers Search and New issue, and keeps room for the lights only on a Mac', async () => {
    await sidebar('local');
    const row = host.querySelector<HTMLElement>('[data-slot="sidebar-title-row"]')!;
    expect(row.getAttribute('data-tauri-drag-region')).toBe('deep');
    expect(row.className).toContain('h-13');
    expect(row.querySelector('[aria-label="Search"]')).not.toBeNull();
    expect(row.querySelector('[aria-label="New issue"]')).not.toBeNull();
    expect(row.querySelector('[data-krnl-mark]')).toBeNull();
  });

  test('in a browser the title row is 44 px with the mark, and nothing drags', async () => {
    await sidebar('hosted');
    const row = host.querySelector<HTMLElement>('[data-slot="sidebar-title-row"]')!;
    expect(row.hasAttribute('data-tauri-drag-region')).toBe(false);
    expect(row.className).toContain('h-11');
    expect(row.querySelector('[data-krnl-mark]')).not.toBeNull();
  });

  test('a local workspace has no Join, Invite or Sign out', async () => {
    await sidebar('local');
    const menu = await open(/^Workspace:/);
    expect(menu).toContain('Create a workspace');
    expect(menu).not.toMatch(/Join with a code|Invite|room code/);
    await act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    const account = await open('Maya Chen: account and settings');
    expect(account).toContain('Keyboard shortcuts');
    expect(account).not.toContain('Sign out');
  });

  test('a hosted workspace keeps Join, Invite and Sign out for an admin', async () => {
    await sidebar('hosted');
    const menu = await open(/^Workspace:/);
    expect(menu).toContain('Join with a code');
    expect(menu).toContain('Invite people');
    await act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(await open('Maya Chen: account and settings')).toContain('Sign out');
  });

  test('on a phone the account menu, ten rows, opens as a bottom sheet with the theme checked', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => Object.defineProperty(real.call(window, q), 'matches', { value: true })) as typeof window.matchMedia;
    try {
      const w = workspace();
      await render(h(ThemeProvider, null, h(WorkspaceContext, { value: w }, h(UserRow, { data: w }))));
      await open('Maya Chen: account and settings');
      const sheet = document.querySelector('[data-slot="menu-sheet"]');
      expect(sheet).not.toBeNull();
      expect(document.querySelector('[data-slot="dropdown-menu-content"]')).toBeNull();
      const rows = [...sheet!.querySelectorAll('[role^="menuitem"]')].map((r) => r.textContent?.trim());
      expect(rows).toEqual(['Settings', 'Connections', 'Keyboard shortcuts', 'System', 'Light', 'Dark', 'None', 'Dither', 'Grain', 'Sign out']);
      // The theme and texture rows are choices: a screen reader hears which one is chosen, as on a computer.
      const choices = [...sheet!.querySelectorAll('[role="menuitemradio"]')];
      expect(choices.map((r) => r.textContent?.trim())).toEqual(['System', 'Light', 'Dark', 'None', 'Dither', 'Grain']);
      expect(choices.filter((r) => r.getAttribute('aria-checked') === 'true')).toHaveLength(2);
      expect(choices.filter((r) => r.getAttribute('aria-checked') === 'false')).toHaveLength(4);
      // The texture rows have no icon of their own (one sparkle for all three told them apart from nothing), so they
      // keep the icon's place and their words start where every other row's do.
      for (const row of choices.slice(3)) {
        expect(row.querySelector('[data-slot="menu-sheet-indent"]'), row.textContent ?? '').not.toBeNull();
        expect(row.querySelectorAll('svg').length, row.textContent ?? '').toBe(row.getAttribute('aria-checked') === 'true' ? 1 : 0);
      }
      expect(sheet!.textContent).toContain('Theme');
      expect(sheet!.textContent).toContain('Texture');
      // Each labelled section is a group named by its label, as on a computer.
      const groups = [...sheet!.querySelectorAll('[role="group"]')].map((g) => ({
        name: document.getElementById(g.getAttribute('aria-labelledby') ?? '')?.textContent,
        rows: [...g.querySelectorAll('[role^="menuitem"]')].map((r) => r.textContent?.trim()),
      }));
      expect(groups).toEqual([
        { name: 'Theme', rows: ['System', 'Light', 'Dark'] },
        { name: 'Texture', rows: ['None', 'Dither', 'Grain'] },
      ]);
    } finally {
      window.matchMedia = real;
    }
  });

  test('on a phone the workspace menu opens as a bottom sheet too, not a popup of 28 px rows', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => Object.defineProperty(real.call(window, q), 'matches', { value: true })) as typeof window.matchMedia;
    try {
      const w = workspace();
      await render(h(ThemeProvider, null, h(WorkspaceContext, { value: w }, h(WorkspaceSwitcher, { data: w }))));
      await open(/^Workspace:/);
      const sheet = document.querySelector('[data-slot="menu-sheet"]');
      expect(sheet).not.toBeNull();
      expect(document.querySelector('[data-slot="dropdown-menu-content"]')).toBeNull();
      expect([...sheet!.querySelectorAll('[role^="menuitem"]')].map((r) => r.textContent?.trim())).toEqual([
        'Create a workspace',
        'Join with a code',
        'Invite people',
      ]);
    } finally {
      window.matchMedia = real;
    }
  });

  test("on a phone a segmented control at the header's end keeps the page's 16 px from the screen's edge", () => {
    // The header keeps 4 px and its buttons a 4 px transparent edge; a segmented control (the Inbox's Open and
    // Done) has no such edge and sat 4 px from the screen's edge.
    const css = readFileSync(join(__dirname, '../src/mobile.css'), 'utf8');
    expect(css).toMatch(/\.atlas-header \{[^}]*padding: env\(safe-area-inset-top\) 4px 0;/);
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
    const header = px(/\[data-slot='dialog-content'\]:has\(> \[data-slot='dialog-close'\]\) \[data-slot='dialog-header'\]:not\(\.sr-only\) \{ padding-right: (\d+)px; \}/);
    expect(sheetPad + header).toBeGreaterThanOrEqual(16 + TARGET + GAP);
    // A p-0 dialog: the header reaches the edge, and the close sits 4 px in.
    const closeRight = px(/\[data-slot='dialog-content'\]\.p-0 > \[data-slot='dialog-close'\] \{ top: \d+px; right: (\d+)px; \}/);
    const flush = px(/\[data-slot='dialog-content'\]\.p-0:has\(> \[data-slot='dialog-close'\]\) \[data-slot='dialog-header'\]:not\(\.sr-only\) \{ padding-right: (\d+)px; \}/);
    expect(closeRight).toBe(4);
    expect(flush).toBeGreaterThanOrEqual(closeRight + TARGET + GAP);
  });

  test("a menu's checked row says it is chosen on a computer too", async () => {
    const { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } = await import('../src/components/ui/dropdown-menu');
    const { MenuItems } = await import('../src/components/ui/context-menu');
    const items = [
      { id: 'list', label: 'List', checked: true, onSelect: () => {} },
      { id: 'board', label: 'Board', checked: false, onSelect: () => {} },
      { separator: true as const },
      { id: 'copy', label: 'Copy link', onSelect: () => {} },
    ];
    await render(h(DropdownMenu, { open: true }, h(DropdownMenuTrigger, null, 'View'), h(DropdownMenuContent, null, h(MenuItems, { items }))));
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
    const { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuShortcut, DropdownMenuTrigger } = await import(
      '../src/components/ui/dropdown-menu'
    );
    const { MenuItems } = await import('../src/components/ui/context-menu');
    const { ShortcutKeys } = await import('../src/components/Hint');
    // A short menu stays a popup on a phone, so its rows are the computer's rows: one from data, one written by hand.
    const items = [{ id: 'shortcuts', label: 'Keyboard shortcuts', shortcut: 'shortcuts.open' as const, onSelect: () => {} }];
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
    window.matchMedia = ((q: string) => Object.defineProperty(real.call(window, q), 'matches', { value: true })) as typeof window.matchMedia;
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
      h(Sheet, { open: true }, h(SheetContent, { side: 'left' }, h(SheetTitle, null, 'Sidebar'), h(MenuSheet, { items, open: true, onOpenChange: () => {} }))),
    );
    expect(document.querySelector('[data-slot="menu-sheet"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-slot="sheet-overlay"]')).toHaveLength(2);
  });

  test('the account menu has one left edge: the theme and texture choices start where the icon rows start', async () => {
    await sidebar('hosted');
    await open('Maya Chen: account and settings');
    const choices = [...document.querySelectorAll('[data-slot="dropdown-menu-radio-item"]')];
    expect(choices.map((c) => c.textContent?.trim())).toEqual(['System', 'Light', 'Dark', 'None', 'Dither', 'Grain']);
    for (const c of choices) expect(c.hasAttribute('data-inset'), c.textContent ?? '').toBe(true);
  });

  test('a hosted member who is not an admin is not offered Invite', async () => {
    await sidebar('hosted', workspace('member'));
    const menu = await open(/^Workspace:/);
    expect(menu).toContain('Join with a code');
    expect(menu).not.toContain('Invite people');
  });
});

describe('the trail', () => {
  test('parents are links, separators are slashes, and the last crumb is the h1', async () => {
    await render(h(Breadcrumb, { items: [{ label: 'Website relaunch', to: '/p', markColour: '#4f46e5' }, { label: 'Issues' }] }));
    const crumbs = [...host.querySelectorAll('ol > li')];
    expect(crumbs).toHaveLength(2);
    expect(crumbs[0].querySelector('a')?.getAttribute('href')).toBe('/p');
    expect(crumbs[0].querySelector('a')?.className).toContain('text-subtle-foreground');
    expect(crumbs[1].textContent).toBe('/Issues');
    expect(host.querySelector('h1')?.textContent).toBe('Issues');
    expect(host.querySelector('h1')?.className).toContain('font-medium');
    expect(host.querySelector('[data-slot="project-mark"]')).not.toBeNull();
  });

  test('a phone gets one way back, to the parent', async () => {
    await render(h(Breadcrumb, { items: [{ label: 'A', to: '/a' }, { label: 'B', to: '/b' }, { label: 'C' }] }));
    const back = host.querySelector<HTMLAnchorElement>('[data-slot="crumb-back"]')!;
    expect(back.getAttribute('href')).toBe('/b');
    expect(back.getAttribute('aria-label')).toBe('Back to B');
    // Below 430 px only its chevron shows: the link still keeps the 44 px touch floor (spec 2.7).
    expect(back.querySelector('span')?.classList.contains('max-[430px]:hidden')).toBe(true);
    expect(back.className).toContain('min-w-11');
    expect(back.className).not.toContain('min-w-0');
  });

  test('a route names its section before any data', () => {
    const w = workspace();
    expect(routeTrail('/w/w1/p/p1/issues/abc', w).map((c) => c.label)).toEqual(['Website relaunch', 'Issues']);
    expect(routeTrail('/w/w1/p/p1/issues/abc', w)[0].markColour).toBe('#b45309');
    expect(routeTrail('/w/w1/docs/xyz', w).map((c) => c.label)).toEqual(['Knowledge']);
    expect(routeTrail('/w/w1/my-issues', w).map((c) => c.label)).toEqual(['My issues']);
  });
});

describe('project tabs', () => {
  const header = (path: string, trail: { label: string; to?: string }[], w = workspace()) =>
    render(h(WorkspaceContext, { value: w }, h(SidebarProvider, null, h(PageHeader, { trail }))), path);

  test('a project page shows Overview, Issues, Chat, Knowledge and Boards, with the current one marked', async () => {
    await header('/w/w1/p/p1/issues', [{ label: 'Website relaunch', to: '/w/w1/p/p1' }, { label: 'Issues' }]);
    const tabs = [...host.querySelectorAll<HTMLAnchorElement>('[data-slot="project-tabs"] a')];
    expect(tabs.map((t) => t.textContent)).toEqual(['Overview', 'Issues', 'Chat', 'Knowledge', 'Boards']);
    expect(tabs.map((t) => t.getAttribute('href'))).toEqual(['/w/w1/p/p1', '/w/w1/p/p1/issues', '/w/w1/p/p1/chat', '/w/w1/p/p1/docs', '/w/w1/p/p1/boards']);
    expect(tabs.filter((t) => t.getAttribute('aria-current') === 'page').map((t) => t.textContent)).toEqual(['Issues']);
    // The tab says the page's name, so its crumb is kept for a screen reader only; never in orange.
    expect(host.querySelector('h1')?.textContent).toBe('Issues');
    expect(host.querySelector('h1')?.closest('li')?.classList.contains('sr-only')).toBe(true);
    expect(host.querySelector('[data-slot="project-tabs"]')?.outerHTML).not.toMatch(/brand|primary-fill|accent/);
  });

  test('any chat channel is the Chat tab, and its channel crumb stays in view', async () => {
    await header('/w/w1/p/p1/chat/c9', [{ label: 'Website relaunch', to: '/w/w1/p/p1' }, { label: 'Chat', to: '/w/w1/p/p1/chat' }, { label: 'design' }]);
    expect(host.querySelector('[data-slot="project-tabs"] [aria-current="page"]')?.textContent).toBe('Chat');
  });

  test('the tabs sit right after the project on every tab page, with a channel switcher after them', async () => {
    // A channel's trail "Project / Chat / # design" pushed the tabs 190 px to the right of where Issues has them,
    // and said Chat twice. From 768 px only the project crumb shows before the tabs.
    const switcher = h('button', { type: 'button' }, 'design');
    await header('/w/w1/p/p1/chat/c9', [
      { label: 'Website relaunch', to: '/w/w1/p/p1' },
      { label: 'Chat', to: '/w/w1/p/p1/chat' },
      { label: switcher as unknown as string },
    ]);
    const crumbs = [...host.querySelectorAll('[data-slot="breadcrumb"] ol li')];
    expect(crumbs[0].className).not.toMatch(/(^|\s)md:(sr-only|hidden)/);
    expect(crumbs[1].classList.contains('sr-only')).toBe(true);
    expect(crumbs[1].querySelector('a')).toBeNull();
    expect(crumbs[2].className).toContain('md:hidden');
    const after = host.querySelector('[data-slot="project-tabs"] + [data-slot="tab-control"]');
    expect(after?.textContent).toContain('design');
    expect(after?.className).toContain('max-md:hidden');
    expect(after?.querySelector('h1')).not.toBeNull();
  });

  test('the channel switcher after the tabs is not clipped, as it is not in the trail', async () => {
    // The trigger pulls its padding out over the crumb's, and its focus ring sits outside it. The crumb's text
    // truncates (overflow hidden), so chat.css lets the switcher's crumb overflow, in the trail and after the tabs.
    const switcher = h('button', { type: 'button', 'data-channel-switcher': '' }, 'design');
    await header('/w/w1/p/p1/chat/c9', [
      { label: 'Website relaunch', to: '/w/w1/p/p1' },
      { label: 'Chat', to: '/w/w1/p/p1/chat' },
      { label: switcher as unknown as string },
    ]);
    const css = readFileSync(join(__dirname, '../src/chat/chat.css'), 'utf8');
    const rule = /([^{}]+)\{\s*overflow: visible;\s*\}/.exec(css.replace(/\/\*[\s\S]*?\*\//g, ''));
    const selectors = rule![1].split(',').map((s) => s.trim());
    const spans = [...host.querySelectorAll('[data-channel-switcher]')].map((b) => b.parentElement!);
    expect(spans.map((s) => s.closest('[data-slot]')?.getAttribute('data-slot'))).toEqual(['breadcrumb', 'tab-control']);
    for (const span of spans) expect(selectors.some((s) => span.matches(s))).toBe(true);
  });

  test('a phone reaches every page of the project from a row of tabs under the header', async () => {
    // On a phone the tabs had been hidden, so a project's Issues, Chat, Knowledge and Boards could not be reached from
    // the project at all (only through the command menu). They now sit in a row of their own, 44 px a tab.
    await header('/w/w1/p/p1/issues', [{ label: 'Website relaunch', to: '/w/w1/p/p1' }, { label: 'Issues' }]);
    const box = host.querySelector<HTMLElement>('[data-slot="project-tabs-phone"]')!;
    expect(box).not.toBeNull();
    // A phone row only: from 768 px the tabs are in the header row, as before.
    expect(box.classList.contains('md:hidden')).toBe(true);
    expect(host.querySelector('[data-slot="project-tabs"]')?.classList.contains('max-md:hidden')).toBe(true);
    // Inside the sticky header block, under the header row and before any chips.
    expect(box.parentElement?.getAttribute('data-slot')).toBe('page-header');
    expect(box.previousElementSibling?.tagName).toBe('HEADER');
    // The hairline is on the box; the scroller inside it fades at its edges, so the fade never thins the line.
    expect(box.className).toContain('border-b');
    const row = box.querySelector<HTMLElement>(':scope > nav')!;
    expect(row.getAttribute('aria-label')).toBe('Project pages');
    expect(row.dataset.slot).toBe('project-tabs-scroll');
    // 44 px tall, sideways scroll rather than wrapping, and no tab squeezed into a smaller box.
    expect(row.className).toMatch(/(^|\s)h-11(\s|$)/);
    expect(row.className).toContain('overflow-x-auto');
    const tabs = [...row.querySelectorAll<HTMLAnchorElement>('a')];
    expect(tabs.map(shown)).toEqual(['Overview', 'Issues', 'Chat', 'Knowledge', 'Boards']);
    expect(tabs.map((t) => t.getAttribute('href'))).toEqual(['/w/w1/p/p1', '/w/w1/p/p1/issues', '/w/w1/p/p1/chat', '/w/w1/p/p1/docs', '/w/w1/p/p1/boards']);
    for (const t of tabs) expect(t.className).toMatch(/shrink-0/);
    for (const t of tabs) expect(t.className).toContain('whitespace-nowrap');
    // Each tab keeps its bold width, so marking one never pushes the tabs after it along.
    for (const t of tabs) expect(t.querySelector('[aria-hidden].invisible.font-medium')?.textContent).toBe(shown(t));
    expect(tabs.filter((t) => t.getAttribute('aria-current') === 'page').map(shown)).toEqual(['Issues']);
    expect(row.outerHTML).not.toMatch(/brand|primary-fill|accent/);
  });

  test('a row of tabs wider than the screen fades at the edge that has more', async () => {
    await header('/w/w1/p/p1/issues', [{ label: 'Website relaunch', to: '/w/w1/p/p1' }, { label: 'Issues' }]);
    const row = host.querySelector<HTMLElement>('[data-slot="project-tabs-scroll"]')!;
    expect(row.hasAttribute('data-more-start') || row.hasAttribute('data-more-end')).toBe(false);
    Object.defineProperty(row, 'clientWidth', { configurable: true, value: 390 });
    Object.defineProperty(row, 'scrollWidth', { configurable: true, value: 520 });
    await act(async () => row.dispatchEvent(new Event('scroll')));
    expect(row.hasAttribute('data-more-end')).toBe(true);
    expect(row.hasAttribute('data-more-start')).toBe(false);
    Object.defineProperty(row, 'scrollLeft', { configurable: true, writable: true, value: 130 });
    await act(async () => row.dispatchEvent(new Event('scroll')));
    expect(row.hasAttribute('data-more-start')).toBe(true);
    expect(row.hasAttribute('data-more-end')).toBe(false);
  });

  test('the row watches its own width and every tab, re-centres the current tab a late font pushed out, and lets go', async () => {
    // A stand-in observer that records what it is given, so the test can say what is watched and play a resize.
    const observers: { seen: Element[]; fire: () => void; disconnected: boolean }[] = [];
    class StubObserver {
      seen: Element[] = [];
      disconnected = false;
      callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        observers.push(this);
      }
      observe(el: Element) {
        this.seen.push(el);
      }
      unobserve() {}
      disconnect() {
        this.disconnected = true;
      }
      fire() {
        this.callback([], this as never);
      }
    }
    vi.stubGlobal('ResizeObserver', StubObserver);
    await header('/w/w1/p/p1/boards', [{ label: 'Website relaunch', to: '/w/w1/p/p1' }, { label: 'Boards' }]);
    const row = host.querySelector<HTMLElement>('[data-slot="project-tabs-scroll"]')!;
    const tabs = [...row.querySelectorAll<HTMLAnchorElement>('a')];
    const watcher = observers.find((o) => o.seen.includes(row))!;
    expect(watcher).toBeDefined();
    // The row and each of its five tabs, since a tab's label can change width when its font arrives.
    expect(watcher.seen).toEqual([row, ...tabs]);

    // A font arrives late: the row is 300 px wide and its tabs 420, and Boards (60 px, 360 px in) is out of view.
    const boards = tabs.find((t) => t.getAttribute('aria-current') === 'page')!;
    let scrollLeft = 0;
    Object.defineProperty(row, 'scrollLeft', { configurable: true, get: () => scrollLeft, set: (v: number) => (scrollLeft = v) });
    Object.defineProperty(row, 'clientWidth', { configurable: true, value: 300 });
    Object.defineProperty(row, 'scrollWidth', { configurable: true, value: 420 });
    Object.defineProperty(boards, 'offsetWidth', { configurable: true, value: 60 });
    row.getBoundingClientRect = () => ({ left: 0, right: 300, top: 0, bottom: 44, width: 300, height: 44 }) as DOMRect;
    boards.getBoundingClientRect = () => ({ left: 360 - scrollLeft, right: 420 - scrollLeft, top: 0, bottom: 44, width: 60, height: 44 }) as DOMRect;
    await act(async () => watcher.fire());
    // Centred: 360 less half of what the row has to spare round it.
    expect(scrollLeft).toBe(240);
    expect(row.hasAttribute('data-more-start')).toBe(true);
    // In view now, so another resize leaves the row where it is.
    scrollLeft = 200;
    await act(async () => watcher.fire());
    expect(scrollLeft).toBe(200);

    // The keyboard's focus stops 24 px in from the edge, clear of the fade (spec 2.10).
    expect(row.className).toMatch(/(^|\s)scroll-px-6(\s|$)/);

    await act(() => root.unmount());
    expect(watcher.disconnected).toBe(true);
    root = createRoot(host);
  });

  test("on a phone a tab page's header is the sidebar button and the project, not a back arrow to the Overview", async () => {
    await header('/w/w1/p/p1/issues', [{ label: 'Website relaunch', to: '/w/w1/p/p1' }, { label: 'Issues' }]);
    expect(host.querySelector('[data-slot="crumb-back"]')).toBeNull();
    expect(host.querySelector('[aria-label="Open navigation"]')).not.toBeNull();
    const crumbs = [...host.querySelectorAll('[data-slot="breadcrumb"] ol li')];
    // The project shows at every width, as a link to its Overview, and gives way when the header is full.
    expect(crumbs[0].className).not.toContain('max-md:hidden');
    expect(crumbs[0].className).toContain('max-md:min-w-0 max-md:shrink');
    // From 768 px it keeps its whole name, as before the phone row.
    expect(crumbs[0].className).toMatch(/(^|\s)shrink-0(\s|$)/);
    expect(crumbs[0].querySelector('a')?.getAttribute('href')).toBe('/w/w1/p/p1');
    // The tab's name is the page's h1, said to a screen reader; the marked tab shows it.
    expect(crumbs[1].classList.contains('sr-only')).toBe(true);
    expect(crumbs[1].querySelector('h1')?.textContent).toBe('Issues');
  });

  test("on a phone a channel's switcher follows the project after a slash", async () => {
    const switcher = h('button', { type: 'button' }, 'design');
    await header('/w/w1/p/p1/chat/c9', [
      { label: 'Website relaunch', to: '/w/w1/p/p1' },
      { label: 'Chat', to: '/w/w1/p/p1/chat' },
      { label: switcher as unknown as string },
    ]);
    const crumbs = [...host.querySelectorAll('[data-slot="breadcrumb"] ol li')];
    expect(crumbs[2].className).not.toContain('max-md:hidden');
    const slash = crumbs[2].querySelector('[aria-hidden]')!;
    expect(slash.textContent).toBe('/');
    expect(slash.className).not.toContain('max-md:hidden');
    // The tab is the link. A screen reader still hears Chat in the trail at every width.
    expect(crumbs[1].textContent).toContain('Chat');
    expect(crumbs[1].className).not.toContain('max-md:hidden');
    expect(crumbs[1].classList.contains('sr-only')).toBe(true);
    expect(shown(host.querySelector('[data-slot="project-tabs-phone"] [aria-current="page"]')!)).toBe('Chat');
  });

  test('the Overview has the tabs on a phone too, with Overview marked', async () => {
    await header('/w/w1/p/p1', [{ label: 'Website relaunch' }]);
    const row = host.querySelector('[data-slot="project-tabs-phone"]')!;
    expect(shown(row.querySelector('[aria-current="page"]')!)).toBe('Overview');
    expect(host.querySelector('h1')?.textContent).toBe('Website relaunch');
    expect(host.querySelector('[aria-label="Open navigation"]')).not.toBeNull();
  });

  test('only the tabs the person may see', async () => {
    const w = workspace();
    w.projects[0].perms = { ...FULL, boards: 'none', docs: 'none' };
    await header('/w/w1/p/p1', [{ label: 'Website relaunch' }], w);
    const tabs = [...host.querySelectorAll('[data-slot="project-tabs"] a')].map((t) => t.textContent);
    expect(tabs).toEqual(['Overview', 'Issues', 'Chat']);
  });

  test('an issue, a doc or settings keep the trail alone', async () => {
    for (const path of ['/w/w1/p/p1/issues/i1', '/w/w1/p/p1/docs/d1', '/w/w1/p/p1/settings', '/w/w1/inbox']) {
      expect(projectTabAt(path)).toBeNull();
      await header(path, [{ label: 'Website relaunch', to: '/w/w1/p/p1' }, { label: 'Page' }]);
      expect(host.querySelector('[data-slot="project-tabs"]')).toBeNull();
      expect(host.querySelector('[data-slot="project-tabs-phone"]')).toBeNull();
    }
    expect(projectTabAt('/w/w1/p/p1/boards')).toEqual({ projectId: 'p1', key: 'boards' });
    // The Apps tab lists a project's App Pages; one page open is a page of its own, like a doc.
    expect(projectTabAt('/w/w1/p/p1/apps')).toEqual({ projectId: 'p1', key: 'apps' });
    expect(projectTabAt('/w/w1/p/p1/apps/a1')).toBeNull();
  });
});

describe('the header and the body', () => {
  test('the header is 44 px, carries no search of its own, and drags only in a Mac window', async () => {
    await render(h(SidebarProvider, null, h(PageHeader, { trail: [{ label: 'Inbox' }] })));
    const header = host.querySelector<HTMLElement>('header')!;
    expect(header.className).toContain('h-11');
    expect(header.hasAttribute('data-tauri-drag-region')).toBe(false);
    expect(host.querySelector('[aria-label="Search"]')).toBeNull();
    await act(() => root.unmount());
    root = createRoot(host);
    vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'macos' });
    await render(h(SidebarProvider, null, h(PageHeader, { trail: [{ label: 'Inbox' }] })));
    expect(host.querySelector('header')?.getAttribute('data-tauri-drag-region')).toBe('deep');
  });

  test('with the sidebar hidden the header offers it back', async () => {
    await render(h(SidebarProvider, { defaultOpen: false }, h(PageHeader, { trail: [{ label: 'Inbox' }] })));
    expect(host.querySelector('[aria-label="Show sidebar"]')).not.toBeNull();
  });

  test('a section with nothing in it is not rendered', async () => {
    await render(h('div', null, h(PageSection, { title: 'Reviews', empty: true }, 'x'), h(PageSection, { title: 'Sub-issues', count: 2 }, 'y')));
    expect(host.textContent).toBe('Sub-issues2y');
  });
});

describe('not found and the error panel', () => {
  test('a path in a workspace that names nothing is Not found, with the way to the Inbox', async () => {
    await render(
      h(WorkspaceContext, { value: workspace() }, h(SidebarProvider, null, h(Routes, null, h(Route, { path: '*', element: h(RouteNotFound) })))),
      '/w/w1/nowhere',
    );
    expect(host.querySelector('h1')?.textContent).toBe('Not found');
    expect(host.textContent).toContain('This page does not exist');
    expect(host.querySelector('a[href="/w/w1/inbox"]')?.textContent).toBe('Go to Inbox');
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
      await render(h(SidebarProvider, null, h(PanelBoundary, { label: 'page', header: h('header', null, 'My issues') }, h(boom))));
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
    expect(chunkLine(true, false, true)).toEqual({ text: 'You are offline. This page opens once you reconnect', reload: false });
    expect(chunkLine(false, false, true)).toEqual({ text: 'You are offline. Reload once you reconnect', reload: false });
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
      await render(h(SidebarProvider, null, h(PanelBoundary, { label: 'page', header: h('header', null, 'Knowledge') }, h(boom))));
      expect(host.textContent).toContain('Knowledge');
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
          h(PanelBoundary, { label: 'page', header: h('header', null, 'Issues'), notFoundBack: { label: 'Go to Inbox', href: '/w/w1/inbox' } }, h(boom(error))),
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
    expect(titleRow('macos', true)).toEqual({ height: 44, lights: 0 });
    expect(titleRow('linux', false)).toEqual({ height: 44, lights: 0 });
    expect(titleRow(null, false)).toEqual({ height: 44, lights: 0 });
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
    expect(CHROME).toEqual({ light: '#f3f3f1', dark: '#0b0b0a' });
  });
});
