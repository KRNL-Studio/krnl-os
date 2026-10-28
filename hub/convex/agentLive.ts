// Live feeds for agents. A device holds one subscription (the runner, or atlas-feed.mjs)
// instead of every session polling: a query re-runs only when something it read changes,
// so an idle workspace costs nothing, and news arrives in about a second.
//
// These are public queries that take the device key itself; it is hashed here and checked
// exactly as the HTTP API checks it. Nothing in them writes.
import { v } from 'convex/values';
import { query, type QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { existingAgent, feedMessages } from './agentApi';
import { sha256 } from './keys';
import { fail, keyAgents } from './lib/access';
import { takeVisible } from './lib/scan';

async function liveAgent(ctx: Parameters<typeof existingAgent>[0], token: string, agent: string, runner = false) {
  const { key, me } = await existingAgent(ctx, await sha256(token), agent, runner);
  if (!me) fail('not_found', `Call checkin once as "${agent}" before subscribing`);
  return { key, me };
}

/** Messages newer than `since` (ms) in a project's channels, or everywhere the agent can see.
 *  The client moves `since` forward as messages arrive, so each run reads only what is new. */
export const feed = query({
  args: { token: v.string(), agent: v.string(), project: v.optional(v.string()), since: v.number(), maxText: v.optional(v.number()) },
  returns: v.any(),
  handler: async (ctx, a) => {
    const { me } = await liveAgent(ctx, a.token, a.agent);
    return await feedMessages(ctx, me, { project: a.project, since: a.since, limit: 50, maxText: Math.min(Math.max(a.maxText ?? 2000, 200), 20000) });
  },
});

/** Work waiting for this device: queued runs for its agents, its runs someone cancelled, and
 *  when someone last pressed Update for it (agents.requestKitUpdate). Only ids come back; the
 *  runner then calls runner_poll to fetch and claim them. */
export const runnerWatch = query({
  args: { token: v.string(), agent: v.string(), device: v.string() },
  returns: v.object({
    queued: v.array(v.object({ id: v.id('runs'), expiresAt: v.number() })),
    cancelled: v.array(v.id('runs')),
    update: v.union(v.number(), v.null()),
  }),
  handler: async (ctx, a) => {
    // The runner subscribes under its device's first agent, which may be archived: the device's others carry on.
    const { key, me } = await liveAgent(ctx, a.token, a.agent, true);
    return await runnerWork(ctx, key, me, a.device);
  },
});

/** What runnerWatch returns, exported so tests can measure it. */
export async function runnerWork(ctx: QueryCtx, key: Doc<'apiKeys'>, me: Doc<'members'>, _device: string) {
    // Archived agents are offered nothing (agentApi runner_poll), and are passed over without using up the 200.
    const { rows: agents } = await takeVisible(keyAgents(ctx, key._id, me.workspaceId), 200, (m) => !m.archivedAt);
    // Expired runs are not offered: they can no longer start (agentApi run_claim), and they must not fill the window.
    const now = Date.now();
    const queued = [];
    for (const agent of agents) {
      const rows = await ctx.db
        .query('runs')
        .withIndex('by_agentId_and_status', (q) => q.eq('agentId', agent._id).eq('status', 'queued'))
        .filter((q) => q.gt(q.field('expiresAt'), now))
        .take(20);
      for (const r of rows) queued.push({ id: r._id, expiresAt: r.expiresAt });
    }
    // This key's cancelled runs that have not ended, filtered before the limit (see runner_poll).
    const cancelled = (
      await ctx.db
        .query('runs')
        .withIndex('by_deviceKeyId_and_status', (q) => q.eq('deviceKeyId', key._id).eq('status', 'cancelled'))
        .filter((q) => q.eq(q.field('endedAt'), undefined))
        .take(50)
    ).map((r) => r._id);
    // An Update press is on the key, which liveAgent has read already: no extra read, and nothing
    // that changes on every heartbeat, so an idle device's subscription stays quiet.
    return { queued, cancelled, update: key.updateRequestedAt ?? null };
}

/** Whether an item's sender may push into the device owner's running sessions (KOB-15): the owner, the owner's own
 *  agents, or someone the owner turned push on for. Anyone else's items wait in the inbox. */
async function mayPush(ctx: QueryCtx, key: Doc<'apiKeys'>, actorId: Id<'members'> | undefined) {
  if (!actorId) return false;
  if (actorId === key.createdBy || key.runSettings?.push?.includes(actorId)) return true;
  const actor = await ctx.db.get('members', actorId);
  const actorKey = actor?.kind === 'agent' && actor.agent?.keyId ? await ctx.db.get('apiKeys', actor.agent.keyId) : null;
  return !!actorKey && !actorKey.invited && actorKey.createdBy === key.createdBy;
}

/** The PREVIEW of a pushed item: a pointer, not the whole message. The session reads the rest through the tools. */
const PUSH_PREVIEW = 200;

/** New inbox items for one running session that may be pushed into it (KOB-15): routed to that session
 *  (lib/sessionRoute.ts), not done, newer than `since`, and from someone allowed to push. The MCP server in the
 *  session follows this and posts each batch into its session. Only ids and short previews come back. */
export const sessionPush = query({
  args: { token: v.string(), agent: v.string(), session: v.string(), since: v.number() },
  returns: v.array(
    v.object({
      id: v.id('notifications'),
      at: v.number(),
      kind: v.string(),
      title: v.string(),
      preview: v.optional(v.string()),
      messageId: v.optional(v.id('messages')),
      issueId: v.optional(v.id('issues')),
    }),
  ),
  handler: async (ctx, a) => {
    const { key, me } = await liveAgent(ctx, a.token, a.agent);
    const session = await ctx.db
      .query('liveSessions')
      .withIndex('by_agentId_and_cliSessionId', (q) => q.eq('agentId', me._id).eq('cliSessionId', a.session))
      .unique();
    if (!session) return [];
    const { rows } = await takeVisible(
      ctx.db
        .query('notifications')
        .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', me._id).eq('doneAt', undefined).gt('_creationTime', a.since))
        .order('asc'),
      20,
      async (n) => n.sessionId === session._id && (await mayPush(ctx, key, n.actorId)),
      500,
    );
    return rows.map((n) => ({
      id: n._id,
      at: n._creationTime,
      kind: n.kind,
      title: n.title,
      ...(n.preview ? { preview: n.preview.slice(0, PUSH_PREVIEW) } : {}),
      ...(n.messageId ? { messageId: n.messageId } : {}),
      ...(n.issueId ? { issueId: n.issueId } : {}),
    }));
  },
});
