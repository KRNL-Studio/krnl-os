/* A web page's session with a remote home that signs in with WorkOS (krnl-api remote_auth/session.rs). The
   person signs in at `<home>/auth/sign-in`, which leaves an HttpOnly cookie for the home's own origin; this
   trades it for a ten-minute access token at `/api/auth/token` (sent with credentials), kept in memory only.
   The server must list this page's origin in `--cors-origin` for the browser to send the cookie. */
import type { WorkspaceHome } from './types';

const MARGIN_MS = 60_000;
const TIMEOUT_MS = 10_000;

export interface HomeSession {
  /** An access token, fetched again when it is close to its end or when `force` is set. */
  token(force?: boolean): Promise<string | null>;
  /** Where the person signs in, in a tab of its own. */
  signInUrl(): string;
  forget(): void;
}

export function homeSession(home: WorkspaceHome, fetcher: typeof fetch = (...a) => fetch(...a)): HomeSession {
  let access: { token: string; expiresAt: number } | null = null;
  let inflight: Promise<string | null> | null = null;
  const trade = async (): Promise<string | null> => {
    try {
      const res = await fetcher(`${home.endpointUrl}/api/auth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        credentials: 'include',
        mode: 'cors',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const body = (await res.json().catch(() => null)) as { accessToken?: unknown; expiresAt?: unknown } | null;
      if (res.ok && typeof body?.accessToken === 'string' && typeof body.expiresAt === 'number') {
        access = { token: body.accessToken, expiresAt: body.expiresAt };
        return access.token;
      }
      access = null;
      return null;
    } catch {
      // Offline: what is held still answers until it runs out.
      return access && access.expiresAt > Date.now() ? access.token : null;
    }
  };
  return {
    token(force = false) {
      if (!force && access && access.expiresAt - MARGIN_MS > Date.now()) return Promise.resolve(access.token);
      inflight ??= trade().finally(() => (inflight = null));
      return inflight;
    },
    signInUrl: () => `${home.endpointUrl}/auth/sign-in`,
    forget() {
      access = null;
    },
  };
}
