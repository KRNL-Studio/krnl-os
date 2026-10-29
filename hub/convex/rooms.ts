import { v } from 'convex/values';
import { RateLimiter, MINUTE } from '@convex-dev/rate-limiter';
import { components } from './_generated/api';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { perms as permsV, role as roleV } from './schema';
import { ALL_EDIT, assertOpen, clearGrants, closingAt, fail, isAdmin, requireMember, requireUser, type Perms } from './lib/access';
import { displayRoomCode, normaliseRoomCode } from '../shared/roomCode';
import { deciderFor } from './deleteForever';

const limiter = new RateLimiter(components.rateLimiter, {
  // Codes are short enough to type, so guessing them must be slow.
  enterCode: { kind: 'token bucket', rate: 10, period: MINUTE, capacity: 10 },
});

// No 0/O, 1/I/L: a code is read aloud and typed from a screenshot.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function newCode() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let s = '';
  for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
  return s;
}

const codeOut = v.object({
  _id: v.id('roomCodes'),
  display: v.string(),
  projectId: v.optional(v.id('projects')),
  projectName: v.optional(v.string()),
  role: roleV,
  perms: permsV,
  uses: v.number(),
  maxUses: v.optional(v.number()),
  expiresAt: v.optional(v.number()),
  revoked: v.boolean(),
  createdAt: v.number(),
});

export const createCode = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    projectId: v.optional(v.id('projects')),
    role: v.optional(roleV),
    perms: v.optional(permsV),
    maxUses: v.optional(v.number()),
    expiresInDays: v.optional(v.number()),
  },
  returns: v.object({ id: v.id('roomCodes'), display: v.string() }),
  handler: async (ctx, { workspaceId, ...args }) => await createCodeFor(ctx, await requireMember(ctx, workspaceId), args),
});

/* Room codes, for the browser and for agents over the API (KOB-141). Making and revoking them is an owner's or admin's
   decision: an agent makes it as its device's owner, never in a run (deciderFor). */
export type CodeArgs = { projectId?: Id<'projects'>; role?: Doc<'members'>['role']; perms?: Perms; maxUses?: number; expiresInDays?: number };

export async function createCodeFor(ctx: MutationCtx, me: Doc<'members'>, args: CodeArgs) {
  const workspaceId = me.workspaceId;
  if (!isAdmin(await deciderFor(ctx, me, 'decide'))) fail('forbidden', 'Only an owner or admin can make room codes');
  await assertOpen(ctx, workspaceId);
  if (args.projectId) {
    const p = await ctx.db.get('projects', args.projectId);
    if (!p || p.workspaceId !== workspaceId) fail('not_found', 'No such project');
  }
  const role = args.role ?? (args.projectId ? 'guest' : 'member');
  if (role === 'owner') fail('bad_request', 'A code cannot make someone an owner');
  let code = newCode();
  for (let i = 0; i < 5; i++) {
    const clash = await ctx.db.query('roomCodes').withIndex('by_code', (q) => q.eq('code', code)).first();
    if (!clash) break;
    code = newCode();
  }
  const display = displayRoomCode(code);
  const id = await ctx.db.insert('roomCodes', {
    code,
    display,
    workspaceId,
    projectId: args.projectId,
    role,
    perms: args.perms ?? ALL_EDIT,
    createdBy: me._id,
    uses: 0,
    maxUses: args.maxUses,
    expiresAt: args.expiresInDays ? Date.now() + args.expiresInDays * 86400000 : undefined,
    revoked: false,
  });
  return { id, display };
}

export const listCodes = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.array(codeOut),
  handler: async (ctx, { workspaceId }) => {
    const me = await requireMember(ctx, workspaceId);
    if (!isAdmin(me)) return [];
    return await listCodesFor(ctx, me);
  },
});

/** The workspace's newest room codes, for an owner or admin. */
export async function listCodesFor(ctx: QueryCtx, me: Doc<'members'>) {
  const rows = await ctx.db
    .query('roomCodes')
    .withIndex('by_workspaceId', (q) => q.eq('workspaceId', me.workspaceId))
    .order('desc')
    .take(200);
  const out = [];
  for (const c of rows) {
    const p = c.projectId ? await ctx.db.get('projects', c.projectId) : null;
    out.push({
      _id: c._id,
      display: c.display,
      projectId: c.projectId,
      projectName: p?.name,
      role: c.role,
      perms: c.perms,
      uses: c.uses,
      maxUses: c.maxUses,
      expiresAt: c.expiresAt,
      revoked: c.revoked,
      createdAt: c._creationTime,
    });
  }
  return out;
}

