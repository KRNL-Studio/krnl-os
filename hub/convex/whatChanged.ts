import { ConvexError, v, type Infer } from 'convex/values';
import { MINUTE, RateLimiter } from '@convex-dev/rate-limiter';
import { action, internalAction, internalMutation, internalQuery, query } from './_generated/server';
import { components, internal } from './_generated/api';
import type { ActionCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { whatChangedLink, whatChangedOpen } from './schema';
import { access, fail, isAdmin, liveProject, requireMember } from './lib/access';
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

export async function rights(ctx: QueryCtx, projectId: Id<'projects'>) {
  const project = await liveProject(ctx, projectId);
  if (!project) fail('not_found', 'No such project');
  const member = await requireMember(ctx, project.workspaceId);
  // Agents use their existing agent transport. Never lend them a human integration credential.
  if (member.kind !== 'human') fail('forbidden', 'Use a human session');
  const perms = await access(ctx, member).perms(projectId);
  const role = delegatedRole(isAdmin(member), perms.issues, perms.docs);
  if (!role) fail('forbidden', 'You need access to issues and knowledge in this project');
  return { project, member, role, canManage: isAdmin(member) };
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
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => await rights(ctx, projectId),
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
  args: { projectId: v.id('projects'), lease: v.string(), adds: v.boolean(), productId: v.optional(v.string()) },
  returns: v.array(whatChangedLink),
  handler: async (ctx, { projectId, lease, adds, productId }) => {
    const r = await rights(ctx, projectId);
    if (!r.canManage) fail('forbidden', 'Only an owner or admin can link a product');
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
  args: { projectId: v.id('projects'), lease: v.string() },
  returns: v.null(),
  handler: async (ctx, { projectId, lease }) => {
    const r = await rights(ctx, projectId);
    if (!r.canManage) fail('forbidden', 'Only an owner or admin can link a product');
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
): Promise<T> {
  const lease = crypto.randomUUID();
  const links = await ctx.runMutation(internal.whatChanged.claim, { ...claim, lease });
  try {
    return await change(links, lease);
  } finally {
    await ctx.runMutation(internal.whatChanged.release, { projectId: claim.projectId, lease }).catch((e) => console.error('[whatChanged] lease', e));
  }
}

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
  },
  returns: v.null(),
  handler: async (ctx, { projectId, lease, changedThere, put, drop, settles }) => {
    const r = changedThere ? null : await rights(ctx, projectId);
    if (r && !r.canManage) fail('forbidden', 'Only an owner or admin can link a product');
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
    if (!project || !held || held.id !== lease) fail('conflict', BUSY);
    await ctx.db.patch('projects', projectId, { whatChangedOpen: [...openOf(project), open] });
    await ctx.scheduler.runAfter(Math.max(0, held.until - Date.now()) + 5_000, internal.whatChanged.settle, { projectId, id: open.id });
    return null;
  },
});
/** An enable has settled: nothing of it is live in what changed? that no link holds. */
export const settled = internalMutation({
  args: { projectId: v.id('projects'), id: v.string() },
  returns: v.null(),
  handler: async (ctx, { projectId, id }) => {
    const project = await ctx.db.get('projects', projectId);
    if (!project || !openOf(project).some((o) => o.id === id)) return null;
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
    const r = await ctx.runQuery(internal.whatChanged.authority, { projectId: args.projectId });
    if (!r.canManage) fail('forbidden', 'Only an owner or admin can link a product');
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
  args: { projectId: v.id('projects') },
  returns: v.boolean(),
  handler: async (ctx, { projectId }) => {
    const r = await rights(ctx, projectId);
    return (await limiter.limit(ctx, 'provisioning', { key: r.member.userId })).ok;
  },
});

/** One person's one request to what changed?: who they are, as WorkOS says, and the address and secret to call with. */
type Session = { p: Provisioning; who: VerifiedPerson };

/** The session for the signed-in person, made in the request that uses it. Rights are the caller's business and
 *  are checked first. A deployment that cannot enable releases says so, and an email WorkOS has not verified is
 *  refused here, so no call is ever made for it. */
async function openSession(ctx: ActionCtx, projectId: Id<'projects'>): Promise<Session> {
  const p = provisioning();
  if (!p) fail('not_configured', 'Enable releases is not set up on this KRNL OS. Use Self-hosted what changed? instead.');
  if (!(await ctx.runMutation(internal.whatChanged.spend, { projectId }))) fail('rate_limited', PROVISION_MESSAGES.limited);
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) fail('unauthenticated', 'Sign in first');
  return { p, who: await verifiedPerson(identity.subject) };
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
async function tryOpen(ctx: ActionCtx, projectId: Id<'projects'>) {
  try {
    return await openSession(ctx, projectId);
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
  handler: async (ctx, { projectId }): Promise<WorkspaceChoice[]> => {
    const r = await ctx.runQuery(internal.whatChanged.authority, { projectId });
    if (!r.canManage) fail('forbidden', 'Only an owner or admin can link a product');
    const s = await openSession(ctx, projectId);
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
  },
});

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
  },
  returns: v.object({ productId: v.string(), slug: v.string(), publicUrl: v.string(), notice: v.union(v.string(), v.null()) }),
  handler: async (ctx, args): Promise<Enabled> => {
    // Rights first, in this request, before anything is read from WorkOS or sent to what changed?.
    const r = await ctx.runQuery(internal.whatChanged.authority, { projectId: args.projectId });
    if (!r.canManage) fail('forbidden', 'Only an owner or admin can link a product');
    const { projectId, workspaceId } = args;
    if (!workspaceId.trim() || workspaceId.length > 200 || (args.productId !== undefined && (!args.productId.trim() || args.productId.length > 200)))
      fail('bad_request', 'Choose a what changed? workspace and product');
    if (args.slug !== undefined && !SLUG.test(args.slug))
      fail('bad_request', 'An address is 2 to 71 lowercase letters, numbers and hyphens, and starts with a letter or number');
    const name = fit(r.project.name.replace(/\s+/g, ' ').trim(), 200);
    if (!name) fail('bad_request', 'Name the project first');
    const productName = args.name === undefined ? undefined : fit(args.name.replace(/\s+/g, ' ').trim(), 200);
    if (productName === '') fail('bad_request', 'Name the product');
    const timezone = knownZone(args.timezone);
    // A token that cannot be stored must not be made: check the encryption key before anything is sent.
    seal('check', projectId);
    return await leased(ctx, { projectId, adds: true, productId: args.productId }, async (links, lease) => {
      const s = await openSession(ctx, projectId);
      await ctx.runQuery(internal.whatChanged.proceed, { projectId, lease });
      const url = new URL(`/w/${r.project.workspaceId}/p/${projectId}/releases`, s.p.issuer).href;
      // Recorded first, so a token made for it is ended even if what changed?'s answer never comes (KOB-119).
      const open: Open = { id: crypto.randomUUID(), origin: s.p.origin, workspaceId, subject: s.who.sub, at: Date.now(), tries: 0 };
      await ctx.runMutation(internal.whatChanged.opened, { projectId, lease, open });
      const markSettled = () => ctx.runMutation(internal.whatChanged.settled, { projectId, id: open.id }).catch((e) => console.error('[whatChanged] settle', e));
      let made: ReturnType<typeof parseEnabled>;
      try {
        made = parseEnabled(
          await provisionCall(s.p, s.who, 'product.enable', {
            workspaceId,
            krnlProject: { id: projectId, name, url },
            ...(args.productId ? { productId: args.productId } : {}),
            ...(args.slug ? { slug: args.slug } : {}),
            ...(productName && !args.productId ? { name: productName } : {}),
            ...(timezone ? { timezone } : {}),
            enableId: open.id,
          }),
        );
      } catch (e) {
        // A refusal it answered clearly made no token. A lost, cut off or unreadable answer may have come after it did.
        const nothingMade = e instanceof ProvisionError && e.kind === 'refused' && e.status < 500;
        if (nothingMade || (await endEnable(s, open)) === 'ended') await markSettled();
        throw e instanceof ProvisionError ? describe(e, 'product.enable') : e;
      }
      // Saved only now that what changed? has answered with a token, and as a manual link is saved: sealed.
      try {
        // A new product is called what it was asked to be; for one that was there, what changed? may say.
        const called = made.name ?? (args.productId ? undefined : (productName ?? name));
        await ctx.runMutation(internal.whatChanged.save, {
          projectId,
          lease,
          changedThere: true,
          settles: open.id,
          put: {
            origin: s.p.origin,
            productId: made.productId,
            credential: seal(made.token, projectId),
            tokenId: made.tokenId,
            workspaceId,
            slug: made.slug,
            ...(called ? { name: called } : {}),
          },
        });
      } catch (e) {
        // The link could not be kept, so the token it would have held must not stay live with no one holding it.
        if ((await endEnable(s, open, made.token)) === 'ended') await markSettled();
        throw e;
      }
      // Enabling a product the project already links is settled by what changed?, which revokes the token it made for
      // that product before. A token made by hand, or on another what changed? or workspace, it leaves alone, so the one
      // replaced goes here. The project's other products keep their links and tokens.
      const before = links.find((l) => l.productId === made.productId);
      const settled = !before || (before.tokenId !== undefined && before.origin === s.p.origin && before.workspaceId === workspaceId);
      const replaced = settled || (await revokeLinkToken(s, before, projectId)) === 'revoked';
      return {
        productId: made.productId,
        slug: made.slug,
        publicUrl: `${s.p.origin}/${made.slug}`,
        notice: replaced ? null : PROVISION_MESSAGES.replacedNotRevoked,
      };
    });
  },
});

