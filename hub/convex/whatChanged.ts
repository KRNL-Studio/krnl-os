import { ConvexError, v, type Infer } from 'convex/values';
import { MINUTE, RateLimiter } from '@convex-dev/rate-limiter';
import { action, internalAction, internalMutation, internalQuery, query } from './_generated/server';
import { components, internal } from './_generated/api';
import type { ActionCtx, MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { whatChangedLink, whatChangedOpen } from './schema';
import { access, fail, isAdmin, liveProject, requireMember, visibleProjectIds } from './lib/access';
import { deciderFor } from './deleteForever';
import { sha256 } from './keys';
import { agentMember, caller as callerV, passing, type Caller } from './lib/agentCaller';
import {
  PROVISION_MESSAGES,
  ProvisionError,
  SLUG,
  describe,
  parseEnabled,
  parseRevoked,
  parseWorkspaces,
  provisionCall,
  provisioning,
  verifiedPerson,
  type Command,
  type Provisioning,
  type VerifiedPerson,
} from './lib/provision';
import {
  boundArgs,
  carriesKrnlSource,
  delegatedRole,
  LINK_MESSAGES,
  permitted,
  remote,
  seal,
  serviceOrigin,
  unseal,
} from './lib/whatChanged';
import { dropProductFeeds } from './lib/releaseFeeds';
import { issueFor, projectFor } from './agentApi';

/** What the signed-in person, or the agent `as` over the agent API (KOB-142), may do with a project's releases. An
 *  agent goes through the project's link as itself, never above editor, so it never approves or publishes. What only
 *  an owner or admin may do it does as its device's owner (`decider`), never in a run. */
export async function rights(ctx: QueryCtx, projectId: Id<'projects'>, as?: Doc<'members'>) {
  const project = await liveProject(ctx, projectId);
  if (!project || (as && project.workspaceId !== as.workspaceId)) fail('not_found', 'No such project');
  if (as) {
    const visible = await visibleProjectIds(ctx, as);
    if (visible !== 'all' && !visible.has(projectId)) fail('not_found', 'No such project');
  }
  const member = as ?? (await requireMember(ctx, project.workspaceId));
  // A person's session is never lent to an agent: an agent is named by its own key, with `as`.
  if (!as && member.kind !== 'human') fail('forbidden', 'Use a human session');
  const perms = await access(ctx, member).perms(projectId);
  const role = delegatedRole(member.kind === 'human' && isAdmin(member), perms.issues, perms.docs);
  if (!role) fail('forbidden', 'You need access to issues and knowledge in this project');
  const decider = member.kind === 'human' ? member : await deciderFor(ctx, member, 'decide').catch(() => null);
  return { project, member, role, canManage: !!decider && isAdmin(decider), decider };
}

/** Refuses someone who may not manage the project's links, saying why. An agent in a run hears that a run cannot
 *  decide, not that its device's owner may not. */
export async function mustManage(ctx: QueryCtx, r: Awaited<ReturnType<typeof rights>>, refused: string) {
  if (r.canManage) return;
  if (r.member.kind !== 'human') await deciderFor(ctx, r.member, 'decide');
  fail('forbidden', refused);
}

type Link = Infer<typeof whatChangedLink>;
/** A project links at most this many products. Open Source Tools has six. */
export const MAX_PRODUCTS = 20;
const TOO_MANY = `A project can link at most ${MAX_PRODUCTS} products. Unlink one first.`;

/** The project's links, from either shape they are stored in: one object from before KOB-43, or a list. */
export function linksOf(project: Pick<Doc<'projects'>, 'whatChanged'>): Link[] {
  const saved = project.whatChanged;
  return saved === undefined ? [] : Array.isArray(saved) ? saved : [saved];
}
/** The link a request names. A request that names none means the only one, as every request did before a project
 *  could hold several, and is refused when there are several, so it never reaches a product nobody chose. */
function linkFor(links: Link[], productId: string | undefined): Link {
  if (productId === undefined) {
    if (links.length > 1) fail('bad_request', 'Choose which product first');
    if (!links[0]) fail('bad_request', 'Link a product first');
    return links[0];
  }
  const link = links.find((l) => l.productId === productId);
  if (!link) fail('not_found', 'That product is not linked to this project');
  return link;
}

export const status = query({
  args: { projectId: v.id('projects') },
  returns: v.object({
    linked: v.boolean(),
    // In the order they were linked. The name and address are what what changed? last said, or null for a link saved
    // before they were kept, until that product is next opened.
    products: v.array(
      v.object({ productId: v.string(), origin: v.string(), name: v.union(v.string(), v.null()), slug: v.union(v.string(), v.null()) }),
    ),
    canManage: v.boolean(),
    role: v.union(v.literal('publisher'), v.literal('editor'), v.literal('viewer')),
    // The what changed? address Enable releases would use, when this person can enable releases without a pasted
    // token (they may manage the link and this server is set up for it). Null: only the manual form is offered.
    provisioning: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, { projectId }) => {
    const r = await rights(ctx, projectId);
    const links = linksOf(r.project);
    return {
      linked: links.length > 0,
      products: links.map((l) => ({ productId: l.productId, origin: l.origin, name: l.name ?? null, slug: l.slug ?? null })),
      canManage: r.canManage,
      role: r.role,
      provisioning: r.canManage ? (provisioning()?.origin ?? null) : null,
    };
  },
});
export const authority = internalQuery({
  args: { projectId: v.id('projects'), caller: v.optional(v.object(callerV)) },
  handler: async (ctx, { projectId, caller: c }) => await rights(ctx, projectId, await agentMember(ctx, c)),
});
const MANAGE = 'Only an owner or admin can link a product';
/** The rights of whoever an action runs for, refused unless they may manage the project's links. */
async function managing(ctx: ActionCtx, projectId: Id<'projects'>, by?: Caller) {
  const r = await ctx.runQuery(internal.whatChanged.authority, { projectId, ...passing(by) });
  if (!r.canManage) {
    // An agent's refusal says why, as mustManage does: asked again strictly, so a run hears that it cannot decide.
    if (by) await ctx.runQuery(internal.whatChanged.decides, { caller: by });
    fail('forbidden', MANAGE);
  }
  return r;
}
/** Refuses an agent that cannot decide here: in a run, or on someone else's run. */
export const decides = internalQuery({
  args: { caller: v.object(callerV) },
  returns: v.null(),
  handler: async (ctx, { caller: c }) => {
    await deciderFor(ctx, (await agentMember(ctx, c))!, 'decide');
    return null;
  },
});
/** How long one change to a project's links may hold it. Longer than the calls a change makes (WorkOS, given up
 *  after 15 seconds, and at most three to what changed?, each given up after 25), so it runs out only for a change
 *  whose function was stopped. */
const LEASE_MS = 3 * MINUTE;
/** What a change must have left of its lease to ask what changed? to change something: two calls and the save. */
const CALLS_MS = MINUTE;
const BUSY = 'Another change to this project’s products is still going. Try again in a minute.';

/** Starts a change to the project's links: enabling, linking or unlinking a product. One goes at a time per project,
 *  so two never ask what changed? about the same product at once, a slower one never saves over a newer one, and a
 *  product being added is counted before what changed? is asked to make it. Returns the links as they are now, for
 *  the change to work from; `release` ends it. */
export const claim = internalMutation({
  args: { projectId: v.id('projects'), lease: v.string(), adds: v.boolean(), productId: v.optional(v.string()), caller: v.optional(v.object(callerV)) },
  returns: v.array(whatChangedLink),
  handler: async (ctx, { projectId, lease, adds, productId, caller: c }) => {
    const r = await rights(ctx, projectId, await agentMember(ctx, c));
    await mustManage(ctx, r, MANAGE);
    const now = Date.now();
    if (r.project.whatChangedLease && r.project.whatChangedLease.until > now) fail('conflict', BUSY);
    const links = linksOf(r.project);
    if (adds && links.length >= MAX_PRODUCTS && !links.some((l) => l.productId === productId)) fail('bad_request', TOO_MANY);
    await ctx.db.patch('projects', projectId, { whatChangedLease: { id: lease, until: now + LEASE_MS, productId } });
    return links;
  },
});
/** Checked by a change after its slow first steps and just before it asks what changed? to make or revoke a token.
 *  The person must still manage the project, and the lease must still be theirs with time for what comes next. So
 *  someone made a member meanwhile changes nothing there, and a change that outlived its lease stops before it can
 *  undo the one that took over. */
export const proceed = internalQuery({
  args: { projectId: v.id('projects'), lease: v.string(), caller: v.optional(v.object(callerV)) },
  returns: v.null(),
  handler: async (ctx, { projectId, lease, caller: c }) => {
    const r = await rights(ctx, projectId, await agentMember(ctx, c));
    await mustManage(ctx, r, MANAGE);
    const held = r.project.whatChangedLease;
    if (held?.id !== lease || held.until < Date.now() + CALLS_MS) fail('conflict', BUSY);
    return null;
  },
});
export const release = internalMutation({
  args: { projectId: v.id('projects'), lease: v.string() },
  returns: v.null(),
  handler: async (ctx, { projectId, lease }) => {
    const project = await ctx.db.get('projects', projectId);
    if (project?.whatChangedLease?.id === lease) await ctx.db.patch('projects', projectId, { whatChangedLease: undefined });
    return null;
  },
});
/** Runs one change to the project's links under its lease, and gives the lease back. The change's own answer or
 *  error is what the person hears: a lease that could not be given back runs out instead. */
async function leased<T>(
  ctx: ActionCtx,
  claim: { projectId: Id<'projects'>; adds: boolean; productId?: string },
  change: (links: Link[], lease: string) => Promise<T>,
  by?: Caller,
): Promise<T> {
  const lease = crypto.randomUUID();
  const links = await ctx.runMutation(internal.whatChanged.claim, { ...claim, lease, ...passing(by) });
  try {
    return await change(links, lease);
  } finally {
    await ctx.runMutation(internal.whatChanged.release, { projectId: claim.projectId, lease }).catch((e) => console.error('[whatChanged] lease', e));
  }
}

type Unlinked = { revoked: boolean; notice: string | null };
type LinkReply = Enabled | Unlinked;
type Reconciliation = { subject: string; projectId: Id<'projects'>; link: Link; tries: number };
type LinkAttempt =
  | { state: 'ready' | 'started'; enableId: string }
  | { state: 'linked'; result: Enabled; replacement: Reconciliation }
  | { state: 'done'; result: LinkReply; reconciliation?: Reconciliation }
  | { state: 'ended'; enableId: string };

const enabledValue = v.object({
  productId: v.string(), slug: v.string(), publicUrl: v.string(), notice: v.union(v.string(), v.null()),
});
const unlinkedValue = v.object({ revoked: v.boolean(), notice: v.union(v.string(), v.null()) });
const linkReplyValue = v.union(enabledValue, unlinkedValue);
const reconciliationValue = v.object({
  subject: v.string(), projectId: v.id('projects'), link: whatChangedLink, tries: v.number(),
});

export const beginLinkAttempt = internalMutation({
  args: {
    projectId: v.id('projects'), operationId: v.string(), intent: v.string(), enableId: v.string(),
    caller: v.optional(v.object(callerV)),
  },
  handler: async (ctx, args): Promise<{ id: Id<'releaseCommandAttempts'>; attempt: LinkAttempt }> => {
    const r = await rights(ctx, args.projectId, await agentMember(ctx, args.caller));
    await mustManage(ctx, r, MANAGE);
    const memberId = r.decider!._id;
    const prior = await ctx.db.query('releaseCommandAttempts').withIndex('by_memberId_and_operationId',
      (q) => q.eq('memberId', memberId).eq('operationId', args.operationId)).unique();
    if (prior) {
      if (prior.intent !== args.intent) fail('bad_request', 'This operation id was already used for a different change.');
      return { id: prior._id, attempt: prior.reply as LinkAttempt };
    }
    const attempt: LinkAttempt = { state: 'ready', enableId: args.enableId };
    const id = await ctx.db.insert('releaseCommandAttempts', {
      workspaceId: r.project.workspaceId, memberId, operationId: args.operationId, intent: args.intent, reply: attempt,
    });
    return { id, attempt };
  },
});

export const linkAttemptState = internalQuery({
  args: { id: v.id('releaseCommandAttempts') },
  handler: async (ctx, { id }): Promise<LinkAttempt> => {
    const row = await ctx.db.get('releaseCommandAttempts', id);
    if (!row) fail('not_found', 'No saved release operation');
    return row.reply as LinkAttempt;
  },
});

async function saveLinkAnswer(
  ctx: MutationCtx,
  id: Id<'releaseCommandAttempts'>,
  result: LinkReply,
  reconciliation?: Reconciliation,
): Promise<LinkReply> {
  const row = await ctx.db.get('releaseCommandAttempts', id);
  if (!row) fail('not_found', 'No saved release operation');
  const attempt = row.reply as LinkAttempt;
  if (attempt.state === 'done') return attempt.result;
  await ctx.db.patch('releaseCommandAttempts', id, { reply: {
    state: 'done', result, ...(reconciliation ? { reconciliation } : {}),
  } });
  if (reconciliation)
    await ctx.scheduler.runAfter(SETTLE_AGAIN[0], internal.whatChanged.reconcileUnlink, { id });
  return result;
}

export const finishLinkAttempt = internalMutation({
  args: { id: v.id('releaseCommandAttempts'), result: linkReplyValue, reconciliation: v.optional(reconciliationValue) },
  handler: async (ctx, { id, result, reconciliation }): Promise<LinkReply> =>
    await saveLinkAnswer(ctx, id, result, reconciliation),
});

/** Puts one link in (in place of the one for the same product, so the switcher keeps its order), takes one out, or
 *  both, for the change holding `lease`. A change whose lease ran out and was taken by another saves nothing.
 *  `changedThere` says whether what changed? has already made or revoked a token for this save. Then the person's
 *  rights are not checked again: `proceed` checked them just before, and what was done there is kept, since the token
 *  it replaced or revoked is already gone. Otherwise they are checked here, in the write. */
export const save = internalMutation({
  args: {
    projectId: v.id('projects'),
    lease: v.string(),
    changedThere: v.boolean(),
    put: v.optional(whatChangedLink),
    drop: v.optional(v.string()),
    /** The enable whose token `put` holds: settled in the same write (KOB-119). */
    settles: v.optional(v.string()),
    completion: v.optional(v.object({
      id: v.id('releaseCommandAttempts'),
      result: linkReplyValue,
      replacement: v.optional(reconciliationValue),
      reconciliation: v.optional(reconciliationValue),
    })),
    caller: v.optional(v.object(callerV)),
  },
  returns: v.null(),
  handler: async (ctx, { projectId, lease, changedThere, put, drop, settles, completion, caller: c }) => {
    const r = changedThere ? null : await rights(ctx, projectId, await agentMember(ctx, c));
    if (r) await mustManage(ctx, r, MANAGE);
    // A project being deleted takes no link, so a token made for it is revoked: enable does that when this fails.
    const project = r?.project ?? (await liveProject(ctx, projectId));
    if (!project) fail('not_found', 'No such project');
    const held = project.whatChangedLease;
    if (held?.id !== lease || held.until <= Date.now()) fail('conflict', BUSY);
    let links = linksOf(project).filter((l) => l.productId !== drop);
    const saved = put && { ...put, change: lease };
    if (saved) links = links.some((l) => l.productId === saved.productId) ? links.map((l) => (l.productId === saved.productId ? saved : l)) : [...links, saved];
    if (links.length > MAX_PRODUCTS) fail('bad_request', TOO_MANY);
    const open = openOf(project).filter((o) => o.id !== settles);
    if (completion) {
      const { id, result, replacement, reconciliation } = completion;
      if (replacement) {
        await ctx.db.patch('releaseCommandAttempts', id, { reply: { state: 'linked', result, replacement } });
        await ctx.scheduler.runAfter(SETTLE_AGAIN[0], internal.whatChanged.reconcileUnlink, { id });
      } else {
        await saveLinkAnswer(ctx, id, result, reconciliation);
      }
    }
    await ctx.db.patch('projects', projectId, { whatChanged: links.length ? links : undefined, ...(settles ? { whatChangedOpen: open.length ? open : undefined } : {}) });
    if (drop && !links.some((l) => l.productId === drop)) await dropProductFeeds(ctx, projectId, drop);
    return null;
  },
});
/** Keeps a link's name and address as what changed? last gave them, for the switcher. A link that has gone since
 *  is left gone. */
export const named = internalMutation({
  args: { projectId: v.id('projects'), productId: v.string(), name: v.string(), slug: v.string() },
  returns: v.null(),
  handler: async (ctx, { projectId, productId, name, slug }) => {
    const project = await ctx.db.get('projects', projectId);
    if (!project) return null;
    const links = linksOf(project);
    if (!links.some((l) => l.productId === productId && (l.name !== name || l.slug !== slug))) return null;
    await ctx.db.patch('projects', projectId, { whatChanged: links.map((l) => (l.productId === productId ? { ...l, name, slug } : l)) });
    return null;
  },
});
/* ---- Enables that did not settle (KOB-119) ----
   Enable records itself on the project before it asks what changed? to make a token, and the save that keeps the token
   in a link settles it. If the answer never comes, or the save is refused, the token may be live there with no link
   holding it. Enable then ends it (endEnable) and, if that fails too, `settle` keeps trying once the enable's lease is
   over. The project cannot be deleted for good meanwhile (deleteForever.ts, workspaceDeletion.ts). */

type Open = Infer<typeof whatChangedOpen>;
const openOf = (project: Pick<Doc<'projects'>, 'whatChangedOpen'>): Open[] => project.whatChangedOpen ?? [];
/** How long after a try that failed `settle` tries again: soon, then less often, then once a day. */
const SETTLE_AGAIN = [5 * MINUTE, 30 * MINUTE, 2 * 60 * MINUTE, 12 * 60 * MINUTE, 24 * 60 * MINUTE];

/** Records an enable, for the change holding `lease`, before what changed? is asked to make its token. Its first later
 *  try is booked for the end of the lease, when the enable can no longer save a link: it does nothing if it settled. */
export const opened = internalMutation({
  args: { projectId: v.id('projects'), lease: v.string(), open: whatChangedOpen },
  returns: v.null(),
  handler: async (ctx, { projectId, lease, open }) => {
    const project = await ctx.db.get('projects', projectId);
    const held = project?.whatChangedLease;
    if (!project || !held || held.id !== lease || held.until <= Date.now()) fail('conflict', BUSY);
    if (open.operation) {
      const row = await ctx.db.get('releaseCommandAttempts', open.operation);
      const attempt = row?.reply as LinkAttempt | undefined;
      if (attempt?.state !== 'ready' || attempt.enableId !== open.id) fail('conflict', BUSY);
      await ctx.db.patch('releaseCommandAttempts', open.operation, { reply: { ...attempt, state: 'started' } });
    }
    await ctx.db.patch('projects', projectId, { whatChangedOpen: [...openOf(project), open] });
    await ctx.scheduler.runAfter(Math.max(0, held.until - Date.now()) + 5_000, internal.whatChanged.settle, { projectId, id: open.id });
    return null;
  },
});
/** An enable has settled: nothing of it is live in what changed? that no link holds. */
export const settled = internalMutation({
  args: { projectId: v.id('projects'), id: v.string(), nothingMade: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, { projectId, id, nothingMade }) => {
    const project = await ctx.db.get('projects', projectId);
    const ended = project && openOf(project).find((item) => item.id === id);
    if (!project || !ended) return null;
    if (ended.operation) {
      const row = await ctx.db.get('releaseCommandAttempts', ended.operation);
      const attempt = row?.reply as LinkAttempt | undefined;
      if (attempt?.state === 'started') {
        await ctx.db.patch('releaseCommandAttempts', ended.operation, {
          reply: { ...attempt, state: nothingMade ? 'ready' : 'ended' },
        });
      }
    }
    const open = openOf(project).filter((o) => o.id !== id);
    await ctx.db.patch('projects', projectId, { whatChangedOpen: open.length ? open : undefined });
    return null;
  },
});
/** A later try to end an enable failed: the next is booked. It goes on once a day until one works. */
export const unsettled = internalMutation({
  args: { projectId: v.id('projects'), id: v.string() },
  returns: v.null(),
  handler: async (ctx, { projectId, id }) => {
    const project = await ctx.db.get('projects', projectId);
    const open = project && openOf(project).find((o) => o.id === id);
    if (!project || !open) return null;
    await ctx.db.patch('projects', projectId, { whatChangedOpen: openOf(project).map((o) => (o.id === id ? { ...o, tries: o.tries + 1 } : o)) });
    await ctx.scheduler.runAfter(SETTLE_AGAIN[Math.min(open.tries, SETTLE_AGAIN.length - 1)], internal.whatChanged.settle, { projectId, id });
    console.warn('[whatChanged] an enable is still not settled', { projectId, tries: open.tries + 1 });
    return null;
  },
});
export const openEnable = internalQuery({
  args: { projectId: v.id('projects'), id: v.string() },
  returns: v.union(whatChangedOpen, v.null()),
  handler: async (ctx, { projectId, id }) => {
    const project = await ctx.db.get('projects', projectId);
    return (project && openOf(project).find((o) => o.id === id)) ?? null;
  },
});

/** A product's name and address from what changed?'s answer, when it gave them in a shape we keep. */
function nameOf(data: unknown, productId: string): { name: string; slug: string } | null {
  const products = (data as { products?: unknown } | null)?.products;
  const p = Array.isArray(products) ? (products as unknown[]).find((x) => (x as { id?: unknown } | null)?.id === productId) : undefined;
  const { name, slug } = (p ?? {}) as { name?: unknown; slug?: unknown };
  if (typeof name !== 'string' || typeof slug !== 'string' || !SLUG.test(slug)) return null;
  const kept = fit(name.replace(/\s+/g, ' ').trim(), 200);
  return kept ? { name: kept, slug } : null;
}
export const link = action({
  args: { projectId: v.id('projects'), origin: v.string(), productId: v.string(), token: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const r = await managing(ctx, args.projectId);
    if (!args.productId.trim() || args.productId.length > 200 || !args.token || args.token.length > 4096)
      fail('bad_request', 'Enter a product and its scoped integration credential');
    const origin = serviceOrigin(args.origin);
    return await leased(ctx, { projectId: args.projectId, adds: true, productId: args.productId }, async (_links, lease) => {
      const result = await remote(origin, args.token, {
        command: 'workspace.get',
        args: { productId: args.productId },
        productId: args.productId,
        maxRole: 'viewer',
        actor: { id: r.member._id, name: r.member.name },
      });
      if (!result.ok) {
        // what changed? answers 401 for a token it does not know or has revoked, and 403 for one made for another product.
        if (result.error?.code === 'unauthorized') fail('token_rejected', LINK_MESSAGES.tokenRejected);
        if (result.error?.code === 'forbidden') fail('token_scope', LINK_MESSAGES.tokenOtherProduct);
        fail('service_error', `what changed? could not link this product: ${result.error?.message ?? 'no reason given'}`);
      }
      const products = result.data?.products;
      if (!Array.isArray(products)) fail('service_unreachable', LINK_MESSAGES.notWhatChanged);
      if (products.length > 1) fail('token_scope', LINK_MESSAGES.tokenMoreProducts);
      if (products.length !== 1 || products[0].id !== args.productId) fail('token_scope', LINK_MESSAGES.tokenOtherProduct);
      // Nothing was changed in what changed?, so the person's rights are checked again in the write.
      await ctx.runMutation(internal.whatChanged.save, {
        projectId: args.projectId,
        lease,
        changedThere: false,
        put: { origin, productId: args.productId, credential: seal(args.token, args.projectId), ...nameOf(result.data, args.productId) },
      });
      return null;
    });
  },
});

/* ---- Enable releases: KRNL OS makes the product and the token itself (KOB-8) ---- */

// Every action below that asks what changed? for something is charged here first, for the person, so a loop
// cannot hammer what changed? or the WorkOS key that sign-in shares.
const limiter = new RateLimiter(components.rateLimiter, {
  provisioning: { kind: 'token bucket', rate: 30, period: 10 * MINUTE, capacity: 30 },
});
export const spend = internalMutation({
  args: { projectId: v.id('projects'), caller: v.optional(v.object(callerV)) },
  returns: v.boolean(),
  handler: async (ctx, { projectId, caller: c }) => {
    const r = await rights(ctx, projectId, await agentMember(ctx, c));
    // An agent spends its device owner's allowance: what changed? is asked in their name.
    return (await limiter.limit(ctx, 'provisioning', { key: r.decider?.userId ?? r.member._id })).ok;
  },
});

/** The WorkOS user an agent's device owner signed in as: what changed? is asked in their name (KOB-142). */
export const deciderSubject = internalQuery({
  args: { caller: v.object(callerV) },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { caller: c }) => {
    const decider = await deciderFor(ctx, (await agentMember(ctx, c))!, 'decide');
    const id = decider.userId ? (await ctx.db.get('users', decider.userId))?.tokenIdentifier : undefined;
    return id ? id.slice(id.lastIndexOf('|') + 1) : null;
  },
});

/** One person's one request to what changed?: who they are, as WorkOS says, and the address and secret to call with. */
type Session = { p: Provisioning; who: VerifiedPerson };

/** The session for the signed-in person, made in the request that uses it. Rights are the caller's business and
 *  are checked first. A deployment that cannot enable releases says so, and an email WorkOS has not verified is
 *  refused here, so no call is ever made for it. */
async function openSession(ctx: ActionCtx, projectId: Id<'projects'>, by?: Caller): Promise<Session> {
  const p = provisioning();
  if (!p) fail('not_configured', 'Enable releases is not set up on this KRNL OS. Use Self-hosted what changed? instead.');
  if (!(await ctx.runMutation(internal.whatChanged.spend, { projectId, ...passing(by) }))) fail('rate_limited', PROVISION_MESSAGES.limited);
  // An agent's request is its device owner's, as WorkOS knows them: never the agent's own (KOB-142).
  const subject = by ? await ctx.runQuery(internal.whatChanged.deciderSubject, { caller: by }) : (await ctx.auth.getUserIdentity())?.subject;
  if (!subject) fail('unauthenticated', 'Sign in first');
  return { p, who: await verifiedPerson(subject) };
}

/** A command to what changed?, answered with what it says checked, or with an error that tells the person in our words. */
async function ask<T>(s: Session, command: Command, args: Record<string, unknown>, parse: (data: unknown) => T): Promise<T> {
  try {
    return parse(await provisionCall(s.p, s.who, command, args));
  } catch (e) {
    throw e instanceof ProvisionError ? describe(e, command) : e;
  }
}

/** The what changed? workspace a product is in, among those this person owns. */
async function workspaceOf(s: Session, productId: string) {
  const listed = await ask(s, 'products.list', {}, parseWorkspaces);
  return listed.find((w) => w.products.some((x) => x.id === productId))?.id ?? null;
}

/** What asking what changed? to revoke a link's token came to:
 *  - `revoked`: the token is no longer live there (revoked now, or not live already);
 *  - `kept`: nothing was revoked: there was no session, the link is to another what changed?, or it refused;
 *  - `unknown`: the revoke was sent but its answer was lost or could not be read, so it may have been done. */
type Revoke = 'revoked' | 'kept' | 'unknown';

/** Revokes the token a link holds in what changed?, as the person in `s`. It never throws: a link the person asked
 *  to remove must go whatever happens here. */
async function revokeLinkToken(s: Session | null, link: Link, projectId: Id<'projects'>): Promise<Revoke> {
  if (!s || link.origin !== s.p.origin) return 'kept';
  let request: { workspaceId: string; token: string };
  try {
    const workspaceId = link.workspaceId ?? (await workspaceOf(s, link.productId));
    if (!workspaceId) return 'kept';
    request = { workspaceId, token: unseal(link.credential, projectId) };
  } catch (e) {
    if (!(e instanceof ProvisionError) && !(e instanceof ConvexError)) console.error('[provision]', e);
    return 'kept';
  }
  try {
    parseRevoked(await provisionCall(s.p, s.who, 'token.revoke', request));
    return 'revoked';
  } catch (e) {
    // A refusal it answered clearly applied nothing. A lost, cut off or unreadable answer, or a server error, may
    // have come after the token was revoked.
    if (e instanceof ProvisionError && e.kind === 'refused' && e.status < 500) return 'kept';
    if (!(e instanceof ProvisionError)) console.error('[provision]', e);
    return 'unknown';
  }
}

/** Ends an enable whose token no link holds (KOB-119). The token is revoked by itself when KRNL OS has it, and
 *  otherwise by the enable's id, which also stops what changed? making one for it later. Three tries, a moment apart:
 *  `ended` once nothing of the enable is live there. */
async function endEnable(s: Session, open: Open, token?: string): Promise<'ended' | 'unknown'> {
  const args = token ? { workspaceId: open.workspaceId, token } : { workspaceId: open.workspaceId, enableId: open.id };
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    try {
      // Revoked now, or not live: either way nothing of it is left.
      parseRevoked(await provisionCall(s.p, s.who, 'token.revoke', args));
      return 'ended';
    } catch (e) {
      if (!(e instanceof ProvisionError)) console.error('[provision]', e);
    }
  }
  return 'unknown';
}

