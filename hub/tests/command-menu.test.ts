// @vitest-environment happy-dom
// The command menu and the shortcut sheet (docs/design/kernel-ui-spec.md 4.5): what the menu offers before and after
// typing, its steps, the keys that work from anywhere in a workspace, and the sheet's rows.
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import type { Perms } from '../src/shell/access';

vi.stubGlobal('navigator', { platform: 'Linux x86_64', userAgent: 'test', clipboard: undefined });
// What the client's queries answer, by function name. A project's tools say whether each is set up here.
const answers = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../src/backend/react', async () => {
  const { getFunctionName } = await import('convex/server');
  return {
    useQuery: (ref: Parameters<typeof getFunctionName>[0], args: unknown) => (args === 'skip' ? undefined : answers.get(getFunctionName(ref))),
    useMutation: () => async () => '',
    useConvex: () => ({}),
  };
});

const { CommandMenu } = await import('../src/shell/CommandMenu');
const { ShortcutSheet } = await import('../src/shell/ShortcutSheet');
const { ThemeProvider } = await import('../src/lib/theme');
const { SidebarProvider } = await import('../src/components/ui/sidebar');
const { SHORTCUTS } = await import('../src/lib/shortcuts');
const { useCommandSuggestions } = await import('../src/shell/commandSuggestions');
vi.unstubAllGlobals();

const FULL: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };

const workspace = (names = ['Launch', 'Website relaunch']) =>
  ({
    workspace: { _id: 'w1', name: 'Verify', color: '#888888' },
    me: { role: 'owner' },
    perms: FULL,
    projects: names.map((name, i) => ({ project: { _id: `p${i + 1}`, name, color: '#4f46e5' }, perms: FULL })),
    channels: [{ _id: 'c1', name: 'general' }],
    folders: [],
  }) as unknown as WorkspaceData;

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  answers.clear();
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function Where() {
  return createElement('output', { id: 'where' }, useLocation().pathname);
}

/** The menu as the shell mounts it, with its open state, at `path`. */
function Harness({ startOpen, extra }: { startOpen: boolean; extra?: React.ReactNode }) {
  const [open, setOpen] = useState(startOpen);
  return createElement(
    SidebarProvider,
    null,
    createElement(CommandMenu, { open, onOpenChange: setOpen, onNewProject: () => {}, onInvite: () => {} }),
    createElement(Where),
    extra,
  );
}

async function mount(path = '/w/w1/inbox', { open = true, w = workspace(), extra }: { open?: boolean; w?: WorkspaceData; extra?: React.ReactNode } = {}) {
  await act(() =>
    root.render(
      createElement(
        ThemeProvider,
        null,
        createElement(
          MemoryRouter,
          { initialEntries: [path] },
          createElement(WorkspaceContext, { value: w }, createElement(Harness, { startOpen: open, extra })),
        ),
      ),
    ),
  );
}

const menu = () => document.querySelector('[data-slot="command-dialog"]');
const input = () => document.querySelector<HTMLInputElement>('[cmdk-input]')!;
const headings = () => [...document.querySelectorAll('[cmdk-group-heading]')].map((h) => h.textContent);
const labels = (group?: string) =>
  [...document.querySelectorAll('[cmdk-group]')]
    .filter((g) => !group || g.querySelector('[cmdk-group-heading]')?.textContent === group)
    .flatMap((g) => [...g.querySelectorAll('[data-slot="command-label"]')].map((l) => l.textContent));
const where = () => document.querySelector('#where')?.textContent;

async function type(q: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    set.call(input(), q);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function press(key: string, target: EventTarget = document.body, init: KeyboardEventInit = {}) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  });
}

/** A fresh menu at another address: the router keeps its first address across renders of the same tree. */
async function remount(path: string) {
  await act(() => root.unmount());
  root = createRoot(host);
  await mount(path);
}

/** Let shell keys that wait for the pages (`afterPages`) run. */
const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 0)));