/** Unlinks one product, revoking only its token. The project's other products keep theirs. */
export const unlink = action({
  args: { projectId: v.id('projects'), productId: v.optional(v.string()) },
  returns: v.object({ revoked: v.boolean(), notice: v.union(v.string(), v.null()) }),
  handler: async (ctx, args): Promise<{ revoked: boolean; notice: string | null }> => {
    const r = await ctx.runQuery(internal.whatChanged.authority, { projectId: args.projectId });
    if (!r.canManage) fail('forbidden', 'Only an owner or admin can link a product');
    if (!linksOf(r.project).length) return { revoked: false, notice: null };
    return await leased(ctx, { projectId: args.projectId, adds: false }, async (links, lease) => {
      if (!links.length) return { revoked: false, notice: null };
      const link = linkFor(links, args.productId);
      // The token is revoked first, so nothing is left live that nothing refers to. If that cannot be done the link
      // still goes, because leaving a link the person asked to remove is worse, and they are told what to do.
      const s = await tryOpen(ctx, args.projectId);
      await ctx.runQuery(internal.whatChanged.proceed, { projectId: args.projectId, lease });
      const outcome = await revokeLinkToken(s, link, args.projectId);
      // Once the token may be revoked, the link goes whatever the person's rights are now, so it never holds a dead
      // token. Only when nothing was revoked are their rights checked again in the write.
      await ctx.runMutation(internal.whatChanged.save, { projectId: args.projectId, lease, changedThere: outcome !== 'kept', drop: link.productId });
      const revoked = outcome === 'revoked';
      return { revoked, notice: revoked ? null : PROVISION_MESSAGES.notRevoked };
    });
  },
});
/** The one way a command reaches a linked product: live project rights, the product it names (bound into the
 *  arguments) and that product's sealed credential. */
