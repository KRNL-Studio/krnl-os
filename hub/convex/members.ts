import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import schema, { perms as permsV, role as roleV } from './schema';
import { atLeast, clearGrants, currentMembers, FEATURES, fail, isAdmin, memberOf, permsFor, requireMember, visibleProjectIds } from './lib/access';
import { takeVisible } from './lib/scan';
import type { QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';

const memberOut = v.object({
  member: schema.doc('members'),
  avatarUrl: v.optional(v.string()),
  email: v.optional(v.string()),
  status: v.optional(schema.doc('agentStatus')),
  grants: v.array(v.object({ _id: v.id('grants'), projectId: v.optional(v.id('projects')), perms: permsV })),
});

/** Whether a member may read what agents say they are doing. It can name work anywhere in the
 *  workspace, so it takes agents access workspace-wide, and guests never see it. */
async function seesAgentWork(ctx: QueryCtx, me: Doc<'members'>) {
  return me.role !== 'guest' && atLeast((await permsFor(ctx, me)).agents, 'view');
}

/** Projects a guest's directory is drawn from, at most this many. */
const GUEST_PROJECTS = 20;

/** Who a member may see in the workspace's directory. A guest came in for a project, so they see
 *  only the people and agents who can reach a project they are in; everyone else sees the whole
 *  workspace. Null means everyone. */
async function directoryOf(ctx: QueryCtx, me: Doc<'members'>) {
  if (me.role !== 'guest') return null;
  const mine = await visibleProjectIds(ctx, me);
  if (mine === 'all') return null;
  const projects = [...mine].slice(0, GUEST_PROJECTS);
  return async (m: Doc<'members'>) => {
    if (m._id === me._id) return true;
    for (const p of projects) if (await reaches(ctx, m, p)) return true;
    return false;
  };
}

async function reaches(ctx: QueryCtx, m: Doc<'members'>, projectId: Id<'projects'>) {
  const perms = await permsFor(ctx, m, projectId);
  return FEATURES.some((f) => perms[f] !== 'none');
}

/** Everyone in the workspace, people and agents. Grants only for admins. */
export const list = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.array(memberOut),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return [];
    const admin = isAdmin(me);
    const sees = await directoryOf(ctx, me);
    const work = await seesAgentWork(ctx, me);
    const out = [];
    for (const kind of ['human', 'agent'] as const) {
      // Members this caller may not see are passed over without using up the 500.
      const { rows } = await takeVisible(currentMembers(ctx, workspaceId, kind), 500, async (m) => !sees || (await sees(m)));
      for (const m of rows) {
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
          // Without leave to see agents' work, only whether the agent is about: not what it is doing, or where.
          status: status ? (work ? status : { ...status, doing: '', device: undefined }) : undefined,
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
    const sees = await directoryOf(ctx, me);
    const out = [];
    for (const kind of ['human', 'agent'] as const) {
      // Members this caller may not see are passed over without using up the 500.
      const { rows } = await takeVisible(currentMembers(ctx, workspaceId, kind), 500, async (m) => !sees || (await sees(m)));
      for (const m of rows) {
        const user = m.userId ? await ctx.db.get('users', m.userId) : null;
        out.push({ id: m._id, name: m.name, kind, avatarUrl: user?.avatarUrl });
      }
    }
    return out;
  },
});

/** Everyone who can reach a project, for its People panel: the members whose
 *  effective access there is more than nothing. Anyone who can see the project
 *  sees who else is in it; what each of them may do is for admins only, as in `list`. */
export const ofProject = query({
  args: { projectId: v.id('projects') },
  returns: v.array(
    v.object({
      id: v.id('members'),
      name: v.string(),
      kind: v.union(v.literal('human'), v.literal('agent')),
      role: roleV,
      avatarUrl: v.optional(v.string()),
      // How they got in: an admin role, a workspace-wide grant, or a grant for this project only.
      via: v.union(v.literal('admin'), v.literal('workspace'), v.literal('project')),
      perms: v.optional(permsV),
      // Agents only: what the agent (or the device agent it runs as) last said it was doing.
      doing: v.optional(v.string()),
      lastSeen: v.optional(v.number()),
    }),
  ),
  handler: async (ctx, { projectId }) => {
    const project = await ctx.db.get('projects', projectId);
    if (!project) return [];
    const me = await memberOf(ctx, project.workspaceId);
    if (!me) return [];
    const mine = await visibleProjectIds(ctx, me);
    if (mine !== 'all' && !mine.has(projectId)) return [];
    const admin = isAdmin(me);
    const work = await seesAgentWork(ctx, me);
    const out = [];
    for (const kind of ['human', 'agent'] as const) {
      // Members with no access here are passed over without using up the 500.
      const permsOf = new Map<Id<'members'>, Awaited<ReturnType<typeof permsFor>>>();
      const { rows } = await takeVisible(currentMembers(ctx, project.workspaceId, kind), 500, async (m) => {
        const perms = await permsFor(ctx, m, projectId);
        permsOf.set(m._id, perms);
        return FEATURES.some((f) => perms[f] !== 'none');
      });
      for (const m of rows) {
        const scoped = await ctx.db
          .query('grants')
          .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', m._id).eq('projectId', projectId))
          .unique();
        const wide = await ctx.db
          .query('grants')
          .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', m._id).eq('projectId', undefined))
          .unique();
        const wideOpen = !!wide && FEATURES.some((f) => wide.perms[f] !== 'none');
        const via: 'admin' | 'workspace' | 'project' = isAdmin(m) ? 'admin' : scoped && !wideOpen ? 'project' : 'workspace';
        const user = m.userId ? await ctx.db.get('users', m.userId) : null;
        let status = null;
        if (kind === 'agent') {
          for (const id of [m._id, m.agent?.hostId]) {
            if (!id || status) continue;
            status = await ctx.db.query('agentStatus').withIndex('by_memberId', (q) => q.eq('memberId', id)).unique();
          }
        }
        out.push({
          id: m._id,
          name: m.name,
          kind,
          role: m.role,
          avatarUrl: user?.avatarUrl,
          via,
          perms: admin ? permsOf.get(m._id) : undefined,
          doing: work ? status?.doing : undefined,
          lastSeen: status?.lastSeen,
        });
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
    await clearGrants(ctx, memberId);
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
