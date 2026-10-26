import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { assertCan, currentMembers, fail, heldRun, isAdmin, keyAgents, memberOf, requireMember } from './lib/access';
import { takeVisible } from './lib/scan';

/** The device agent a named agent runs as: one that checked in with a key and
 *  is not itself a named agent. */
async function hostFor(ctx: MutationCtx, workspaceId: Id<'workspaces'>, hostId: Id<'members'>) {
  const host = await ctx.db.get('members', hostId);
  if (!host || host.workspaceId !== workspaceId || host.kind !== 'agent' || host.removed || !host.agent?.keyId || host.agent.hostId) {
    fail('bad_request', 'Pick a connected device agent, like claude-code@macbook');
  }
  return host as Doc<'members'> & { agent: { keyId: Id<'apiKeys'> } };
}

/** Whether a run of this agent still holds its device: running, stopped but not yet stopped there, or ended with
 *  its processes still going. */
async function holdsRun(ctx: MutationCtx, agent: Doc<'members'>) {
  const runs = [
    ...(await ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', agent._id).eq('status', 'running')).take(50)),
    ...(await ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', agent._id).eq('status', 'cancelled')).take(50)),
    // A run that has ended but whose runner has not let go of it yet (its processes are still going) is still held
    // on the device too. Those are read by the device they are held on, whatever their status.
    ...(agent.agent?.keyId ? await ctx.db.query('runs').withIndex('by_heldOn', (q) => q.eq('heldOn', agent.agent!.keyId)).filter((q) => q.eq(q.field('agentId'), agent._id)).take(50) : []),
  ];
  return runs.some(heldRun);
}

/** A named agent with standing instructions. It has no model of its own: when
 *  mentioned or assigned, it runs on a device through Claude Code or Codex,
 *  signed in with that person's subscription. */
export const createAgent = mutation({
  args: { workspaceId: v.id('workspaces'), name: v.string(), instructions: v.optional(v.string()), hostId: v.id('members') },
  returns: v.id('members'),
  handler: async (ctx, { workspaceId, name, instructions, hostId }) => {
    const me = await requireMember(ctx, workspaceId);
    await assertCan(ctx, me, undefined, 'agents', 'edit');
    if (me.role === 'guest') fail('forbidden', 'Guests cannot add agents');
    const clean = name.trim().slice(0, 60);
    if (!clean || /[<>@\n]/.test(clean)) fail('bad_request', 'Give the agent a name without "@"');
    const taken = await ctx.db.query('members').withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', workspaceId).eq('name', clean)).first();
    if (taken?.archivedAt && !taken.removed) fail('conflict', `There is already an agent called ${clean}, archived. Restore it on the Agents page, or pick another name.`);
    if (taken && !taken.removed) fail('conflict', `There is already a member called ${clean}`);
    const host = await hostFor(ctx, workspaceId, hostId);
    const id = await ctx.db.insert('members', {
      workspaceId,
      kind: 'agent',
      name: clean,
      role: 'member',
      agent: { runtime: 'local', instructions: instructions?.trim().slice(0, 8000) || undefined, hostId: host._id, keyId: host.agent.keyId, createdBy: me._id },
    });
    await ctx.db.insert('grants', {
      workspaceId,
      memberId: id,
      perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' },
    });
    return id;
  },
});

export const updateAgent = mutation({
  args: { memberId: v.id('members'), instructions: v.optional(v.string()), hostId: v.optional(v.id('members')) },
  returns: v.null(),
  handler: async (ctx, { memberId, instructions, hostId }) => {
    const agent = await ctx.db.get('members', memberId);
    if (!agent || agent.kind !== 'agent' || !agent.agent?.hostId) fail('not_found', 'No such named agent');
    const me = await requireMember(ctx, agent.workspaceId);
    await assertCan(ctx, me, undefined, 'agents', 'edit');
    const host = hostId ? await hostFor(ctx, agent.workspaceId, hostId) : null;
    if (host && host.agent.keyId !== agent.agent.keyId) {
      // A run still held on the old device (its process, its token, its device hold) cannot follow the agent
      // to another device. Moving waits until it has ended and been let go of.
      if (await holdsRun(ctx, agent)) fail('conflict', `${agent.name} is still running on its device. Let its run end before moving it.`);
    }
    await ctx.db.patch('members', memberId, {
      agent: {
        ...agent.agent,
        ...(instructions !== undefined ? { instructions: instructions.trim().slice(0, 8000) || undefined } : {}),
        ...(host ? { hostId: host._id, keyId: host.agent.keyId } : {}),
      },
    });
    return null;
  },
});

/** Ask a device to update its agent kit now (the Update button on the Agents page). Its runner
 *  hears this over its live subscription (agentLive.runnerWatch), checks the signed kit and
 *  applies it once no run is going. Owners, admins and whoever made the device's key may ask. */
export const requestKitUpdate = mutation({
  args: { memberId: v.id('members') },
  returns: v.null(),
  handler: async (ctx, { memberId }) => {
    const agent = await ctx.db.get('members', memberId);
    if (!agent || agent.kind !== 'agent' || agent.removed || !agent.agent?.keyId) fail('not_found', 'No such device agent');
    const me = await requireMember(ctx, agent.workspaceId);
    const key = await ctx.db.get('apiKeys', agent.agent.keyId);
    if (!key || key.revoked || key.workspaceId !== agent.workspaceId) fail('not_found', 'That device is no longer connected');
    if (!isAdmin(me) && key.createdBy !== me._id) fail('forbidden', 'Only an owner, an admin or whoever connected this device can update it');
    const now = Date.now();
    await ctx.db.patch('apiKeys', key._id, { updateRequestedAt: now });
    // A copy on the device's status rows, which the Agents page reads, to show "Updating…".
    for (const m of await keyAgents(ctx, key._id, agent.workspaceId).take(200)) {
      const s = await ctx.db.query('agentStatus').withIndex('by_memberId', (q) => q.eq('memberId', m._id)).unique();
      if (s) await ctx.db.patch('agentStatus', s._id, { updateRequestedAt: now });
    }
    return null;
  },
});

/** An agent an owner or admin may archive or restore, and who is asking. */
async function adminOver(ctx: MutationCtx, memberId: Id<'members'>, verb: string) {
  const agent = await ctx.db.get('members', memberId);
  if (!agent || agent.kind !== 'agent' || agent.removed) fail('not_found', 'No such agent');
  const me = await requireMember(ctx, agent.workspaceId);
  if (!isAdmin(me)) fail('forbidden', `Only an owner or an admin can ${verb} an agent`);
  return { agent, me };
}

/** Put an agent away (KOB-3): it leaves the Agents page, the mention and assignee pickers and the agent API's
 *  lists, a key calling with its name is refused, and nothing starts it. What it wrote keeps its name, and its
 *  access stays as it was, for when it is restored. A device agent goes only once no named agent runs as it,
 *  and an agent only between runs. Runs waiting to start are cancelled. */
export const archiveAgent = mutation({
  args: { memberId: v.id('members') },
  returns: v.null(),
  handler: async (ctx, { memberId }) => {
    const { agent, me } = await adminOver(ctx, memberId, 'archive');
    if (agent.archivedAt) return null;
    if (agent.agent?.keyId && !agent.agent.hostId) {
      const { rows: named } = await takeVisible(keyAgents(ctx, agent.agent.keyId, agent.workspaceId), 3, (m) => m.agent?.hostId === agent._id && !m.archivedAt);
      if (named.length) {
        const names = named.length === 3 ? `${named[0].name}, ${named[1].name} and others` : named.map((m) => m.name).join(' and ');
        fail('conflict', `${names} ${named.length === 1 ? 'runs' : 'run'} as ${agent.name}. Archive them, or move them to another device, first.`);
      }
    }
    if (await holdsRun(ctx, agent)) fail('conflict', `${agent.name} is running. Stop its run, or let it end, before archiving it.`);
    const now = Date.now();
    for (const run of await ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', agent._id).eq('status', 'queued')).take(200)) {
      await ctx.db.patch('runs', run._id, { status: 'cancelled', endedAt: now });
    }
    await ctx.db.patch('members', agent._id, { archivedAt: now, archivedBy: me._id });
    return null;
  },
});

/** Bring an archived agent back as it was. A named agent comes back only once the device agent it runs as has. */
export const restoreAgent = mutation({
  args: { memberId: v.id('members') },
  returns: v.null(),
  handler: async (ctx, { memberId }) => {
    const { agent } = await adminOver(ctx, memberId, 'restore');
    if (!agent.archivedAt) return null;
    const host = agent.agent?.hostId ? await ctx.db.get('members', agent.agent.hostId) : null;
    if (host?.archivedAt && !host.removed) fail('conflict', `${agent.name} runs as ${host.name}, which is archived. Restore ${host.name} first.`);
    await ctx.db.patch('members', agent._id, { archivedAt: undefined, archivedBy: undefined });
    return null;
  },
});

/** The archived agents, newest first, for the Agents page's Archived list. Owners and admins only, who can restore them. */
export const archived = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.array(v.object({ id: v.id('members'), name: v.string(), archivedAt: v.number(), by: v.optional(v.string()), runsAs: v.optional(v.string()) })),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me || !isAdmin(me)) return [];
    const { rows } = await takeVisible(currentMembers(ctx, workspaceId, 'agent', { archived: true }), 500, (m) => !!m.archivedAt);
    const out = [];
    for (const m of rows.sort((a, b) => b.archivedAt! - a.archivedAt!)) {
      const by = m.archivedBy ? await ctx.db.get('members', m.archivedBy) : null;
      const host = m.agent?.hostId ? await ctx.db.get('members', m.agent.hostId) : null;
      out.push({ id: m._id, name: m.name, archivedAt: m.archivedAt!, ...(by ? { by: by.name } : {}), ...(host ? { runsAs: host.name } : {}) });
    }
    return out;
  },
});
