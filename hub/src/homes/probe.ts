/* "Test connection": is there a KRNL OS core at this address, and does it take this token? The desktop app's
   native side asks `<home>/healthz` (no sign-in), checks the answer is a core's (its fields and their types,
   at most 64 KiB, no redirect followed), then, with a token, calls `users:me` on `/api/rpc`, which a hosted
   core answers 401 for a token it does not accept and null for a good token with no account yet (a fresh
   server: the app makes the account once it opens). The whole test has one deadline (remote_homes.rs `probe`), and
   TLS and connection failures are told apart. Remote homes are a desktop feature: a page without the native
   side has nothing to test with. */
import { duration } from '@/lib/dates';
import { normalizeEndpoint } from './endpoint';
import { nativeError, type NativeBridge } from './native';

/** The native side's deadline for the whole test (remote_homes.rs `PROBE_DEADLINE`). */
export const PROBE_TIMEOUT_MS = 8_000;
/** How long the page waits for the native side's answer, a little longer than its own deadline. */
const ANSWER_MS = PROBE_TIMEOUT_MS + 2_000;

export type ProbeFailure =
  'invalid' | 'unreachable' | 'timeout' | 'tls' | 'not-krnl' | 'starting' | 'auth' | 'server' | 'unsupported';
export type ProbeResult =
  { ok: true; message: string; homeAuth?: string } | { ok: false; kind: ProbeFailure; message: string };

export type ProbeInput = { endpointUrl: string; token?: string; authRef?: string };

const fail = (kind: ProbeFailure, message: string): ProbeResult => ({ ok: false, kind, message });

const MESSAGES: Partial<Record<ProbeFailure, string>> = {
  'unreachable': 'Could not reach the server. Check the address and that krnl-serve is running.',
  'timeout': `The server did not answer within ${duration(PROBE_TIMEOUT_MS / 1000, 'second')}.`,
  'tls': "The server's TLS certificate was not accepted. Check that it is valid for this address.",
  'not-krnl': 'Something answered at this address, but not a KRNL OS server.',
  'starting': 'The server is running but not ready yet. Try again in a moment.',
  'auth': 'The server refused this token.',
};

const KINDS = new Set<ProbeFailure>([
  'invalid',
  'unreachable',
  'timeout',
  'tls',
  'not-krnl',
  'starting',
  'auth',
  'server',
]);

type NativeProbe = { ok: boolean; homeAuth?: string; kind?: string | null; message?: string };

export async function testConnection(
  input: ProbeInput,
  opts: { bridge?: NativeBridge | null } = {},
): Promise<ProbeResult> {
  const endpoint = normalizeEndpoint(input.endpointUrl);
  if (!endpoint.ok) return fail('invalid', endpoint.error);
  if (!opts.bridge) return fail('unsupported', 'Remote homes need the KRNL OS desktop app.');
  const token = input.token?.trim() || undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const r = await Promise.race([
      opts.bridge.invoke<NativeProbe>('remote_home_probe', {
        endpoint: endpoint.url,
        token: token ?? null,
        authRef: token ? null : (input.authRef ?? null),
      }),
      new Promise<NativeProbe>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, kind: 'timeout' }), ANSWER_MS);
      }),
    ]);
    if (r.ok) return { ok: true, message: r.message ?? 'Connected.', ...(r.homeAuth && { homeAuth: r.homeAuth }) };
    const kind = KINDS.has(r.kind as ProbeFailure) ? (r.kind as ProbeFailure) : 'server';
    return fail(kind, r.message ?? MESSAGES[kind] ?? 'The server could not be checked.');
  } catch (e) {
    return fail('server', nativeError(e));
  } finally {
    clearTimeout(timer);
  }
}
