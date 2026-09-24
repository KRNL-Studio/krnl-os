import { ConvexError } from 'convex/values';
import type { Infer } from 'convex/values';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { level, perms } from '../schema';

export type Level = Infer<typeof level>;
export type Perms = Infer<typeof perms>;
export type Feature = keyof Perms;
type Ctx = QueryCtx | MutationCtx;

const RANK: Record<Level, number> = { none: 0, view: 1, comment: 2, edit: 3 };
export const FEATURES: Feature[] = ['chat', 'issues', 'docs', 'boards', 'agents'];

export const ALL_EDIT: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
export const NONE: Perms = { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' };
/** What a code made for a client or freelancer grants unless its creator says otherwise. */
export const GUEST_DEFAULT: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' };

export function fail(code: string, message: string): never {
  throw new ConvexError({ code, message });
}

export function atLeast(have: Level, need: Level) {
  return RANK[have] >= RANK[need];
}

function maxPerms(a: Perms, b: Perms): Perms {
  const out = { ...a };
  for (const f of FEATURES) if (RANK[b[f]] > RANK[out[f]]) out[f] = b[f];
  return out;
}

function minPerms(a: Perms, b: Perms): Perms {
  const out = { ...a };
  for (const f of FEATURES) if (RANK[b[f]] < RANK[out[f]]) out[f] = b[f];
  return out;
}

/** The signed-in user's row, or null if they are signed out or not yet provisioned. */
export async function currentUser(ctx: Ctx): Promise<Doc<'users'> | null> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) return null;
  return await ctx.db
    .query('users')
    .withIndex('by_tokenIdentifier', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
    .unique();
}

export async function requireUser(ctx: Ctx): Promise<Doc<'users'>> {
  const user = await currentUser(ctx);
  if (!user) fail('unauthenticated', 'Sign in first');
  return user;
}

/** The signed-in user's membership in a workspace, or null. */
export async function memberOf(ctx: Ctx, workspaceId: Id<'workspaces'>): Promise<Doc<'members'> | null> {
  const user = await currentUser(ctx);
  if (!user) return null;
  const m = await ctx.db
    .query('members')
    .withIndex('by_userId_and_workspaceId', (q) => q.eq('userId', user._id).eq('workspaceId', workspaceId))
    .unique();
  return m && !m.removed ? m : null;
}

export async function requireMember(ctx: Ctx, workspaceId: Id<'workspaces'>): Promise<Doc<'members'>> {
  const m = await memberOf(ctx, workspaceId);
  if (!m) fail('forbidden', 'You are not in this workspace');
  return m;
}

export function isAdmin(m: Doc<'members'>) {
  return m.role === 'owner' || m.role === 'admin';
}

/** Everything a member can do in a project (or, with no project, workspace-wide). */
export async function permsFor(ctx: Ctx, m: Doc<'members'>, projectId?: Id<'projects'>): Promise<Perms> {
  if (m.removed) return NONE;
  // An agent never gets more than its device key allows, whatever its grants say.
  if (m.agent?.keyId) {
    const key = await ctx.db.get('apiKeys', m.agent.keyId);
    if (!key || key.revoked) return NONE;
    return minPerms(await grantedPerms(ctx, m, projectId), key.perms);
  }
  return await grantedPerms(ctx, m, projectId);
}

async function grantedPerms(ctx: Ctx, m: Doc<'members'>, projectId?: Id<'projects'>): Promise<Perms> {
  if (isAdmin(m)) return ALL_EDIT;
  const wide = await ctx.db
    .query('grants')
    .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', m._id).eq('projectId', undefined))
    .unique();
  let p = wide ? wide.perms : NONE;
  if (projectId) {
    const scoped = await ctx.db
      .query('grants')
      .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', m._id).eq('projectId', projectId))
      .unique();
    if (scoped) p = maxPerms(p, scoped.perms);
  }
  return p;
}

/** A member with no workspace-wide grant sees only the projects they were let into. */
export async function visibleProjectIds(ctx: Ctx, m: Doc<'members'>): Promise<Set<Id<'projects'>> | 'all'> {
  if (isAdmin(m)) return 'all';
  const rows = await ctx.db
    .query('grants')
    .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', m._id))
    .take(500);
  if (rows.some((g) => g.projectId === undefined && FEATURES.some((f) => g.perms[f] !== 'none'))) return 'all';
  return new Set(rows.filter((g) => g.projectId).map((g) => g.projectId!));
}

export async function assertCan(ctx: Ctx, m: Doc<'members'>, projectId: Id<'projects'> | undefined, feature: Feature, need: Level) {
  const p = await permsFor(ctx, m, projectId);
  if (!atLeast(p[feature], need)) fail('forbidden', `You need ${need} access to ${feature} here`);
}

/** Resolve the signed-in user as a member and check one permission, in one call. */
export async function actor(ctx: Ctx, workspaceId: Id<'workspaces'>, projectId: Id<'projects'> | undefined, feature: Feature, need: Level) {
  const m = await requireMember(ctx, workspaceId);
  await assertCan(ctx, m, projectId, feature, need);
  return m;
}
