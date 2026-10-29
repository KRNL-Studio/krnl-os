// what's true? keeps a product's docs true (docs/whats-true.md). A KRNL OS project links one what's true? product:
// Enable docs makes the product and its token with the person's own rights there (lib/provision.ts), and the token
// is sealed to the project. This file holds what the link needs: the deployment's settings, the seal, the one way to
// call the product, and the commands KRNL OS may send with its token.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ConvexError } from 'convex/values';
import { config as workosConfig, configuredOrigin } from '../../server/session';
import { fail } from './access';
import { isOwnOrigin, ProvisionError, type Command, type Provisioning } from './provision';
import { handOffFrom, isHttpsOrigin } from './whatChanged';

/** The what's true? KRNL OS is built to work with. It needs no configuration to be approved. */
export const DEFAULT_WHATS_TRUE_ORIGIN = 'https://true.krnl.studio';
/** Where what's true? sends what happens to a project's stale docs (convex/http.ts). */
export const EVENTS_PATH = '/api/integration/whats-true/events';
/** A what's true? product token. */
export const WHATS_TRUE_TOKEN = /^wt_[0-9a-f]{64}$/;
/** How long a signed event stays good: what's true? signs it as it sends, and retries sign again. */
export const EVENT_WINDOW_SECONDS = 300;

/** Whether an event is what's true?'s and recent: `sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">` with any of
 *  the shared secrets (a rotation has two), and a timestamp within the window either way. */
export function verifyEvent(secrets: string[], timestamp: string | null, signature: string | null, body: string, nowMs = Date.now()) {
  const m = /^sha256=([0-9a-f]{64})$/.exec(signature ?? '');
  if (!m || !timestamp || !/^\d{1,12}$/.test(timestamp) || Math.abs(nowMs / 1000 - Number(timestamp)) > EVENT_WINDOW_SECONDS) return false;
  const got = Buffer.from(m[1], 'hex');
  return secrets.some((secret) => {
    const want = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest();
    return want.length === got.length && timingSafeEqual(want, got);
  });
}

/** The commands KRNL OS sends with a product's token: reads, and the guard run on text before it is written.
 *  Approving, answering and dismissing are a person's, in what's true? only, and no token can reach them there
 *  either. */
const PERMITTED = new Set([
  'workspace.get',
  'docs.list',
  'docs.get',
  'docs.check',
  'docs.report',
  'facts.list',
  'facts.usage',
  'stale.list',
  'stale.get',
]);
export const permitted = (command: string) => PERMITTED.has(command);

/** Every what's true? origin the server may call: the built-in one, then any a deployment adds in
 *  WHATS_TRUE_ORIGINS (comma separated) for self-hosted ones. Adding never takes the built-in one away. */
export function approvedOrigins(extra = process.env.WHATS_TRUE_ORIGINS) {
  const added = (extra ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [DEFAULT_WHATS_TRUE_ORIGIN, ...added.filter((o) => o !== DEFAULT_WHATS_TRUE_ORIGIN)];
}

/** What WHATS_TRUE_ORIGIN and WHATS_TRUE_SECRET say: the what's true? this KRNL OS signs people in to, enables docs
 *  in and takes events from, and the secrets they share (comma separated during a rotation; the first signs). */
export function whatsTrueHandOff(env: Record<string, string | undefined> = process.env) {
  return handOffFrom(env.WHATS_TRUE_ORIGIN, env.WHATS_TRUE_SECRET);
}

const warned = new Set<string>();
function warnOnce(message: string) {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`[whatsTrue] ${message}`);
}

/** Whether this deployment can enable docs, and with what: as `provisioning` (lib/provision.ts) is for releases.
 *  Null when it cannot, with a warning that names the setting and never its value. */
