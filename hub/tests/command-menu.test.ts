// @vitest-environment happy-dom
// Command K and the shortcut sheet: what the window offers before and after typing, its one step, the keys that work from anywhere in a
// workspace, and the sheet's rows.
import { act, createElement, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import type { Perms } from '../src/shell/access';
import type { OtherSpace } from '../src/spaces/context';

vi.stubGlobal('navigator', { platform: 'Linux x86_64', userAgent: 'test', clipboard: undefined });
// What the client's queries answer, by function name. A project's tools say whether each is set up here.
const answers = vi.hoisted(() => new Map<string, unknown>());
// What this window has heard already.
const known = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../src/backend/react', async () => {
  const { getFunctionName } = await import('convex/server');
  return {
    useQuery: (ref: Parameters<typeof getFunctionName>[0], args: unknown) => (args === 'skip' ? undefined : answers.get(getFunctionName(ref))),
    useMutation: () => async () => '',
    useConvex: () => ({ current: (name: string) => ({ value: known.get(name) }) }),
  };
});

const { CommandMenu } = await import('../src/shell/CommandMenu');
const { ShortcutSheet } = await import('../src/shell/ShortcutSheet');
const { ThemeProvider } = await import('../src/lib/theme');
const { SidebarProvider } = await import('../src/components/ui/sidebar');
const { SHORTCUTS } = await import('../src/lib/shortcuts');
const { useCommandSuggestions } = await import('../src/shell/commandSuggestions');
const { SpacesContext } = await import('../src/spaces/context');
await (await import('../src/lib/lazyPages')).Find.warm();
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
  known.clear();
  localStorage.clear();
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function Where() {
  return createElement('output', { id: 'where' }, useLocation().pathname);
}

/** The menu as the shell mounts it, with its open state, at `path`. */
let show: (open: boolean) => void;
function Harness({ startOpen, extra }: { startOpen: boolean; extra?: React.ReactNode }) {
  const [open, setOpen] = useState(startOpen);
  show = setOpen;
  return createElement(
    SidebarProvider,
    null,
    createElement(CommandMenu, { open, onOpenChange: setOpen, onNewProject: () => {}, onNewAppPage: () => {} }),
    createElement(Where),
    extra,
  );
}

async function mount(path = '/w/w1/inbox', { open = true, w = workspace(), others = [], extra }: { open?: boolean; w?: WorkspaceData; others?: OtherSpace[]; extra?: React.ReactNode } = {}) {
  await act(() =>
    root.render(
      createElement(
        ThemeProvider,
        null,
        createElement(
          MemoryRouter,
          { initialEntries: [path] },
          createElement(
            SpacesContext.Provider,
            { value: { others, closely: () => () => {} } },
            createElement(WorkspaceContext, { value: w }, createElement(Harness, { startOpen: open, extra })),
          ),
        ),
      ),
    ),
  );
}

const menu = () => document.querySelector('[data-slot="finder"]');
const input = () => document.querySelector<HTMLInputElement>('.finder input')!;
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="finder-row"]')];
const text = (row: Element, slot: string) => row.querySelector(`[data-slot="${slot}"]`)?.textContent ?? '';
const labels = () => rows().map((row) => text(row, 'finder-label'));
/** Rows as "label · note". */
const said = () => rows().map((row) => [text(row, 'finder-label'), text(row, 'finder-note')].filter(Boolean).join(' · '));
const row = (id: string) => rows().find((r) => r.dataset.row === id)!;
const current = () => text(document.querySelector('[data-slot="finder-row"][aria-selected="true"]')!, 'finder-label');
const where = () => document.querySelector('#where')?.textContent;
/** Every row, as someone sees who goes on down to the end. */
async function toTheEnd() {
  const list = document.querySelector<HTMLElement>('.finder ul')!;
  for (let seen = 0; seen !== rows().length; ) {
    seen = rows().length;
    await act(async () => list.dispatchEvent(new Event('scroll')));
  }
}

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