/** Tries again to end an enable that did not settle, in the name of the person who pressed Enable: the token was made
 *  in their what changed? workspace by their request, and ending it is the last step of that request. */
export const settle = internalAction({
  args: { projectId: v.id('projects'), id: v.string() },
  returns: v.null(),
  handler: async (ctx, { projectId, id }) => {
    const open = await ctx.runQuery(internal.whatChanged.openEnable, { projectId, id });
    if (!open) return null;
    const p = provisioning();
    let outcome: 'ended' | 'unknown' = 'unknown';
    if (p && p.origin === open.origin) {
      try {
        outcome = await endEnable({ p, who: await verifiedPerson(open.subject) }, open);
      } catch (e) {
        if (!(e instanceof ConvexError)) console.error('[provision]', e);
      }
    }
    await ctx.runMutation(outcome === 'ended' ? internal.whatChanged.settled : internal.whatChanged.unsettled, { projectId, id });
    return null;
  },
});

/** A session for a step that must not stop the one before it, or null if there cannot be one. */
async function tryOpen(ctx: ActionCtx, projectId: Id<'projects'>, by?: Caller) {
  try {
    return await openSession(ctx, projectId, by);
  } catch (e) {
    if (!(e instanceof ConvexError)) console.error('[provision]', e);
    return null;
  }
}

