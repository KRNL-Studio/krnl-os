// "Enable releases" (KOB-8): KRNL OS calls what changed? to make a product and a token for a project, with no
// token pasted by anyone. This is the one place that makes the signed assertion and makes the call.
//
// The call is made for one signed-in person, inside that person's own request, with that person's own rights
// in what changed?: the assertion names them (`sub`, `email`, `email_verified`) and nothing else. There is no
// superuser. what changed? checks the assertion in lib/server/krnl-provision.ts; this file is written to meet
// those checks, and convex/provision.test.ts runs it against a stand-in that makes the same ones.
//
// Rules this file keeps:
// - Who the assertion names is read from WorkOS by the server (`verifiedPerson`), never taken from the browser,
//   and an email WorkOS has not verified makes no call at all.
// - The call goes to one address only, WHAT_CHANGED_ORIGIN (an approved https origin). Redirects are not
//   followed, there is a timeout, and nothing is cached.
// - What the other side says in its own words is never shown. Its error code goes to the log and the person
//   reads a sentence written here. The one thing taken from its words is the address in a taken-address
//   message and the free address it suggests, and only when each is a plain address: the sentence is rebuilt
//   from those.
import { ConvexError } from 'convex/values';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { AuthError, config as workosConfig, configuredOrigin, workosGet } from '../../server/session';
import { approvedOrigins, handOff } from './whatChanged';

export const ASSERTION_TYPE = 'krnl-provision+jwt';
export const PROVISION_PATH = '/api/integration/krnl/provision';
/** An assertion is made and used within one request, so it lives for a minute. what changed? refuses longer. */
export const ASSERTION_SECONDS = 60;
const CALL_TIMEOUT_MS = 20_000;
const MAX_ANSWER_BYTES = 1_000_000;
/** What a what changed? address is: 2 to 71 lowercase letters, digits and hyphens. */
export const SLUG = /^[a-z0-9][a-z0-9-]{1,70}$/;
const TOKEN = /^wc_[0-9a-f]{64}$/;

export type Provisioning = {
  /** What changed?'s address (WHAT_CHANGED_ORIGIN): where the call goes, and the audience of the assertion. */
  origin: string;
  /** KRNL OS's own address: the issuer, the same value the sign-in ID token uses. */
  issuer: string;
  /** The first of WHAT_CHANGED_SECRET, which signs. what changed? accepts any of its list. */
  secret: string;
};

const warned = new Set<string>();
function warnOnce(message: string) {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`[provision] ${message}`);
}

/** Whether this deployment can enable releases, and with what. Null when it cannot: the hand-off settings are
 *  unset or unusable, what changed?'s address is not one this server may call (the same list a manual link
 *  uses), KRNL OS does not know its own address, or WorkOS is not set up to say who a person is and whether
 *  their email is verified. Then only the manual form is offered. The warnings name settings, never values. */
export function provisioning(): Provisioning | null {
  const found = handOff();
  if (!found.ok) {
    if (found.problem === 'origin') warnOnce('WHAT_CHANGED_ORIGIN is not an https origin, so Enable releases is off.');
    if (found.problem === 'secret') warnOnce('A secret in WHAT_CHANGED_SECRET is shorter than 32 bytes, so Enable releases is off.');
    return null;
  }
  if (!approvedOrigins().includes(found.origin)) {
    warnOnce('WHAT_CHANGED_ORIGIN is not one of the approved what changed? origins (WHAT_CHANGED_ORIGINS), so Enable releases is off.');
    return null;
  }
  const issuer = configuredOrigin();
  if (!issuer || !isOwnOrigin(issuer)) {
    warnOnce('ATLAS_PUBLIC_URL is not set to this server\'s origin (no path, no slash on the end), so Enable releases is off.');
    return null;
  }
  if (!workosConfig()) {
    warnOnce('WORKOS_API_KEY or WORKOS_CLIENT_ID is not set, so Enable releases cannot check who is asking and is off.');
    return null;
  }
  return { origin: found.origin, issuer, secret: found.secrets[0] };
}

/** An origin and nothing more, over https (or http on this machine, for development: the assertion only ever
 *  names KRNL OS, and only ever goes to the app it is addressed to). */
export function isOwnOrigin(value: string) {
  try {
    const url = new URL(value);
    const here = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return url.origin === value && (url.protocol === 'https:' || (url.protocol === 'http:' && here));
  } catch {
    return false;
  }
}

