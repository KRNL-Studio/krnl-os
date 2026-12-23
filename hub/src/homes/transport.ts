/* How the backend client (src/backend/client.ts) reaches one home. Every request the app makes to a home
   goes through its transport: /api/rpc, the realtime pass, file uploads and downloads, presence's farewell.

   - Local: `fetch` on the page's own origin (or VITE_ATLAS_API_URL), exactly as before homes existed.
   - Remote: the desktop app's native side sends the request (krnl-desktop src/remote_homes.rs). The local
     core's Content-Security-Policy lets the page connect to its own origin only, and the token stays in the
     keychain, so the page never holds it. Every call names the home's address as well as its authRef, and the
     native side refuses one whose address is not the one the token was saved for.

   A remote transport always drops any Authorization or Cookie header it is handed (the native side sets its
   own), so the local core's launch token can never reach another server. */
import type { WebSocketLikeConstructor } from '@supabase/realtime-js';
import { bodyBytes, fromBase64, nativeError, PAGE_ID, requestId, toBase64, type NativeBridge } from './native';
import { nativeSocketClass } from './nativeSocket';
import type { WorkspaceHome } from './types';

export type RealtimeTarget = { url: string; key: string; transport?: WebSocketLikeConstructor };

export interface HomeTransport {
  readonly homeId: string;
  /** Whether this is a remote home: its links are resolved against `origin`. */
  readonly remote: boolean;
  /** The origin relative links (`/api/storage/...`) belong to. Empty for the page's own. */
  readonly origin: string;
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  /** Where Realtime connects, or null to use the build's own settings. */
  realtime: () => RealtimeTarget | null;
  /** Presence's farewell, signed with the Realtime `pass` (src/backend/farewell.ts). Absent on Local, which
   *  posts it with the browser's own request. */
  broadcast?: (pass: string, body: string) => Promise<void>;
}

/** What a client sends as its bearer to a remote home. The transport replaces it with the real one. */
export const HOME_BEARER = 'krnl-home-bearer';

/** The routes the app asks a remote home for, with their methods. The native side checks the same list again
 *  (remote_homes.rs `Route`), after refusing anything a parser could read two ways. */
const ROUTES: [RegExp, readonly string[]][] = [
  [/^\/api\/cloud\/people$/, ['GET', 'POST']],
  // The person's other spaces on KRNL Cloud, their AIs there, and one of those spaces (docs/spaces.md).
  [/^\/api\/spaces$/, ['GET']],
  [/^\/api\/spaces\/ais$/, ['GET', 'POST']],
  [/^\/api\/spaces\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\/rpc$/, ['POST']],
  [/^\/api\/rpc$/, ['POST']],
  [/^\/api\/realtime-token$/, ['POST']],
  [/^\/api\/storage\/upload$/, ['POST']],
  [/^\/api\/storage\/[^/].*$/, ['GET', 'HEAD']],
  [/^\/api\/attachments\/[^/].*$/, ['POST', 'PUT']],
  [/^\/healthz$/, ['GET', 'HEAD']],
  // A token core's invites and devices, for its admin (krnl-api remote_auth/invites.rs).
  [/^\/api\/admin\/invites$/, ['GET', 'POST']],
  [/^\/api\/admin\/devices$/, ['GET']],
  [/^\/api\/admin\/invites\/inv_[0-9a-f]{16}$/, ['DELETE']],
  [/^\/api\/admin\/devices\/dev_[0-9a-f]{16}$/, ['DELETE']],
];

/** `path` as a path the app asks a remote home for with `method`, or a TypeError before it leaves the page. */
export function remotePath(path: string, method = 'GET'): string {
  const refuse = () => new TypeError(`Not a path the app asks a home for: ${JSON.stringify(path)}`);
  const [bare, query = ''] = path.split(/\?(.*)/s, 2);
  // eslint-disable-next-line no-control-regex -- control characters are what this refuses
  if (/[\u0000-\u001f\u007f#\\]/.test(path) || bare.includes('%') || /%(0|1|7f)/i.test(query)) throw refuse();
  if (!bare.startsWith('/') || bare.startsWith('//') || bare.split('/').some((p) => p === '.' || p === '..'))
    throw refuse();
  const route = ROUTES.find(([pattern]) => pattern.test(bare));
  if (!route) throw refuse();
  if (!route[1].includes(method.toUpperCase()))
    throw new TypeError(`The method ${method} is not sent to this path: ${bare}`);
  return path;
}

/** A path on this home from a path or from an absolute link on its own origin. */
export function pathOn(origin: string, target: string): string {
  if (target.startsWith('/') && !target.startsWith('//')) return target;
  const url = new URL(target);
  if (url.origin !== origin) throw new TypeError(`Not a link on this home: ${url.origin}`);
  return url.pathname + url.search;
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

type NativeAnswer = { status: number; headers: [string, string][]; body: string };

const aborted = (signal: AbortSignal) =>
  signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');

/** A remote home reached from the desktop app, through its native side. */
export function nativeTransport(home: WorkspaceHome, bridge: NativeBridge): HomeTransport {
  const authRef = home.authRef;
  const endpoint = home.endpointUrl;
  return {
    homeId: home.id,
    remote: true,
    origin: endpoint,
    async fetch(target, init) {
      if (!authRef) throw new TypeError('This home has no saved sign-in.');
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = remotePath(pathOn(endpoint, target), method);
      const headers = new Headers(init?.headers);
      headers.delete('authorization');
      headers.delete('cookie');
      const signal = init?.signal;
      if (signal?.aborted) throw aborted(signal);
      const bytes = await bodyBytes(init?.body);
      if (signal?.aborted) throw aborted(signal);
      // The call has an id, so closing the home (its client's signal) cancels it on the native side too:
      // whatever of it has not been sent by then never is.
      const request = requestId();
      const sent = bridge.invoke<NativeAnswer>('remote_home_fetch', {
        page: PAGE_ID,
        request,
        authRef,
        endpoint,
        method,
        path,
        headers: [...headers.entries()],
        body: bytes ? toBase64(bytes) : null,
      });
      const cancel = () => void bridge.invoke('remote_home_cancel', { page: PAGE_ID, request }).catch(() => {});
      let onAbort: (() => void) | null = null;
      let answer: NativeAnswer;
      try {
        answer = await (signal
          ? Promise.race([
              sent,
              new Promise<never>((_, reject) => {
                onAbort = () => {
                  cancel();
                  reject(aborted(signal));
                };
                signal.addEventListener('abort', onAbort, { once: true });
              }),
            ])
          : sent);
      } catch (e) {
        if (e instanceof DOMException || (signal?.aborted && e === signal.reason)) throw e;
        // As fetch does for a request that never got an answer.
        throw new TypeError(nativeError(e));
      } finally {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      }
      if (signal?.aborted) throw aborted(signal);
      const empty = answer.status === 204 || answer.status === 304 || method === 'HEAD';
      return new Response(empty ? null : fromBase64(answer.body), { status: answer.status, headers: answer.headers });
    },
    realtime: () =>
      authRef
        ? { url: wsOf(endpoint), key: 'local', transport: nativeSocketClass(bridge, { authRef, endpoint }) }
        : null,
    broadcast: async (pass, body) => {
      if (!authRef) return;
      await bridge.invoke('remote_home_broadcast', { authRef, endpoint, pass, body });
    },
  };
}
