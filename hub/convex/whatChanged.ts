import { ConvexError, v } from 'convex/values';
import { MINUTE, RateLimiter } from '@convex-dev/rate-limiter';
import { action, internalMutation, internalQuery, query } from './_generated/server';
import { components, internal } from './_generated/api';
import type { ActionCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { access, fail, isAdmin, requireMember } from './lib/access';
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

async function rights(ctx: QueryCtx, projectId: Id<'projects'>) {
  const project = await ctx.db.get('projects', projectId);
  if (!project) fail('not_found', 'No such project');
  const member = await requireMember(ctx, project.workspaceId);
  // Agents use their existing agent transport. Never lend them a human integration credential.
  if (member.kind !== 'human') fail('forbidden', 'Use a human session');
  const perms = await access(ctx, member).perms(projectId);
  const role = delegatedRole(isAdmin(member), perms.issues, perms.docs);
  if (!role) fail('forbidden', 'You need access to issues and knowledge in this project');
  return { project, member, role, canManage: isAdmin(member) };
}
export const status = query({
  args: { projectId: v.id('projects') },
  returns: v.object({
    linked: v.boolean(),
    origin: v.union(v.string(), v.null()),
    productId: v.union(v.string(), v.null()),
    canManage: v.boolean(),
    role: v.union(v.literal('publisher'), v.literal('editor'), v.literal('viewer')),
    // The what changed? address Enable releases would use, when this person can enable releases without a pasted
    // token (they may manage the link and this server is set up for it). Null: only the manual form is offered.
    provisioning: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, { projectId }) => {
    const r = await rights(ctx, projectId);
    return {
      linked: !!r.project.whatChanged,
      origin: r.project.whatChanged?.origin ?? null,
      productId: r.project.whatChanged?.productId ?? null,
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
export const save = internalMutation({
  args: {
    projectId: v.id('projects'),
    link: v.union(
      v.null(),
      v.object({
        origin: v.string(),
        productId: v.string(),
        credential: v.string(),
        tokenId: v.optional(v.string()),
        workspaceId: v.optional(v.string()),
      }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, { projectId, link }) => {
    const r = await rights(ctx, projectId);
    if (!r.canManage) fail('forbidden', 'Only an owner or admin can link a product');
    await ctx.db.patch('projects', projectId, { whatChanged: link ?? undefined });
    return null;
  },
});
export const link = action({
  args: { projectId: v.id('projects'), origin: v.string(), productId: v.string(), token: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const r = await ctx.runQuery(internal.whatChanged.authority, { projectId: args.projectId });
    if (!r.canManage) fail('forbidden', 'Only an owner or admin can link a product');
    if (!args.productId.trim() || args.productId.length > 200 || !args.token || args.token.length > 4096)
      fail('bad_request', 'Enter a product and its scoped integration credential');
    const origin = serviceOrigin(args.origin);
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
    await ctx.runMutation(internal.whatChanged.save, {
      projectId: args.projectId,
      link: { origin, productId: args.productId, credential: seal(args.token, args.projectId) },
    });
    return null;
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

type Link = NonNullable<Doc<'projects'>['whatChanged']>;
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

/** Revokes the token a link holds in what changed?, as the person in `s`. It never throws: a link the person asked
 *  to remove must go whatever happens here. True when the token is no longer live there (revoked now, or not live
 *  already), false when that could not be done: no session, the link is to another what changed?, the person does
 *  not own the workspace, or the service did not answer. */
async function revokeLinkToken(s: Session | null, link: Link, projectId: Id<'projects'>) {
  if (!s || link.origin !== s.p.origin) return false;
  try {
    const token = unseal(link.credential, projectId);
    const workspaceId = link.workspaceId ?? (await workspaceOf(s, link.productId));
    if (!workspaceId) return false;
    parseRevoked(await provisionCall(s.p, s.who, 'token.revoke', { workspaceId, token }));
    return true;
  } catch (e) {
    if (!(e instanceof ProvisionError) && !(e instanceof ConvexError)) console.error('[provision]', e);
    return false;
  }
}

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
    const timezone = knownZone(args.timezone);
    // A token that cannot be stored must not be made: check the encryption key before anything is sent.
    seal('check', projectId);
    const s = await openSession(ctx, projectId);
    const url = new URL(`/w/${r.project.workspaceId}/p/${projectId}/releases`, s.p.issuer).href;
    const made = await ask(
      s,
      'product.enable',
      {
        workspaceId,
        krnlProject: { id: projectId, name, url },
        ...(args.productId ? { productId: args.productId } : {}),
        ...(args.slug ? { slug: args.slug } : {}),
        ...(timezone ? { timezone } : {}),
      },
      parseEnabled,
    );
    // Saved only now that what changed? has answered with a token, and as a manual link is saved: sealed.
    try {
      await ctx.runMutation(internal.whatChanged.save, {
        projectId,
        link: { origin: s.p.origin, productId: made.productId, credential: seal(made.token, projectId), tokenId: made.tokenId, workspaceId },
      });
    } catch (e) {
      // The link could not be kept, so the token it would have held must not stay live with no one holding it.
      await provisionCall(s.p, s.who, 'token.revoke', { workspaceId, token: made.token }).catch(() => undefined);
      throw e;
    }
    // Enabling the same product again is settled by what changed?, which revokes the token it made before. A token
    // made by hand, or in another product or workspace, it leaves alone, so the one replaced goes here.
    const before = r.project.whatChanged;
    const settled =
      !before ||
      (before.tokenId !== undefined && before.origin === s.p.origin && before.workspaceId === workspaceId && before.productId === made.productId);
    const replaced = settled || (await revokeLinkToken(s, before, projectId));
    return {
      productId: made.productId,
      slug: made.slug,
      publicUrl: `${s.p.origin}/${made.slug}`,
      notice: replaced ? null : PROVISION_MESSAGES.replacedNotRevoked,
    };
  },
});

export const unlink = action({
  args: { projectId: v.id('projects') },
  returns: v.object({ revoked: v.boolean(), notice: v.union(v.string(), v.null()) }),
  handler: async (ctx, args): Promise<{ revoked: boolean; notice: string | null }> => {
    const r = await ctx.runQuery(internal.whatChanged.authority, { projectId: args.projectId });
    if (!r.canManage) fail('forbidden', 'Only an owner or admin can link a product');
    const link = r.project.whatChanged;
    if (!link) return { revoked: false, notice: null };
    // The token is revoked first, so nothing is left live that nothing refers to. If that cannot be done the link
    // still goes, because leaving a link the person asked to remove is worse, and they are told what to do.
    const revoked = await revokeLinkToken(await tryOpen(ctx, args.projectId), link, args.projectId);
    await ctx.runMutation(internal.whatChanged.save, { ...args, link: null });
    return { revoked, notice: revoked ? null : PROVISION_MESSAGES.notRevoked };
  },
});
/** The one way a command reaches the linked product: live project rights, the bound product and the sealed credential. */
async function dispatch(ctx: ActionCtx, projectId: Id<'projects'>, command: string, args: unknown) {
  const r = await ctx.runQuery(internal.whatChanged.authority, { projectId });
  const link = r.project.whatChanged;
  if (!link) fail('bad_request', 'Link a product first');
  if (!permitted(command, r.role)) fail('forbidden', 'This operation is not available with your current project access');
  if (!args || typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args).length > 1_000_000)
    fail('bad_request', 'Invalid command arguments');
  return await remote(link.origin, unseal(link.credential, projectId), {
    command,
    args: boundArgs(args as Record<string, unknown>, link.productId),
    productId: link.productId,
    maxRole: r.role,
    actor: { id: r.member._id, name: r.member.name },
  });
}
export const command = action({
  args: { projectId: v.id('projects'), command: v.string(), args: v.any() },
  returns: v.any(),
  handler: async (ctx, input): Promise<Awaited<ReturnType<typeof remote>>> => {
    if (input.args && typeof input.args === 'object' && carriesKrnlSource(input.command, input.args))
      fail('bad_request', 'Use Capture completed issues for KRNL OS issues, so the server checks them first');
    return await dispatch(ctx, input.projectId, input.command, input.args);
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
  args: { projectId: v.id('projects'), issueId: v.id('issues') },
  returns: v.any(),
  handler: async (ctx, args): Promise<Awaited<ReturnType<typeof remote>>> => {
    const entry = await ctx.runQuery(internal.whatChanged.issueCapture, args);
    return await dispatch(ctx, args.projectId, 'entry.create', entry);
  },
});
