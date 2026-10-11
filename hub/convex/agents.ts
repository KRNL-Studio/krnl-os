import { v } from 'convex/values';
import { mutation } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { assertCan, fail, heldRun, isAdmin, requireMember } from './lib/access';

/** The device agent a named agent runs as: one that checked in with a key and
 *  is not itself a named agent. */
async function hostFor(ctx: MutationCtx, workspaceId: Id<'workspaces'>, hostId: Id<'members'>) {
  const host = await ctx.db.get('members', hostId);
  if (!host || host.workspaceId !== workspaceId || host.kind !== 'agent' || host.removed || !host.agent?.keyId || host.agent.hostId) {
    fail('bad_request', 'Pick a connected device agent, like claude-code@macbook');
  }
  return host as Doc<'members'> & { agent: { keyId: Id<'apiKeys'> } };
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
      const busy = [
        ...(await ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', memberId).eq('status', 'running')).take(50)),
        ...(await ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', memberId).eq('status', 'cancelled')).take(50)),
        // A run that has ended but whose runner has not let go of it yet (its processes are still going) is still held
        // on the old device too. Those are read by the device they are held on, whatever their status.
        ...(agent.agent.keyId ? await ctx.db.query('runs').withIndex('by_heldOn', (q) => q.eq('heldOn', agent.agent!.keyId!)).filter((q) => q.eq(q.field('agentId'), memberId)).take(50) : []),
      ];
      if (busy.some(heldRun)) fail('conflict', `${agent.name} is still running on its device. Let its run end before moving it.`);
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
    const agents = await ctx.db.query('members').withIndex('by_agentKeyId', (q) => q.eq('agent.keyId', key._id)).take(200);
    for (const m of agents) {
      if (m.removed || m.workspaceId !== agent.workspaceId) continue;
      const s = await ctx.db.query('agentStatus').withIndex('by_memberId', (q) => q.eq('memberId', m._id)).unique();
      if (s) await ctx.db.patch('agentStatus', s._id, { updateRequestedAt: now });
    }
    return null;
  },
});