/** The what changed? workspaces the person owns, their own first, for the Enable releases dialog. */
type WorkspaceChoice = {
  id: string;
  name: string;
  products: { id: string; name: string; slug: string; linkedElsewhere: boolean }[];
};
type Enabled = { productId: string; slug: string; publicUrl: string; notice: string | null };

export const products = action({
  args: { projectId: v.id('projects') },
  returns: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      products: v.array(v.object({ id: v.string(), name: v.string(), slug: v.string(), linkedElsewhere: v.boolean() })),
    }),
  ),
  handler: async (ctx, { projectId }): Promise<WorkspaceChoice[]> => await productsFor(ctx, projectId),
});

/** The what changed? workspaces the person owns, or with `by` the agent's device owner (KOB-142). */
async function productsFor(ctx: ActionCtx, projectId: Id<'projects'>, by?: Caller): Promise<WorkspaceChoice[]> {
  await managing(ctx, projectId, by);
  const s = await openSession(ctx, projectId, by);
  const listed = await ask(s, 'products.list', {}, parseWorkspaces);
  // A product already linked to another KRNL OS project is shown as taken, without saying which project.
  return listed.map((w) => ({
    id: w.id,
    name: w.name,
    products: w.products.map(({ id, name, slug, krnlProjectId }) => ({
      id,
      name,
      slug,
      linkedElsewhere: krnlProjectId !== null && krnlProjectId !== projectId,
    })),
  }));
}

