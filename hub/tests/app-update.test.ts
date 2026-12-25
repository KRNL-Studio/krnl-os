// @vitest-environment happy-dom
// The desktop app says how it stands with updates (krnl-desktop update.rs), and the page shows it: the version, a look now,
// each way a look can end, and the restart once a version is in place. A browser shows none of it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement as h, StrictMode, type FunctionComponent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { clock } from '../src/lib/dates';
import { APP_NOTICE } from '../src/shell/appNotices';
import type { AppUpdate } from '../src/shell/appUpdate';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = 1_800_000_000_000;
let root: Root;
let host: HTMLElement;
let app: AppUpdate;
const invoke = vi.fn(async (command: string): Promise<unknown> => (command === 'update_status' ? app : null));

/** What `draw` shows, from a page that has just been opened. */
async function open(draw: (page: typeof import('../src/shell/appUpdate') & typeof import('../src/shell/UpdateStatus')) => FunctionComponent) {
  vi.resetModules();
  const Shown = draw({ ...(await import('../src/shell/appUpdate')), ...(await import('../src/shell/UpdateStatus')) });
  await act(async () => root.render(h(StrictMode, null, h(Shown))));
}
const foot = () =>
  open(({ RestartToUpdate, useUpdateWaiting }) => () => {
    const version = useUpdateWaiting();
    return version ? h(RestartToUpdate, { version }) : null;
  });
const settings = () => open(({ SettingsAppUpdate }) => SettingsAppUpdate);

beforeEach(() => {
  app = { current: '0.1.6', answered: null, is: 'looking' };
  invoke.mockClear();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.assign(window, { __KRNL_LOCAL__: { windowLabel: 'main-0' }, __TAURI_INTERNALS__: { invoke } });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, '__KRNL_LOCAL__');
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
});

const button = (name?: string) => [...document.querySelectorAll('button')].find((b) => name === undefined || b.textContent === name);
/** The app says that something has changed. */
const says = (next: Partial<AppUpdate> & { is: AppUpdate['is'] }) =>
  act(async () => {
    app = { current: '0.1.6', answered: null, ...next } as AppUpdate;
    window.dispatchEvent(new CustomEvent(APP_NOTICE, { detail: { kind: 'update' } }));
  });
const calls = () => invoke.mock.calls.map(([command]) => command).filter((command) => command !== 'update_status');

describe('the sidebar', () => {
  test('a window opened after the update offers the restart, and pressing it restarts', async () => {
    app = { current: '0.1.6', answered: NOW, is: 'ready', version: '0.1.7' };
    await foot();
    expect(button()?.textContent).toBe('Update now');
    expect(button()?.getAttribute('aria-label')).toBe('Update now. KRNL OS restarts into 0.1.7');
    await act(async () => button()!.click());
    expect(calls()).toEqual(['restart_to_update']);
  });

  test('a window that was already open offers it once the app says an update is in, and not before', async () => {
    await foot();
    expect(button()).toBeUndefined();
    await says({ is: 'downloading', version: '0.1.7', percent: 95 });
    expect(button()).toBeUndefined();
    await says({ is: 'ready', version: '0.1.7' });
    expect(button()).toBeDefined();
  });

  // It put this version in place and still runs. A window it opens now gets this page, and asks it for what it does not have.
  test('in 0.1.6, which only says which version waits, the restart is still offered', async () => {
    const answers = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string) => {
      if (command === 'update_status') throw new Error('Command update_status not found');
      return command === 'installed_update' ? '0.1.7' : null;
    });
    await foot();
    expect(button()?.getAttribute('aria-label')).toBe('Update now. KRNL OS restarts into 0.1.7');
    await act(async () => button()!.click());
    expect(calls()).toContain('restart_to_update');
    invoke.mockImplementation(answers);
  });
});

