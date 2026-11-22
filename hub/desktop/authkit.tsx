/* Stand-in for @/auth (src/auth) in the desktop build (vite.desktop.config.ts). The desktop app has
   one person and no sign-in: the Rust core it runs on (../krnl) makes a token when it starts and
   hands it only to its own windows, before any page script runs (window.__KRNL_LOCAL__). A browser
   pointed at a core started by hand gets the token in the address instead, as #krnl=<token>; it is
   moved out of the address at once. Nothing here reaches the hosted app, whose sign-in is unchanged. */
import type { ReactNode } from 'react';
import { ConvexError } from 'convex/values';
import type { McpDecision, McpHandoff } from '../src/auth';

type Local = { token: string; name?: string; email?: string };

const given = (window as { __KRNL_LOCAL__?: Local }).__KRNL_LOCAL__;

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

// One object for the page's life, as AuthKit keeps its callbacks stable: a new getAccessToken each
// render would make the backend client authenticate again in a loop.
const auth = {
  isLoading: false,
  user: me ? { id: 'local', firstName, lastName: rest.join(' '), email: me.email ?? '', profilePictureUrl: null } : null,
  getAccessToken: async () => me?.token ?? null,
  deviceSync: !!me?.token,
  reauthenticate,
  mcpHandoff,
  signIn: () => {},
  accept: () => {},
  signOut: () => {},
};

export const AuthProvider = ({ children }: { children: ReactNode }) => <>{children}</>;

// eslint-disable-next-line react-refresh/only-export-components -- stands in for a library module
export const useAuth = () => auth;