/* ---- the person ---- */

/** Someone WorkOS says has a verified email. Only `verifiedPerson` makes one, so an assertion cannot be made for
 *  anyone else (the type has `emailVerified: true` and nothing else can set it). */
export type VerifiedPerson = { readonly sub: string; readonly email: string; readonly name?: string; readonly emailVerified: true };

export const PERSON_MESSAGES = {
  unverified:
    'Your email address has not been verified, so KRNL OS cannot enable releases for you. Sign in again with an email code to verify it, then try again.',
  unavailable: 'KRNL OS could not check your account right now. Nothing was saved. Try again in a moment.',
  unknown: 'KRNL OS could not check your account. Sign out and sign in again, then try again.',
} as const;

const asText = (value: unknown) => (typeof value === 'string' ? value : '');

/** Reads the person from WorkOS, in this request: their id is the one the signed-in token carries, and their
 *  email and whether it is verified are WorkOS's, never the browser's. */
export async function verifiedPerson(subject: string): Promise<VerifiedPerson> {
  const wos = workosConfig();
  if (!wos || !/^[A-Za-z0-9_-]{1,100}$/.test(subject)) throw new ConvexError({ code: 'unauthenticated', message: PERSON_MESSAGES.unknown });
  let user: Record<string, unknown>;
  try {
    user = await workosGet(wos, `/user_management/users/${encodeURIComponent(subject)}`);
  } catch (e) {
    // WorkOS not knowing the person is an answer; anything else means it could not be asked.
    const unknown = e instanceof AuthError && e.upstream === 404;
    if (!(e instanceof AuthError)) console.error('[provision]', e);
    throw new ConvexError({ code: unknown ? 'unauthenticated' : 'account_unavailable', message: unknown ? PERSON_MESSAGES.unknown : PERSON_MESSAGES.unavailable });
  }
  const email = asText(user.email).trim();
  if (user.id !== subject || !email || email.length > 254) throw new ConvexError({ code: 'account_unavailable', message: PERSON_MESSAGES.unknown });
  // The strict answer: only the boolean true is verified. Anything else, or nothing, is not.
  if (user.email_verified !== true) throw new ConvexError({ code: 'email_unverified', message: PERSON_MESSAGES.unverified });
  const name = [asText(user.first_name), asText(user.last_name)].filter(Boolean).join(' ').trim().slice(0, 200);
  return { sub: subject, email, ...(name ? { name } : {}), emailVerified: true };
}

/* ---- the assertion ---- */

/** The assertion for one person's one request. HS256 with the first secret, `typ` krnl-provision+jwt, audience
 *  the provision address, a minute to live, and a fresh `jti`. Made for the person given and no one else. */
export async function makeAssertion(p: Provisioning, who: VerifiedPerson, nowMs = Date.now()) {
  const issued = Math.floor(nowMs / 1000);
  return await new SignJWT({ email: who.email, email_verified: who.emailVerified, ...(who.name ? { name: who.name } : {}) })
    .setProtectedHeader({ alg: 'HS256', typ: ASSERTION_TYPE })
    .setIssuer(p.issuer)
    .setAudience(`${p.origin}${PROVISION_PATH}`)
    .setSubject(who.sub)
    .setIssuedAt(issued)
    .setExpirationTime(issued + ASSERTION_SECONDS)
    .setJti(randomUUID())
    .sign(new TextEncoder().encode(p.secret));
}

/* ---- the call ---- */

export type Command = 'products.list' | 'product.enable' | 'token.revoke';

/** Why a call to what changed? did not give an answer to use. `detail` is what it said in its own words, kept
 *  for `describe` to read and never shown. */
export class ProvisionError extends Error {
  constructor(
    readonly kind: 'down' | 'timeout' | 'refused' | 'garbled',
    readonly status = 0,
    readonly code = '',
    readonly detail = '',
  ) {
    super(`provisioning ${kind}`);
  }
}

/** A short machine word out of something a server sent, for the log: letters, digits and . _ - only. */
const plainCode = (value: unknown) => asText(value).replace(/[^\w.-]/g, '').slice(0, 60);

async function readCapped(response: Response) {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > MAX_ANSWER_BYTES) return null;
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One provisioning command as `who`, to what changed? or what's true? (`p.origin`). Returns the app's `data` or
 *  throws a ProvisionError. */