export function docsProvisioning(): Provisioning | null {
  const found = whatsTrueHandOff();
  if (!found.ok) {
    if (found.problem === 'origin') warnOnce('WHATS_TRUE_ORIGIN is not an https origin, so Enable docs is off.');
    if (found.problem === 'secret') warnOnce('A secret in WHATS_TRUE_SECRET is shorter than 32 bytes, so Enable docs is off.');
    return null;
  }
  if (!approvedOrigins().includes(found.origin)) {
    warnOnce('WHATS_TRUE_ORIGIN is not one of the approved what\'s true? origins (WHATS_TRUE_ORIGINS), so Enable docs is off.');
    return null;
  }
  const issuer = configuredOrigin();
  if (!issuer || !isOwnOrigin(issuer)) {
    warnOnce('ATLAS_PUBLIC_URL is not set to this server\'s origin, so Enable docs is off.');
    return null;
  }
  if (!workosConfig()) {
    warnOnce('WORKOS_API_KEY or WORKOS_CLIENT_ID is not set, so Enable docs cannot check who is asking and is off.');
    return null;
  }
  return { origin: found.origin, issuer, secret: found.secrets[0] };
}

/** What a person reads when linking or enabling fails. Each says what to do next. */
export const DOCS_MESSAGES = {
  origin: 'Use an approved what\'s true? HTTPS origin. This address is not on the list this KRNL OS allows.',
  tokenRejected: 'what\'s true? did not accept this token. Check it was copied in full and has not been revoked.',
  tokenOtherProduct: 'This token is for a different product. Make a token for the product you want to link.',
  unreachable: 'Could not reach what\'s true?. Check the service is running, then try again.',
  timedOut: 'what\'s true? did not answer in time. Try again in a moment.',
  notWhatsTrue: 'The address answered, but not like what\'s true? does. Check the address.',
  notConfigured: 'Enable docs is not set up on this KRNL OS. Link a self-hosted what\'s true? with a token instead.',
  noWorkspace: 'You do not own a what\'s true? workspace yet. Make one in what\'s true?, then come back and enable docs.',
  notOwner: 'You do not own that what\'s true? workspace, so you cannot enable docs in it. Choose a workspace you own.',
  notAccepted: 'what\'s true? did not accept this request from KRNL OS. Nothing was saved. This is a setup problem, so tell an admin.',
  notSetUp: 'This what\'s true? is not set up to enable docs from KRNL OS. Link it with a token instead, or tell an admin.',
  productGone: 'That product could not be found. Reload the list and choose another.',
  productTaken: 'That product is already linked to another KRNL OS project. Choose another, or make a new one.',
  addressTaken: 'That address is taken. Choose another.',
  invalid: 'what\'s true? did not accept those details. Check the name and address, then try again.',
  limit: 'That what\'s true? workspace is at a limit for products or tokens. Remove one there, then try again.',
  unavailable: 'what\'s true? is not available right now. Nothing was saved. Try again in a moment.',
  garbled: 'what\'s true? answered in a way KRNL OS does not understand. Nothing was saved. Tell an admin if it keeps happening.',
  limited: 'Too many attempts. Wait a few minutes and try again.',
  notRevoked: 'Docs are unlinked, but the token could not be revoked. Open what\'s true?, go to the product\'s tokens and revoke it there.',
  replacedNotRevoked: 'The new link is saved, but the token it replaced could not be revoked. Revoke it in what\'s true?.',
} as const;

/** What to tell a person about a failed provisioning call, in KRNL OS's words. Never what what's true? said. */
export function describe(e: ProvisionError, command: Command) {
  const say = (code: string, message: string) => new ConvexError({ code, message });
  if (e.kind === 'down') return say('service_unreachable', DOCS_MESSAGES.unavailable);
  if (e.kind === 'timeout') return say('service_unreachable', DOCS_MESSAGES.timedOut);
  if (e.kind === 'garbled') return say('service_unreachable', DOCS_MESSAGES.garbled);
  const { status, code, detail } = e;
  if (status === 401) return say('provision_rejected', DOCS_MESSAGES.notAccepted);
  if (status === 403) return say('not_owner', DOCS_MESSAGES.notOwner);
  if (status === 404 && command === 'product.enable' && /product/i.test(detail)) return say('product_gone', DOCS_MESSAGES.productGone);
  if (status === 404 || status === 503) return say('not_set_up', DOCS_MESSAGES.notSetUp);
  if (code === 'conflict') return /KRNL OS project/.test(detail) ? say('product_taken', DOCS_MESSAGES.productTaken) : say('address_taken', DOCS_MESSAGES.addressTaken);
  if (code === 'invalid_arguments') return say('bad_request', DOCS_MESSAGES.invalid);
  if (code === 'limit') return say('limit', DOCS_MESSAGES.limit);
  return say('service_error', DOCS_MESSAGES.unavailable);
}