test('empty, the menu offers actions first, then Go to with keys, then projects, with a footer of key hints', async () => {
  await mount();
  expect(input().placeholder).toBe('Search or type a command…');
  // Escape closes it: there is no close button to sit over the field.
  expect(menu()?.querySelector('[data-slot="dialog-close"], button[aria-label="Close"]')).toBeNull();
  expect(headings()).toEqual(['Actions', 'Go to', 'Projects']);
  expect(labels('Actions')).toEqual(['New issue', 'New doc', 'New board', 'New project', 'Toggle sidebar', 'Switch theme…', 'Texture…']);
  expect(labels('Go to')).toEqual(['Inbox', 'My issues', 'Chat', 'Knowledge', 'Agents', 'History', 'Settings']);
  const inbox = [...document.querySelectorAll('[cmdk-item]')].find((i) => i.textContent?.startsWith('Inbox'))!;
  expect([...inbox.querySelectorAll('[data-slot="kbd"]')].map((k) => k.textContent)).toEqual(['G', 'I']);
  expect(document.querySelector('[data-slot="command-footer"]')?.textContent).toBe('EnterOpen↑↓MoveEscClose');
});

test('typing offers records, settings and channels as well, and the empty menu stays short', async () => {
  await mount();
  expect(labels()).not.toContain('Keyboard shortcuts');
  await type('short');
  expect(labels()).toContain('Keyboard shortcuts');
  await type('rules');
  expect(labels('Settings')).toEqual(['Working rules']);
  // While records are on their way the menu shows rows in its own geometry, never a "Searching…" line.
  await type('zzzzzz');
  expect(document.querySelector('[data-slot="command-loading"]')).not.toBeNull();
  expect(menu()?.textContent).not.toContain('Searching');
  expect(document.querySelector('[cmdk-empty]')).toBeNull();
  // A query too short to search says plainly that nothing matches.
  await type('z');
  expect(document.querySelector('[cmdk-empty]')?.textContent).toBe('No results for “z”');
});

test('typing finds a project settings page and the Members page by their own names', async () => {
  await mount();
  await type('members');
  expect(labels('Settings')).toEqual(['Members']);
  await type('launch settings');
  expect(labels('Projects')).toContain('Project settings');
  const item = [...document.querySelectorAll('[cmdk-item]')].find((i) => i.textContent?.startsWith('Project settingsLaunch'))!;
  await act(async () => (item as HTMLElement).click());
  expect(where()).toBe('/w/w1/p/p1/settings');
});

test('in a project the menu lists its pages, a set-up tool only where it is set up, and searches there until the chip is removed', async () => {
  // Releases is set up in this project; Product docs, Dev mode and Changelog are not.
  answers.set('whatChanged:status', { linked: true, products: [{ name: 'Launch app' }], canManage: true });
  answers.set('whatsTrue:status', { product: null, canManage: true });
  answers.set('devmode:sites', { sites: [], canManage: true });
  answers.set('github:forProject', { repos: [] });
  await mount('/w/w1/p/p1/issues');
  // The project's pages and its settings, except the one on screen, and of the tools only what is set up, as the
  // project's "⋯" menu lists them (spec 4.2, 4.5).
  expect(headings()).toEqual(['Launch', 'Actions', 'Go to', 'Projects']);
  expect(labels('Launch')).toEqual(['Overview', 'Chat', 'Knowledge', 'Boards', 'Releases', 'Project settings']);
  const releases = [...document.querySelectorAll('[cmdk-group]')]
    .find((g) => g.querySelector('[cmdk-group-heading]')?.textContent === 'Launch')!
    .querySelector<HTMLElement>('[cmdk-item][data-value="here:releases"]')!;
  expect(releases).not.toBeNull();
  const chip = document.querySelector('[data-slot="command-chip"]');
  expect(chip?.textContent).toBe('in Launch');
  // Backspace in the empty field removes the chip, as its own button does.
  await press('Backspace', input());
  expect(document.querySelector('[data-slot="command-chip"]')).toBeNull();
});

test('before anyone types, a tool that is not set up, or still being asked about, is not listed; typing finds it', async () => {
  await mount('/w/w1/p/p1/issues');
  expect(labels('Launch')).toEqual(['Overview', 'Chat', 'Knowledge', 'Boards', 'Project settings']);
  answers.set('devmode:sites', { sites: [], canManage: true });
  await remount('/w/w1/p/p1/issues');
  expect(labels('Launch')).not.toContain('Dev mode');
  await type('dev mode');
  expect(labels('Projects')).toContain('Dev mode');
});

