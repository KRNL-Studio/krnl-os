import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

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
/** Only deployment-controlled origins are eligible for server-side requests. No redirects are followed. */
export function serviceOrigin(input: string) {
  const url = new URL(input);
  const allowed = (process.env.WHAT_CHANGED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !allowed.includes(url.origin)
  )
    throw new Error('Use an approved what changed? HTTPS origin');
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
  if (key.length !== 32) throw new Error('what changed? encryption is not configured');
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
export async function remote(origin: string, token: string, body: unknown) {
  const response = await fetch(`${serviceOrigin(origin)}/api/integration/krnl`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(25_000),
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const result = (await response.json()) as {
    ok: boolean;
    data?: Record<string, unknown> & { products?: Array<{ id: string }> };
    error?: { code: string; message: string };
  };
  if (!result || typeof result.ok !== 'boolean') throw new Error('The linked product returned an invalid response');
  return result;
}