/** A zone as what changed? reads one (lib/dates.ts parseZone): a place such as Asia/Kolkata, or UTC. Offsets and
 *  abbreviations name no place, and it refuses them. */
const ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){1,2}$/;

/** The zone as the browser named it, when it has that shape and this server's Intl knows it. Intl would rename some
 *  (Asia/Kolkata to Asia/Calcutta), so only its check is used, and what changed? settles the spelling. One that fails
 *  is left out rather than refused, as what changed? leaves out one it cannot read, so enabling never fails over a
 *  browser's zone: the product starts in UTC, as it did before, and its owner can change it there (KOB-53). */
function knownZone(raw: string | undefined): string | undefined {
  const zone = raw?.trim();
  if (!zone || zone.length > 100 || !(ZONE.test(zone) || zone.toLowerCase() === 'utc')) return undefined;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

/** As much of `value` as fits in `units` UTF-16 units, never half of an emoji. */
function fit(value: string, units: number) {
  let out = '';
  for (const character of value) {
    if (out.length + character.length > units) break;
    out += character;
  }
  return out.trim();
}

export const enable = action({
  args: {
    projectId: v.id('projects'),
    workspaceId: v.string(),
    productId: v.optional(v.string()),
    slug: v.optional(v.string()),
    /** A new product's name. The project's name when left out. */
    name: v.optional(v.string()),
    /** The person's zone, from their browser. A product made here starts in it. */
    timezone: v.optional(v.string()),
    operationId: v.optional(v.string()),
  },
  returns: enabledValue,
  handler: async (ctx, args): Promise<Enabled> => await enableFor(ctx, args),
});

type EnableArgs = { projectId: Id<'projects'>; workspaceId: string; productId?: string; slug?: string; name?: string; timezone?: string; operationId?: string };

async function beginProvisioningAttempt(
  ctx: ActionCtx, projectId: Id<'projects'>, operationId: string | undefined, intent: unknown, by?: Caller,
) {
  const operation = await commandOperation(operationId, intent);
  return await ctx.runMutation(internal.whatChanged.beginLinkAttempt, {
    projectId, ...operation, enableId: crypto.randomUUID(), ...passing(by),
  });
}

function asEnabled(result: LinkReply): Enabled {
  if ('productId' in result) return result;
  fail('bad_request', 'The saved operation is an unlink.');
}

async function resumeEnable(
  ctx: ActionCtx, id: Id<'releaseCommandAttempts'>, attempt: LinkAttempt, session?: Session,
): Promise<Enabled | undefined> {
  switch (attempt.state) {
    case 'ready': return undefined;
    case 'done': return asEnabled(attempt.result);
    case 'ended': return fail('enable_ended', 'The interrupted enable was ended. Press Enable to start again.');
    case 'started': return fail('outcome_unknown', 'The provider may have enabled releases. Wait for the interrupted enable to settle.');
    case 'linked': {
      const request = attempt.replacement;
      const s = session ?? await reconciliationSession(request);
      const outcome = await revokeLinkToken(s, request.link, request.projectId);
      const result = { ...attempt.result, notice: outcome === 'revoked' ? null : PROVISION_MESSAGES.replacedNotRevoked };
      return asEnabled(await ctx.runMutation(internal.whatChanged.finishLinkAttempt, {
        id, result, ...(outcome === 'unknown' ? { reconciliation: request } : {}),
      }));
    }
  }
}

/** Enable releases for the signed-in person, or with `by` for an agent as its device's owner (KOB-142). */
async function enableFor(ctx: ActionCtx, args: EnableArgs, by?: Caller): Promise<Enabled> {
  const r = await managing(ctx, args.projectId, by);
  const { projectId, workspaceId } = args;
  if (!workspaceId.trim() || workspaceId.length > 200 || (args.productId !== undefined && (!args.productId.trim() || args.productId.length > 200)))
    fail('bad_request', 'Choose a what changed? workspace and product');
  if (args.slug !== undefined && !SLUG.test(args.slug))
    fail('bad_request', 'An address is 2 to 71 lowercase letters, numbers and hyphens, and starts with a letter or number');
  const productName = args.name === undefined ? undefined : fit(args.name.replace(/\s+/g, ' ').trim(), 200);
  if (productName === '') fail('bad_request', 'Name the product');
  const timezone = knownZone(args.timezone);
  const attempt = await beginProvisioningAttempt(ctx, projectId, args.operationId,
    ['enable', projectId, workspaceId, args.productId, args.slug, productName, timezone], by);
  const prior = await resumeEnable(ctx, attempt.id, attempt.attempt);
  if (prior) return prior;

  const name = fit(r.project.name.replace(/\s+/g, ' ').trim(), 200);
  if (!name) fail('bad_request', 'Name the project first');
  // A token that cannot be stored must not be made.
  seal('check', projectId);
  return await leased(ctx, { projectId, adds: true, productId: args.productId }, async (links, lease): Promise<Enabled> => {
    const claimed = await ctx.runQuery(internal.whatChanged.linkAttemptState, { id: attempt.id });
    if (claimed.state !== 'ready') return (await resumeEnable(ctx, attempt.id, claimed))!;
    const s = await openSession(ctx, projectId, by);
    await ctx.runQuery(internal.whatChanged.proceed, { projectId, lease, ...passing(by) });
    const url = new URL(`/w/${r.project.workspaceId}/p/${projectId}/releases`, s.p.issuer).href;
    const open: Open = {
      id: claimed.enableId, operation: attempt.id, origin: s.p.origin, workspaceId, subject: s.who.sub, at: Date.now(), tries: 0,
    };
    await ctx.runMutation(internal.whatChanged.opened, { projectId, lease, open });
    const markSettled = (nothingMade = false) =>
      ctx.runMutation(internal.whatChanged.settled, { projectId, id: open.id, nothingMade })
        .catch((e) => console.error('[whatChanged] settle', e));
    let made: ReturnType<typeof parseEnabled>;
    try {
      made = parseEnabled(await provisionCall(s.p, s.who, 'product.enable', {
        workspaceId,
        krnlProject: { id: projectId, name, url },
        ...(args.productId ? { productId: args.productId } : {}),
        ...(args.slug ? { slug: args.slug } : {}),
        ...(productName && !args.productId ? { name: productName } : {}),
        ...(timezone ? { timezone } : {}),
        enableId: open.id,
      }));
    } catch (e) {
      const nothingMade = e instanceof ProvisionError && e.kind === 'refused' && e.status < 500;
      if (nothingMade || (await endEnable(s, open)) === 'ended') await markSettled(nothingMade);
      throw e instanceof ProvisionError ? describe(e, 'product.enable') : e;
    }

    const old = links.find((link) => link.productId === made.productId);
    const replacedByProvider = !old || (old.tokenId !== undefined && old.origin === s.p.origin && old.workspaceId === workspaceId);
    const replacement: Reconciliation | undefined =
      old && !replacedByProvider && old.origin === s.p.origin
        ? { subject: s.who.sub, projectId, link: old, tries: 0 } : undefined;
    const result: Enabled = {
      productId: made.productId, slug: made.slug, publicUrl: s.p.origin + '/' + made.slug,
      notice: replacedByProvider ? null : PROVISION_MESSAGES.replacedNotRevoked,
    };
    try {
      const called = made.name ?? (args.productId ? undefined : (productName ?? name));
      await ctx.runMutation(internal.whatChanged.save, {
        projectId, lease, changedThere: true, settles: open.id,
        completion: { id: attempt.id, result, ...(replacement ? { replacement } : {}) },
        put: {
          origin: s.p.origin, productId: made.productId, credential: seal(made.token, projectId),
          tokenId: made.tokenId, workspaceId, slug: made.slug, ...(called ? { name: called } : {}),
        },
      });
    } catch (e) {
      // A commit with a lost acknowledgement may already hold this token.
      const saved = await ctx.runQuery(internal.whatChanged.linkAttemptState, { id: attempt.id }).catch(() => null);
      if (saved?.state === 'done' || saved?.state === 'linked') return (await resumeEnable(ctx, attempt.id, saved, s))!;
      if (saved?.state === 'started' && (await endEnable(s, open, made.token)) === 'ended') await markSettled();
      throw e;
    }
    return replacement ? (await resumeEnable(ctx, attempt.id, { state: 'linked', result, replacement }, s))! : result;
  }, by);
}

/** Unlinks one product, revoking only its token. The project's other products keep theirs. */
export const unlink = action({
  args: { projectId: v.id('projects'), productId: v.optional(v.string()), operationId: v.optional(v.string()) },
  returns: unlinkedValue,
  handler: async (ctx, args): Promise<{ revoked: boolean; notice: string | null }> => await unlinkFor(ctx, args),
});

function asUnlinked(result: LinkReply): Unlinked {
  if ('revoked' in result) return result;
  fail('bad_request', 'The saved operation is an enable.');
}

/** Unlink for the signed-in person, or with `by` for an agent as its device's owner (KOB-142). */
async function unlinkFor(
  ctx: ActionCtx, args: { projectId: Id<'projects'>; productId?: string; operationId?: string }, by?: Caller,
): Promise<Unlinked> {
  const { projectId } = args;
  const attempt = await beginProvisioningAttempt(ctx, projectId, args.operationId, ['unlink', projectId, args.productId], by);
  if (attempt.attempt.state === 'done') return asUnlinked(attempt.attempt.result);
  const nothing = async () => asUnlinked(await ctx.runMutation(internal.whatChanged.finishLinkAttempt, {
    id: attempt.id, result: { revoked: false, notice: null },
  }));
  return await leased(ctx, { projectId, adds: false }, async (links, lease): Promise<Unlinked> => {
    const claimed = await ctx.runQuery(internal.whatChanged.linkAttemptState, { id: attempt.id });
    if (claimed.state === 'done') return asUnlinked(claimed.result);
    if (!links.length) return await nothing();
    const link = linkFor(links, args.productId);
    const s = await tryOpen(ctx, projectId, by);
    await ctx.runQuery(internal.whatChanged.proceed, { projectId, lease, ...passing(by) });
    const outcome = await revokeLinkToken(s, link, projectId);
    const revoked = outcome === 'revoked';
    const result: Unlinked = { revoked, notice: revoked ? null : PROVISION_MESSAGES.notRevoked };
    const reconciliation = s && outcome === 'unknown'
      ? { subject: s.who.sub, projectId, link, tries: 0 } : undefined;
    await ctx.runMutation(internal.whatChanged.save, {
      projectId, lease, changedThere: outcome !== 'kept', drop: link.productId, ...passing(by),
      completion: { id: attempt.id, result, ...(reconciliation ? { reconciliation } : {}) },
    });
    return result;
  }, by);
}

async function reconciliationSession(request: Reconciliation): Promise<Session | null> {
  const p = provisioning();
  if (!p || p.origin !== request.link.origin) return null;
  try {
    return { p, who: await verifiedPerson(request.subject) };
  } catch {
    return null;
  }
}

export const reconciledUnlink = internalMutation({
  args: { id: v.id('releaseCommandAttempts'), tries: v.number(), retry: v.boolean() },
  handler: async (ctx, { id, tries, retry }) => {
    const row = await ctx.db.get('releaseCommandAttempts', id);
    const attempt = row?.reply as LinkAttempt | undefined;
    if (attempt?.state !== 'done' || attempt.reconciliation?.tries !== tries) return;
    const { reconciliation, ...reply } = attempt;
    if (retry) {
      await ctx.db.patch('releaseCommandAttempts', id, { reply: {
        ...reply, reconciliation: { ...reconciliation, tries: tries + 1 },
      } });
      await ctx.scheduler.runAfter(SETTLE_AGAIN[Math.min(tries + 1, SETTLE_AGAIN.length - 1)],
        internal.whatChanged.reconcileUnlink, { id });
    } else {
      await ctx.db.patch('releaseCommandAttempts', id, { reply });
    }
  },
});

export const reconcileUnlink = internalAction({
  args: { id: v.id('releaseCommandAttempts') },
  handler: async (ctx, { id }): Promise<null> => {
    const attempt = await ctx.runQuery(internal.whatChanged.linkAttemptState, { id });
    if (attempt.state === 'linked') {
      await resumeEnable(ctx, id, attempt);
      return null;
    }
    if (attempt.state !== 'done' || !attempt.reconciliation) return null;
    const request = attempt.reconciliation;
    const s = await reconciliationSession(request);
    const result = s ? await revokeLinkToken(s, request.link, request.projectId) : 'unknown';
    await ctx.runMutation(internal.whatChanged.reconciledUnlink, { id, tries: request.tries, retry: result === 'unknown' });
    return null;
  },
});

type ProviderReply = Awaited<ReturnType<typeof remote>>;
type CommandOperation = { operationId: string; intent: string };
const UNKNOWN_OUTCOME = 'The linked product may have acted. Check its saved state before trying again.';
const READ_COMMANDS = new Set(['workspace.get', 'release.revisions', 'import.preview']);

async function commandOperation(operationId: string | undefined, parameters: unknown): Promise<CommandOperation> {
  if (operationId !== undefined && !/^[A-Za-z0-9_-]{16,64}$/.test(operationId))
    fail('bad_request', 'Invalid release operation ID');
  const canonical = JSON.stringify(parameters, (_, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  });
  return { operationId: operationId ?? crypto.randomUUID(), intent: await sha256(canonical) };
}

export const beginCommandAttempt = internalMutation({
  args: { projectId: v.id('projects'), operationId: v.string(), intent: v.string(), command: v.string(), role: v.string(), caller: v.optional(v.object(callerV)) },
  handler: async (ctx, a): Promise<{ id: Id<'releaseCommandAttempts'> } | { reply: ProviderReply }> => {
    const r = await rights(ctx, a.projectId, await agentMember(ctx, a.caller));
    if (a.role !== r.role || !permitted(a.command, r.role))
      fail('forbidden', 'This operation is not available with your current project access');
    const prior = await ctx.db.query('releaseCommandAttempts').withIndex('by_memberId_and_operationId',
      (q) => q.eq('memberId', r.member._id).eq('operationId', a.operationId)).unique();
    if (prior) {
      if (prior.intent !== a.intent) fail('bad_request', 'This operation id was already used for a different change.');
      if (prior.reply === undefined) fail('outcome_unknown', UNKNOWN_OUTCOME);
      return { reply: prior.reply as ProviderReply };
    }
    return { id: await ctx.db.insert('releaseCommandAttempts', {
      workspaceId: r.project.workspaceId, memberId: r.member._id, operationId: a.operationId, intent: a.intent,
    }) };
  },
});

export const finishCommandAttempt = internalMutation({
  args: { id: v.id('releaseCommandAttempts'), reply: v.any() },
  handler: async (ctx, { id, reply }) => { await ctx.db.patch('releaseCommandAttempts', id, { reply }); },
});

/** The one way a command reaches a linked product: live project rights, the product it names (bound into the
 *  arguments) and that product's sealed credential. */
async function dispatch(ctx: ActionCtx, projectId: Id<'projects'>, productId: string | undefined, command: string, args: unknown, by?: Caller, operation?: CommandOperation): Promise<ProviderReply> {
  const r = await ctx.runQuery(internal.whatChanged.authority, { projectId, ...passing(by) });
  const link = linkFor(linksOf(r.project), productId);
  if (!permitted(command, r.role)) fail('forbidden', 'This operation is not available with your current project access');
  if (!args || typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args).length > 1_000_000)
    fail('bad_request', 'Invalid command arguments');
  const token = unseal(link.credential, projectId);
  const body = {
    command,
    args: boundArgs(args as Record<string, unknown>, link.productId),
    productId: link.productId,
    maxRole: r.role,
    actor: { id: r.member._id, name: r.member.name },
  };
  let result: ProviderReply;
  if (READ_COMMANDS.has(command)) {
    result = await remote(link.origin, token, body);
  } else {
    const request = operation ?? await commandOperation(undefined, [projectId, productId, command, args]);
    const attempt = await ctx.runMutation(internal.whatChanged.beginCommandAttempt, {
      projectId, command, role: r.role, ...request, ...passing(by),
    });
    if ('reply' in attempt) return attempt.reply;
    try {
      result = await remote(link.origin, token, body, true);
      await ctx.runMutation(internal.whatChanged.finishCommandAttempt, { id: attempt.id, reply: result });
    } catch {
      fail('outcome_unknown', UNKNOWN_OUTCOME);
    }
  }
  const called = command === 'workspace.get' && result.ok ? nameOf(result.data, link.productId) : null;
  if (called && (called.name !== link.name || called.slug !== link.slug))
    // Only the switcher reads it, so a name that could not be kept never fails the read.
    await ctx.runMutation(internal.whatChanged.named, { projectId, productId: link.productId, ...called }).catch((e) => console.error('[whatChanged] name', e));
  return result;
}
export const command = action({
  args: { projectId: v.id('projects'), productId: v.optional(v.string()), command: v.string(), args: v.any(), operationId: v.optional(v.string()) },
  returns: v.any(),
  handler: async (ctx, input): Promise<Awaited<ReturnType<typeof remote>>> => {
    if (input.args && typeof input.args === 'object' && carriesKrnlSource(input.command, input.args))
      fail('bad_request', 'Use Capture completed issues for KRNL OS issues, so the server checks them first');
    const operation = READ_COMMANDS.has(input.command) ? undefined :
      await commandOperation(input.operationId, [input.projectId, input.productId, input.command, input.args]);
    return await dispatch(ctx, input.projectId, input.productId, input.command, input.args, undefined, operation);
  },
});

