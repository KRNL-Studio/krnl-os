import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import schema, { perms as permsV, role as roleV } from './schema';
import { fail, isAdmin, memberOf, requireMember } from './lib/access';
import type { Id } from './_generated/dataModel';

const memberOut = v.object({
  member: schema.doc('members'),
  avatarUrl: v.optional(v.string()),
  email: v.optional(v.string()),
  status: v.optional(schema.doc('agentStatus')),
  grants: v.array(v.object({ _id: v.id('grants'), projectId: v.optional(v.id('projects')), perms: permsV })),
});

/** Everyone in the workspace, people and agents. Grants only for admins. */
export const list = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.array(memberOut),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return [];
    const admin = isAdmin(me);
    const out = [];
    for (const kind of ['human', 'agent'] as const) {
      const rows = await ctx.db
        .query('members')
        .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', workspaceId).eq('kind', kind))
        .take(500);
      for (const m of rows) {
        if (m.removed) continue;
        const user = m.userId ? await ctx.db.get('users', m.userId) : null;
        const status =
          kind === 'agent'
            ? await ctx.db.query('agentStatus').withIndex('by_memberId', (q) => q.eq('memberId', m._id)).unique()
            : null;
        const grants = admin
          ? (await ctx.db.query('grants').withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', m._id)).take(100)).map(
              (g) => ({ _id: g._id, projectId: g.projectId, perms: g.perms }),
            )
          : [];
        out.push({
          member: m,
          avatarUrl: user?.avatarUrl,
          email: admin ? user?.email : undefined,
          status: status ?? undefined,
          grants,
        });
      }
    }
    return out;
  },
});

/** Just enough to @mention someone: no grants and no agent status, so it does not re-run on heartbeats. */
export const mentionable = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.array(
    v.object({ id: v.id('members'), name: v.string(), kind: v.union(v.literal('human'), v.literal('agent')), avatarUrl: v.optional(v.string()) }),
  ),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return [];
    const out = [];
    for (const kind of ['human', 'agent'] as const) {
      const rows = await ctx.db
        .query('members')
        .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', workspaceId).eq('kind', kind))
        .take(500);
      for (const m of rows) {
        if (m.removed) continue;
        const user = m.userId ? await ctx.db.get('users', m.userId) : null;
        out.push({ id: m._id, name: m.name, kind, avatarUrl: user?.avatarUrl });
      }
    }
    return out;
  },
});

export const setRole = mutation({
  args: { memberId: v.id('members'), role: roleV },
  returns: v.null(),
  handler: async (ctx, { memberId, role }) => {
    const target = await ctx.db.get('members', memberId);
    if (!target) fail('not_found', 'No such member');
    const me = await requireMember(ctx, target.workspaceId);
    if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can change roles');
    if ((role === 'owner' || target.role === 'owner') && me.role !== 'owner') fail('forbidden', 'Only an owner can make or unmake owners');
    if (target.kind === 'agent' && (role === 'owner' || role === 'admin')) fail('bad_request', 'Agents get access per room, not an admin role');
    if (target.role === 'owner' && role !== 'owner') await assertAnotherOwner(ctx, target);
    await ctx.db.patch('members', memberId, { role });
    return null;
  },
});

/** Set what a member can do in one room (projectId absent = the whole workspace). */
export const setAccess = mutation({
  args: { memberId: v.id('members'), projectId: v.optional(v.id('projects')), perms: v.union(permsV, v.null()) },
  returns: v.null(),
  handler: async (ctx, { memberId, projectId, perms }) => {
    const target = await ctx.db.get('members', memberId);
    if (!target) fail('not_found', 'No such member');
    const me = await requireMember(ctx, target.workspaceId);
    if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can change access');
    const grant = await ctx.db
      .query('grants')
      .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', memberId).eq('projectId', projectId))
      .unique();
    if (perms === null) {
      if (grant) await ctx.db.delete('grants', grant._id);
    } else if (grant) {
      await ctx.db.patch('grants', grant._id, { perms });
    } else {
      await ctx.db.insert('grants', { workspaceId: target.workspaceId, memberId, projectId, perms });
    }
    return null;
  },
});

export const remove = mutation({
  args: { memberId: v.id('members') },
  returns: v.null(),
  handler: async (ctx, { memberId }) => {
    const target = await ctx.db.get('members', memberId);
    if (!target) fail('not_found', 'No such member');
    const me = await requireMember(ctx, target.workspaceId);
    const self = me._id === memberId;
    if (!self && !isAdmin(me)) fail('forbidden', 'Only an owner or admin can remove people');
    if (target.role === 'owner') {
      if (!self && me.role !== 'owner') fail('forbidden', 'Only an owner can remove an owner');
      await assertAnotherOwner(ctx, target);
    }
    // Authorship stays attached to the member row, so it is marked, not deleted.
    await ctx.db.patch('members', memberId, { removed: true });
    const grants = await ctx.db.query('grants').withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', memberId)).take(200);
    for (const g of grants) await ctx.db.delete('grants', g._id);
    return null;
  },
});

async function assertAnotherOwner(ctx: Parameters<typeof requireMember>[0], target: { _id: Id<'members'>; workspaceId: Id<'workspaces'> }) {
  const humans = await ctx.db
    .query('members')
    .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', target.workspaceId).eq('kind', 'human'))
    .take(500);
  if (!humans.some((m) => m._id !== target._id && m.role === 'owner' && !m.removed)) {
    fail('bad_request', 'A workspace needs at least one owner. Make someone else an owner first.');
  }
}
