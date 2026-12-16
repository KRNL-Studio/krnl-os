import { v } from 'convex/values';
import { internalMutation, mutation, query } from './_generated/server';
import schema, { perms as permsV, role as roleV } from './schema';
import { atLeast, clearGrants, currentMembers, FEATURES, fail, isAdmin, keyAgents, memberOf, permsFor, requireMember, visibleProjectIds, workspaceKeyOf } from './lib/access';
import { agentInProject, directoryOf } from './lib/directory';
import { takeVisible } from './lib/scan';
import { disconnectKey } from './keys';
import { eachOnce, manyV } from './lib/many';
import { deciderFor } from './deleteForever';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';

const memberOut = v.object({
  member: schema.doc('members'),
  avatarUrl: v.optional(v.string()),
  email: v.optional(v.string()),
  status: v.optional(schema.doc('agentStatus')),
  grants: v.array(v.object({ _id: v.id('grants'), projectId: v.optional(v.id('projects')), perms: permsV })),
  // For owners and admins: an agent on a workspace API key reaches what its key allows, never its grants (KOB-144).
  workspaceKey: v.optional(v.object({ level: v.union(v.literal('read'), v.literal('write')), projects: v.array(v.id('projects')), expiresAt: v.number() })),
});

/** Whether a member may read what agents say they are doing. It can name work anywhere in the
 *  workspace, so it takes agents access workspace-wide, and guests never see it. */
async function seesAgentWork(ctx: QueryCtx, me: Doc<'members'>) {
  return me.role !== 'guest' && atLeast((await permsFor(ctx, me)).agents, 'view');
}

/** What a guest is told of a member: who it is, never how an agent is set up. An agent's standing
 *  instructions can name other projects, repos and people, and its device key and host say where it
 *  runs (KOB-65). */