/** Read the issue again at capture time, including folder visibility. Never trust browser copy. */
export const issueCapture = internalQuery({
  args: { projectId: v.id('projects'), issueId: v.id('issues'), caller: v.optional(v.object(callerV)) },
  handler: async (ctx, { projectId, issueId, caller: c }) => {
    const r = await rights(ctx, projectId, await agentMember(ctx, c));
    if (r.role === 'viewer') fail('forbidden', 'You need edit access to capture an issue');
    const issue = await ctx.db.get('issues', issueId);
    if (!issue || issue.projectId !== projectId || !(await access(ctx, r.member).can(issue, 'issues', 'view')))
      fail('not_found', 'No such issue in this project');
    if (issue.status !== 'done') fail('bad_request', 'Complete the issue before capturing it');
    const key = `${r.project.key}-${issue.number}`;
    const origin = process.env.ATLAS_PUBLIC_URL;
    if (!origin) fail('bad_request', 'Set the KRNL OS public URL before capturing issue sources');
    const url = new URL(`/w/${r.project.workspaceId}/p/${projectId}/issues/${issueId}`, origin).href;
    return {
      title: issue.title,
      body: issue.description ?? '',
      kind: 'improvement',
      sources: [{ type: 'krnl', id: `issue:${issueId}`, url, label: key }],
    };
  },
});

