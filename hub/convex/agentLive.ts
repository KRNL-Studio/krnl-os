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
