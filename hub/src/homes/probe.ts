/* "Test connection": is there a KRNL OS core at this address, and does it take this token? Asks
   `<home>/healthz` (no sign-in), then, with a token, `/api/realtime-token`, which a hosted core answers 401
   for a token it does not accept. On the desktop the native side asks, so TLS and connection failures are
   told apart; a browser only says that a request failed, so a second, opaque request tells an unreachable
   server from one that does not allow this page's origin (CORS). */
import { normalizeEndpoint } from './endpoint';
import { nativeError, type NativeBridge } from './native';

export const PROBE_TIMEOUT_MS = 8_000;

export type ProbeFailure =
  'invalid' | 'unreachable' | 'timeout' | 'tls' | 'cors' | 'not-krnl' | 'starting' | 'auth' | 'server';
export type ProbeResult = { ok: true; message: string } | { ok: false; kind: ProbeFailure; message: string };

export type ProbeInput = { endpointUrl: string; token?: string; authRef?: string };

const fail = (kind: ProbeFailure, message: string): ProbeResult => ({ ok: false, kind, message });

const MESSAGES: Record<Exclude<ProbeFailure, 'invalid' | 'server' | 'cors'>, string> = {
  'unreachable': 'Could not reach the server. Check the address and that krnl-serve is running.',
  'timeout': `The server did not answer within ${PROBE_TIMEOUT_MS / 1000} seconds.`,
  'tls': "The server's TLS certificate was not accepted. Check that it is valid for this address.",
  'not-krnl': 'Something answered at this address, but not a KRNL OS server.',
  'starting': 'The server is running but not ready yet. Try again in a moment.',
  'auth': 'The server refused this token.',
};

type NativeProbe = { ok: boolean; kind?: ProbeFailure; message?: string };

export async function testConnection(
  input: ProbeInput,
  opts: { bridge?: NativeBridge | null; fetcher?: typeof fetch } = {},
): Promise<ProbeResult> {
  const endpoint = normalizeEndpoint(input.endpointUrl);
  if (!endpoint.ok) return fail('invalid', endpoint.error);
  const token = input.token?.trim() || undefined;
  if (opts.bridge) {
    try {
      const r = await opts.bridge.invoke<NativeProbe>('remote_home_probe', {
        endpoint: endpoint.url,
        token: token ?? null,
        authRef: token ? null : (input.authRef ?? null),
      });
      if (r.ok) return { ok: true, message: r.message ?? 'Connected.' };
      const kind = r.kind ?? 'server';
      return fail(
        kind,
        r.message ?? (kind in MESSAGES ? MESSAGES[kind as keyof typeof MESSAGES] : 'The server could not be checked.'),
      );
    } catch (e) {
      return fail('server', nativeError(e));
    }
  }
  return webProbe(endpoint.url, token, opts.fetcher ?? ((...a) => fetch(...a)));
}

async function webProbe(origin: string, token: string | undefined, fetcher: typeof fetch): Promise<ProbeResult> {
  let health: Response;
  try {
    health = await fetcher(`${origin}/healthz`, {
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch (e) {
    if (e instanceof DOMException && (e.name === 'TimeoutError' || e.name === 'AbortError'))
      return fail('timeout', MESSAGES.timeout);
    // A browser hides why a request failed. One it may not read tells a CORS refusal from no answer at all.
    try {
      await fetcher(`${origin}/healthz`, {
        mode: 'no-cors',
        credentials: 'omit',
        cache: 'no-store',
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      return fail(
        'cors',
        `The server is reachable but does not allow this page (${location.origin}). Start krnl-serve with --cors-origin ${location.origin}.`,
      );
    } catch {
      return fail('unreachable', `${MESSAGES.unreachable} An https address also needs a valid TLS certificate.`);
    }
  }
  if (health.status === 503) return fail('starting', MESSAGES.starting);
  const body = (await health.json().catch(() => null)) as unknown;
  if (!health.ok || !body || typeof body !== 'object') return fail('not-krnl', MESSAGES['not-krnl']);
  if (!token) return { ok: true, message: 'Connected. The server is up.' };
  try {
    const res = await fetcher(`${origin}/api/realtime-token`, {
      method: 'POST',
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) return fail('auth', MESSAGES.auth);
    if (!res.ok) return fail('server', `The server answered ${res.status} when the token was checked.`);
    return { ok: true, message: 'Connected. The server accepted this token.' };
  } catch {
    return fail('unreachable', 'The server stopped answering while the token was checked.');
  }
}
