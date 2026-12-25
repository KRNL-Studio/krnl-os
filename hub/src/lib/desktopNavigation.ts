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

/** Where this window was in `homeId`, or null: it was in none of its workspaces yet. */
function lastPlace(homeId?: string): URL | null {
  const { origin } = window.location;
  const key = homeScopedKey(LAST_PLACE, homeId);
  const label = desktopWindowLabel();
  // Before routes had window labels, only one place was saved. Give it to the first window on upgrade.
  const saved = (label ? read(`${key}.${label}`) : null) ?? (!label || label === 'main-0' ? read(key) : null);
  if (!saved?.startsWith('/w/')) return null;
  const place = new URL(saved, origin);
  return place.origin === origin && /^\/w\/[^/]+\/.+/.test(place.pathname) ? place : null;
}

/** Restore `homeId`'s place before its router starts: at boot, and when a home is opened. */
export function restoreDesktopPlace(homeId?: string) {
  const { pathname, search, hash } = window.location;
  if (pathname !== '/' || search || hash) return;
  const place = lastPlace(homeId);
  if (place) window.history.replaceState(window.history.state, '', place.href);
}

/** The path this window was at in `homeId`, when that is in `workspace`. */
export function desktopPlaceIn(workspace: string, homeId?: string): string | undefined {
  const place = lastPlace(homeId);
  return place?.pathname.startsWith(`/w/${workspace}/`) ? place.pathname + place.search + place.hash : undefined;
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