async function dispatch(ctx: ActionCtx, projectId: Id<'projects'>, productId: string | undefined, command: string, args: unknown) {
  const r = await ctx.runQuery(internal.whatChanged.authority, { projectId });
  const link = linkFor(linksOf(r.project), productId);
  if (!permitted(command, r.role)) fail('forbidden', 'This operation is not available with your current project access');
  if (!args || typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args).length > 1_000_000)
    fail('bad_request', 'Invalid command arguments');
  const result = await remote(link.origin, unseal(link.credential, projectId), {
    command,
    args: boundArgs(args as Record<string, unknown>, link.productId),
    productId: link.productId,
    maxRole: r.role,
    actor: { id: r.member._id, name: r.member.name },
  });
  const called = command === 'workspace.get' && result.ok ? nameOf(result.data, link.productId) : null;
  if (called && (called.name !== link.name || called.slug !== link.slug))
    // Only the switcher reads it, so a name that could not be kept never fails the read.
    await ctx.runMutation(internal.whatChanged.named, { projectId, productId: link.productId, ...called }).catch((e) => console.error('[whatChanged] name', e));
  return result;
}
export const command = action({
  args: { projectId: v.id('projects'), productId: v.optional(v.string()), command: v.string(), args: v.any() },
  returns: v.any(),
  handler: async (ctx, input): Promise<Awaited<ReturnType<typeof remote>>> => {
    if (input.args && typeof input.args === 'object' && carriesKrnlSource(input.command, input.args))
      fail('bad_request', 'Use Capture completed issues for KRNL OS issues, so the server checks them first');
    return await dispatch(ctx, input.projectId, input.productId, input.command, input.args);
  },
});

/** Read the issue again at capture time, including folder visibility. Never trust browser copy. */
export const issueCapture = internalQuery({
  args: { projectId: v.id('projects'), issueId: v.id('issues') },
  handler: async (ctx, { projectId, issueId }) => {
    const r = await rights(ctx, projectId);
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
  args: { projectId: v.id('projects'), issueId: v.id('issues'), productId: v.optional(v.string()) },
  returns: v.any(),
  handler: async (ctx, { productId, ...args }): Promise<Awaited<ReturnType<typeof remote>>> => {
    const entry = await ctx.runQuery(internal.whatChanged.issueCapture, args);
    return await dispatch(ctx, args.projectId, productId, 'entry.create', entry);
  },
});
