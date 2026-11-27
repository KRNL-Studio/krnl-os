// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { listenForDesktopMenu, rememberDesktopPlace, restoreDesktopPlace, useSidebarBranch } from '../src/lib/desktopNavigation';

const enterDesktop = (windowLabel = 'main-0') =>
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: { windowLabel }, configurable: true });
const address = () => window.location.pathname + window.location.search + window.location.hash;
const place = '/w/workspace/p/project/chat/channel?m=thread#reply';

afterEach(() => {
  Reflect.deleteProperty(window, '__KRNL_LOCAL__');
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  vi.unstubAllGlobals();
});

test('a desktop launch at the root restores the workspace page with its search and fragment', () => {
  enterDesktop();
  rememberDesktopPlace(place);
  restoreDesktopPlace();
  expect(address()).toBe(place);
});

test('each window restores its own workspace page after relaunch', () => {
  const second = '/w/workspace/docs';
  enterDesktop('main-0');
  rememberDesktopPlace(place, 'local');
  enterDesktop('main-1');
  rememberDesktopPlace(second, 'local');

  enterDesktop('main-0');
  restoreDesktopPlace('local');
  expect(address()).toBe(place);
  window.history.replaceState(null, '', '/');
  enterDesktop('main-1');
  restoreDesktopPlace('local');
  expect(address()).toBe(second);
});

test('only the first window picks up the route saved before window labels', () => {
  localStorage.setItem('atlas.desktop.lastPlace', place);
  enterDesktop('main-1');
  restoreDesktopPlace();
  expect(address()).toBe('/');
  enterDesktop('main-0');
  restoreDesktopPlace();
  expect(address()).toBe(place);
});

test('the saved place does not override a direct link or the hosted start', () => {
  enterDesktop();
  rememberDesktopPlace(place);
  window.history.replaceState(null, '', '/w/workspace/inbox');
  restoreDesktopPlace();
  expect(address()).toBe('/w/workspace/inbox');
  Reflect.deleteProperty(window, '__KRNL_LOCAL__');
  window.history.replaceState(null, '', '/');
  restoreDesktopPlace();
  expect(address()).toBe('/');
});

test('only workspace paths on the same origin are restored', () => {
  enterDesktop();
  for (const path of ['//elsewhere.example/w/workspace/inbox', '/w/../connect/mcp']) {
    rememberDesktopPlace(path);
    restoreDesktopPlace();
    expect(address()).toBe('/');
  }
});

test('native menu events act in the desktop and stop after the workspace unmounts', () => {
  const settings = vi.fn();
  const commands = vi.fn();
  const open = (event: string) => window.dispatchEvent(new Event(event));
  expect(listenForDesktopMenu(settings, commands)).toBeUndefined();
  open('krnl:open-settings');
  expect(settings).not.toHaveBeenCalled();
  enterDesktop();
  const unsubscribe = listenForDesktopMenu(settings, commands)!;
  try {
    open('krnl:open-settings');
    open('krnl:open-command-menu');
    expect(settings).toHaveBeenCalledOnce();
    expect(commands).toHaveBeenCalledOnce();
  } finally {
    unsubscribe();
  }
  open('krnl:open-settings');
  expect(settings).toHaveBeenCalledOnce();
});

test('native Settings leaves an active modal open and works again after it closes', () => {
  enterDesktop();
  const sheet = document.createElement('div');
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('data-open', '');
  sheet.textContent = 'Map CSV columns';
  document.body.append(sheet);
  const settings = vi.fn(() => sheet.remove());
  const unsubscribe = listenForDesktopMenu(settings, vi.fn())!;
  try {
    window.dispatchEvent(new Event('krnl:open-settings'));
    expect(sheet.isConnected).toBe(true);
    expect(settings).not.toHaveBeenCalled();
    sheet.remove();
    window.dispatchEvent(new Event('krnl:open-settings'));
    expect(settings).toHaveBeenCalledOnce();
  } finally {
    unsubscribe();
    sheet.remove();
  }
});

test.each(['project', 'folder'] as const)(
  'a desktop %s keeps its open state when remounted away from it',
  async (kind) => {
    enterDesktop();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    function Branch() {
      const [open, setOpen] = useSidebarBranch(kind, 'id', false);
      return createElement('button', { 'onClick': () => setOpen(!open), 'aria-expanded': open });
    }
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(() => root.render(createElement(Branch)));
      expect(host.querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
      await act(() => host.querySelector('button')?.click());
      await act(() => root.render(createElement(Branch, { key: 'reopened' })));
      expect(host.querySelector('button')?.getAttribute('aria-expanded')).toBe('true');
      await act(() => host.querySelector('button')?.click());
      await act(() => root.render(createElement(Branch, { key: 'closed' })));
      expect(host.querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
    } finally {
      await act(() => root.unmount());
    }
  },
);