export async function provisionCall(p: Provisioning, who: VerifiedPerson, command: Command, args: Record<string, unknown>): Promise<unknown> {
  const assertion = await makeAssertion(p, who);
  let response: Response;
  try {
    response = await fetch(`${p.origin}${PROVISION_PATH}`, {
      method: 'POST',
      // The assertion can only go where it was addressed.
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', 'Authorization': `KRNL ${assertion}` },
      body: JSON.stringify({ command, args }),
    });
  } catch (e) {
    const timedOut = e instanceof Error && e.name === 'TimeoutError';
    console.warn('[provision] could not reach the app', { origin: p.origin, command, why: timedOut ? 'timeout' : 'unreachable' });
    throw new ProvisionError(timedOut ? 'timeout' : 'down');
  }
  let raw: string | null;
  try {
    raw = await readCapped(response);
  } catch (e) {
    const timedOut = e instanceof Error && e.name === 'TimeoutError';
    throw new ProvisionError(timedOut ? 'timeout' : 'down');
  }
  let body: unknown = null;
  try {
    body = raw === null ? null : JSON.parse(raw);
  } catch {
    body = null;
  }
  const answer = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (!answer || typeof answer.ok !== 'boolean') {
    console.warn('[provision] the app answered with something else', { origin: p.origin, command, status: response.status });
    throw new ProvisionError('garbled', response.status);
  }
  if (!answer.ok || !response.ok) {
    const error = answer.error && typeof answer.error === 'object' ? (answer.error as Record<string, unknown>) : {};
    const code = plainCode(error.code);
    console.warn('[provision] the app refused a request', { origin: p.origin, command, status: response.status, code });
    throw new ProvisionError('refused', response.status, code, asText(error.message).slice(0, 400));
  }
  return answer.data;
}

/* ---- what it answers, checked ---- */

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const garbled = () => new ProvisionError('garbled');
/** A string of 1 to 200 characters, the bound the link form puts on a product id. */
function short(v: unknown) {
  if (typeof v !== 'string' || !v || v.length > 200) throw garbled();
  return v;
}

export type ListedProduct = { id: string; name: string; slug: string; krnlProjectId: string | null };
export type ListedWorkspace = { id: string; name: string; products: ListedProduct[] };

/** `products.list`: the workspaces the person owns, their own first. Each field is checked and the sizes are
 *  capped, so nothing odd travels on to the browser. */
export function parseWorkspaces(data: unknown): ListedWorkspace[] {
  if (!isRecord(data) || !Array.isArray(data.workspaces) || data.workspaces.length > 100) throw garbled();
  return data.workspaces.map((w) => {
    if (!isRecord(w) || !Array.isArray(w.products) || w.products.length > 500) throw garbled();
    return {
      id: short(w.id),
      name: short(w.name),
      products: w.products.map((x) => {
        if (!isRecord(x)) throw garbled();
        const linked = isRecord(x.krnlProject) ? x.krnlProject.id : undefined;
        return { id: short(x.id), name: short(x.name), slug: short(x.slug), krnlProjectId: typeof linked === 'string' ? linked : null };
      }),
    };
  });
}

export type Enabled = { productId: string; name?: string; slug: string; token: string; tokenId: string };

/** `product.enable`: only an answer with a well-formed token counts. Anything less saves nothing. The product's
 *  name is kept when it comes; a what changed? from before KOB-43 does not send it. `token` is the app's token
 *  shape: what changed?'s unless what's true? is asked. */
export function parseEnabled(data: unknown, token = TOKEN): Enabled {
  if (!isRecord(data)) throw garbled();
  if (typeof data.token !== 'string' || !token.test(data.token)) throw garbled();
  if (typeof data.slug !== 'string' || !SLUG.test(data.slug)) throw garbled();
  const name = data.name === undefined ? undefined : short(data.name);
  return { productId: short(data.productId), ...(name ? { name } : {}), slug: data.slug, token: data.token, tokenId: short(data.tokenId) };
}

/** `token.revoke`: whether a live token was revoked. False is a token that is not live there. */
export function parseRevoked(data: unknown): boolean {
  if (!isRecord(data) || typeof data.revoked !== 'boolean') throw garbled();
  return data.revoked;
}

/* ---- what a person reads ---- */

