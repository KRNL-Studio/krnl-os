/* One home's connection: the backend client for it, and, for a remote home, whether this page may use it
   (a saved token, or a session with the server). */
import { ConvexReactClient } from '../backend/client';
import { nativeBridge, type NativeBridge } from './native';
import { createHomeRegistry, type HomeRegistry } from './registry';
import { homeSession, type HomeSession } from './session';
import { directTransport, HOME_BEARER, nativeTransport, type HomeTransport } from './transport';
import { isRemote, type WorkspaceHome } from './types';
import { keychainVault, memoryVault, type HomeVault, type MemoryVault } from './vault';

export type HomeEnv = {
  bridge: NativeBridge | null;
  vault: HomeVault;
  /** This page's sessions with WorkOS homes, by home id. Memory only. */
  sessions: Map<string, HomeSession>;
  /** The Local home's API base (VITE_ATLAS_API_URL). */
  apiBase: string;
};

/** Whether this build offers remote homes: the desktop bundle (its window, or a hosted core's pages). */
export function homesEnabled(): boolean {
  return import.meta.env.VITE_KRNL_HOMES === '1' || (typeof window !== 'undefined' && '__KRNL_LOCAL__' in window);
}

export function createHomeEnv(bridge: NativeBridge | null = nativeBridge()): HomeEnv {
  return {
    bridge,
    vault: bridge ? keychainVault(bridge) : memoryVault(),
    sessions: new Map(),
    apiBase: import.meta.env.VITE_ATLAS_API_URL || '',
  };
}

let shared: { registry: HomeRegistry; env: HomeEnv } | null = null;
/** The page's homes and where their secrets are kept, made once. */
export function pageHomes() {
  shared ??= { registry: createHomeRegistry(), env: createHomeEnv() };
  return shared;
}

export function sessionFor(home: WorkspaceHome, env: HomeEnv): HomeSession {
  let s = env.sessions.get(home.id);
  if (!s) env.sessions.set(home.id, (s = homeSession(home)));
  return s;
}

export function transportFor(home: WorkspaceHome, env: HomeEnv): HomeTransport | null {
  if (!isRemote(home)) return null;
  if (env.bridge) return nativeTransport(home, env.bridge);
  if (home.authMode === 'workos') return directTransport(home, { kind: 'session', session: sessionFor(home, env) });
  return directTransport(home, { kind: 'token', vault: env.vault as MemoryVault });
}

/** A new client for `home`. Local is exactly the client the app always had. */
export function clientFor(home: WorkspaceHome, env: HomeEnv): ConvexReactClient {
  const transport = transportFor(home, env);
  return transport ? new ConvexReactClient('', { transport }) : new ConvexReactClient(env.apiBase);
}

/* ------------------------------------------------------------ a remote home's sign-in */

export type RemoteAuthState =
  | { status: 'checking' }
  | { status: 'ready' }
  | { status: 'needs-token' }
  | { status: 'signed-out'; signInUrl: string }
  | { status: 'unsupported'; message: string };

export interface RemoteAuth {
  get: () => RemoteAuthState;
  subscribe: (listener: () => void) => () => void;
  check: () => Promise<RemoteAuthState>;
  /** For the backend client: a stand-in the transport replaces with the real bearer, or null. */
  fetchAccessToken: (args: { forceRefreshToken: boolean }) => Promise<string | null>;
}

export function remoteAuth(home: WorkspaceHome, env: HomeEnv): RemoteAuth {
  let state: RemoteAuthState = { status: 'checking' };
  const listeners = new Set<() => void>();
  const set = (next: RemoteAuthState) => {
    if (JSON.stringify(next) === JSON.stringify(state)) return state;
    state = next;
    for (const l of [...listeners]) l();
    return state;
  };
  const check = async (force = false): Promise<RemoteAuthState> => {
    if (home.authMode === 'workos') {
      if (env.bridge)
        return set({
          status: 'unsupported',
          message: `Signing in to a WorkOS home from the desktop app is not ready yet. Open ${home.endpointUrl} in your browser, or connect with a bearer token.`,
        });
      const session = sessionFor(home, env);
      const token = await session.token(force);
      return set(token ? { status: 'ready' } : { status: 'signed-out', signInUrl: session.signInUrl() });
    }
    const saved = home.authRef ? await env.vault.has(home.authRef) : false;
    return set(saved ? { status: 'ready' } : { status: 'needs-token' });
  };
  return {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check: () => check(false),
    fetchAccessToken: async ({ forceRefreshToken }) => {
      const next = forceRefreshToken || state.status !== 'ready' ? await check(forceRefreshToken) : state;
      return next.status === 'ready' ? HOME_BEARER : null;
    },
  };
}
