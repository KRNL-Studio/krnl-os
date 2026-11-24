import { createContext, useContext, useEffect, useSyncExternalStore } from 'react';
import type { ConvexReactClient } from '../backend/client';
import { restoreDesktopPlace } from '@/lib/desktopNavigation';
import type { HomeEnv } from './connection';
import type { HomeRegistry } from './registry';
import type { WorkspaceHome } from './types';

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

/** The history entry's home, kept beside the router's own state (`bindHistory`). */
export const HISTORY_HOME = 'krnlHome';

/** Open another home. Routes name one home's workspaces, so the app starts again at that home's own last place
 *  (or its root), never at a path from the home it leaves. It is a new history entry, so Back returns to the
 *  home left, where it was (`bindHistory`). */
export function switchHome(registry: HomeRegistry, id: string) {
  const from = registry.active().id;
  if (from === id) return;
  try {
    // The new entry is the new home's: the place the home left keeps its own key (rememberDesktopPlace).
    window.history.pushState({ [HISTORY_HOME]: id }, '', '/');
    restoreDesktopPlace(id);
  } catch {
    /* a page with no history (tests) */
  }
  registry.setActive(id);
}

let bound: HomeRegistry | null = null;
let patched = false;

/** Tag every history entry with the home it was made in, and keep Back and Forward in the home they belong
 *  to: an entry from another home opens that home again (the app remounts on it, at that place), or, for a
 *  home since removed, the open home's root. The router never sees a path from the wrong home. Call before
 *  the router starts; a later call moves the binding to another registry (tests). */
export function bindHistory(registry: HomeRegistry) {
  if (typeof window === 'undefined') return;
  bound = registry;
  const h = window.history;
  if (!patched) {
    patched = true;
    const push = h.pushState.bind(h);
    const replace = h.replaceState.bind(h);
    // An entry keeps a home it already names (switchHome's), and otherwise is the open home's.
    const tag = (state: unknown) => {
      const given = state && typeof state === 'object' ? (state as Record<string, unknown>) : {};
      const home = typeof given[HISTORY_HOME] === 'string' ? given[HISTORY_HOME] : (bound?.active().id ?? 'local');
      return { ...given, [HISTORY_HOME]: home };
    };
    h.pushState = (state: unknown, unused: string, url?: string | URL | null) => push(tag(state), unused, url);
    h.replaceState = (state: unknown, unused: string, url?: string | URL | null) => replace(tag(state), unused, url);
    // Capturing, and registered before any router: an entry from another home stops here.
    window.addEventListener(
      'popstate',
      (e) => {
        const home = (e.state as Record<string, unknown> | null)?.[HISTORY_HOME];
        const registry = bound;
        if (!registry || typeof home !== 'string' || home === registry.active().id) return;
        e.stopImmediatePropagation();
        if (registry.get(home)) registry.setActive(home);
        else replace({ [HISTORY_HOME]: registry.active().id }, '', '/');
      },
      { capture: true },
    );
  }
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
