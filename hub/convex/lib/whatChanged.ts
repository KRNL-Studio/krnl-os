import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { fail } from './access';

export type DelegatedRole = 'publisher' | 'editor' | 'viewer';
const READ = ['workspace.get', 'release.revisions'];
const EDIT = [
  'entry.create',
  'entry.update',
  'entry.delete',
  'release.create',
  'release.update',
  'import.preview',
  'import.apply',
  'github.import',
];
const PUBLISH = [
  'release.approve',
  'release.publish',
  'release.schedule',
  'release.unschedule',
  'release.correct',
  'delivery.retry',
  'delivery.reconcile',
];
export function permitted(command: string, role: DelegatedRole) {
  return (
    READ.includes(command) ||
    (role !== 'viewer' && EDIT.includes(command)) ||
    (role === 'publisher' && PUBLISH.includes(command))
  );
}
export function delegatedRole(admin: boolean, issues: string, docs: string): DelegatedRole | null {
  if (issues === 'none' || docs === 'none') return null;
  if (admin) return 'publisher';
  return issues === 'edit' && docs === 'edit' ? 'editor' : 'viewer';
}
/** KRNL OS issue sources come only from captureIssue, which re-reads the issue. A browser copy could name any issue. */
export function carriesKrnlSource(command: string, args: Record<string, unknown>) {
  const krnl = (entry: unknown) =>
    !!entry &&
    typeof entry === 'object' &&
    Array.isArray((entry as { sources?: unknown }).sources) &&
    (entry as { sources: unknown[] }).sources.some((s) => !!s && typeof s === 'object' && (s as { type?: unknown }).type === 'krnl');
  if (command === 'entry.create' || command === 'entry.update') return krnl(args) || krnl(args.data) || krnl(args.patch);
  if (command === 'import.preview' || command === 'import.apply')
    return Array.isArray(args.entries) && args.entries.some(krnl);
  return false;
}
/** What a person reads when linking fails. Each is said to them as it is, so say what to do next. */
export const LINK_MESSAGES = {
  origin: 'Use an approved what changed? HTTPS origin. This address is not on the list this KRNL OS allows.',
  tokenRejected: 'what changed? did not accept this token. Check it was copied in full and has not been revoked.',
  tokenOtherProduct:
    'This token is for a different product from the product ID you entered. Check the ID, or make a token for this product.',
  tokenMoreProducts: 'This token reaches more than this one product. Make a token that covers only this product.',
  unreachable: 'Could not reach what changed? at its service address. Check the service is running, then try again.',
  timedOut: 'what changed? did not answer in time. Try again in a moment.',
  notWhatChanged: 'The service address answered, but not like what changed? does. Check the address.',
} as const;
/** The what changed? service KRNL OS is built to work with. It needs no configuration to be approved. */
export const DEFAULT_WHAT_CHANGED_ORIGIN = 'https://changes.krnl.studio';
/** Every origin the server may call: the built-in one, then any a deployment adds in WHAT_CHANGED_ORIGINS
 *  (comma separated). Adding never takes the built-in one away. */
export function approvedOrigins(extra = process.env.WHAT_CHANGED_ORIGINS) {
  const added = (extra ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [DEFAULT_WHAT_CHANGED_ORIGIN, ...added.filter((o) => o !== DEFAULT_WHAT_CHANGED_ORIGIN)];
}
/** An https origin and nothing more: no path, no slash on the end, no credentials. */
export function isHttpsOrigin(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch {
    return false;
  }
}
/** The shared secret that the sign-in hand-off and provisioning both use must be at least this long. */
export const MIN_SECRET_BYTES = 32;
/** What WHAT_CHANGED_ORIGIN and WHAT_CHANGED_SECRET say: the one what changed? this KRNL OS works with and the
 *  secrets they share (comma separated during a rotation; the first signs). Unset is `unset`. A value that cannot
 *  be used names the variable at fault, never its value: a half-working hand-off is worse than a closed one. */
export function handOff(env: Record<string, string | undefined> = process.env) {
  return handOffFrom(env.WHAT_CHANGED_ORIGIN, env.WHAT_CHANGED_SECRET);
}
/** An app's origin and the secrets KRNL OS shares with it, as `handOff` reads them for what changed? and
 *  `whatsTrueHandOff` (lib/whatsTrue.ts) for what's true?. */
export function handOffFrom(
  rawOrigin: string | undefined,
  rawSecrets: string | undefined,
): { ok: true; origin: string; secrets: string[] } | { ok: false; problem: 'unset' | 'origin' | 'secret' } {
  const origin = rawOrigin?.trim();
  const secrets = (rawSecrets ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!origin || !secrets.length) return { ok: false, problem: 'unset' };
  if (!isHttpsOrigin(origin)) return { ok: false, problem: 'origin' };
  if (secrets.some((s) => Buffer.byteLength(s) < MIN_SECRET_BYTES)) return { ok: false, problem: 'secret' };
  return { ok: true, origin, secrets };
}
/** Only deployment-controlled origins are eligible for server-side requests. No redirects are followed. */
export function serviceOrigin(input: string) {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return fail('origin_not_approved', LINK_MESSAGES.origin);
  }
  const allowed = approvedOrigins();
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !allowed.includes(url.origin)
  )
    return fail('origin_not_approved', LINK_MESSAGES.origin);
  return url.origin;
}
export function boundArgs(args: Record<string, unknown>, productId: string) {
  for (const key of ['productId', 'workspaceId']) {
    if (key in args && (key === 'workspaceId' || args[key] !== productId))
      throw new Error('This project is linked to one product');
  }
  // Record ids, including nested ids, are resolved against this product by the receiving dispatcher.
  return { ...args, productId };
}
function encryptionKey() {
  const key = Buffer.from(process.env.WHAT_CHANGED_ENCRYPTION_KEY ?? '', 'base64');
  if (key.length !== 32) fail('not_configured', 'what changed? encryption is not configured on this KRNL OS');
  return key;
}
export function seal(token: string, projectId: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(Buffer.from(projectId));
  const body = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64')).join('.');
}
export function unseal(value: string, projectId: string) {
  const [iv, tag, body] = value.split('.').map((s) => Buffer.from(s, 'base64'));
  const cipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(Buffer.from(projectId));
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(body), cipher.final()]).toString('utf8');
}
export async function remote(origin: string, token: string, body: unknown, recordingAttempt = false) {
  const url = `${serviceOrigin(origin)}/api/integration/krnl`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(25_000),
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  } catch (e) {
    const timedOut = e instanceof Error && e.name === 'TimeoutError';
    return fail('service_unreachable', timedOut ? LINK_MESSAGES.timedOut : LINK_MESSAGES.unreachable);
  }
  const result = (await response.json().catch(() => null)) as {
    ok: boolean;
    data?: Record<string, unknown> & { products?: Array<{ id: string }> };
    error?: { code: string; message: string };
  } | null;
  if (!result || typeof result.ok !== 'boolean' || (recordingAttempt && !result.ok && response.status >= 500))
    return fail('service_unreachable', LINK_MESSAGES.notWhatChanged);
  return result;
}
