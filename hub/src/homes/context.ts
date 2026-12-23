import { createContext, useContext, useEffect, useSyncExternalStore } from 'react';
import type { ConvexReactClient } from '../backend/client';
import { restoreDesktopPlace } from '@/lib/desktopNavigation';
import type { HomeEnv } from './connection';
import { isLocalOnlyPath } from './localOnly';
import type { HomeRegistry } from './registry';
import { HISTORY_HOME, LOCAL_HOME_ID, type WorkspaceHome } from './types';

export type HomesValue = {
  registry: HomeRegistry;
  env: HomeEnv;
  /** The open home, and the client that talks to it. */
  home: WorkspaceHome;
  client: ConvexReactClient;
};

export const HomesContext = createContext<HomesValue | null>(null);

/** The homes, when the app runs inside HomesRoot; null in a build or screen without them. */
export function useHomesContext(): HomesValue | null {
  return useContext(HomesContext);
}

export function useHomeList(registry: HomeRegistry): readonly WorkspaceHome[] {
  return useSyncExternalStore(registry.subscribe, registry.list, registry.list);
}

export function useActiveHome(registry: HomeRegistry): WorkspaceHome {
  return useSyncExternalStore(registry.subscribe, registry.active, registry.active);
}

export { HISTORY_HOME };

/** Open another home. Routes name one home's workspaces, so the app starts again at that home's own last place
 *  (or its root), never at a path from the home it leaves. It is a new history entry, so Back returns to the
 *  home left, where it was (`bindHistory`). */
export function switchHome(registry: HomeRegistry, id: string, workspace?: string) {
  if (!workspace && registry.active().id === id) return;
  // Opening one workspace of the other home (the sidebar's list of every home's workspaces): its Today.
  openPlace(registry, id, workspace && /^[A-Za-z0-9_-]{1,64}$/.test(workspace) ? `/w/${workspace}/today` : '/');
}

/** Open a home at one of its own places. */
export function openPlace(registry: HomeRegistry, id: string, path: string) {
  if (registry.active().id === id) {
    // The home that is open: its router follows the address, as it does for Back.
    if (path === window.location.pathname + window.location.search + window.location.hash) return;
    window.history.pushState({ [HISTORY_HOME]: id }, '', path);
    window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
    return;
  }
  try {
    // The new entry is the new home's: the place the home left keeps its own key (rememberDesktopPlace).
    window.history.pushState({ [HISTORY_HOME]: id }, '', path);
    if (path === '/') restoreDesktopPlace(id);
  } catch {
    /* a page with no history (tests) */
  }
  registry.setActive(id);
}

/** Sign out on the core and forget this computer's credentials. Keep the home for next time. */
export async function signOutHome({ registry, env }: Pick<HomesValue, 'registry' | 'env'>, home = registry.active()) {
  if (home.authMode !== 'workos') return;
  await env.vault.forget(home);
  if (registry.active().id === home.id) switchHome(registry, LOCAL_HOME_ID);
}

let bound: HomeRegistry | null = null;
let patched = false;

const pathOf = (url: string | URL | null | undefined) => {
  if (url === undefined || url === null) return window.location.pathname;
  try {
    return new URL(url, window.location.href).pathname;
  } catch {
    return window.location.pathname;
  }
};

/** Tag every history entry with the home it was made in, and keep Back and Forward in the home they belong
 *  to: an entry from another home opens that home again (the app remounts on it, at that place), and one
 *  from a home since removed becomes the open home's root, which the mounted router is told of. The router
 *  never sees a path from the wrong home. A page only the Local home shows (localOnly.ts, the MCP review)
 *  opens Local, however it is reached: a load, a link, Back. Call before the router starts; a later call
 *  moves the binding to another registry (tests). */
export function bindHistory(registry: HomeRegistry) {
  if (typeof window === 'undefined') return;
  bound = registry;
  const h = window.history;
  if (!patched) {
    patched = true;
    const push = h.pushState.bind(h);
    const replace = h.replaceState.bind(h);
    // An entry keeps a home it already names (switchHome's), a Local-only page is Local's, and any other
    // entry is the open home's.
    const tag = (state: unknown, url: string | URL | null | undefined) => {
      const given = state && typeof state === 'object' ? (state as Record<string, unknown>) : {};
      const home = isLocalOnlyPath(pathOf(url))
        ? LOCAL_HOME_ID
        : typeof given[HISTORY_HOME] === 'string'
          ? given[HISTORY_HOME]
          : (bound?.active().id ?? LOCAL_HOME_ID);
      return { ...given, [HISTORY_HOME]: home };
    };
    // A link to a Local-only page from a remote home: the entry is Local's, and Local opens on it.
    const follow = (entry: Record<string, unknown>) => {
      const home = entry[HISTORY_HOME];
      if (bound && home === LOCAL_HOME_ID && bound.active().id !== LOCAL_HOME_ID) bound.setActive(LOCAL_HOME_ID);
    };
    h.pushState = (state: unknown, unused: string, url?: string | URL | null) => {
      const entry = tag(state, url);
      push(entry, unused, url);
      follow(entry);
    };
    h.replaceState = (state: unknown, unused: string, url?: string | URL | null) => {
      const entry = tag(state, url);
      replace(entry, unused, url);
      follow(entry);
    };
    // Capturing, and registered before any router: an entry from another home stops here.
    window.addEventListener(
      'popstate',
      (e) => {
        const given = e.state as Record<string, unknown> | null;
        const home = isLocalOnlyPath(window.location.pathname) ? LOCAL_HOME_ID : given?.[HISTORY_HOME];
        const registry = bound;
        if (!registry || typeof home !== 'string' || home === registry.active().id) return;
        if (registry.get(home)) {
          // The app remounts on that home, and its new router reads this entry.
          e.stopImmediatePropagation();
          registry.setActive(home);
          return;
        }
        // A home since removed: this entry becomes the open home's root, and the router hears of it as it
        // would of any Back, so the mounted app follows the address rather than keeping a stale page.
        replace({ ...given, [HISTORY_HOME]: registry.active().id }, '', '/');
      },
      { capture: true },
    );
  }
  // A page only Local shows, loaded in a window that had a remote home open (the desktop app's MCP handoff).
  if (isLocalOnlyPath(window.location.pathname) && registry.active().id !== LOCAL_HOME_ID)
    registry.setActive(LOCAL_HOME_ID);
  const state = h.state as Record<string, unknown> | null;
  if (typeof state?.[HISTORY_HOME] !== 'string') h.replaceState(state, '');
}

/* ------------------------------------------------------------ where the switcher is */

/* The sidebar's switcher docks there while a workspace is open. Anywhere else (a home's gate, onboarding, an
   error, an empty home) HomesRoot shows one of its own, so another home is always one click away. */
let docked = 0;
const dockListeners = new Set<() => void>();
const dockChanged = () => {
  for (const l of [...dockListeners]) l();
};

/** Mark the sidebar's switcher as shown while the calling component is mounted. */
export function useDockSwitcher(active: boolean) {
  useEffect(() => {
    if (!active) return;
    docked++;
    dockChanged();
    return () => {
      docked--;
      dockChanged();
    };
  }, [active]);
}

/** Whether a switcher is docked in the sidebar now. */
export function useSwitcherDocked(): boolean {
  return useSyncExternalStore(
    (l) => {
      dockListeners.add(l);
      return () => dockListeners.delete(l);
    },
    () => docked > 0,
    () => false,
  );
}