test('before anyone types it offers the places, the projects and what can be made, with their keys', async () => {
  await mount();
  expect(input().placeholder).toBe('Find or do anything');
  await toTheEnd();
  expect(labels()).toEqual([
    'Today', 'Inbox', 'Issues', 'Docs', 'Apps', 'Chat', 'Your AIs', 'Canvases', 'History',
    'Launch', 'Website relaunch', 'About me', 'Decisions', 'All projects', 'Settings',
    'New issue', 'New doc', 'New canvas', 'New app', 'New project',
    'Make it yours', 'Toggle sidebar', 'Keyboard shortcuts', 'Invite people', 'Join with a code',
  ]); // prettier-ignore
  expect([...row('go:inbox').querySelectorAll('[data-slot="kbd"]')].map((k) => k.textContent)).toEqual(['G', 'I']);
});

test('the window and its field come before the rows, with room for them, and Enter is good already', async () => {
  // Drawn all at once they were one frame of more than 100 ms on a slow machine.
  await mount('/w/w1/issues', { open: false });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  flushSync(() => show(true));
  expect(input()).not.toBeNull();
  expect([rows().length, document.querySelector('.finder ul')!.hasAttribute('data-coming')]).toEqual([0, true]);
  expect(document.querySelector('[data-slot="finder-empty"]')).toBeNull();
  input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(where()).toBe('/w/w1/today'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

test('Enter straight after a letter opens the row for all that was typed, though the rows are still those of a letter ago', async () => {
  await mount();
  const before = labels();
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    set.call(input(), 'website');
    input().dispatchEvent(new Event('input', { bubbles: true }));
    // The field has the word, and the list has not caught up.
    expect(input().value).toBe('website');
    expect(labels()).toEqual(before);
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  expect(where()).toBe('/w/w1/p/p2');
});

test('what waits for you comes first, in the words it was asked in, when this window has heard of it', async () => {
  known.set('inbox:list', []);
  known.set('approvals:list', [{ _id: 'a1', asker: 'Chat AI', does: 'post in #general', groupName: 'Chat', about: [], args: {}, names: {} }]);
  await mount();
  expect(said().slice(0, 2)).toEqual(['Chat AI wants to post in #general · Chat AI', 'Today · Go']);
  await press('Enter', input());
  expect(where()).toBe('/w/w1/inbox');
});

test('only the rows near the window are drawn, however many there are', async () => {
  await mount('/w/w1/inbox', { w: workspace(Array.from({ length: 60 }, (_, i) => `Project ${i + 1}`)) });
  expect(rows()).toHaveLength(10);
  // The last of them is still one key away.
  await press('End', input());
  expect(current()).toBe('Join with a code');
  // Sixty projects are found by typing. Eight are listed before that.
  expect(labels().filter((l) => l.startsWith('Project'))).toHaveLength(8);
  await type('project 47');
  expect(labels()[0]).toBe('Project 47');
});

test('typing finds everything that is not listed at rest: settings, themes, channels, and every page of every project', async () => {
  await mount();
  await type('rules');
  expect(said()).toEqual(['Rules · Settings']);
  await type('connections');
  expect(said()).toContain('Your AIs · Go');
  await type('export');
  expect(said()).toContain('Your data · Settings');
  await type('members');
  expect(said()).toContain('People · Settings');
  await type('knowledge');
  expect(labels()).toContain('Docs');
  await type('general');
  expect(said()).toContain('general · Channel');
  await type('launch settings');
  expect(said()[0]).toBe('Project settings · Launch');
  await act(async () => rows()[0].click());
  expect(where()).toBe('/w/w1/p/p1/settings');
});

test('it finds the other spaces and their projects, which the sidebar lists too', async () => {
  const studio = { ...workspace(['Harbour']), workspace: { _id: 'w2', name: 'Studio' } } as unknown as WorkspaceData;
  const others = [
    { id: 'w2', name: 'Studio', kind: 'team', state: 'ready', data: studio },
    { id: 'w3', name: 'Client', kind: 'shared', state: 'asleep' },
  ] as unknown as OtherSpace[];
  await mount(undefined, { others });
  expect(said().join()).not.toContain('Studio');
  await type('client');
  expect(said()).toEqual(['Client · Shared with you']);
  await type('studio');
  expect(said()).toEqual(['Studio · Team', 'Harbour · Studio']);
  await type('harb');
  expect(said()).toEqual(['Harbour · Studio']);
  await act(async () => rows()[0].click());
  expect(where()).toBe('/w/w2/p/p1');
});

test('a theme is changed from its row, and the one in use says so', async () => {
  await mount();
  await type('cobalt');
  expect(labels()).toEqual(['Use the Cobalt theme']);
  await press('Enter', input());
  expect(menu()?.hasAttribute('data-open') ?? false).toBe(false);
  await remount('/w/w1/inbox');
  await type('theme');
  expect(row('theme:cobalt').textContent).toContain('In use');
  expect(row('theme:light').textContent).not.toContain('In use');
});

test('while the workspace is being searched it says nothing, and then plainly that there is nothing', async () => {
  vi.useFakeTimers();
  try {
    await mount();
    await type('zzzzzz');
    const empty = () => document.querySelector('[data-slot="finder-empty"]')?.textContent;
    expect(empty()).toBe('');
    answers.set('search:all', []);
    await act(async () => vi.advanceTimersByTime(150));
    expect(empty()).toBe('Nothing by that name.');
    // One letter is not searched for.
    await type('q');
    expect(empty()).toBe('Nothing by that name.');
  } finally {
    vi.useRealTimers();
  }
});

test('what the search finds sits after the rows that carry the name, the project on screen first', async () => {
  answers.set('search:all', [
    { kind: 'issue', id: 'i9', title: 'Launch banner', sub: 'WEB-9', projectId: 'p2' },
    { kind: 'doc', id: 'd1', title: 'Launch plan', projectId: 'p1' },
  ]);
  vi.useFakeTimers();
  try {
    await mount('/w/w1/p/p1/issues');
    await type('launch');
    await act(async () => vi.advanceTimersByTime(150));
  } finally {
    vi.useRealTimers();
  }
  expect(said().slice(0, 4)).toEqual(['Launch · Project', 'Launch plan · Doc', 'Launch banner · WEB-9', 'Website relaunch · Project']);
});

test('an app and a folder of one name say which is which, and typing apps leads to them', async () => {
  answers.set('search:all', [
    { kind: 'folder', id: 'f1', title: 'Health', sub: 'Launch', projectId: 'p1' },
    { kind: 'app', id: 'a1', title: 'Health', sub: 'Launch', projectId: 'p1' },
    { kind: 'app', id: 'a2', title: 'Health', sub: 'App' },
  ]);
  vi.useFakeTimers();
  try {
    await mount('/w/w1/p/p1/issues');
    await type('health');
    await act(async () => vi.advanceTimersByTime(150));
  } finally {
    vi.useRealTimers();
  }
  expect(said()).toEqual(['Health · Folder · Launch', 'Health · App · Launch', 'Health · App']);
  await type('apps');
  expect(said().slice(0, 3)).toEqual(['Apps · Go', 'Apps · Launch', 'Apps · Website relaunch']);
});

test('in a project, its own pages come before the same pages elsewhere, and a new issue goes there', async () => {
  await mount('/w/w1/p/p2/issues');
  await type('decisions');
  expect(said()).toEqual(['Decisions · Go', 'Decisions · Website relaunch', 'Decisions · Launch']);
  // A canvas opens from Docs, and its old name still finds it.
  await type('boards');
  expect(said()[0]).toBe('Canvases · Go');
  await type('new issue');
  expect(said()[0]).toBe('New issue · in Website relaunch');
});

test('an id is never part of what a query matches', async () => {
  const w = workspace(['Launch']);
  w.projects[0].project._id = 'kx7zq9wvx3hpb2m4n8r6t5y1j0dcfgsa' as never;
  await mount('/w/w1/inbox', { w });
  await type('kx7zq');
  expect(rows()).toEqual([]);
});

test('two rows with one name stay apart: channels, projects and their pages', async () => {
  const w = workspace(['Website', 'Website']);
  w.channels = [
    { _id: 'c2', name: 'design', projectId: 'p1' },
    { _id: 'c3', name: 'design', projectId: 'p2' },
  ] as never;
  await mount('/w/w1/inbox', { w });
  await type('design');
  expect(rows().map((r) => r.dataset.row)).toEqual(['channel:c2', 'channel:c3']);
  await act(async () => rows()[1].click());
  expect(where()).toBe('/w/w1/p/p2/chat/c3');
});

test('the keyboard alone goes through the rows, round the ends, and opens one', async () => {
  await mount();
  expect(current()).toBe('Today');
  await press('ArrowUp', input());
  expect(current()).toBe('Join with a code');
  await press('ArrowDown', input());
  await press('n', input(), { ctrlKey: true });
  expect(current()).toBe('Inbox');
  expect(input().getAttribute('aria-activedescendant')).toBe(row('go:inbox').id);
  // Half a word of an input method is not a choice.
  await press('Enter', input(), { isComposing: true });
  expect(menu()).not.toBeNull();
  await press('ArrowDown', input());
  await press('Enter', input());
  expect(where()).toBe('/w/w1/my-issues');
});

test('the chosen row stays chosen when more arrive above it', async () => {
  vi.useFakeTimers();
  try {
    await mount();
    await type('launch');
    await press('ArrowDown', input());
    expect(current()).toBe('Website relaunch');
    answers.set('search:all', [{ kind: 'doc', id: 'd1', title: 'Launch plan', projectId: 'p1' }]);
    await act(async () => vi.advanceTimersByTime(150));
  } finally {
    vi.useRealTimers();
  }
  expect(labels()[1]).toBe('Launch plan');
  expect(current()).toBe('Website relaunch');
});

test('the page on screen offers its own actions first', async () => {
  function Page() {
    useCommandSuggestions(SUGGESTED);
    return null;
  }
  await mount('/w/w1/p/p1/issues/i1', { extra: createElement(Page) });
  expect(labels().slice(0, 3)).toEqual(['Copy link to this issue', 'Mark all as read', 'Today']);
});

const SUGGESTED = [{ id: 'read-all', label: 'Mark all as read', icon: (() => null) as never, onSelect: () => {} }];

test('New issue asks which project when there are several, and Backspace in the empty field goes back', async () => {
  await mount();
  await type('new issue');
  await press('Enter', input());
  const step = () => document.querySelector('[data-slot="finder-step"]')?.textContent;
  expect(step()).toBe('New issue');
  expect(input().value).toBe('');
  expect(labels()).toEqual(['Launch', 'Website relaunch']);
  await type('web');
  expect(labels()).toEqual(['Website relaunch']);
  await type('');
  await press('Backspace', input());
  expect(step()).toBeUndefined();
  expect(labels()).toContain('Today');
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

test('Cancel closes it: a phone has no Escape key', async () => {
  await mount();
  const cancel = [...document.querySelectorAll<HTMLButtonElement>('.finder button')].find((b) => b.textContent === 'Cancel')!;
  await act(async () => cancel.click());
  await settle();
  expect(document.querySelector('[data-slot="finder"][data-open]')).toBeNull();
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
  expect(document.querySelector('[data-slot="finder-step"]')?.textContent).toBe('New issue');
  expect(input().placeholder).toBe('Choose a project');
  expect(labels()).toEqual(['Launch', 'Website relaunch']);
});

test('the shortcut sheet lists every shortcut, once, under its group', async () => {
  await act(() => root.render(createElement(ShortcutSheet, { open: true, onOpenChange: () => {} })));
  const rows = [...document.querySelectorAll('[data-shortcut]')].map((r) => r.getAttribute('data-shortcut'));
  expect(rows.sort()).toEqual(SHORTCUTS.map((s) => s.id).sort());
  const groups = [...document.querySelectorAll('[data-shortcut-sheet] h3')].map((h) => h.textContent);
  expect(groups).toEqual(['General', 'Navigation', 'Lists', 'Issue', 'Editor', 'Canvas']);
  // E and H say what they do in the Inbox, the one list that takes them.
  expect(document.querySelector('[data-shortcut="list.edit"]')?.textContent).toContain('Mark done');
  expect(document.querySelector('[data-shortcut="list.hide"]')?.textContent).toContain('Snooze');
  const inbox = document.querySelector('[data-shortcut="go.inbox"]');
  expect(inbox?.textContent).toContain('Go to Inbox');
  expect(inbox?.querySelector('.sr-only')?.textContent).toBe('G then I');
});

test('on KRNL Cloud a code is greyed out in Find, says why, and choosing it does nothing', async () => {
  await mount('/w/w1/inbox', { w: { ...workspace(), cloudPlan: 'team' } });
  await toTheEnd();
  const join = row('join');
  expect(join.getAttribute('aria-disabled')).toBe('true');
  expect(text(join, 'finder-why')).toBe('KRNL Cloud invites people by email.');
  await act(async () => join.click());
  expect(menu()).not.toBeNull();
  expect(where()).toBe('/w/w1/inbox');
});
