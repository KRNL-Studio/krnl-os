/* Stand-in for @/auth (src/auth) in the desktop build (vite.desktop.config.ts). The desktop app has
   one person and no sign-in: the Rust core it runs on (../krnl) makes a token when it starts and
   hands it only to its own windows, before any page script runs (window.__KRNL_LOCAL__). A browser
   pointed at a core started by hand gets the token in the address instead, as #krnl=<token>; it is
   moved out of the address at once. Nothing here reaches the hosted app, whose sign-in is unchanged. */
import type { ReactNode } from 'react';

type Local = { token: string; name?: string; email?: string };

function local(): Local | null {
  const given = (window as { __KRNL_LOCAL__?: Local }).__KRNL_LOCAL__;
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
  throw new Error(typeof code === 'string' && REFUSALS.has(code) && typeof message === 'string' ? message : FAILED);
}

// One object for the page's life, as AuthKit keeps its callbacks stable: a new getAccessToken each
// render would make the backend client authenticate again in a loop.
const auth = {
  isLoading: false,
  user: me ? { id: 'local', firstName, lastName: rest.join(' '), email: me.email ?? '', profilePictureUrl: null } : null,
  getAccessToken: async () => me?.token ?? null,
  reauthenticate,
  signIn: () => {},
  accept: () => {},
  signOut: () => {},
};

export const AuthProvider = ({ children }: { children: ReactNode }) => <>{children}</>;

// eslint-disable-next-line react-refresh/only-export-components -- stands in for a library module
export const useAuth = () => auth;