/** Same dispatcher as every other command, with the source built here. Capture never approves or publishes. */
export const captureIssue = action({
  args: { projectId: v.id('projects'), issueId: v.id('issues'), productId: v.optional(v.string()), operationId: v.optional(v.string()) },
  returns: v.any(),
  handler: async (ctx, { productId, operationId, ...args }): Promise<Awaited<ReturnType<typeof remote>>> => {
    const entry = await ctx.runQuery(internal.whatChanged.issueCapture, args);
    const operation = await commandOperation(operationId, [args.projectId, productId, 'captureIssue', args.issueId]);
    return await dispatch(ctx, args.projectId, productId, 'entry.create', entry, undefined, operation);
  },
});


/* ---- agents (KOB-142): through the project's link as themselves, never above editor ---- */

/** A product the project links, by its id, address or name. One it does not link is passed on as named, for
 *  linkFor to refuse. */
export function productNamed(links: Link[], ref: string) {
  const want = ref.trim().toLowerCase();
  const hit = links.find((l) => l.productId === ref) ?? links.find((l) => l.slug === want) ?? links.find((l) => l.name?.toLowerCase() === want);
  return hit?.productId ?? ref;
}

/** The project, issue and linked product an agent's Releases call names, as it may see them. */
export const agentTarget = internalQuery({
  args: { caller: v.object(callerV), project: v.optional(v.string()), issue: v.optional(v.string()), product: v.optional(v.string()) },
  returns: v.object({ projectId: v.id('projects'), issueId: v.optional(v.id('issues')), productId: v.optional(v.string()) }),
  handler: async (ctx, a) => {
    const me = (await agentMember(ctx, a.caller))!;
    // Both only read.
    const db = ctx as unknown as MutationCtx;
    const issue = a.issue === undefined ? undefined : await issueFor(db, me, a.issue);
    const project = a.project !== undefined ? (await projectFor(db, me, a.project))! : issue && (await ctx.db.get('projects', issue.projectId));
    if (!project) fail('bad_request', 'Name the project: its name, key or id');
    if (issue && issue.projectId !== project._id) fail('bad_request', `That issue is not in ${project.name}`);
    return {
      projectId: project._id,
      ...(issue ? { issueId: issue._id } : {}),
      ...(a.product !== undefined ? { productId: productNamed(linksOf(project), a.product) } : {}),
    };
  },
});

