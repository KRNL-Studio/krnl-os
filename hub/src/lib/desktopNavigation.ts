import { useEffect, useState } from 'react';
import { modalOpen } from './keys';
import { desktopWindowLabel } from '@/homes/native';
import { homeScopedKey, saveHomeItem } from '@/homes/scope';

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
    saveHomeItem(localStorage, key, value);
  } catch {
    /* Storage may be unavailable. */
  }
}

/** Where this window was in this home. A route names one home's workspaces. */
export function rememberDesktopPlace(path: string, homeId?: string) {
  const key = homeScopedKey(LAST_PLACE, homeId);
  const label = desktopWindowLabel();
  write(label ? `${key}.${label}` : key, path);
}

/** Restore `homeId`'s place before its router starts: at boot, and when a home is opened. */
export function restoreDesktopPlace(homeId?: string) {
  const { pathname, search, hash, origin } = window.location;
  if (pathname !== '/' || search || hash) return;
  const key = homeScopedKey(LAST_PLACE, homeId);
  const label = desktopWindowLabel();
  // Before routes had window labels, only one place was saved. Give it to the first window on upgrade.
  const saved = (label ? read(`${key}.${label}`) : null) ?? (!label || label === 'main-0' ? read(key) : null);
  if (!saved?.startsWith('/w/')) return;
  const next = new URL(saved, origin);
  if (next.origin === origin && /^\/w\/[^/]+\/.+/.test(next.pathname)) {
    window.history.replaceState(window.history.state, '', next.href);
  }
}

export function listenForDesktopMenu(openSettings: () => void, openCommands: () => void) {
  if (!inDesktop()) return;
  const settings = () => { if (!modalOpen()) openSettings(); };
  window.addEventListener('krnl:open-settings', settings);
  window.addEventListener('krnl:open-command-menu', openCommands);
  return () => {
    window.removeEventListener('krnl:open-settings', settings);
    window.removeEventListener('krnl:open-command-menu', openCommands);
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
