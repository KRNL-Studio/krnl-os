// Live feeds for agents. A device holds one subscription (the runner, or atlas-feed.mjs)
// instead of every session polling: a query re-runs only when something it read changes,
// so an idle workspace costs nothing, and news arrives in about a second.
//
// These are public queries that take the device key itself; it is hashed here and checked
// exactly as the HTTP API checks it. Nothing in them writes.
import { v } from 'convex/values';
import { query, type QueryCtx } from './_generated/server';
import type { Doc } from './_generated/dataModel';
import { existingAgent, feedMessages } from './agentApi';
import { sha256 } from './keys';
import { fail } from './lib/access';

async function liveAgent(ctx: Parameters<typeof existingAgent>[0], token: string, agent: string) {
  const { key, me } = await existingAgent(ctx, await sha256(token), agent);
  if (!me) fail('not_found', `Call atlas_checkin once as "${agent}" before subscribing`);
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
    const { key, me } = await liveAgent(ctx, a.token, a.agent);
    return await runnerWork(ctx, key, me, a.device);
  },
});

/** What runnerWatch returns, exported so tests can measure it. */
export async function runnerWork(ctx: QueryCtx, key: Doc<'apiKeys'>, me: Doc<'members'>, device: string) {
    const agents = (await ctx.db.query('members').withIndex('by_agentKeyId', (q) => q.eq('agent.keyId', key._id)).take(200)).filter((m) => !m.removed && m.workspaceId === me.workspaceId);
    const queued = [];
    let update: number | null = null;
    for (const agent of agents) {
      // Update requests land on every agent of the key; the device's own agents are enough to read.
      if (!agent.agent?.hostId) {
        const s = await ctx.db.query('agentStatus').withIndex('by_memberId', (q) => q.eq('memberId', agent._id)).unique();
        if (s?.updateRequestedAt && s.updateRequestedAt > (update ?? 0)) update = s.updateRequestedAt;
      }
      for (const r of await ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', agent._id).eq('status', 'queued')).take(20)) {
        queued.push({ id: r._id, expiresAt: r.expiresAt });
      }
    }
    const cancelled = (
      await ctx.db
        .query('runs')
        .withIndex('by_workspaceId_and_status_and_device', (q) => q.eq('workspaceId', me.workspaceId).eq('status', 'cancelled').eq('device', device.slice(0, 60)))
        .order('desc')
        .take(50)
    )
      .filter((r) => !r.endedAt)
      .map((r) => r._id);
    return { queued, cancelled, update };
}