test('an id is never part of what a query matches', async () => {
  // Typed letters that spell nothing but part of a project's id matched it: its id was in the row's value.
  const w = workspace(['Launch']);
  const id = 'kx7zq9wvx3hpb2m4n8r6t5y1j0dcfgsa';
  w.projects[0].project._id = id as never;
  await mount('/w/w1/inbox', { w });
  await type('zqwvx');
  expect(labels('Projects')).toEqual([]);
  await type('kx7zq');
  expect(labels('Projects')).toEqual([]);
  // The name still finds it and its pages.
  await type('launch');
  expect(labels('Projects')).toContain('Launch');
});

test('two channels with one name, in two projects, stay apart', async () => {
  const w = workspace();
  w.channels = [
    { _id: 'c1', name: 'general' },
    { _id: 'c2', name: 'design', projectId: 'p1' },
    { _id: 'c3', name: 'design', projectId: 'p2' },
  ] as never;
  await mount('/w/w1/inbox', { w });
  await type('design');
  const rows = [...document.querySelectorAll<HTMLElement>('[cmdk-item]')].filter((i) => i.textContent?.startsWith('design'));
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map((r) => r.dataset.value)).size).toBe(2);
  await act(async () => rows[1].click());
  expect(where()).toBe('/w/w1/p/p2/chat/c3');
});

test("typing a project's name shows at most six of its pages", async () => {
  // An owner has eleven pages in each project; with many projects every key scored and drew all of them.
  await mount('/w/w1/inbox', { w: workspace(['Launch']) });
  await type('launch');
  const pages = [...document.querySelectorAll<HTMLElement>('[cmdk-item]')].filter((i) => i.dataset.value?.startsWith('proj:p1:'));
  expect(pages).toHaveLength(6);
  // The page the query names is among them.
  await type('launch changelog');
  expect(labels('Projects')).toContain('Changelog');
});

test("on an issue the page's own suggestion comes first, and the project's Issues list is still a row away", async () => {
  await mount('/w/w1/p/p1/issues/i1');
  expect(headings().slice(0, 2)).toEqual(['Suggestions', 'Launch']);
  expect(labels('Suggestions')).toEqual(['Copy link to this issue']);
  expect(labels('Launch')).toContain('Issues');
});

test('typing reaches any page of any project, its tools included', async () => {
  await mount();
  await type('relaunch releases');
  const item = [...document.querySelectorAll('[cmdk-item]')].find((i) => i.textContent?.startsWith('ReleasesWebsite relaunch'))!;
  expect(item).toBeDefined();
  await act(async () => (item as HTMLElement).click());
  expect(where()).toBe('/w/w1/p/p2/releases');
  await remount('/w/w1/inbox');
  await type('launch overview');
  expect(labels('Projects')).toContain('Overview');
});

test('two projects with one name keep their pages apart', async () => {
  // cmdk picks a row by its value: two rows with one value light up together and Enter opens the first.
  await mount('/w/w1/inbox', { w: workspace(['Website', 'Website']) });
  await type('website');
  const projectRows = [...document.querySelectorAll<HTMLElement>('[cmdk-item]')].filter((i) => i.textContent === 'Website');
  expect(projectRows).toHaveLength(2);
  expect(new Set(projectRows.map((r) => r.dataset.value)).size).toBe(2);
  await type('website releases');
  const rows = [...document.querySelectorAll<HTMLElement>('[cmdk-item]')].filter((i) => i.textContent?.startsWith('ReleasesWebsite'));
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map((r) => r.dataset.value)).size).toBe(2);
  await act(async () => rows[1].click());
  expect(where()).toBe('/w/w1/p/p2/releases');
});

test('the keyboard alone moves through the menu and opens a row', async () => {
  await mount('/w/w1/p/p1/issues');
  const selected = () => document.querySelector('[cmdk-item][data-selected="true"]')?.textContent;
  expect(selected()).toBe('Overview');
  await press('ArrowDown', input());
  expect(selected()).toBe('Chat');
  await press('Enter', input());
  expect(where()).toBe('/w/w1/p/p1/chat');
});

test('a page offers its own suggestions first', async () => {
  function Page() {
    useCommandSuggestions(SUGGESTED);
    return null;
  }
  await mount('/w/w1/inbox', { extra: createElement(Page) });
  expect(labels('Suggestions')).toEqual(['Mark all as read']);
});

const SUGGESTED = [{ id: 'read-all', label: 'Mark all as read', icon: () => null, onSelect: () => {} }];