function shownTo(me: Doc<'members'>, m: Doc<'members'>): Doc<'members'> {
  if (me.role !== 'guest' || !m.agent) return m;
  const { runtime, createdBy } = m.agent;
  return { ...m, agent: { runtime, createdBy } };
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
        const key = admin && kind === 'agent' ? await workspaceKeyOf(ctx, m) : null;
        out.push({
          member: shownTo(me, m),
          avatarUrl: user?.avatarUrl,
          email: admin ? user?.email : undefined,
          // Without leave to see agents' work, only whether the agent is about: not what it is doing, or where.
          status: status ? (work ? status : { ...status, doing: '', device: undefined }) : undefined,
          grants,
          ...(key ? { workspaceKey: key.scope } : {}),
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
    // A guest who still holds workspace-wide access sees as a member would (directoryOf).
    const guest = me.role === 'guest' && mine !== 'all';
    const work = await seesAgentWork(ctx, me);
    const out = [];
    for (const kind of ['human', 'agent'] as const) {
      // Members with no access here are passed over without using up the 500.
      const permsOf = new Map<Id<'members'>, Awaited<ReturnType<typeof permsFor>>>();
      const { rows } = await takeVisible(currentMembers(ctx, project.workspaceId, kind), 500, async (m) => {
        // A guest is shown only the agents let into this project by name (lib/directory.ts).
        if (guest && kind === 'agent' && !(await agentInProject(ctx, m, projectId))) return false;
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
    await setRoleFor(ctx, await requireMember(ctx, target.workspaceId), target, role);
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
    await setAccessFor(ctx, await requireMember(ctx, target.workspaceId), target, projectId, perms);
    return null;
  },
});

export const remove = mutation({
  args: { memberId: v.id('members') },
  returns: v.null(),
  handler: async (ctx, { memberId }) => {
    const target = await ctx.db.get('members', memberId);
    if (!target) fail('not_found', 'No such member');
    await removeMemberFor(ctx, await requireMember(ctx, target.workspaceId), target);
    return null;
  },
});

/** Change several people's or agents' role at once (KOB-147). Each is checked as one change is; one refused is
 *  skipped, saying why, and the rest still change. */
export const setRoleMany = mutation({
  args: { workspaceId: v.id('workspaces'), memberIds: v.array(v.id('members')), role: roleV },
  returns: manyV,
  handler: async (ctx, { workspaceId, memberIds, role }) => {
    const me = await requireMember(ctx, workspaceId);
    if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can change roles');
    return await eachOnce(memberIds, 'members', async (id) => {
      const target = await ctx.db.get('members', id);
      if (!target || target.workspaceId !== workspaceId || target.removed) return 'gone';
      if (target._id === me._id) return 'that’s you';
      if (target.role === role) return `already ${role}`;
      await setRoleFor(ctx, me, target, role);
    });
  },
});

/** Remove several people or agents at once (KOB-147), as one removal does each. You are skipped: leaving has its
 *  own place, which checks you are not the last owner. */
export const removeMany = mutation({
  args: { workspaceId: v.id('workspaces'), memberIds: v.array(v.id('members')) },
  returns: manyV,
  handler: async (ctx, { workspaceId, memberIds }) => {
    const me = await requireMember(ctx, workspaceId);
    if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can remove people');
    return await eachOnce(memberIds, 'members', async (id) => {
      const target = await ctx.db.get('members', id);
      if (!target || target.workspaceId !== workspaceId || target.removed) return 'gone';
      if (target._id === me._id) return 'that’s you: leave in General instead';
      await removeMemberFor(ctx, me, target);
    });
  },
});

/* Roles, access and removal, for the browser and for agents over the API (KOB-141). These are an owner's or admin's
   decisions: an agent makes them as its device's owner, never in a run (deciderFor), and never about itself or that
   owner, so it cannot raise its own reach or take its owner's away. */
export const NOT_SELF = 'An agent cannot change its own role, access or membership, or its device owner’s';

async function deciderOver(ctx: MutationCtx, me: Doc<'members'>, target: Doc<'members'>, refused: string) {
  const decider = await deciderFor(ctx, me, 'decide');
  if (!isAdmin(decider)) fail('forbidden', refused);
  if (me.kind !== 'human' && (target._id === me._id || target._id === decider._id)) fail('forbidden', NOT_SELF);
  return decider;
}

export async function setRoleFor(ctx: MutationCtx, me: Doc<'members'>, target: Doc<'members'>, role: Doc<'members'>['role']) {
  const decider = await deciderOver(ctx, me, target, 'Only an owner or admin can change roles');
  if ((role === 'owner' || target.role === 'owner') && decider.role !== 'owner') fail('forbidden', 'Only an owner can make or unmake owners');
  if (target.kind === 'agent' && (role === 'owner' || role === 'admin')) fail('bad_request', 'Agents get access per room, not an admin role');
  if (target.role === 'owner' && role !== 'owner') await assertAnotherOwner(ctx, target);
  await ctx.db.patch('members', target._id, { role });
}

export async function setAccessFor(ctx: MutationCtx, me: Doc<'members'>, target: Doc<'members'>, projectId: Id<'projects'> | undefined, perms: Doc<'grants'>['perms'] | null) {
  await deciderOver(ctx, me, target, 'Only an owner or admin can change access');
  // A grant names a project of the member's own workspace. Taking one away is always allowed.
  if (projectId && perms !== null) {
    const project = await ctx.db.get('projects', projectId);
    if (!project || project.workspaceId !== target.workspaceId) fail('not_found', 'No such project');
  }
  const grant = await ctx.db
    .query('grants')
    .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', target._id).eq('projectId', projectId))
    .unique();
  if (perms === null) {
    if (grant) await ctx.db.delete('grants', grant._id);
  } else if (grant) {
    await ctx.db.patch('grants', grant._id, { perms });
  } else {
    await ctx.db.insert('grants', { workspaceId: target.workspaceId, memberId: target._id, projectId, perms });
  }
}

/** Remove someone, or leave as a person removing themselves. */
export async function removeMemberFor(ctx: MutationCtx, me: Doc<'members'>, target: Doc<'members'>) {
  const self = me._id === target._id && me.kind === 'human';
  const decider = self ? me : await deciderOver(ctx, me, target, 'Only an owner or admin can remove people');
  if (target.role === 'owner') {
    if (!self && decider.role !== 'owner') fail('forbidden', 'Only an owner can remove an owner');
    await assertAnotherOwner(ctx, target);
  }
  await endMembership(ctx, target);
}

/** Leave a workspace. A sole owner cannot: they make someone else an owner first. */
export const leave = mutation({
  args: { workspaceId: v.id('workspaces') },
  returns: v.null(),
  handler: async (ctx, { workspaceId }) => {
    const me = await requireMember(ctx, workspaceId);
    if (me.kind !== 'human') fail('forbidden', 'Only a person can leave a workspace');
    if (me.role === 'owner') await assertAnotherOwner(ctx, me);
    await endMembership(ctx, me);
    return null;
  },
});

export const ASKER_LEFT = 'Not started: whoever asked for it left the workspace.';

/**
 * Someone stops being a member, by leaving or by being removed. The member row stays, marked, so what
 * they wrote stays under their name. For a person, everything that acted for them is revoked, not just
 * refused while they are out, so a person let back in with a room code comes back to none of it:
 * - the device keys they made, invited agents' keys included, with the agents on them and the runs
 *   waiting there (runs going there stop with the key);
 * - codes for connecting a device that were not used, and the room codes they made;
 * - their MCP connections and their dev mode sign-ins;
 * - runs they asked for that have not started. A run of theirs already going on someone else's device
 *   reaches nothing from now on (lib/access.ts partiesFor).
 * Database forms they published take no answers while they are out (databaseForms.ts `active`).
 */
/** Merge a name a session made up into its device agent (KOB-13). The name stays on what it wrote; its open issues
 *  and the named agents it hosts move to the device agent; and a call under it speaks as the device agent from now
 *  on (agentApi.ts, agentOnKey). With `dryRun`, it only counts. */
async function mergeAgent(ctx: MutationCtx, from: Doc<'members'>, into: Doc<'members'>, dryRun: boolean) {
  if (from.kind !== 'agent' || into.kind !== 'agent') fail('bad_request', 'Only agents are merged');
  if (from._id === into._id || from.workspaceId !== into.workspaceId) fail('bad_request', 'Merge an agent into another agent of its workspace');
  if (!from.agent?.keyId || from.agent.keyId !== into.agent?.keyId) fail('bad_request', `${from.name} and ${into.name} are not on the same key`);
  if (into.removed || into.mergedInto) fail('bad_request', `${into.name} is not a current agent`);
  const { rows: issues } = await takeVisible(
    ctx.db.query('issues').withIndex('by_workspaceId_and_assigneeId', (q) => q.eq('workspaceId', from.workspaceId).eq('assigneeId', from._id)),
    500,
    (i) => i.status !== 'done' && i.status !== 'canceled',
  );
  const { rows: named } = await takeVisible(keyAgents(ctx, from.agent.keyId, from.workspaceId), 200, (m) => m.agent?.hostId === from._id);
  if (!dryRun) {
    for (const i of issues) await ctx.db.patch('issues', i._id, { assigneeId: into._id, claim: undefined });
    for (const m of named) await ctx.db.patch('members', m._id, { agent: { ...m.agent!, hostId: into._id } });
    await ctx.db.patch('members', from._id, { mergedInto: into._id });
    await endMembership(ctx, from);
  }
  return { issues: issues.length, named: named.length };
}

/** The approved merge of made-up names (KOB-13), run by scripts/merge-agent-names.ts. A name already merged, or
 *  not found, is reported and skipped, so a second run changes nothing. */
export const mergeAgents = internalMutation({
  args: { workspaceId: v.id('workspaces'), into: v.string(), from: v.array(v.string()), dryRun: v.boolean() },
  returns: v.array(v.object({ name: v.string(), merged: v.boolean(), issues: v.number(), named: v.number(), note: v.optional(v.string()) })),
  handler: async (ctx, { workspaceId, into, from, dryRun }) => {
    const named = (name: string) => ctx.db.query('members').withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', workspaceId).eq('name', name)).first();
    const target = await named(into);
    if (!target) fail('not_found', `No agent ${into} here`);
    const out = [];
    for (const name of from) {
      const m = await named(name);
      if (!m || m.mergedInto) {
        out.push({ name, merged: false, issues: 0, named: 0, note: m ? 'already merged' : 'not found' });
        continue;
      }
      out.push({ name, merged: !dryRun, ...(await mergeAgent(ctx, m, target, dryRun)) });
    }
    return out;
  },
});

async function endMembership(ctx: MutationCtx, m: Doc<'members'>) {
  await ctx.db.patch('members', m._id, { removed: true });
  await clearGrants(ctx, m._id);
  const now = Date.now();
  if (m.kind !== 'human') return failAsked(ctx, m, now);
  const workspaceId = m.workspaceId;
  // Each loop takes a batch, and changes every row in it so that the next read no longer finds it.
  for (;;) {
    const keys = await ctx.db
      .query('apiKeys')
      .withIndex('by_workspaceId', (q) => q.eq('workspaceId', workspaceId))
      .filter((q) => q.and(q.eq(q.field('createdBy'), m._id), q.neq(q.field('revoked'), true)))
      .take(100);
    if (!keys.length) break;
    for (const key of keys) {
      for (;;) {
        const agents = await keyAgents(ctx, key._id, workspaceId).take(200);
        if (!agents.length) break;
        for (const agent of agents) await endMembership(ctx, agent);
      }
      await disconnectKey(ctx, key);
    }
  }
  for (;;) {
    const pairings = await ctx.db
      .query('pairings')
      .withIndex('by_workspaceId', (q) => q.eq('workspaceId', workspaceId))
      .filter((q) => q.and(q.eq(q.field('createdBy'), m._id), q.eq(q.field('keyId'), undefined)))
      .take(200);
    if (!pairings.length) break;
    for (const p of pairings) await ctx.db.delete('pairings', p._id);
  }
  for (;;) {
    const codes = await ctx.db
      .query('roomCodes')
      .withIndex('by_workspaceId', (q) => q.eq('workspaceId', workspaceId))
      .filter((q) => q.and(q.eq(q.field('createdBy'), m._id), q.eq(q.field('revoked'), false)))
      .take(200);
    if (!codes.length) break;
    for (const c of codes) await ctx.db.patch('roomCodes', c._id, { revoked: true });
  }
  if (m.userId)
    for (;;) {
      const grants = await ctx.db
        .query('mcpGrants')
        .withIndex('by_userId', (q) => q.eq('userId', m.userId!))
        .filter((q) => q.and(q.eq(q.field('memberId'), m._id), q.eq(q.field('revokedAt'), undefined)))
        .take(200);
      if (!grants.length) break;
      for (const g of grants) await ctx.db.patch('mcpGrants', g._id, { revokedAt: now });
    }
  for (;;) {
    const signIns = await ctx.db
      .query('siteConnections')
      .withIndex('by_memberId', (q) => q.eq('memberId', m._id))
      .filter((q) => q.eq(q.field('revokedAt'), undefined))
      .take(200);
    if (!signIns.length) break;
    for (const c of signIns) await ctx.db.patch('siteConnections', c._id, { revokedAt: now });
  }
  await failAsked(ctx, m, now);
}

/** Fails queued runs the departing member requested or started. */
async function failAsked(ctx: MutationCtx, m: Doc<'members'>, now: number) {
  for (;;) {
    const asked = await ctx.db
      .query('runs')
      .withIndex('by_workspaceId_and_status', (q) => q.eq('workspaceId', m.workspaceId).eq('status', 'queued'))
      .filter((q) => q.or(q.eq(q.field('requestedBy'), m._id), q.eq(q.field('starterId'), m._id)))
      .take(200);
    if (!asked.length) break;
    // Whoever asked is the one leaving, so there is nobody to tell.
    for (const run of asked) await ctx.db.patch('runs', run._id, { status: 'failed', endedAt: now, tail: ASKER_LEFT });
  }
}

/** Shown for a person whose account was deleted, in workspaces they shared (KOB-17). */
export const DELETED_USER = 'Deleted user';

/** A deleted account's place in a workspace it shared (KOB-17): the membership ends as leaving does, and the row stays
 *  under "Deleted user", so what they wrote stays and names nobody. */
export async function endForDeletedAccount(ctx: MutationCtx, m: Doc<'members'>) {
  await endMembership(ctx, m);
  await ctx.db.patch('members', m._id, { name: DELETED_USER, userId: undefined });
}

async function assertAnotherOwner(ctx: Parameters<typeof requireMember>[0], target: { _id: Id<'members'>; workspaceId: Id<'workspaces'> }) {
  const humans = await ctx.db
    .query('members')
    .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', target.workspaceId).eq('kind', 'human'))
    .take(500);
  if (!humans.some((m) => m._id !== target._id && m.role === 'owner' && !m.removed)) {
    fail('bad_request', 'A workspace needs at least one owner. Make someone else an owner first.');
  }
}