export const revokeCode = mutation({
  args: { codeId: v.id('roomCodes') },
  returns: v.null(),
  handler: async (ctx, { codeId }) => {
    const c = await ctx.db.get('roomCodes', codeId);
    if (!c) fail('not_found', 'No such code');
    await revokeCodeFor(ctx, await requireMember(ctx, c.workspaceId), c);
    return null;
  },
});

export async function revokeCodeFor(ctx: MutationCtx, me: Doc<'members'>, c: Doc<'roomCodes'>) {
  if (!isAdmin(await deciderFor(ctx, me, 'decide'))) fail('forbidden', 'Only an owner or admin can revoke codes');
  await ctx.db.patch('roomCodes', c._id, { revoked: true });
}

const RANK = { none: 0, view: 1, comment: 2, edit: 3 } as const;
function widen(a: Perms, b: Perms): Perms {
  const out = { ...a };
  for (const k of Object.keys(b) as (keyof Perms)[]) if (RANK[b[k]] > RANK[out[k]]) out[k] = b[k];
  return out;
}

const BAD = 'That code does not open anything. Check it and try again.';

/** Enter a room. Makes you a member (or widens what you already have) and says
 *  where to go. Every wrong code looks the same, whatever the reason.
 *
 *  A wrong code is an answer, not an exception: a mutation that throws rolls
 *  back everything it wrote, the rate limiter's count included, and guessing
 *  would then be free. */
export const enter = mutation({
  args: { code: v.string() },
  returns: v.union(
    v.object({ ok: v.literal(true), workspaceId: v.id('workspaces'), projectId: v.optional(v.id('projects')), name: v.string() }),
    v.object({ ok: v.literal(false), error: v.string() }),
  ),
  handler: async (ctx, { code }) => {
    const user = await requireUser(ctx);
    const limit = await limiter.limit(ctx, 'enterCode', { key: user._id });
    if (!limit.ok) return { ok: false as const, error: `Too many tries. Wait ${Math.ceil((limit.retryAfter ?? 60000) / 1000)}s and try again.` };
    const c = await ctx.db.query('roomCodes').withIndex('by_code', (q) => q.eq('code', normaliseRoomCode(code))).first();
    const dead =
      !c || c.revoked || (c.expiresAt !== undefined && c.expiresAt < Date.now()) || (c.maxUses !== undefined && c.uses >= c.maxUses);
    if (!c || dead) return { ok: false as const, error: BAD };
    const workspace = await ctx.db.get('workspaces', c.workspaceId);
    if (!workspace) return { ok: false as const, error: BAD };
    // Nobody joins a workspace that is waiting to be deleted (KOB-17).
    if (await closingAt(ctx, workspace._id)) return { ok: false as const, error: 'That workspace is being deleted.' };
    const project = c.projectId ? await ctx.db.get('projects', c.projectId) : null;
    if (c.projectId && !project) return { ok: false as const, error: BAD };

    const existing = await ctx.db
      .query('members')
      .withIndex('by_userId_and_workspaceId', (q) => q.eq('userId', user._id).eq('workspaceId', c.workspaceId))
      .unique();
    let memberId;
    if (!existing) {
      memberId = await ctx.db.insert('members', { workspaceId: c.workspaceId, kind: 'human', userId: user._id, name: user.name, role: c.role });
    } else {
      memberId = existing._id;
      // Someone let back in comes back with what this code grants, not what they had: any grant left from before
      // their removal goes first, so only this code's access is in force.
      if (existing.removed) {
        await clearGrants(ctx, memberId);
        await ctx.db.patch('members', memberId, { removed: false, role: c.role });
      }
    }
    // Owners and admins already reach everything; a member re-entering a code they already used
    // gains nothing. Neither should burn one of the code's uses.
    const elevated = !!existing && !existing.removed && (existing.role === 'owner' || existing.role === 'admin');
    let used = !existing || !!existing.removed;
    if (!elevated) {
      const grant = await ctx.db
        .query('grants')
        .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', memberId).eq('projectId', c.projectId))
        .unique();
      if (grant) {
        const wider = widen(grant.perms, c.perms);
        if (JSON.stringify(wider) !== JSON.stringify(grant.perms)) {
          await ctx.db.patch('grants', grant._id, { perms: wider });
          used = true;
        }
      } else {
        await ctx.db.insert('grants', { workspaceId: c.workspaceId, memberId, projectId: c.projectId, perms: c.perms });
        used = true;
      }
    }

    if (used) await ctx.db.patch('roomCodes', c._id, { uses: c.uses + 1 });
    await ctx.db.patch('users', user._id, { lastWorkspaceId: c.workspaceId });
    return { ok: true as const, workspaceId: c.workspaceId, projectId: c.projectId, name: project ? `${workspace.name} / ${project.name}` : workspace.name };
  },
});

