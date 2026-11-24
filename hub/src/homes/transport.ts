/* How the backend client (src/backend/client.ts) reaches one home. Every request the app makes to a home
   goes through its transport: /api/rpc, the realtime pass, file uploads, presence's farewell.

   - Local: `fetch` on the page's own origin (or VITE_ATLAS_API_URL), exactly as before homes existed.
   - Remote on the web: `fetch` to the home's https origin, with the token from memory or the session's
     access token.
   - Remote on the desktop: the native side sends the request (krnl-desktop src/remote_homes.rs). The local
     core's Content-Security-Policy lets the page connect to its own origin only, and the token stays in the
     keychain, so the page never holds it.

   A remote transport always drops any Authorization or Cookie header it is handed and sets its own, so the
   local core's launch token can never reach another server. */
import type { WebSocketLikeConstructor } from '@supabase/realtime-js';
import { bodyBytes, fromBase64, nativeError, toBase64, type NativeBridge } from './native';
import { nativeSocketClass } from './nativeSocket';
import type { HomeSession } from './session';
import type { MemoryVault } from './vault';
import type { WorkspaceHome } from './types';

export type RealtimeTarget = { url: string; key: string; transport?: WebSocketLikeConstructor };

export interface HomeTransport {
  readonly homeId: string;
  /** Whether this is a remote home: its links are resolved against `origin`. */
  readonly remote: boolean;
  /** The origin relative links (`/api/storage/...`) belong to. Empty for the page's own. */
  readonly origin: string;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /** Where Realtime connects, or null to use the build's own settings. */
  realtime(): RealtimeTarget | null;
}

/** What a client sends as its bearer to a remote home. The transport replaces it with the real one. */
export const HOME_BEARER = 'krnl-home-bearer';

/** Paths a remote home is asked for. Anything else is refused before it leaves the page. The native side
 *  checks the same list again (remote_homes.rs `api_path`). */
const REMOTE_PATH = /^\/(api\/[^?#]*|healthz|realtime\/v1\/api\/broadcast)(\?[^#]*)?$/;

export function remotePath(path: string): string {
  if (path.includes('\\') || /(^|\/)\.\.?(\/|$|\?)/.test(path) || !REMOTE_PATH.test(path))
    throw new TypeError(`Not a path the app asks a home for: ${path}`);
  return path;
}

/** A path on this home from a path or from an absolute link on its own origin. */
export function pathOn(origin: string, target: string): string {
  if (target.startsWith('/') && !target.startsWith('//')) return target;
  const url = new URL(target);
  if (url.origin !== origin) throw new TypeError(`Not a link on this home: ${url.origin}`);
  return url.pathname + url.search;
}

function headersWithout(init: RequestInit | undefined): Headers {
  const headers = new Headers(init?.headers);
  headers.delete('authorization');
  headers.delete('cookie');
  return headers;
}

export function localTransport(base = ''): HomeTransport {
  const root = base.replace(/\/+$/, '');
  return {
    homeId: 'local',
    remote: false,
    origin: '',
    fetch: (path, init) => fetch(path.startsWith('/') ? `${root}${path}` : path, init),
    realtime: () => null,
  };
}

const wsOf = (origin: string) => origin.replace(/^http/, 'ws');

export type DirectAuth = { kind: 'token'; vault: MemoryVault } | { kind: 'session'; session: HomeSession };

/** A remote home reached from a web page, straight over https. */
export function directTransport(
  home: WorkspaceHome,
  auth: DirectAuth,
  fetcher: typeof fetch = (...a) => fetch(...a),
): HomeTransport {
  return {
    homeId: home.id,
    remote: true,
    origin: home.endpointUrl,
    async fetch(target, init) {
      const path = remotePath(pathOn(home.endpointUrl, target));
      const headers = headersWithout(init);
      const bearer = auth.kind === 'token' ? auth.vault.tokenFor(home) : await auth.session.token(false);
      if (bearer) headers.set('authorization', `Bearer ${bearer}`);
      return fetcher(`${home.endpointUrl}${path}`, {
        ...init,
        headers,
        mode: 'cors',
        // The session's cookie is the server's own; a token home sends nothing ambient.
        credentials: auth.kind === 'session' ? 'include' : 'omit',
        redirect: 'error',
      });
    },
    realtime: () => ({ url: wsOf(home.endpointUrl), key: 'local' }),
  };
}

type NativeAnswer = { status: number; headers: [string, string][]; body: string };

/** A remote home reached from the desktop app, through its native side. */
export function nativeTransport(home: WorkspaceHome, bridge: NativeBridge): HomeTransport {
  const authRef = home.authRef;
  return {
    homeId: home.id,
    remote: true,
    origin: home.endpointUrl,
    async fetch(target, init) {
      if (!authRef) throw new TypeError('This home has no saved sign-in.');
      const path = remotePath(pathOn(home.endpointUrl, target));
      const headers = headersWithout(init);
      const bytes = await bodyBytes(init?.body);
      const signal = init?.signal;
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      const sent = bridge.invoke<NativeAnswer>('remote_home_fetch', {
        authRef,
        method: (init?.method ?? 'GET').toUpperCase(),
        path,
        headers: [...headers.entries()],
        body: bytes ? toBase64(bytes) : null,
      });
      let answer: NativeAnswer;
      try {
        answer = await (signal
          ? Promise.race([
              sent,
              new Promise<never>((_, reject) =>
                signal.addEventListener(
                  'abort',
                  () =>
                    reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')),
                  { once: true },
                ),
              ),
            ])
          : sent);
      } catch (e) {
        if (e instanceof DOMException) throw e;
        // As fetch does for a request that never got an answer.
        throw new TypeError(nativeError(e));
      }
      const empty = answer.status === 204 || answer.status === 304 || (init?.method ?? 'GET').toUpperCase() === 'HEAD';
      return new Response(empty ? null : fromBase64(answer.body), { status: answer.status, headers: answer.headers });
    },
    realtime: () =>
      authRef ? { url: wsOf(home.endpointUrl), key: 'local', transport: nativeSocketClass(bridge, authRef) } : null,
  };
}
