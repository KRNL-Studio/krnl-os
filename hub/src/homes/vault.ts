/* Where a remote home's bearer token is kept: the OS keychain, through the desktop app's native side, bound to
   the home's address. Never in localStorage, and it never comes back to the page: the native side adds it to
   requests for that address only (krnl-desktop src/remote_homes.rs). A page script that misbehaves can use a
   saved home, but cannot read its token or send it anywhere else. Remote homes are a desktop feature, so a page
   without the native side has no vault. */
import { nativeError, type NativeBridge } from './native';
import type { WorkspaceHome } from './types';

export interface HomeVault {
  /** Sign in through the browser. Return the approving account's email once the grant is saved. */
  signIn: (home: WorkspaceHome, device: string) => Promise<string>;
  cancelSignIn: () => Promise<void>;
  /** Keep `token` for `home` (its authRef and address). Throws an Error whose message can be shown. */
  save: (home: WorkspaceHome, token: string) => Promise<void>;
  /** Use an invite's `code` on `home`'s server for this device's own token, and keep that token as `save`
   *  keeps one. Answers who the server signed in. Throws an Error whose message can be shown. */
  redeem: (home: WorkspaceHome, code: string, device: string) => Promise<Redeemed>;
  /** Keep a KRNL Cloud home (authMode `cloud`): its record names its workspace and holds no token. The device's
   *  KRNL Cloud account signs in to it. Throws an Error whose message can be shown. */
  saveCloud: (home: WorkspaceHome) => Promise<void>;
  /** Forget `home`'s token. The address is checked too: a token kept for another address is left alone. */
  forget: (home: WorkspaceHome) => Promise<void>;
  /** Whether a token is kept for this home at this address. */
  has: (home: WorkspaceHome) => Promise<boolean>;
}

/** Who an invite signed this device in as (remote_homes.rs `Redeemed`). */
export type Redeemed = { name: string; email: string; admin: boolean };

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
    signIn: async (home, device) => {
      try {
        return await bridge.invoke<string>('remote_home_sign_in', {
          authRef: refOf(home),
          endpoint: home.endpointUrl,
          device,
        });
      } catch (e) {
        throw new Error(nativeError(e));
      }
    },
    cancelSignIn: async () => {
      await bridge.invoke('remote_home_sign_in_cancel', {});
    },
    save: async (home, token) => {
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
    saveCloud: async (home) => {
      if (home.authMode !== 'cloud' || !home.cloudWorkspace) throw new Error('This is not a KRNL Cloud home.');
      try {
        await bridge.invoke('cloud_home_save', {
          authRef: refOf(home),
          endpoint: home.endpointUrl,
          workspace: home.cloudWorkspace,
        });
      } catch (e) {
        throw new Error(nativeError(e));
      }
    },
    redeem: async (home, code, device) => {
      try {
        return await bridge.invoke<Redeemed>('remote_home_redeem', {
          authRef: refOf(home),
          endpoint: home.endpointUrl,
          code: code.trim(),
          device,
        });
      } catch (e) {
        throw new Error(nativeError(e));
      }
    },
    forget: async (home) => {
      if (!home.authRef) return;
      try {
        await bridge.invoke('remote_home_forget', { authRef: home.authRef, endpoint: home.endpointUrl });
      } catch (e) {
        throw new Error(nativeError(e));
      }
    },
    has: async (home) => {
      if (!home.authRef) return false;
      try {
        const status = await bridge.invoke<{ saved?: boolean }>('remote_home_status', {
          authRef: home.authRef,
          endpoint: home.endpointUrl,
        });
        return status?.saved === true;
      } catch {
        return false;
      }
    },
  };
}

/** For a page without the native side: there is nowhere to keep a token. */
export function noVault(): HomeVault {
  const refuse = () => Promise.reject(new Error('Remote homes need the KRNL OS desktop app.'));
  return {
    signIn: refuse,
    cancelSignIn: refuse,
    save: refuse,
    saveCloud: refuse,
    redeem: refuse,
    forget: () => Promise.resolve(),
    has: () => Promise.resolve(false),
  };
}
