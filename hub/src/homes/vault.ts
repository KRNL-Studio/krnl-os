/* Where a remote home's bearer token is kept. Never in localStorage.

   On the desktop the token goes to the OS keychain through the native side, bound to the home's address,
   and it never comes back to the page: the native side adds it to requests for that address only
   (krnl-desktop src/remote_homes.rs). A page script that misbehaves can use a saved home, but cannot read
   its token or send it anywhere else.

   On the web there is no keychain, so the token stays in this page's memory and is gone on reload; a
   WorkOS home signs in with the server's own session cookie instead (session.ts). */
import { nativeError, type NativeBridge } from './native';
import type { WorkspaceHome } from './types';

export interface HomeVault {
  readonly kind: 'keychain' | 'memory';
  save(home: WorkspaceHome, token: string): Promise<void>;
  forget(authRef: string): Promise<void>;
  has(authRef: string): Promise<boolean>;
}

/** A memory vault can hand its token to the page's own transport; a keychain vault never can. */
export interface MemoryVault extends HomeVault {
  readonly kind: 'memory';
  tokenFor(home: WorkspaceHome): string | null;
}

const TOKEN = /^[A-Za-z0-9\-._~+/]+=*$/;

export function checkToken(token: string): string {
  const t = token.trim();
  if (!t) throw new Error('Paste the bearer token for this server.');
  if (t.length < 16) throw new Error('This token is too short to be a KRNL OS server token.');
  if (t.length > 4096 || !TOKEN.test(t)) throw new Error('This token has characters a bearer token cannot have.');
  return t;
}

function refOf(home: WorkspaceHome): string {
  if (!home.authRef) throw new Error('This home keeps no secret.');
  return home.authRef;
}

export function keychainVault(bridge: NativeBridge): HomeVault {
  return {
    kind: 'keychain',
    async save(home, token) {
      try {
        await bridge.invoke('remote_home_save', {
          authRef: refOf(home),
          endpoint: home.endpointUrl,
          token: checkToken(token),
        });
      } catch (e) {
        throw new Error(nativeError(e));
      }
    },
    async forget(authRef) {
      try {
        await bridge.invoke('remote_home_forget', { authRef });
      } catch (e) {
        throw new Error(nativeError(e));
      }
    },
    async has(authRef) {
      try {
        const status = await bridge.invoke<{ saved?: boolean }>('remote_home_status', { authRef });
        return status?.saved === true;
      } catch {
        return false;
      }
    },
  };
}

export function memoryVault(): MemoryVault {
  const held = new Map<string, { endpoint: string; token: string }>();
  return {
    kind: 'memory',
    async save(home, token) {
      held.set(refOf(home), { endpoint: home.endpointUrl, token: checkToken(token) });
    },
    async forget(authRef) {
      held.delete(authRef);
    },
    async has(authRef) {
      return held.has(authRef);
    },
    tokenFor(home) {
      const kept = home.authRef ? held.get(home.authRef) : undefined;
      // A token is only ever given for the address it was saved with.
      return kept && kept.endpoint === home.endpointUrl ? kept.token : null;
    },
  };
}
