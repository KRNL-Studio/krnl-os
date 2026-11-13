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
      history.replaceState(
        history.state,
        '',
        window.location.pathname + window.location.search + (rest ? `#${rest}` : ''),
      );
    }
    const kept = sessionStorage.getItem('krnl.local');
    return kept ? { token: kept } : null;
  } catch {
    return null;
  }
}

const me = local();
const [firstName, ...rest] = (me?.name || 'You').split(' ');

const AUTH_FAILED = 'System authentication did not complete. Try again.';
// Only the native route's public refusals are shown. Unexpected bodies may contain private details.
const NATIVE_ERRORS: Record<string, readonly string[]> = {
  unauthenticated: ["Authenticate with this app's launch token."],
  forbidden: ["Use this native profile's own window."],
  bad_request: ['Send only an empty JSON object.'],
  busy: ['OS authentication is already in progress.'],
  unavailable: ['OS authentication is unavailable on this platform.'],
  reauth: [
    'Open a valid local native profile before OS authentication.',
    'OS authentication timed out. Try again.',
    'OS authentication did not complete. Try again.',
    'The native profile changed. Authenticate again.',
  ],
};

async function nativeResponse(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 4096) return null;
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function reauthenticate(signal?: AbortSignal): Promise<void> {
  const cancelled = () => new DOMException('System authentication was cancelled. Try again.', 'AbortError');
  if (signal?.aborted) throw cancelled();
  if (!me?.token) throw new Error('Open this local profile in the native app before using system authentication.');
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
    const result = (await nativeResponse(response)) as {
      ok?: unknown;
      error?: { code?: unknown; message?: unknown };
    } | null;
    if (signal?.aborted) throw cancelled();
    if (response.ok && result?.ok === true) return;
    const code = result?.error?.code;
    const message = result?.error?.message;
    if (typeof code === 'string' && typeof message === 'string' && NATIVE_ERRORS[code]?.includes(message)) {
      throw new Error(message);
    }
  } catch (e) {
    if (signal?.aborted) throw cancelled();
    if (e instanceof Error && Object.values(NATIVE_ERRORS).some((messages) => messages.includes(e.message))) throw e;
  }
  throw new Error(AUTH_FAILED);
}

// One object for the page's life, as AuthKit keeps its callbacks stable: a new getAccessToken each
// render would make the backend client authenticate again in a loop.
const auth = {
  isLoading: false,
  user: me
    ? { id: 'local', firstName, lastName: rest.join(' '), email: me.email ?? '', profilePictureUrl: null }
    : null,
  getAccessToken: async () => me?.token ?? null,
  reauthenticate,
  signIn: () => {},
  accept: () => {},
  signOut: () => {},
};

export const AuthProvider = ({ children }: { children: ReactNode }) => <>{children}</>;

// eslint-disable-next-line react-refresh/only-export-components -- stands in for a library module
export const useAuth = () => auth;