describe('Settings', () => {
  test('says the version, and how a look goes from start to end', async () => {
    await settings();
    expect(host.textContent).toContain('KRNL OS 0.1.6');
    expect(host.textContent).toContain('Looking for a new version…');
    // Greyed out while it looks, and it keeps the keyboard, which would be lost with a button that is switched off.
    expect(button('Check for updates')!.getAttribute('aria-disabled')).toBe('true');
    expect(button('Check for updates')!.disabled).toBe(false);
    await act(async () => button('Check for updates')!.click());
    expect(calls()).toEqual([]);
    await says({ is: 'upToDate', answered: NOW });
    expect(host.querySelector('[role="status"]')!.textContent).toBe(`Up to date. Checked at ${clock(NOW)}.`);
    await act(async () => button('Check for updates')!.click());
    expect(calls()).toEqual(['look_for_update']);
    await says({ is: 'downloading', version: '0.1.7', percent: 45 });
    expect(host.textContent).toContain('Downloading 0.1.7, 45%');
    await says({ is: 'ready', version: '0.1.7' });
    expect(host.textContent).toContain('0.1.7 is ready. KRNL OS restarts to use it.');
    await act(async () => button('Update now')!.click());
    expect(calls()).toEqual(['look_for_update', 'restart_to_update']);
  });

  test('an answer that was overtaken by a newer one is not shown', async () => {
    await settings();
    let late!: (value: AppUpdate) => void;
    invoke.mockImplementationOnce(() => new Promise((done) => (late = done)));
    await says({ is: 'looking' });
    await says({ is: 'upToDate', answered: Date.now() });
    await act(async () => late({ current: '0.1.6', answered: null, is: 'looking' }));
    expect(host.textContent).toContain('Up to date.');
  });

  test('shows nothing in a browser, or in an app that has no such command', async () => {
    invoke.mockRejectedValue('Command update_status not found');
    await settings();
    expect(host.textContent).toBe('');
    invoke.mockImplementation(async (command: string) => (command === 'update_status' ? app : null));
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    await settings();
    await says({ is: 'ready', version: '0.1.7' });
    expect(host.textContent).toBe('');
  });
});

test('every way a look can end is said plainly, with what to do next', async () => {
  const { updateWords } = await import('../src/shell/UpdateStatus');
  const said = (u: Partial<AppUpdate> & { is: AppUpdate['is'] }, mac = false) => {
    const { line, does, busy, why } = updateWords({ current: '0.1.6', answered: null, ...u } as AppUpdate, mac);
    return [line, busy ? null : why ? 'greyed out' : does];
  };
  const version = '0.1.7';
  // The time and not how long ago: that would grow old on a page that stays open.
  expect(said({ is: 'upToDate', answered: NOW })).toEqual([`Up to date. Checked at ${clock(NOW)}.`, 'Check for updates']);
  expect(said({ is: 'unreachable' })).toEqual(['Could not reach the release channel. Check your connection and try again.', 'Try again']);
  expect(said({ is: 'downloading', version, percent: null })).toEqual(['Downloading 0.1.7…', null]);
  expect(said({ is: 'asking', version })).toEqual(['0.1.7 is out. Answer the window that asks whether to install it.', null]);
  expect(said({ is: 'installing', version })).toEqual(['Installing 0.1.7…', null]);
  expect(said({ is: 'putOff', version })).toEqual(['0.1.7 is out. You chose Later.', 'Install…']);
  expect(said({ is: 'refused', version })).toEqual(["0.1.7 was not installed, because it is not signed with KRNL's key. Nothing has changed.", 'Try again']);
  expect(said({ is: 'notFetched', version }, true)).toEqual(['0.1.7 is out, but could not be downloaded. Check your connection and try again.', 'Try again']);
  expect(said({ is: 'failed', version })).toEqual(["0.1.7 is out, but could not be installed. It can need your computer's password and room on the disk.", 'Try again']);
  expect(said({ is: 'failed', version }, true)[0]).toContain("It can need an administrator's password, KRNL OS in your Applications folder and room on the disk.");
  expect(said({ is: 'off' })).toEqual(['This copy does not update itself: it is a test copy, or runs on a profile that is not your own.', 'greyed out']);
});

