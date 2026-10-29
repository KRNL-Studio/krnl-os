// what's true? keeps a project's docs true (docs/whats-true.md). A project links one what's true? product: Enable docs
// makes the product and its token with the person's own rights there, or an admin links a self-hosted one with a
// token. The Docs page reads it, agents read it through the docs tools, and what's true? sends signed events that
// open and close `docs` issues. Nothing here can approve a doc or answer a legal question: those are a person's, in
// what's true?, and its token cannot reach them either.
import { ConvexError, v } from 'convex/values';
import { MINUTE, RateLimiter } from '@convex-dev/rate-limiter';
import { action, internalAction, internalMutation, internalQuery, query } from './_generated/server';
import type { ActionCtx, MutationCtx, QueryCtx } from './_generated/server';
import { components, internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { access, atLeast, fail, isAdmin, liveProject, requireMember } from './lib/access';
import { addActivity } from './lib/issueActivity';
import {
  ProvisionError,
  SLUG,
  parseEnabled,
  parseRevoked,
  parseWorkspaces,
  provisionCall,
  verifiedPerson,
  type Command,
  type Provisioning,
  type VerifiedPerson,
} from './lib/provision';
import {
  DOCS_MESSAGES,
  DOCS_TOOLS,
  WHATS_TRUE_TOKEN,
  canSeal,
  describe,
  docsProvisioning,
  remote,
  seal,
  serviceOrigin,
  unseal,
} from './lib/whatsTrue';
import { createIssue, moveFromService } from './issues';
import { callerFor, projectFor } from './agentApi';
import { agentGrantLive, principalFor } from './mcpOAuth';

const MANAGE = 'Only an owner or admin can link docs';
const SERVICE = "what's true?";

export async function linkOf(ctx: QueryCtx, projectId: Id<'projects'>) {
  return await ctx.db.query('whatsTrueLinks').withIndex('by_projectId', (q) => q.eq('projectId', projectId)).first();
}

/** A person who can see the project's knowledge. Agents use the docs tools (agentCall), never a person's page. */
async function rights(ctx: QueryCtx, projectId: Id<'projects'>) {
  const project = await liveProject(ctx, projectId);
  if (!project) fail('not_found', 'No such project');
  const member = await requireMember(ctx, project.workspaceId);
  if (member.kind !== 'human') fail('forbidden', 'Use a human session');
  const perms = await access(ctx, member).perms(projectId);
  if (!atLeast(perms.docs, 'view')) fail('forbidden', 'You need access to knowledge in this project');
  return { project, member, canManage: isAdmin(member), link: await linkOf(ctx, projectId) };
}

const appUrl = (link: Pick<Doc<'whatsTrueLinks'>, 'origin' | 'slug'>) => `${link.origin}/app/p/${link.slug}`;

export const status = query({
  args: { projectId: v.id('projects') },
  returns: v.object({
    product: v.union(v.null(), v.object({ name: v.string(), slug: v.string(), appUrl: v.string(), provisioned: v.boolean() })),
    canManage: v.boolean(),
    // Whether this server can link docs at all: it holds tokens sealed with WHATS_TRUE_ENCRYPTION_KEY.
    available: v.boolean(),
    // The what's true? Enable docs would use, when this person may link docs and this server is set up for it.
    provisioning: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, { projectId }) => {
    const r = await rights(ctx, projectId);
    return {
      product: r.link ? { name: r.link.name, slug: r.link.slug, appUrl: appUrl(r.link), provisioned: r.link.tokenId !== undefined } : null,
      canManage: r.canManage,
      available: canSeal(),
      provisioning: r.canManage && canSeal() ? (docsProvisioning()?.origin ?? null) : null,
    };
  },
});
export const authority = internalQuery({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => await rights(ctx, projectId),
});

/* ---- one change to the link at a time (as whatChanged.ts) ---- */

/** Longer than the calls a change makes (WorkOS, and at most three to what's true?), so it runs out only for a
 *  change whose function was stopped. */
const LEASE_MS = 3 * MINUTE;
const CALLS_MS = MINUTE;
const BUSY = 'Another change to this project’s docs link is still going. Try again in a minute.';

export const claim = internalMutation({
  args: { projectId: v.id('projects'), lease: v.string() },
  returns: v.union(v.null(), v.object({ productId: v.string(), origin: v.string(), credential: v.string(), tokenId: v.optional(v.string()), remoteWorkspaceId: v.optional(v.string()) })),
  handler: async (ctx, { projectId, lease }) => {
    const r = await rights(ctx, projectId);
    if (!r.canManage) fail('forbidden', MANAGE);
    const now = Date.now();
    if (r.project.whatsTrueLease && r.project.whatsTrueLease.until > now) fail('conflict', BUSY);
    await ctx.db.patch('projects', projectId, { whatsTrueLease: { id: lease, until: now + LEASE_MS } });
    const l = r.link;
    return l ? { productId: l.productId, origin: l.origin, credential: l.credential, tokenId: l.tokenId, remoteWorkspaceId: l.remoteWorkspaceId } : null;
  },
});
type Held = { productId: string; origin: string; credential: string; tokenId?: string; remoteWorkspaceId?: string };

/** Checked just before what's true? is asked to make or revoke a token: the person still manages the project, and
 *  the lease is still theirs with time for what comes next. */
export const proceed = internalQuery({
  args: { projectId: v.id('projects'), lease: v.string() },
  returns: v.null(),
  handler: async (ctx, { projectId, lease }) => {
    const r = await rights(ctx, projectId);
    if (!r.canManage) fail('forbidden', MANAGE);
    const held = r.project.whatsTrueLease;
    if (held?.id !== lease || held.until < Date.now() + CALLS_MS) fail('conflict', BUSY);
    return null;
  },
});
export const release = internalMutation({
  args: { projectId: v.id('projects'), lease: v.string() },
  returns: v.null(),
  handler: async (ctx, { projectId, lease }) => {
    const project = await ctx.db.get('projects', projectId);
    if (project?.whatsTrueLease?.id === lease) await ctx.db.patch('projects', projectId, { whatsTrueLease: undefined });
    return null;
  },
});
async function leased<T>(ctx: ActionCtx, projectId: Id<'projects'>, change: (held: Held | null, lease: string) => Promise<T>): Promise<T> {
  const lease = crypto.randomUUID();
  const held = await ctx.runMutation(internal.whatsTrue.claim, { projectId, lease });
  try {
    return await change(held, lease);
  } finally {
    await ctx.runMutation(internal.whatsTrue.release, { projectId, lease }).catch((e) => console.error('[whatsTrue] lease', e));
  }
}

/** Puts the project's link in place of the one it had, or takes it away, for the change holding `lease`.
 *  `changedThere`: what's true? has already made or revoked a token for this save, so the person's rights are not
 *  checked again (`proceed` did, just before) and what was done there is kept. Otherwise they are checked here. */
export const save = internalMutation({
  args: {
    projectId: v.id('projects'),
    lease: v.string(),
    changedThere: v.boolean(),
    put: v.optional(
      v.object({
        origin: v.string(),
        productId: v.string(),
        credential: v.string(),
        tokenId: v.optional(v.string()),
        remoteWorkspaceId: v.optional(v.string()),
        name: v.string(),
        slug: v.string(),
      }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, { projectId, lease, changedThere, put }) => {
    const r = changedThere ? null : await rights(ctx, projectId);
    if (r && !r.canManage) fail('forbidden', MANAGE);
    const project = r?.project ?? (await liveProject(ctx, projectId));
    if (!project) fail('not_found', 'No such project');
    const held = project.whatsTrueLease;
    if (held?.id !== lease || held.until <= Date.now()) fail('conflict', BUSY);
    for (const old of await ctx.db.query('whatsTrueLinks').withIndex('by_projectId', (q) => q.eq('projectId', projectId)).take(10))
      await ctx.db.delete('whatsTrueLinks', old._id);
    if (put) {
      const me = r?.member ?? (await requireMember(ctx, project.workspaceId));
      await ctx.db.insert('whatsTrueLinks', { ...put, workspaceId: project.workspaceId, projectId, enabledBy: me._id });
    }
    return null;
  },
});

/* ---- Enable docs: KRNL OS makes the product and the token, as the person ---- */

const limiter = new RateLimiter(components.rateLimiter, {
  docsProvisioning: { kind: 'token bucket', rate: 30, period: 10 * MINUTE, capacity: 30 },
});
export const spend = internalMutation({
  args: { projectId: v.id('projects') },
  returns: v.boolean(),
  handler: async (ctx, { projectId }) => {
    const r = await rights(ctx, projectId);
    return (await limiter.limit(ctx, 'docsProvisioning', { key: r.member.userId ?? r.member._id })).ok;
  },
});

type Session = { p: Provisioning; who: VerifiedPerson };

async function openSession(ctx: ActionCtx, projectId: Id<'projects'>): Promise<Session> {
  const p = docsProvisioning();
  if (!p) fail('not_configured', DOCS_MESSAGES.notConfigured);
  if (!(await ctx.runMutation(internal.whatsTrue.spend, { projectId }))) fail('rate_limited', DOCS_MESSAGES.limited);
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) fail('unauthenticated', 'Sign in first');
  return { p, who: await verifiedPerson(identity.subject) };
}
async function tryOpen(ctx: ActionCtx, projectId: Id<'projects'>) {
  try {
    return await openSession(ctx, projectId);
  } catch (e) {
    if (!(e instanceof ConvexError)) console.error('[whatsTrue]', e);
    return null;
  }
}
async function ask<T>(s: Session, command: Command, args: Record<string, unknown>, parse: (data: unknown) => T): Promise<T> {
  try {
    return parse(await provisionCall(s.p, s.who, command, args));
  } catch (e) {
    throw e instanceof ProvisionError ? describe(e, command) : e;
  }
}

/** Revokes the token a link holds, as the person in `s`. It never throws: a link the person asked to remove goes
 *  whatever happens here. `unknown`: the revoke was sent but its answer was lost, so it may have been done. */
async function revokeLinkToken(s: Session | null, link: Held, projectId: Id<'projects'>): Promise<'revoked' | 'kept' | 'unknown'> {
  if (!s || link.origin !== s.p.origin) return 'kept';
  let request: { workspaceId: string; token: string };
  try {
    const workspaceId =
      link.remoteWorkspaceId ??
      (await ask(s, 'products.list', {}, parseWorkspaces)).find((w) => w.products.some((x) => x.id === link.productId))?.id;
    if (!workspaceId) return 'kept';
    request = { workspaceId, token: unseal(link.credential, projectId) };
  } catch (e) {
    if (!(e instanceof ProvisionError) && !(e instanceof ConvexError)) console.error('[whatsTrue]', e);
    return 'kept';
  }
  try {
    parseRevoked(await provisionCall(s.p, s.who, 'token.revoke', request));
    return 'revoked';
  } catch (e) {
    if (e instanceof ProvisionError && e.kind === 'refused' && e.status < 500) return 'kept';
    if (!(e instanceof ProvisionError)) console.error('[whatsTrue]', e);
    return 'unknown';
  }
}

/** As much of `value` as fits in `units` UTF-16 units, never half of an emoji. */
function fit(value: string, units: number) {
  let out = '';
  for (const character of value.replace(/\s+/g, ' ').trim()) {
    if (out.length + character.length > units) break;
    out += character;
  }
  return out.trim();
}

const choice = v.object({
  id: v.string(),
  name: v.string(),
  products: v.array(v.object({ id: v.string(), name: v.string(), slug: v.string(), linkedElsewhere: v.boolean() })),
});

/** The what's true? workspaces the person owns, for Enable docs. None: `signUp` is where they make one. */
export const products = action({
  args: { projectId: v.id('projects') },
  returns: v.object({ workspaces: v.array(choice), signUp: v.union(v.string(), v.null()) }),
  handler: async (ctx, { projectId }): Promise<{ workspaces: Array<typeof choice.type>; signUp: string | null }> => {
    const r = await ctx.runQuery(internal.whatsTrue.authority, { projectId });
    if (!r.canManage) fail('forbidden', MANAGE);
    const s = await openSession(ctx, projectId);
    const listed = await ask(s, 'products.list', {}, parseWorkspaces);
    return {
      // A product another KRNL OS project holds is shown as taken, without saying which.
      workspaces: listed.map((w) => ({
        id: w.id,
        name: w.name,
        products: w.products.map(({ id, name, slug, krnlProjectId }) => ({ id, name, slug, linkedElsewhere: krnlProjectId !== null && krnlProjectId !== projectId })),
      })),
      signUp: listed.length ? null : `${s.p.origin}/app`,
    };
  },
});

export const enable = action({
  args: {
    projectId: v.id('projects'),
    workspaceId: v.string(),
    // An existing product, or a new one with this name (the project's when left out) and address.
    productId: v.optional(v.string()),
    name: v.optional(v.string()),
    slug: v.optional(v.string()),
  },
  returns: v.object({ name: v.string(), appUrl: v.string() }),
  handler: async (ctx, args): Promise<{ name: string; appUrl: string }> => {
    const { projectId, workspaceId } = args;
    const r = await ctx.runQuery(internal.whatsTrue.authority, { projectId });
    if (!r.canManage) fail('forbidden', MANAGE);
    if (!workspaceId.trim() || workspaceId.length > 200 || (args.productId !== undefined && (!args.productId.trim() || args.productId.length > 200)))
      fail('bad_request', "Choose a what's true? workspace and product");
    if (args.slug !== undefined && !SLUG.test(args.slug) || (args.slug?.length ?? 0) > 60)
      fail('bad_request', 'An address is 2 to 60 lowercase letters, numbers and hyphens, and starts with a letter or number');
    const projectName = fit(r.project.name, 100);
    if (!projectName) fail('bad_request', 'Name the project first');
    const productName = args.name === undefined ? undefined : fit(args.name, 100);
    if (productName === '') fail('bad_request', 'Name the product');
    // A token that cannot be stored must not be made.
    seal('check', projectId);
    return await leased(ctx, projectId, async (held, lease) => {
      // Enabling again for the linked product replaces its token. Another product means unlinking this one first,
      // so its token is revoked by someone who can see it go.
      if (held && (!args.productId || args.productId !== held.productId)) fail('conflict', 'This project already has docs linked. Unlink them first.');
      const s = await openSession(ctx, projectId);
      await ctx.runQuery(internal.whatsTrue.proceed, { projectId, lease });
      const url = new URL(`/w/${r.project.workspaceId}/p/${projectId}/product-docs`, s.p.issuer).href;
      const made = await ask(
        s,
        'product.enable',
        {
          workspaceId,
          krnlProject: { id: projectId, name: projectName, url },
          ...(args.productId ? { productId: args.productId } : {}),
          ...(productName && !args.productId ? { name: productName } : {}),
          ...(args.slug && !args.productId ? { slug: args.slug } : {}),
        },
        (data) => parseEnabled(data, WHATS_TRUE_TOKEN),
      );
      const name = made.name ?? productName ?? projectName;
      try {
        await ctx.runMutation(internal.whatsTrue.save, {
          projectId,
          lease,
          changedThere: true,
          put: { origin: s.p.origin, productId: made.productId, credential: seal(made.token, projectId), tokenId: made.tokenId, remoteWorkspaceId: workspaceId, name, slug: made.slug },
        });
      } catch (e) {
        // The link could not be kept, so its token must not stay live with no one holding it.
        await provisionCall(s.p, s.who, 'token.revoke', { workspaceId, token: made.token }).catch(() => undefined);
        throw e;
      }
      // what's true? revoked the token it made for this project before. One pasted by hand goes here.
      if (held && held.tokenId === undefined) await revokeLinkToken(s, held, projectId);
      return { name, appUrl: appUrl({ origin: s.p.origin, slug: made.slug }) };
    });
  },
});

/** Links a self-hosted what's true? (or any approved one) with a product token someone made there. */
export const link = action({
  args: { projectId: v.id('projects'), origin: v.string(), token: v.string() },
  returns: v.object({ name: v.string(), appUrl: v.string() }),
  handler: async (ctx, args): Promise<{ name: string; appUrl: string }> => {
    const r = await ctx.runQuery(internal.whatsTrue.authority, { projectId: args.projectId });
    if (!r.canManage) fail('forbidden', MANAGE);
    const token = args.token.trim();
    if (!WHATS_TRUE_TOKEN.test(token)) fail('bad_request', "Paste a what's true? product token. It starts with wt_.");
    const origin = serviceOrigin(args.origin.trim());
    seal('check', args.projectId);
    return await leased(ctx, args.projectId, async (held, lease) => {
      if (held) fail('conflict', 'This project already has docs linked. Unlink them first.');
      const answer = await remote(origin, token, 'workspace.get', {});
      if (!answer.ok) {
        if (answer.error.code === 'unauthorized') fail('token_rejected', DOCS_MESSAGES.tokenRejected);
        fail('service_error', `what's true? could not link this product: ${answer.error.message}`);
      }
      const listed = (answer.data as { products?: unknown } | null)?.products;
      const product = Array.isArray(listed) && listed.length === 1 ? (listed[0] as { id?: unknown; name?: unknown; slug?: unknown }) : null;
      if (!product || typeof product.id !== 'string' || typeof product.name !== 'string' || typeof product.slug !== 'string' || !SLUG.test(product.slug))
        fail('token_scope', DOCS_MESSAGES.tokenOtherProduct);
      const name = fit(product.name, 100) || product.slug;
      // Nothing was changed in what's true?, so the person's rights are checked again in the write.
      await ctx.runMutation(internal.whatsTrue.save, {
        projectId: args.projectId,
        lease,
        changedThere: false,
        put: { origin, productId: product.id.slice(0, 200), credential: seal(token, args.projectId), name, slug: product.slug },
      });
      return { name, appUrl: appUrl({ origin, slug: product.slug }) };
    });
  },
});

/** Unlinks the project's docs, revoking the token first where KRNL OS can. Issues already opened stay. */
export const unlink = action({
  args: { projectId: v.id('projects') },
  returns: v.object({ revoked: v.boolean(), notice: v.union(v.string(), v.null()) }),
  handler: async (ctx, { projectId }): Promise<{ revoked: boolean; notice: string | null }> => {
    const r = await ctx.runQuery(internal.whatsTrue.authority, { projectId });
    if (!r.canManage) fail('forbidden', MANAGE);
    return await leased(ctx, projectId, async (held, lease) => {
      if (!held) return { revoked: false, notice: null };
      const s = await tryOpen(ctx, projectId);
      await ctx.runQuery(internal.whatsTrue.proceed, { projectId, lease });
      const outcome = await revokeLinkToken(s, held, projectId);
      await ctx.runMutation(internal.whatsTrue.save, { projectId, lease, changedThere: outcome !== 'kept' });
      const revoked = outcome === 'revoked';
      return { revoked, notice: revoked ? null : DOCS_MESSAGES.notRevoked };
    });
  },
});

/* ---- the Docs page ---- */

export const credential = internalQuery({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    const r = await rights(ctx, projectId);
    if (!r.link) fail('not_found', 'Docs are not linked to this project');
    return { origin: r.link.origin, credential: r.link.credential, name: r.link.name, slug: r.link.slug };
  },
});

type Reason =
  | { kind: 'paths'; pr: number; title: string; files: string[] }
  | { kind: 'features'; pr: number; title: string; labels: string[] }
  | { kind: 'fact'; key: string; was: { value: string } | null; now: { value: string; status: string } | null; pr: number | null }
  | { kind: 'age'; due: string };

/** Why a doc may no longer be true, in a line. */
function reasonLine(r: Reason) {
  if (r.kind === 'paths') return `PR ${r.pr}, "${r.title}", changed ${r.files.slice(0, 5).join(', ')}${r.files.length > 5 ? ` and ${r.files.length - 5} more` : ''}`;
  if (r.kind === 'features') return `PR ${r.pr}, "${r.title}", is labelled ${r.labels.join(', ')}`;
  if (r.kind === 'fact')
    return `${r.key} changed${r.was ? ` from "${r.was.value}"` : ''}${r.now ? ` to "${r.now.value}"${r.now.status === 'retired' ? ' (retired)' : ''}` : ' and was removed'}${r.pr ? ` in PR ${r.pr}` : ''}`;
  if (r.kind === 'age') return `It was due for review on ${r.due}`;
  return 'Something it depends on changed';
}

const nullable = <T extends Parameters<typeof v.union>[0]>(x: T) => v.union(x, v.null());
const overviewShape = v.object({
  product: v.object({
    name: v.string(),
    appUrl: v.string(),
    repo: v.string(),
    enforced: nullable(v.boolean()),
    indexedAt: nullable(v.number()),
    indexError: nullable(v.string()),
  }),
  tiers: v.array(v.object({ tier: v.string(), published: v.number(), stale: v.number(), overdue: v.number() })),
  stale: v.array(
    v.object({
      id: v.string(),
      docTitle: v.string(),
      tier: v.string(),
      status: v.string(),
      reasons: v.array(v.string()),
      openedAt: v.number(),
      url: v.string(),
      issue: nullable(v.object({ key: v.string(), url: v.string() })),
    }),
  ),
  due: v.array(v.object({ docId: v.string(), title: v.string(), tier: v.string(), due: v.string(), url: v.string() })),
});
type Overview = typeof overviewShape.type;
const TIERS = ['legal', 'support', 'changelog', 'internal'];
/** Docs due within this many days are listed as due. */
const DUE_SOON_DAYS = 30;

type ListedDoc = { docId: string; title: string; tier: string; status: string; due: string | null };
type ListedStale = { id: string; docId: string; docTitle: string; tier: string; status: string; reasons: Reason[]; openedAt: number; krnlIssue: { key: string; url: string } | null };

/** What the Docs page shows: health by tier, open stale records and why, docs due for review, and whether the
 *  repository requires the check. Read with the project's token; every link goes to what's true?. */
export const overview = action({
  args: { projectId: v.id('projects') },
  returns: overviewShape,
  handler: async (ctx, { projectId }): Promise<Overview> => {
    const c = await ctx.runQuery(internal.whatsTrue.credential, { projectId });
    const token = unseal(c.credential, projectId);
    const [workspace, docs, stale] = await Promise.all([
      remote(c.origin, token, 'workspace.get', {}),
      remote(c.origin, token, 'docs.list', {}),
      remote(c.origin, token, 'stale.list', { status: 'active', limit: 100 }),
    ]);
    for (const answer of [workspace, docs, stale])
      if (!answer.ok) fail(answer.error.code === 'unauthorized' ? 'token_rejected' : 'service_error', answer.error.code === 'unauthorized' ? 'what\'s true? no longer accepts this project\'s token. An admin can enable docs again.' : `what's true?: ${answer.error.message}`);
    const product = ((workspace as { data: { products?: Array<Record<string, unknown>> } }).data.products ?? [])[0] ?? {};
    const docRows = ((docs as { data: { docs?: ListedDoc[] } }).data.docs ?? []).filter((d) => d.status === 'published');
    const records = (stale as { data: { records?: ListedStale[] } }).data.records ?? [];
    const base = appUrl(c);
    const today = new Date().toISOString().slice(0, 10);
    const soon = new Date(Date.now() + DUE_SOON_DAYS * 86_400_000).toISOString().slice(0, 10);
    const staleDocs = new Set(records.map((s) => s.docId));
    const str = (x: unknown) => (typeof x === 'string' ? x : null);
    return {
      product: {
        name: str(product.name) ?? c.name,
        appUrl: base,
        repo: str(product.repo) ?? '',
        enforced: typeof product.enforced === 'boolean' ? product.enforced : null,
        indexedAt: typeof product.indexedAt === 'number' ? product.indexedAt : null,
        indexError: str(product.indexError),
      },
      tiers: TIERS.map((tier) => {
        const mine = docRows.filter((d) => d.tier === tier);
        return { tier, published: mine.length, stale: mine.filter((d) => staleDocs.has(d.docId)).length, overdue: mine.filter((d) => d.due !== null && d.due < today).length };
      }).filter((t) => t.published > 0),
      stale: records.slice(0, 50).map((s) => ({
        id: s.id,
        docTitle: s.docTitle,
        tier: s.tier,
        status: s.status,
        reasons: (s.reasons ?? []).slice(-5).map(reasonLine),
        openedAt: s.openedAt,
        url: `${base}/stale/${encodeURIComponent(s.id)}`,
        issue: s.krnlIssue ?? null,
      })),
      due: docRows
        .filter((d): d is ListedDoc & { due: string } => d.due !== null && d.due <= soon)
        .sort((a, b) => a.due.localeCompare(b.due))
        .slice(0, 50)
        .map((d) => ({ docId: d.docId, title: d.title, tier: d.tier, due: d.due, url: `${base}/${d.tier === 'legal' ? 'legal' : 'docs'}/${encodeURIComponent(d.docId)}` })),
    };
  },
});

/* ---- the docs tools (public/agent/atlas-tools.mjs) ---- */

const callerArgs = {
  tokenHash: v.optional(v.string()),
  agent: v.optional(v.string()),
  grantTokenHash: v.optional(v.string()),
  // A person's remote MCP connection (server/handler.ts), instead of an agent's key.
  mcpTokenHash: v.optional(v.string()),
};

/** The agent or connected person asking, the project they named (which they must be able to see, knowledge
 *  included), and its link. */
export const agentContext = internalQuery({
  args: { ...callerArgs, project: v.string() },
  handler: async (ctx, a) => {
    let me: Doc<'members'> | null;
    if (a.mcpTokenHash !== undefined) {
      if (!a.mcpTokenHash || a.tokenHash !== undefined) fail('forbidden', 'This operation is unavailable to cloud clients');
      me = (await principalFor(ctx, a.mcpTokenHash))?.member ?? null;
      if (!me) fail('unauthorized', 'OAuth access token is invalid or expired');
    } else {
      if (!a.tokenHash) fail('unauthorized', 'A device key is required');
      if (a.grantTokenHash !== undefined && !(await agentGrantLive(ctx, a.grantTokenHash, a.tokenHash))) fail('forbidden', 'This connection was revoked');
      me = (await callerFor(ctx, a.tokenHash, a.agent ?? '')).me;
      if (!me) fail('unauthorized', 'Check in before reading docs');
    }
    const project = (await projectFor(ctx as MutationCtx, me, a.project))!;
    if (!atLeast((await access(ctx, me).perms(project._id)).docs, 'view')) fail('forbidden', 'You need access to knowledge in this project');
    const link = await linkOf(ctx, project._id);
    if (!link) fail('not_found', `${project.name} has no docs linked. A person enables docs on the project's Docs page.`);
    return { projectId: project._id, origin: link.origin, credential: link.credential };
  },
});

/** One docs tool call. Only the commands in DOCS_TOOLS are sent, with only the arguments each takes. */
export const agentCall = internalAction({
  args: { ...callerArgs, action: v.string(), args: v.any() },
  returns: v.any(),
  handler: async (ctx, { action, args, ...caller }): Promise<unknown> => {
    const tool = Object.prototype.hasOwnProperty.call(DOCS_TOOLS, action) ? DOCS_TOOLS[action] : null;
    if (!tool) fail('bad_request', 'Unknown docs tool');
    const a = (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
    if (typeof a.project !== 'string' || !a.project.trim()) fail('bad_request', 'Name the project: its name, key or id');
    const c = await ctx.runQuery(internal.whatsTrue.agentContext, { ...caller, project: a.project });
    const answer = await remote(c.origin, unseal(c.credential, c.projectId), tool.command, tool.args(a));
    if (!answer.ok) {
      const code = answer.error.code === 'not_found' ? 'not_found' : answer.error.code === 'unauthorized' ? 'forbidden' : 'bad_request';
      fail(code, `what's true?: ${answer.error.message}`);
    }
    return tool.answer ? tool.answer(answer.data, a) : answer.data;
  },
});

/* ---- events from what's true? (convex/http.ts) ---- */

type Result = { status: number; body: { ok: true; data: Record<string, unknown> } | { ok: false; error: { code: string; message: string } } };
const refuse = (status: number, code: string, message: string): Result => ({ status, body: { ok: false, error: { code, message } } });

const text = (x: unknown, max: number) => (typeof x === 'string' && x.length > 0 && x.length <= max ? x : null);

/** Who files the issues what's true? opens: whoever linked it while they may file issues here, otherwise the
 *  first owner or admin who may. Never an agent. */
async function filer(ctx: MutationCtx, project: Doc<'projects'>, link: Doc<'whatsTrueLinks'>) {
  const may = async (m: Doc<'members'> | null) =>
    !!m && m.kind === 'human' && !m.removed && m.workspaceId === project.workspaceId && atLeast((await access(ctx, m).perms(project._id)).issues, 'edit');
  const first = await ctx.db.get('members', link.enabledBy);
  if (await may(first)) return first!;
  // A person let back in with a room code is marked `removed: false`; one who never left has no mark.
  for (const role of ['owner', 'admin'] as const)
    for (const removed of [undefined, false]) {
      const rows = await ctx.db
        .query('members')
        .withIndex('by_workspaceId_and_role_and_kind_and_removed', (q) => q.eq('workspaceId', project.workspaceId).eq('role', role).eq('kind', 'human').eq('removed', removed))
        .take(50);
      for (const m of rows) if (await may(m)) return m;
    }
  return null;
}

/** The first member, in the order what's true? lists them, who may approve legal docs there and can see this
 *  project's issues here. People only: a legal question never goes to an agent. */
async function legalAssignee(ctx: MutationCtx, project: Doc<'projects'>, approvers: string[]) {
  for (const email of approvers.slice(0, 50)) {
    const users = await ctx.db.query('users').withIndex('by_email', (q) => q.eq('email', email)).take(5);
    for (const user of users) {
      const m = await ctx.db.query('members').withIndex('by_userId_and_workspaceId', (q) => q.eq('userId', user._id).eq('workspaceId', project.workspaceId)).unique();
      if (m && m.kind === 'human' && !m.removed && atLeast((await access(ctx, m).perms(project._id)).issues, 'view')) return m;
    }
  }
  return null;
}

/** Acts once on one event that has been checked as signed and recent. A repeat is answered as the first was. */
export const receive = internalMutation({
  args: { event: v.any() },
  returns: v.object({ status: v.number(), body: v.any() }),
  handler: async (ctx, { event }): Promise<Result> => {
    const e = (event && typeof event === 'object' ? event : {}) as Record<string, any>;
    const eventId = text(e.id, 300);
    const type = e.type as unknown;
    const record = (e.record && typeof e.record === 'object' ? e.record : {}) as Record<string, unknown>;
    const recordId = text(record.id, 200);
    const recordUrl = text(record.url, 2000);
    if (!eventId || !recordId || !recordUrl || !/^https:\/\//.test(recordUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(recordUrl) || (type !== 'stale.opened' && type !== 'stale.cleared' && type !== 'stale.dismissed') || eventId !== `${type}:${recordId}`)
      return refuse(400, 'bad_request', 'Not an event KRNL OS reads');
    const projectId = ctx.db.normalizeId('projects', text(e.project?.id, 100) ?? '');
    const project = projectId ? await liveProject(ctx, projectId) : null;
    if (!projectId || !project) return refuse(404, 'not_found', 'No such project');
    const link = await linkOf(ctx, projectId);
    if (!link || link.productId !== e.product?.id) return refuse(404, 'not_linked', 'That product is not linked to this project');

    const seen = await ctx.db.query('whatsTrueEvents').withIndex('by_projectId_and_eventId', (q) => q.eq('projectId', projectId).eq('eventId', eventId)).unique();
    if (seen) return { status: 200, body: seen.result };
    const keep = async (result: Result['body'], issueId?: Id<'issues'>) => {
      await ctx.db.insert('whatsTrueEvents', { projectId, eventId, ...(issueId ? { issueId } : {}), result, at: Date.now() });
      return { status: 200, body: result };
    };
    const source = { name: SERVICE, url: recordUrl };

    if (type === 'stale.opened') {
      const title = text(record.title, 2000);
      const body = typeof record.body === 'string' ? record.body : '';
      if (!title) return refuse(400, 'bad_request', 'An opened record needs a title');
      const legal = record.tier === 'legal';
      const by = await filer(ctx, project, link);
      if (!by) return refuse(409, 'no_member', 'No one in this project can file issues for it');
      const approvers = Array.isArray(record.approvers) ? record.approvers.filter((x): x is string => typeof x === 'string') : [];
      const assignee = legal ? await legalAssignee(ctx, project, approvers) : null;
      const made = await createIssue(ctx, by, {
        projectId,
        title,
        description: body,
        status: 'todo',
        priority: legal ? 2 : 3,
        assigneeId: assignee?._id,
        labels: legal ? ['docs', 'legal'] : ['docs'],
      });
      await addActivity(ctx, made.id, { source, kind: 'change', body: legal ? 'opened it: a legal doc may need an answer' : 'opened it: a doc may no longer be true' });
      const origin = process.env.ATLAS_PUBLIC_URL;
      const url = origin ? new URL(`/w/${project.workspaceId}/p/${projectId}/issues/${made.id}`, origin).href : '';
      return await keep({ ok: true, data: { issue: { key: made.key, ...(url ? { url } : {}) } } }, made.id);
    }

    // A close moves the issue its record opened, if that issue is still open.
    const opened = await ctx.db
      .query('whatsTrueEvents')
      .withIndex('by_projectId_and_eventId', (q) => q.eq('projectId', projectId).eq('eventId', `stale.opened:${recordId}`))
      .unique();
    const issue = opened?.issueId ? await ctx.db.get('issues', opened.issueId) : null;
    if (!issue || issue.status === 'done' || issue.status === 'canceled') return await keep({ ok: true, data: { moved: false } });
    const cleared = type === 'stale.cleared';
    await moveFromService(ctx, issue, cleared ? 'done' : 'canceled', source, cleared ? 'the doc is true again' : 'the stale record was dismissed');
    return await keep({ ok: true, data: { moved: true } });
  },
});
