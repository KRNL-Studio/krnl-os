/* The sign-in behind @/auth (src/auth). The desktop app has one person and no sign-in: the Rust core it
   runs on (../krnl) makes a token when it starts and hands it only to its own windows, before any page
   script runs (window.__KRNL_LOCAL__). A browser pointed at a core started by hand gets the token in the address instead, as #krnl=<token>; it is
   moved out of the address at once.

   The same bundle is the UI of a hosted core (krnl-serve --auth-mode token or workos). There the
   browser signs in at /auth/sign-in, which leaves an HttpOnly session cookie this code never sees;
   it trades the cookie for a ten-minute access token at /api/auth/token, kept in memory and fetched
   again before it runs out (krnl-api remote_auth/session.rs). The desktop and hosted app share this implementation. */
import { useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { ConvexError } from 'convex/values';
import type { HostedBackups, HostedDeletion, McpDecision, McpHandoff, User } from '../src/auth';
import { ASLEEP, BACKGROUND, somebodyHere } from '../src/lib/attention';
import { askGrant, earlyGrant, grantedElsewhere, markGrant } from '../src/lib/grant';
import { markSession } from '../src/lib/session';
import { sameSitePath } from '../src/pages/returnPath';

type Local = { token: string; name?: string; email?: string };

// A script that only borrows a rule from the app has no window.
const given = typeof window === 'undefined' ? undefined : (window as { __KRNL_LOCAL__?: Local }).__KRNL_LOCAL__;

function local(): Local | null {
  if (given?.token) return given;
  try {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const token = hash.get('krnl');
    if (token) {
      sessionStorage.setItem('krnl.local', token);
      hash.delete('krnl');
      const rest = hash.toString();
      history.replaceState(history.state, '', window.location.pathname + window.location.search + (rest ? `#${rest}` : ''));
    }
    const kept = sessionStorage.getItem('krnl.local');
    return kept ? { token: kept } : null;
  } catch {
    return null;
  }
}

const me = local();
const [firstName, ...rest] = (me?.name || 'You').split(' ');

const FAILED = 'System authentication did not complete. Try again.';
// The native route's refusals (krnl-api native_auth.rs) say what to do in their own words, so they are shown as
// they come. Anything else, such as an offline fetch or an unexpected body, gets the general line.
const REFUSALS = new Set(['unauthenticated', 'forbidden', 'bad_request', 'reauth', 'busy', 'unavailable']);
type Answer = { ok?: unknown; error?: { code?: unknown; message?: unknown } } | null;

async function reauthenticate(signal?: AbortSignal): Promise<void> {
  const cancelled = () => new DOMException('System authentication was cancelled. Try again.', 'AbortError');
  if (signal?.aborted) throw cancelled();
  if (!me?.token) throw new Error('Open this local profile in the native app before using system authentication.');
  let ok = false;
  let body: Answer = null;
  try {
    const response = await fetch('/api/native/reauthenticate', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${me.token}`, 'Content-Type': 'application/json' },
      body: '{}',
      cache: 'no-store',
      credentials: 'omit',
      mode: 'same-origin',
      redirect: 'error',
      signal,
    });
    ok = response.ok;
    body = (await response.json().catch(() => null)) as Answer;
  } catch {
    // Offline or cancelled: said below.
  }
  if (signal?.aborted) throw cancelled();
  if (ok && body?.ok === true) return;
  const code = body?.error?.code;
  const message = body?.error?.message;
  if ((code === 'linux_policy_missing' || code === 'linux_auth_session_unavailable') && typeof message === 'string') {
    throw new ConvexError({ code, message });
  }
  throw new Error(typeof code === 'string' && REFUSALS.has(code) && typeof message === 'string' ? message : FAILED);
}

/* An MCP client opens its connection request in the default browser, which has no token and never gets one. The
   page there asks the core to show the request in the app's own window and waits for the answer given there
   (krnl-api mcp_handoff.rs, krnl/DECISIONS.md). */
const HANDOFF = '/api/native/mcp-handoff';
const NOT_OPENED = 'KRNL OS could not open this request. Start the connection again from your MCP client.';
const NOT_ANSWERED = 'KRNL OS could not finish this connection. Try again.';
const DELIVERY_MS = 2 * 60_000;
const WAIT_MS = 10 * 60_000 + DELIVERY_MS;
const POLL_MS = 1000;
const POLL_TIMEOUT = 3000;
const FAILED_POLLS = 3;
const HERE: RequestInit = { cache: 'no-store', credentials: 'omit', mode: 'same-origin', redirect: 'error' };
type Reply = Record<string, unknown> | null;

const stoppedWaiting = () => new DOMException('The page stopped waiting.', 'AbortError');

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) throw stoppedWaiting();
    const stop = () => {
      clearTimeout(timer);
      reject(stoppedWaiting());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
}

async function ask(path: string, init: RequestInit, timeout = 10_000): Promise<{ ok: boolean; body: Reply }> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (init.signal?.aborted) stop();
  else init.signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, timeout);
  try {
    const response = await fetch(path, { ...HERE, ...init, signal: controller.signal });
    const body = (await response.json().catch(() => null)) as unknown;
    return { ok: response.ok, body: body && typeof body === 'object' ? (body as Record<string, unknown>) : null };
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', stop);
  }
}

function errorOf(body: Reply) {
  return body?.error as { code?: unknown; message?: unknown } | undefined;
}

const mcpHandoff = {
  inWindow: !!given?.token,
  async start(search: string) {
    try {
      const { ok, body } = await ask(HANDOFF, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ search }),
      });
      if (ok && body?.ok === true && typeof body.id === 'string') return { id: body.id };
      const error = errorOf(body);
      if ((error?.code === 'unavailable' || error?.code === 'busy') && typeof error.message === 'string')
        return { message: error.message };
    } catch {
      // Offline or refused.
    }
    return { message: NOT_OPENED };
  },
  async wait(id: string, signal: AbortSignal) {
    const until = performance.now() + WAIT_MS;
    let failed = 0;
    while (performance.now() < until) {
      await pause(POLL_MS, signal);
      const remaining = until - performance.now();
      if (remaining <= 0) break;
      try {
        const { ok, body } = await ask(
          `${HANDOFF}/poll`,
          { headers: { 'X-KRNL-MCP-Poll': id }, signal },
          Math.min(POLL_TIMEOUT, remaining),
        );
        if (signal.aborted) throw stoppedWaiting();
        if (ok && body?.state === 'done' && typeof body.to === 'string') return body.to;
        if (body?.state === 'gone') return null;
        if (ok && body?.state === 'waiting') {
          failed = 0;
          continue;
        }
      } catch {
        // Keep waiting through a missed poll.
        if (signal.aborted) throw stoppedWaiting();
      }
      if (++failed === FAILED_POLLS) return { state: 'unavailable' } as const;
    }
    return null;
  },
  async pending(review: string, signal: AbortSignal) {
    if (!given?.token) return null;
    try {
      const { ok, body } = await ask(HANDOFF, { headers: { Authorization: `Bearer ${given.token}` }, signal });
      return ok && body?.review === review && typeof body.search === 'string'
        ? { search: body.search }
        : null;
    } catch {
      return null;
    }
  },
  async answer(review: string, decision: McpDecision) {
    if (!given?.token) return { message: NOT_ANSWERED };
    try {
      const { ok, body } = await ask(`${HANDOFF}/${encodeURIComponent(review)}/done`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${given.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(decision),
      });
      if (ok && body?.ok === true) return 'done';
      const error = errorOf(body);
      if (error?.code === 'gone' || error?.code === 'answered') return 'gone';
      if (typeof error?.message === 'string') return { message: error.message };
    } catch {
      // Offline or refused.
    }
    return { message: NOT_ANSWERED };
  },
  async collected(review: string, signal: AbortSignal) {
    if (!given?.token) return false;
    const path = `${HANDOFF}/${encodeURIComponent(review)}/done`;
    const until = performance.now() + DELIVERY_MS;
    while (!signal.aborted && performance.now() < until) {
      try {
        const { ok, body } = await ask(path, { headers: { Authorization: `Bearer ${given.token}` }, signal }, POLL_TIMEOUT);
        if (ok && body?.state === 'connected') return true;
        if (body?.state === 'gone') return false;
      } catch {
        if (signal.aborted) return false;
      }
      await pause(POLL_MS, signal).catch(() => {});
    }
    return false;
  },
} satisfies McpHandoff;

/* ------------------------------------------------------------ a hosted core's session */

/** An access token this close to its end is fetched again first. */
const MARGIN_MS = 60_000;
const SAME_ORIGIN: RequestInit = { cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error' };
type Granted = {
  homeAuth?: string;
  user?: User | null;
  accessToken?: unknown;
  expiresAt?: unknown;
  canDeleteWorkspace?: boolean;
  canDeleteAccount?: boolean;
  deletesLogin?: boolean;
  backups?: unknown;
} | null;

function readBackups(raw: unknown): HostedBackups | null {
  if (!raw || typeof raw !== 'object') return null;
  const { intervalSeconds, retain } = raw as { intervalSeconds?: unknown; retain?: unknown };
  if (
    typeof intervalSeconds === 'number' &&
    Number.isInteger(intervalSeconds) &&
    intervalSeconds > 0 &&
    typeof retain === 'number' &&
    Number.isInteger(retain) &&
    retain > 0
  ) {
    return { intervalSeconds, retain };
  }
  return null;
}

// Both the token form and AuthKit send the browser back to /. Remember only the dialog in
// this tab, never the typed confirmation. A different account must not pick up the request.
const PENDING = 'krnl.deletion';
function signInAgain(back: string) {
  try {
    sessionStorage.setItem(PENDING, JSON.stringify({ id: hosted.user?.id, back }));
  } catch {
    // The browser can still sign in with storage disabled.
  }
  window.location.assign('/auth/sign-in?again=1');
}

function resumeDeletion(user: User) {
  if (window.location.pathname !== '/') return false;
  try {
    const pending = sessionStorage.getItem(PENDING);
    if (!pending) return false;
    sessionStorage.removeItem(PENDING);
    const { id, back } = JSON.parse(pending) as { id?: unknown; back?: unknown };
    if (id !== user.id || typeof back !== 'string' || sameSitePath(back) !== back) return false;
    window.location.replace(back);
    return true;
  } catch {
    return false;
  }
}

let access: { token: string; expiresAt: number; tokenHome: boolean } | null = null;
let fetching: Promise<string | null> | null = null;
let unanswered = 0;
const listeners = new Set<() => void>();

/** Nothing has said yet who is here, so the page goes on loading and asks again. */
function askAgain() {
  const again = () => {
    clearTimeout(timer);
    window.removeEventListener('online', again);
    void hostedToken();
  };
  const timer = setTimeout(again, Math.min(1000 * 2 ** unanswered++, 15_000));
  window.addEventListener('online', again);
}

/** Only an answer about this session ends it: a server that is restarting or busy says nothing of it. */
const away = (status: number) => status >= 500 || status === 408 || status === 429;

/** The session's person, and a new access token, from the session cookie. `fresh`: the token held was just
 *  refused, so it is never given again. */
async function trade(fresh = false): Promise<string | null> {
  try {
    // A page that nobody is at still renews its token.
    const response = await (earlyGrant() ?? askGrant(somebodyHere() ? {} : { [BACKGROUND]: '1' }));
    if (away(response.status) || response.headers.has(ASLEEP)) throw new Error('No answer');
    const body = (await response.json().catch(() => null)) as Granted;
    if (response.ok && body?.user && typeof body.accessToken === 'string' && typeof body.expiresAt === 'number') {
      access = { token: body.accessToken, expiresAt: body.expiresAt, tokenHome: body.homeAuth === 'token' };
      markGrant(true);
      if (hosted.isLoading && resumeDeletion(body.user)) return null;
      const workspace = !!body.canDeleteWorkspace;
      const account = !!body.canDeleteAccount;
      publish(
        body.user,
        workspace || account
          ? { signInAgain, workspace, account, deletesLogin: !!body.deletesLogin, backups: readBackups(body.backups) }
          : null,
      );
      return access.token;
    }
    // The core serves the token form at the current URL once the cookie has expired.
    // Keep the original query in place, including any pending MCP request.
    const tokenHome = body?.homeAuth === 'token' || access?.tokenHome;
    access = null;
    markGrant(false);
    if (tokenHome && response.status === 401) window.location.reload();
    else publish(null);
    return null;
  } catch {
    // Offline or away: what is held still answers until it runs out, unless the server has just refused it.
    if (hosted.isLoading) askAgain();
    return !fresh && access && access.expiresAt > Date.now() ? access.token : null;
  }
}

function hostedToken(force = false): Promise<string | null> {
  if (!force && access && access.expiresAt - MARGIN_MS > Date.now()) return Promise.resolve(access.token);
  fetching ??= trade(force).finally(() => {
    fetching = null;
  });
  return fetching;
}

/** Where WorkOS ends its own session after a hosted core's AuthKit sign-out: only WorkOS's own page. */
// eslint-disable-next-line react-refresh/only-export-components -- a helper this module's tests read
export function workosLogout(body: unknown): string | null {
  const url = (body as { logoutUrl?: unknown } | null)?.logoutUrl;
  if (typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    return parsed.origin === 'https://api.workos.com' && parsed.pathname === '/user_management/sessions/logout' ? parsed.href : null;
  } catch {
    return null;
  }
}

async function hostedSignOut() {
  let next = '/';
  // Fetched before the session ends, so it is here even when an update is being published.
  const forgetting = import('../src/auth/forget').then((m) => m.forgetPerson()).catch(() => {});
  try {
    const response = await fetch('/api/auth/signout', { ...SAME_ORIGIN, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    // A core that signed in through WorkOS AuthKit names where WorkOS ends its own session, so the next
    // sign-in asks who is there (krnl-api remote_auth/session.rs sign_out).
    next = workosLogout(await response.json().catch(() => null)) ?? '/';
  } catch {
    // Offline: the cookie runs out by itself, and this page forgets the token now.
  }
  await forgetting;
  access = null;
  markGrant(false);
  markSession(false);
  window.location.assign(next);
}

/** The core's sign-in, and the page to come back to. */
function signInPath() {
  const { pathname, search, hash } = window.location;
  const asked = pathname.replace(/\/+$/, '') === '/signin' ? new URLSearchParams(search).get('return') : pathname + search + hash;
  const back = sameSitePath(asked ?? '/');
  return '/auth/sign-in' + (back === '/' ? '' : `?return=${encodeURIComponent(back)}`);
}

const base = { mcpHandoff };

// One object per state, as AuthKit keeps its callbacks stable: a new getAccessToken each render
// would make the backend client authenticate again in a loop.
const localAuth = {
  ...base,
  reauthenticate,
  isLoading: false,
  user: me ? { id: 'local', firstName, lastName: rest.join(' '), email: me.email ?? '', profilePictureUrl: null } : null,
  getAccessToken: async () => me?.token ?? null,
  signIn: () => {},
  // The desktop account menu also appears inside a remote home.
  signOut: async () => {
    const { pageHomes } = await import('../src/homes/connection');
    const { signOutHome } = await import('../src/homes/signOut');
    try {
      await signOutHome(pageHomes());
    } catch {
      const { toast } = await import('sonner');
      toast.error('Could not sign out. Try again.');
    }
  },
};

const hostedBase = {
  ...base,
  getAccessToken: ({ forceRefreshToken = false }: { forceRefreshToken?: boolean } = {}) => hostedToken(forceRefreshToken),
  /** The core refused a token fetched afresh: the session has ended, so the page goes to the core's sign-in. */
  expire: () => {
    // A fresh access token was refused even though the cookie still worked. Ask for
    // sign-in explicitly so reloading the page cannot repeat the failed exchange.
    const tokenHome = access?.tokenHome;
    access = null;
    if (tokenHome) window.location.replace(signInPath());
    else publish(null);
  },
  signIn: () => window.location.assign(signInPath()),
  signOut: hostedSignOut,
};
let hosted = { ...hostedBase, isLoading: true, user: null as User | null, hostedDeletion: null as HostedDeletion | null };

function sameDeletion(a: HostedDeletion | null, b: HostedDeletion | null) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.workspace === b.workspace &&
    a.account === b.account &&
    a.deletesLogin === b.deletesLogin &&
    a.backups?.intervalSeconds === b.backups?.intervalSeconds &&
    a.backups?.retain === b.backups?.retain
  );
}

function publish(user: User | null, hostedDeletion: HostedDeletion | null = null) {
  if (!hosted.isLoading && hosted.user?.id === user?.id && sameDeletion(hosted.hostedDeletion, hostedDeletion)) return;
  hosted = { ...hostedBase, isLoading: false, user, hostedDeletion };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

let hostedActive = false;

function activateHosted() {
  hostedActive = true;
}

// A page with no token of its own mounted inside the app is a hosted core's: ask whether this
// browser has a session. A hosted core has no email-code sign-in of its own (/signin), so a page
// opened there goes to the core's sign-in; the core redirects a /signin it is asked for too
// (krnl-api remote_auth/session.rs to_sign_in). Running this from `AuthProvider` rather than module
// load keeps non-React callers/tests (missing launch token, browser MCP handoff) free of hosted
// network side effects.
export const AuthProvider = ({ children }: { children: ReactNode }) => {
  if (!me) activateHosted();
  useEffect(() => {
    if (me) return;
    if (window.location.pathname.replace(/\/+$/, '') === '/signin') {
      window.location.replace(signInPath());
    } else {
      void hostedToken();
    }
    // Every open tab says signed out when a session ends. Signing in at one of them opens the others too.
    const back = (e: StorageEvent) => {
      if (!hosted.isLoading && !hosted.user && grantedElsewhere(e)) void hostedToken();
    };
    window.addEventListener('storage', back);
    return () => window.removeEventListener('storage', back);
  }, []);
  return <>{children}</>;
};

function useHostedAuth() {
  return useSyncExternalStore(subscribe, () => hosted);
}

// `me` is fixed at module load and `hostedActive` is set once when `<AuthProvider>` mounts, so
// React components always take the same branch across renders while non-React callers/tests read
// `localAuth` without calling a React hook outside render.
// eslint-disable-next-line react-refresh/only-export-components -- stands in for a library module
export const useAuth = () => {
  if (!me && hostedActive) {
    // eslint-disable-next-line react-hooks/rules-of-hooks -- mode is fixed for the mounted tree
    return useHostedAuth();
  }
  return localAuth;
};