/** Text an agent's call gives, refused as the app would refuse it rather than cut. */
function text(a: Record<string, unknown>, k: string, max: number) {
  const x = a[k];
  if (x === undefined) return undefined;
  if (typeof x !== 'string' || !x.trim() || x.length > max) fail('bad_request', `${k} must be text of at most ${max} characters`);
  return x;
}

/** What what changed? answered, or its refusal in our words. */
function answered(res: Awaited<ReturnType<typeof remote>>) {
  if (res.ok) return res.data;
  const code = res.error?.code === 'not_found' ? 'not_found' : res.error?.code === 'unauthorized' || res.error?.code === 'forbidden' ? 'forbidden' : 'bad_request';
  return fail(code, `what changed?: ${res.error?.message ?? 'no reason given'}`);
}

type Row = Record<string, unknown>;
const rows = (x: unknown) => (Array.isArray(x) ? x : []).filter((y): y is Row => !!y && typeof y === 'object');
const when = (x: unknown) => (typeof x === 'number' ? new Date(x).toISOString() : undefined);

/** The changes not yet released and the releases not yet published, from a product's workspace.get. */
function draftsOf(data: unknown) {
  const d = (data ?? {}) as Row;
  return {
    changes: rows(d.entries)
      .filter((e) => e.state !== 'released')
      .slice(0, 200)
      .map((e) => ({ id: e.id, title: e.title, kind: e.kind, state: e.state, sources: rows(e.sources).map((x) => x.label ?? x.url ?? x.type) })),
    releases: rows(d.releases)
      .filter((r) => r.state !== 'published')
      .slice(0, 50)
      .map((r) => ({ id: r.id, title: r.title, version: r.version, kind: r.kind, state: r.state, changes: Array.isArray(r.entryIds) ? r.entryIds.length : 0, updated: when(r.updatedAt) })),
  };
}