/** A self-hosted what's true? address someone typed, if this KRNL OS may call it. No redirects are followed. */
export function serviceOrigin(input: string) {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return fail('origin_not_approved', DOCS_MESSAGES.origin);
  }
  if (!isHttpsOrigin(url.origin) || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !approvedOrigins().includes(url.origin))
    return fail('origin_not_approved', DOCS_MESSAGES.origin);
  return url.origin;
}

const keyBytes = () => Buffer.from(process.env.WHATS_TRUE_ENCRYPTION_KEY ?? '', 'base64');
/** Whether this KRNL OS can hold a what's true? token at all. Until it can, no project can link docs. */
export const canSeal = () => keyBytes().length === 32;
function encryptionKey() {
  const key = keyBytes();
  if (key.length !== 32) fail('not_configured', 'what\'s true? encryption is not configured on this KRNL OS');
  return key;
}
/** The token, sealed to one project: a copy moved to another project does not open. */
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

export type Answer = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } };
const MAX_ANSWER_CHARS = 4_000_000;

/** One command to a linked product, with its token, through what's true?'s own dispatcher. The answer is
 *  what's true?'s, checked for shape: its errors are about the product's docs and are passed on as they are. */
export async function remote(origin: string, token: string, command: string, args: Record<string, unknown>): Promise<Answer> {
  if (!permitted(command)) fail('forbidden', 'KRNL OS does not send that command to what\'s true?');
  let response: Response;
  try {
    response = await fetch(`${origin}/api/command`, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(25_000),
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ command, args }),
    });
  } catch (e) {
    const timedOut = e instanceof Error && e.name === 'TimeoutError';
    return fail('service_unreachable', timedOut ? DOCS_MESSAGES.timedOut : DOCS_MESSAGES.unreachable);
  }
  const raw = await response.text().catch(() => '');
  let body: unknown = null;
  try {
    body = raw.length <= MAX_ANSWER_CHARS ? JSON.parse(raw) : null;
  } catch {
    body = null;
  }
  const answer = body as { ok?: unknown; data?: unknown; error?: { code?: unknown; message?: unknown } } | null;
  if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') return fail('service_unreachable', DOCS_MESSAGES.notWhatsTrue);
  if (answer.ok) return { ok: true, data: answer.data };
  const code = typeof answer.error?.code === 'string' ? answer.error.code.slice(0, 60) : 'error';
  const message = typeof answer.error?.message === 'string' ? answer.error.message.slice(0, 500) : 'what\'s true? refused the request';
  return { ok: false, error: { code, message } };
}

/* ---- the tools agents use (public/agent/atlas-tools.mjs) ---- */

type Args = Record<string, unknown>;
const only = (a: Args, keys: string[]) => Object.fromEntries(keys.filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));

/** Each docs tool, the command it sends with the project's token, and the arguments it passes on. Nothing else in
 *  what an agent sends reaches what's true?. */
export const DOCS_TOOLS: Record<string, { command: string; args: (a: Args) => Args; answer?: (data: unknown, a: Args) => unknown }> = {
  docs_list: { command: 'docs.list', args: (a) => only(a, ['tier', 'status']) },
  docs_get: { command: 'docs.get', args: (a) => only(a, ['docId']) },
  docs_check: { command: 'docs.check', args: (a) => only(a, ['text', 'tier', 'url', 'uses']) },
  stale_list: { command: 'stale.list', args: (a) => only(a, ['status', 'docId', 'pr', 'limit']) },
  facts_get: {
    command: 'facts.list',
    args: () => ({}),
    // One fact by its key, or all of them.
    answer: (data, a) => {
      if (typeof a.key !== 'string') return data;
      const fact = ((data as { facts?: Array<{ key: string }> } | null)?.facts ?? []).find((f) => f.key === a.key);
      return fact ? { fact } : fail('not_found', `No fact "${a.key}" on the default branch.`);
    },
  },
  facts_usage: { command: 'facts.usage', args: (a) => only(a, ['key']) },
};
export const isDocsTool = (action: string) => Object.prototype.hasOwnProperty.call(DOCS_TOOLS, action);