export const PROVISION_MESSAGES = {
  unavailable: 'what changed? is not available right now. Nothing was saved. Try again in a moment.',
  timedOut: 'what changed? did not answer in time. Nothing was saved. Try again in a moment.',
  garbled: 'what changed? answered in a way KRNL OS does not understand. Nothing was saved. Try again, and tell an admin if it keeps happening.',
  notAccepted: 'what changed? did not accept this request from KRNL OS. Nothing was saved. This is a setup problem, so tell an admin.',
  notSetUp: 'This what changed? is not set up to enable releases from KRNL OS. Use Self-hosted what changed? instead, or tell an admin.',
  notOwner: 'You do not own that what changed? workspace, so you cannot enable releases in it. Choose a workspace you own.',
  productGone: 'That product could not be found. Reload the list and choose another.',
  productTaken: 'That product is already used by another KRNL OS project. Choose another, or make a new one.',
  projectTaken: 'This project is already linked to a product in that workspace. Use that product instead.',
  reserved: 'That address is reserved. Choose another.',
  invalid: 'what changed? did not accept those details. Check the address and try again.',
  tokenLimit: 'That what changed? workspace has too many live tokens. Revoke some there, then try again.',
  clash: 'That could not be set up because of a clash. Try a different address.',
  limited: 'Too many attempts. Wait a few minutes and try again.',
  notRevoked:
    'The link is removed, but its token could not be revoked. Open what changed?, go to Agents and revoke it there, or it stays valid.',
  replacedNotRevoked:
    'The new link is saved, but the token it replaced could not be revoked. Open what changed?, go to Agents and revoke it there, or it stays valid.',
  addressTaken: (address: string, here: boolean, suggestion: string | null) =>
    `The address "${address}" ${here ? 'is already used by another product in this workspace' : 'is taken by another workspace'}.${suggestion ? ` Try "${suggestion}".` : ''}`,
} as const;

/** The two sentences what changed? gives for a taken address (KOB-45), read for the address, whose product holds
 *  it, and the free address it suggests. Each address must be a plain one, or the sentence is not used. */
const TAKEN = /^The address "([a-z0-9-]{2,71})" (is already used by another product in this workspace|is taken by another workspace)\.(?: Try "([a-z0-9-]{2,71})"\.)?$/;

/** What to tell a person about a failed call, as an error the browser shows. Never what the other side said. */
export function describe(e: ProvisionError, command: Command): ConvexError<{ code: string; message: string; suggestion?: string }> {
  const say = (code: string, message: string, suggestion?: string) => new ConvexError({ code, message, ...(suggestion ? { suggestion } : {}) });
  if (e.kind === 'down') return say('service_unreachable', PROVISION_MESSAGES.unavailable);
  if (e.kind === 'timeout') return say('service_unreachable', PROVISION_MESSAGES.timedOut);
  if (e.kind === 'garbled') return say('service_unreachable', PROVISION_MESSAGES.garbled);
  const { status, code, detail } = e;
  if (status === 401) return say('provision_rejected', PROVISION_MESSAGES.notAccepted);
  if (status === 403) return say('not_owner', PROVISION_MESSAGES.notOwner);
  if (status === 404 && code === 'not_found' && command === 'product.enable' && /product/i.test(detail)) return say('product_gone', PROVISION_MESSAGES.productGone);
  if (status === 404 || status === 503) return say('not_set_up', PROVISION_MESSAGES.notSetUp);
  if (code === 'conflict') {
    const taken = TAKEN.exec(detail);
    if (taken) {
      const suggestion = taken[3] && SLUG.test(taken[3]) ? taken[3] : null;
      return say('address_taken', PROVISION_MESSAGES.addressTaken(taken[1], taken[2].startsWith('is already'), suggestion), suggestion ?? undefined);
    }
    if (/another KRNL OS project/.test(detail)) return say('product_taken', PROVISION_MESSAGES.productTaken);
    if (/already linked to a product/.test(detail)) return say('project_taken', PROVISION_MESSAGES.projectTaken);
    return say('conflict', PROVISION_MESSAGES.clash);
  }
  if (code === 'invalid_arguments') return say(/reserved/i.test(detail) ? 'address_reserved' : 'bad_request', /reserved/i.test(detail) ? PROVISION_MESSAGES.reserved : PROVISION_MESSAGES.invalid);
  if (code === 'limit') return say('token_limit', PROVISION_MESSAGES.tokenLimit);
  return say('service_error', PROVISION_MESSAGES.unavailable);
}
