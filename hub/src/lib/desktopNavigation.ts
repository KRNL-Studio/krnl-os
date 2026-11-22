import { useEffect, useState } from 'react';
import { modalOpen } from './keys';

const LAST_PLACE = 'atlas.desktop.lastPlace';
const inDesktop = () => typeof window !== 'undefined' && '__KRNL_LOCAL__' in window;

function read(key: string) {
  if (!inDesktop()) return null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  if (!inDesktop()) return;
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Storage may be unavailable. */
  }
}

export function rememberDesktopPlace(path: string) {
  write(LAST_PLACE, path);
}

/** Restore once at boot, before the router starts at the window's launch URL. */
export function restoreDesktopPlace() {
  const { pathname, search, hash, origin } = window.location;
  if (pathname !== '/' || search || hash) return;
  const saved = read(LAST_PLACE);
  if (!saved?.startsWith('/w/')) return;
  const next = new URL(saved, origin);
  if (next.origin === origin && /^\/w\/[^/]+\/.+/.test(next.pathname)) {
    window.history.replaceState(window.history.state, '', next.href);
  }
}

export function listenForDesktopMenu(openSettings: () => void, openCommands?: () => void) {
  if (!inDesktop()) return;
  // Workspace Settings takes precedence while its shell is mounted. Outside that shell, the
  // app's Settings destination can load even when a profile has no workspace or its API is paused.
  const capture = !!openCommands;
  const settings = (event: Event) => {
    if (capture) event.stopImmediatePropagation();
    if (!modalOpen()) openSettings();
  };
  window.addEventListener('krnl:open-settings', settings, capture);
  if (openCommands) window.addEventListener('krnl:open-command-menu', openCommands);
  return () => {
    window.removeEventListener('krnl:open-settings', settings, capture);
    if (openCommands) window.removeEventListener('krnl:open-command-menu', openCommands);
  };
}

export function useSidebarBranch(kind: 'project' | 'folder', id: string, here: boolean) {
  const key = `atlas.desktop.${kind}.${id}.open`;
  const [open, setOpen] = useState(() => here || read(key) === '1');
  useEffect(() => {
    if (!here) return;
    setOpen(true);
    write(key, '1');
  }, [here, key]);
  const changeOpen = (next: boolean) => {
    setOpen(next);
    write(key, next ? '1' : '0');
  };
  return [open, changeOpen] as const;
}
