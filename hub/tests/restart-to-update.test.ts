// @vitest-environment happy-dom
// The desktop app has put a new version in place, and the sidebar offers the restart that starts it (krnl-desktop update.rs).
import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { APP_NOTICE } from '../src/shell/appNotices';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
let waiting: string | null;
const invoke = vi.fn(async (command: string) => (command === 'installed_update' ? waiting : null));

/** The row as the sidebar draws it, from a page that has just been opened. */
async function open() {
  vi.resetModules();
  const { RestartToUpdate, useInstalledUpdate } = await import('../src/shell/restartToUpdate');
  const Foot = () => {
    const version = useInstalledUpdate();
    return version ? createElement(RestartToUpdate, { version }) : null;
  };
  await act(async () => root.render(createElement(StrictMode, null, createElement(Foot))));
}

beforeEach(() => {
  waiting = null;
  invoke.mockClear();
  Object.assign(window, { __KRNL_LOCAL__: { windowLabel: 'main-0' }, __TAURI_INTERNALS__: { invoke } });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  Reflect.deleteProperty(window, '__KRNL_LOCAL__');
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
});

const button = () => host.querySelector('button');
const installed = () => act(async () => void window.dispatchEvent(new CustomEvent(APP_NOTICE, { detail: { kind: 'update' } })));

test('a window opened after the update offers the restart, and pressing it restarts', async () => {
  waiting = '0.1.5';
  await open();
  expect(button()?.textContent).toBe('Update now');
  expect(button()?.getAttribute('aria-label')).toBe('Update now. KRNL OS restarts into 0.1.5');
  await act(async () => button()!.click());
  expect(invoke).toHaveBeenLastCalledWith('restart_to_update', undefined);
});

test('a window that was already open offers it once the app says an update is in', async () => {
  await open();
  expect(button()).toBeNull();
  waiting = '0.1.5';
  await installed();
  expect(button()).not.toBeNull();
});

test('nothing is offered with no update, in a browser, or by an app that has no such command', async () => {
  await open();
  await installed();
  expect(button()).toBeNull();
  invoke.mockRejectedValueOnce('Command installed_update not found');
  await installed();
  expect(button()).toBeNull();
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  waiting = '0.1.5';
  await installed();
  expect(button()).toBeNull();
});

test('the app sends the words this listens for, and has both commands', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const native = (file: string) => readFileSync(join(process.cwd(), '../krnl/crates/krnl-desktop', file), 'utf8');
  expect(native('src/notice.rs')).toContain('detail: {{ kind: "update" }}');
  for (const command of ['installed_update', 'restart_to_update']) {
    expect(native('src/main.rs')).toContain(`update::${command},`);
    expect(native('build.rs')).toContain(`"${command}"`);
  }
});