test('the window opens for whoever asks, has the app look at once, and stays to say how it ended', async () => {
  app = { current: '0.1.6', answered: NOW, is: 'upToDate' };
  await open(({ UpdateWindow }) => UpdateWindow);
  const window_ = () => document.querySelector('[role="dialog"]');
  expect(window_()).toBeNull();
  // The words a Mac's app menu sends.
  await act(async () => void window.dispatchEvent(new Event('krnl:check-for-updates')));
  expect(calls()).toEqual(['look_for_update']);
  await vi.waitFor(() => act(async () => expect(window_()!.textContent).toContain('KRNL OS 0.1.6')));
  await says({ is: 'looking' });
  await says({ is: 'unreachable' });
  expect(window_()!.querySelector('[role="status"]')!.textContent).toMatch(/^Could not reach the release channel/);
  await act(async () => button('Try again')!.click());
  expect(calls()).toEqual(['look_for_update', 'look_for_update']);
});

// The start of the app does not wait for the window's code, and an update that goes in place takes this version's files with it.
test('the window is fetched before anyone asks for it, and never in a browser', async () => {
  const fetches = async () => {
    vi.resetModules();
    const { UpdateDialog } = await import('../src/lib/lazyPages');
    const prefetch = vi.spyOn(UpdateDialog, 'prefetch').mockImplementation(() => {});
    const { UpdateWindow } = await import('../src/shell/appUpdate');
    await act(async () => root.render(h(UpdateWindow)));
    return prefetch.mock.calls.length;
  };
  expect(await fetches()).toBe(1);
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  expect(await fetches()).toBe(0);
});

test('a menu offers the look with the version that runs, and the restart with the one that waits', async () => {
  app = { current: '0.1.6', answered: NOW, is: 'upToDate' };
  await open(({ useUpdateItem }) => () => {
    const item = useUpdateItem();
    return item && h('button', { onClick: item.run }, `${item.label} ${item.version}`);
  });
  const asked = vi.fn();
  window.addEventListener('krnl:check-for-updates', asked);
  await act(async () => button('Check for updates 0.1.6')!.click());
  window.removeEventListener('krnl:check-for-updates', asked);
  expect(asked).toHaveBeenCalledTimes(1);
  await says({ is: 'ready', version: '0.1.7' });
  await act(async () => button('Update now 0.1.7')!.click());
  expect(calls()).toEqual(['restart_to_update']);
});

test('the menu under a name has it, with the version that runs', async () => {
  app = { current: '0.1.6', answered: NOW, is: 'upToDate' };
  vi.doMock('../src/auth', () => ({ useAuth: () => ({ user: null, signOut: vi.fn() }) }));
  vi.resetModules();
  try {
    const { AccountMenu } = await import('../src/shell/AccountMenu');
    const { MemoryRouter } = await import('react-router');
    const data = { workspace: { _id: 'w1', name: 'Studio' }, me: { name: 'Priya', role: 'owner' }, projects: [] } as never;
    await act(async () => root.render(h(MemoryRouter, null, h(AccountMenu, { data, trigger: h('button'), children: 'Priya' }))));
    await act(async () => button('Priya')!.click());
    const row = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => /update/i.test(el.textContent!));
    expect(row()?.textContent).toBe('Check for updates 0.1.6');
    await says({ is: 'ready', version: '0.1.7' });
    expect(row()?.textContent).toBe('Update now 0.1.7');
  } finally {
    vi.doUnmock('../src/auth');
  }
});

test('the app sends the words this listens for, knows the same stages, and has the commands', () => {
  const native = (file: string) => readFileSync(join(process.cwd(), '../krnl/crates/krnl-desktop', file), 'utf8');
  expect(native('src/notice.rs')).toContain('detail: {{ kind: "update" }}');
  expect(native('src/menu.rs')).toContain("new Event('krnl:check-for-updates')");
  for (const command of ['update_status', 'look_for_update', 'restart_to_update']) {
    expect(native('src/main.rs')).toContain(`update::${command},`);
    expect(native('build.rs')).toContain(`"${command}"`);
    expect(native('src/update.rs')).toContain(`"allow-${command.replaceAll('_', '-')}"`);
  }
  // The names in the order of update.rs `Stage`, which its own test holds it to.
  for (const is of ['off', 'looking', 'upToDate', 'unreachable', 'downloading', 'asking', 'installing', 'putOff', 'refused', 'notFetched', 'failed', 'ready'])
    expect(native('src/update.rs')).toContain(`"${is}"`);
});
