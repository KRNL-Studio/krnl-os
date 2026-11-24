import { createContext, useContext, useSyncExternalStore } from 'react';
import type { ConvexReactClient } from '../backend/client';
import { rememberDesktopPlace } from '@/lib/desktopNavigation';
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

/** Open another home. Routes name one home's workspaces, so the app starts again at its root. */
export function switchHome(registry: HomeRegistry, id: string) {
  if (registry.active().id === id) return;
  try {
    window.history.replaceState(null, '', '/');
  } catch {
    /* a page with no history (tests) */
  }
  rememberDesktopPlace('/');
  registry.setActive(id);
}
