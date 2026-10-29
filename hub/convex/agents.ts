import { v } from 'convex/values';
import { internalMutation, mutation, query } from './_generated/server';
import { internal } from './_generated/api';
import type { MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { assertCan, currentMembers, fail, heldRun, isAdmin, keyAgents, memberOf, requireMember } from './lib/access';
import { directoryOf } from './lib/directory';
import { takeVisible } from './lib/scan';

/** The device agent a named agent runs as: one that checked in with a key, is not itself a named agent, and is
 *  not archived (archiving a device agent waits for its named agents to go first, and this keeps it that way). */
async function hostFor(ctx: MutationCtx, workspaceId: Id<'workspaces'>, hostId: Id<'members'>) {
  const host = await ctx.db.get('members', hostId);
  if (!host || host.workspaceId !== workspaceId || host.kind !== 'agent' || host.removed || !host.agent?.keyId || host.agent.hostId) {
    fail('bad_request', 'Pick a connected device agent, like claude-code@macbook');
  }
  if (host.archivedAt) fail('bad_request', `${host.name} is archived. Restore it on the Agents page, or pick another device agent.`);
  return host as Doc<'members'> & { agent: { keyId: Id<'apiKeys'> } };
}

/** How many of an agent's runs are read, at most, to tell that none still holds its device. */
const HOLD_SCAN = 1000;

/** Whether a run of this agent still holds its device (`heldRun`). A held run is one not let go of that either has a
 *  release secret (its runner lets go of it, however long ago it ended and whichever key it was claimed with), or
 *  has not ended (running, or stopped but not yet stopped there). Each is read straight from an index by agent, so
 *  however many runs ended before cannot hide one, and pairing the device again or moving the agent does not either.
 *  Every row the reads reach is held, so the scan cap is only a guard: past it, it says it could not tell. */
async function holdsRun(ctx: MutationCtx, agent: Doc<'members'>): Promise<'held' | 'free' | 'unknown'> {
  const index = 'by_agentId_and_releasedAt_and_releaseHash_and_status_and_endedAt';
  const reads = [
    ctx.db.query('runs').withIndex(index, (q) => q.eq('agentId', agent._id).eq('releasedAt', undefined).gt('releaseHash', undefined)),
    ...(['running', 'cancelled'] as const).map((status) =>
      ctx.db
        .query('runs')
        .withIndex(index, (q) => q.eq('agentId', agent._id).eq('releasedAt', undefined).eq('releaseHash', undefined).eq('status', status).eq('endedAt', undefined)),
    ),
  ];
  for (const read of reads) {
    const { rows, truncated } = await takeVisible(read, 1, heldRun, HOLD_SCAN);
    if (rows.length) return 'held';
    if (truncated) return 'unknown';
  }
  return 'free';
}

/** How many queued runs one transaction cancels when an agent is archived. The rest go in the next batch. */
const RETIRE_BATCH = 200;

/** Cancels a batch of an archived agent's queued runs, and schedules the next. Until every batch has run, the poll
 *  offers none of them and a claim refuses them (agentApi.ts), so none starts in between. */
async function retireQueued(ctx: MutationCtx, agent: Doc<'members'> & { archivedAt: number }) {
  const now = Date.now();
  const batch = await ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', agent._id).eq('status', 'queued')).take(RETIRE_BATCH);
  for (const run of batch) await ctx.db.patch('runs', run._id, { status: 'cancelled', endedAt: now });
  if (batch.length === RETIRE_BATCH) await ctx.scheduler.runAfter(0, internal.agents.retireMore, { agentId: agent._id, archivedAt: agent.archivedAt });
}

/** The next batch of `retireQueued`, for as long as the agent stays archived from the same time. */
export const retireMore = internalMutation({
  args: { agentId: v.id('members'), archivedAt: v.number() },
  returns: v.null(),
  handler: async (ctx, { agentId, archivedAt }) => {
    const agent = await ctx.db.get('members', agentId);
    if (agent?.archivedAt === archivedAt) await retireQueued(ctx, { ...agent, archivedAt });
    return null;
  },
});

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
      agent: { runtime: 'local', instructions: instructions?.trim().slice(0, 8000) || undefined, instructionsBy: instructions?.trim() ? me._id : undefined, hostId: host._id, keyId: host.agent.keyId, createdBy: me._id },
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
      if ((await holdsRun(ctx, agent)) !== 'free') fail('conflict', `${agent.name} is still running on its device. Let its run end before moving it.`);
    }
    await ctx.db.patch('members', memberId, {
      agent: {
        ...agent.agent,
        ...(instructions !== undefined ? { instructions: instructions.trim().slice(0, 8000) || undefined, instructionsBy: instructions.trim() ? me._id : undefined } : {}),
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
    const held = await holdsRun(ctx, agent);
    if (held === 'held') fail('conflict', `${agent.name} is running. Stop its run, or let it end, before archiving it.`);
    if (held === 'unknown') fail('conflict', `${agent.name}'s device holds more runs than KRNL OS can check at once, so it cannot tell that none of ${agent.name}'s is still going. Try again once some have ended.`);
    const now = Date.now();
    await ctx.db.patch('members', agent._id, { archivedAt: now, archivedBy: me._id });
    await retireQueued(ctx, { ...agent, archivedAt: now });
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

/** The names of archived agents, for naming who wrote or changed something before it was archived: a doc's author,
 *  a database's person and created-by cells. Everything that offers a choice uses members:list, which leaves them out. */
export const archivedNames = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.array(v.object({ id: v.id('members'), name: v.string() })),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return [];
    // Only those this caller may see in the directory, as members:list does.
    const sees = await directoryOf(ctx, me);
    const { rows } = await takeVisible(
      currentMembers(ctx, workspaceId, 'agent', { archived: true }),
      500,
      async (m) => !!m.archivedAt && (!sees || (await sees(m))),
    );
    return rows.map((m) => ({ id: m._id, name: m.name }));
  },
});