test('Switch theme opens a step, and Backspace in the empty field goes back', async () => {
  await mount();
  const item = [...document.querySelectorAll('[cmdk-item]')].find((i) => i.textContent?.includes('Switch theme'))!;
  await act(async () => item.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  expect(document.querySelector('[data-slot="command-step"]')?.textContent).toBe('Theme');
  expect(labels()).toEqual(['System', 'Light', 'Dark']);
  expect(document.querySelector('[cmdk-item][data-checked="true"]')?.textContent).toContain('System');
  await press('Backspace', input());
  expect(document.querySelector('[data-slot="command-step"]')).toBeNull();
  expect(headings()).toContain('Actions');
});

test('G then I goes to the Inbox from anywhere, but never while typing', async () => {
  await mount('/w/w1/my-issues', { open: false });
  const field = document.body.appendChild(document.createElement('input'));
  try {
    await press('g', field);
    await press('i', field);
    expect(where()).toBe('/w/w1/my-issues');
    await press('g');
    await press('i');
    expect(where()).toBe('/w/w1/inbox');
    await press('g');
    await press('h');
    expect(where()).toBe('/w/w1/history');
  } finally {
    field.remove();
  }
});

test('a live workspace update between G and its second key keeps the sequence', async () => {
  await mount('/w/w1/my-issues', { open: false });
  await press('g');
  // The shell re-renders with fresh workspace data, as a live query does.
  await mount('/w/w1/my-issues', { open: false, w: workspace() });
  await press('i');
  expect(where()).toBe('/w/w1/inbox');
});

test('on a phone the field row has Cancel, which closes the menu, and a placeholder short enough to show', async () => {
  const real = window.matchMedia;
  window.matchMedia = ((q: string) => {
    const list = real.call(window, q);
    return Object.defineProperty(list, 'matches', { value: true });
  }) as typeof window.matchMedia;
  try {
    // In full when nothing else shares the row with Cancel; short beside the project's chip.
    await mount('/w/w1/inbox');
    expect(input().placeholder).toBe('Search or type a command…');
    await remount('/w/w1/p/p1/issues');
    expect(input().placeholder).toBe('Search…');
    const cancel = document.querySelector<HTMLButtonElement>('[data-slot="command-close"]');
    expect(cancel?.textContent).toBe('Cancel');
    await act(async () => cancel!.click());
    await settle();
    expect(document.querySelector('[data-slot="command-dialog"][data-open]')).toBeNull();
  } finally {
    window.matchMedia = real;
  }
});

test('C with several projects opens the menu on the New issue step, unless the page took the key', async () => {
  await mount('/w/w1/inbox', { open: false });
  const taken = (e: Event) => e.preventDefault();
  window.addEventListener('keydown', taken);
  await press('c');
  await settle();
  window.removeEventListener('keydown', taken);
  expect(menu()).toBeNull();

  await press('c');
  await settle();
  expect(document.querySelector('[data-slot="command-step"]')?.textContent).toBe('New issue');
  expect(input().placeholder).toBe('Choose a project…');
  expect(labels()).toEqual(['Launch', 'Website relaunch']);
});

test('the shortcut sheet lists every shortcut, once, under its group', async () => {
  await act(() => root.render(createElement(ShortcutSheet, { open: true, onOpenChange: () => {} })));
  const rows = [...document.querySelectorAll('[data-shortcut]')].map((r) => r.getAttribute('data-shortcut'));
  expect(rows.sort()).toEqual(SHORTCUTS.map((s) => s.id).sort());
  const groups = [...document.querySelectorAll('[data-shortcut-sheet] h3')].map((h) => h.textContent);
  expect(groups).toEqual(['General', 'Navigation', 'Lists', 'Issue', 'Editor', 'Board']);
  // E and H say what they do in the Inbox, the one list that takes them.
  expect(document.querySelector('[data-shortcut="list.edit"]')?.textContent).toContain('Mark done');
  expect(document.querySelector('[data-shortcut="list.hide"]')?.textContent).toContain('Snooze');
  const inbox = document.querySelector('[data-shortcut="go.inbox"]');
  expect(inbox?.textContent).toContain('Go to Inbox');
  expect(inbox?.querySelector('.sr-only')?.textContent).toBe('G then I');
});
