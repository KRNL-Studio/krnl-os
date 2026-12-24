/* One home's connection: the backend client for it, and, for a remote home, whether this page may use it:
   a token saved for its address that the server still accepts. */
import { ConvexReactClient } from '../backend/client';
import { takeFirstAsk } from '../lib/firstAsk';
import { nativeBridge, type NativeBridge } from './native';
import { createHomeRegistry, type HomeRegistry } from './registry';
import { testConnection } from './probe';
import { HOME_BEARER, nativeTransport, type HomeTransport } from './transport';
import { isRemote, type WorkspaceHome } from './types';
import { keychainVault, noVault, type HomeVault } from './vault';

export type HomeEnv = {
  bridge: NativeBridge | null;
  vault: HomeVault;
  /** The Local home's API base (VITE_ATLAS_API_URL). */
  apiBase: string;
};

/** Whether this page offers remote homes: only the desktop app's own window, which has the native side that
 *  keeps tokens and reaches other servers. The hosted web app and a hosted core's pages never show them. */
export function homesEnabled(): boolean {
  return nativeBridge() !== null;
}

export function createHomeEnv(bridge: NativeBridge | null = nativeBridge()): HomeEnv {
  return {
    bridge,
    vault: bridge ? keychainVault(bridge) : noVault(),
    apiBase: import.meta.env.VITE_ATLAS_API_URL || '',
  };
}

let shared: { registry: HomeRegistry; env: HomeEnv } | null = null;
/** The page's homes and where their secrets are kept, made once. */
export function pageHomes() {
  shared ??= { registry: createHomeRegistry(), env: createHomeEnv() };
  return shared;
}

export function transportFor(home: WorkspaceHome, env: HomeEnv): HomeTransport | null {
  if (!isRemote(home) || !env.bridge) return null;
  return nativeTransport(home, env.bridge);
}

/** A new client for `home`. Local is exactly the client the app always had. */
export function clientFor(home: WorkspaceHome, env: HomeEnv): ConvexReactClient {
  const transport = transportFor(home, env);
  if (transport) return new ConvexReactClient('', { transport });
  // The page's first script asked the page's own origin.
  return new ConvexReactClient(env.apiBase, { asked: env.apiBase ? undefined : takeFirstAsk() });
}

/* ------------------------------------------------------------ a remote home's sign-in */

export type RemoteAuthState =
  | { status: 'checking' }
  | { status: 'ready' }
  /** No token is saved on this device for this home's address. */
  | { status: 'needs-token' }
  /** A KRNL Cloud home, and this device is not signed in to KRNL Cloud (or the account no longer reaches it). */
  | { status: 'needs-cloud'; message: string }
  /** A token is saved, and the server refused it: it was revoked or replaced. */
  | { status: 'auth-invalid'; message: string }
  /** The server did not answer, so the token could not be checked. */
  | { status: 'offline'; message: string }
  | { status: 'needs-browser' };

export interface RemoteAuth {
  get: () => RemoteAuthState;
  subscribe: (listener: () => void) => () => void;
  /** Ask again: is a token saved, and does the server take it? */
  check: () => Promise<RemoteAuthState>;
  /** For the backend client: a stand-in the transport replaces with the real bearer, or null. A forced
   *  refresh (the client's answer to a 401) checks the token with the server again, so a revoked one opens
   *  the gate instead of failing every request. */
  fetchAccessToken: (args: { forceRefreshToken: boolean }) => Promise<string | null>;
}

const SIGN_IN_CLOUD = 'Sign in to KRNL Cloud on this device to open this home.';

export function remoteAuth(home: WorkspaceHome, env: HomeEnv): RemoteAuth {
  let state: RemoteAuthState = { status: 'checking' };
  const listeners = new Set<() => void>();
  const set = (next: RemoteAuthState) => {
    if (JSON.stringify(next) === JSON.stringify(state)) return state;
    state = next;
    for (const l of [...listeners]) l();
    return state;
  };
  let running: Promise<RemoteAuthState> | null = null;
  const check = (): Promise<RemoteAuthState> =>
    (running ??= (async () => {
      try {
        const cloud = home.authMode === 'cloud';
        const browser = home.authMode === 'workos';
        if (!home.authRef || !(await env.vault.has(home)))
          return set(
            browser
              ? { status: 'needs-browser' }
              : cloud
                ? { status: 'needs-cloud', message: SIGN_IN_CLOUD }
                : { status: 'needs-token' },
          );
        // The token is saved: does the server still take it? Asked with the saved token, on the native side.
        const probe = await testConnection({ endpointUrl: home.endpointUrl, authRef: home.authRef }, env);
        if (probe.ok) return set({ status: 'ready' });
        if (probe.kind === 'auth')
          return set(
            browser
              ? { status: 'needs-browser' }
              : cloud
                ? { status: 'needs-cloud', message: probe.message }
                : { status: 'auth-invalid', message: probe.message },
          );
        return set({ status: 'offline', message: probe.message });
      } finally {
        running = null;
      }
    })());
  return {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check,
    fetchAccessToken: async ({ forceRefreshToken }) => {
      const next = forceRefreshToken || state.status !== 'ready' ? await check() : state;
      return next.status === 'ready' ? HOME_BEARER : null;
    },
  };
}