/** The Releases tools that ask what changed?. Enabling, listing what could be enabled and unlinking are an owner's or
 *  admin's decision, made as the device's owner and never in a run; reading drafts and capturing an issue go through
 *  the project's link as the agent, never above editor. */
export const agentCall = internalAction({
  args: { ...callerV, action: v.string(), args: v.any() },
  returns: v.any(),
  handler: async (ctx, { action, args, ...c }): Promise<unknown> => {
    const a = (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
    const by: Caller = { tokenHash: c.tokenHash, agent: c.agent, ...(c.grantTokenHash !== undefined ? { grantTokenHash: c.grantTokenHash } : {}) };
    const target = (named: { project?: string; issue?: string; product?: string }) => ctx.runQuery(internal.whatChanged.agentTarget, { caller: by, ...named });
    const project = text(a, 'project', 200);
    const product = text(a, 'product', 200);
    if (action === 'release_capture') {
      const issue = text(a, 'issue', 200) ?? fail('bad_request', 'Name the issue: its key, like KOB-3, or its id');
      const t = await target({ issue, ...(project ? { project } : {}), ...(product ? { product } : {}) });
      const entry = await ctx.runQuery(internal.whatChanged.issueCapture, { projectId: t.projectId, issueId: t.issueId!, caller: by });
      const key = [t.projectId, t.productId, 'captureIssue', t.issueId];
      return answered(await dispatch(ctx, t.projectId, t.productId, 'entry.create', entry, by,
        await commandOperation(await sha256(JSON.stringify(key)), key)));
    }
    if (!project) fail('bad_request', 'Name the project: its name, key or id');
    if (action === 'release_products') return await productsFor(ctx, (await target({ project })).projectId, by);
    if (action === 'release_enable') {
      const { projectId } = await target({ project });
      const workspaceId = text(a, 'workspace', 200) ?? fail('bad_request', 'Name the what changed? workspace: its id from release_products');
      const slug = text(a, 'slug', 100);
      const name = text(a, 'name', 200);
      const timezone = text(a, 'timezone', 100);
      const made = await enableFor(ctx, { projectId, workspaceId, ...(product ? { productId: product } : {}), ...(slug ? { slug } : {}), ...(name ? { name } : {}), ...(timezone ? { timezone } : {}) }, by);
      return { product: made.productId, slug: made.slug, url: made.publicUrl, ...(made.notice ? { notice: made.notice } : {}) };
    }
    const t = await target({ project, ...(product ? { product } : {}) });
    if (action === 'release_unlink') return await unlinkFor(ctx, { projectId: t.projectId, productId: t.productId }, by);
    if (action === 'release_drafts') return draftsOf(answered(await dispatch(ctx, t.projectId, t.productId, 'workspace.get', {}, by)));
    return fail('bad_request', 'Unknown Releases tool');
  },
});
