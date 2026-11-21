// Live feeds for agents. A device holds one subscription (the runner, or atlas-feed.mjs)
// instead of every session polling: a query re-runs only when something it read changes,
// so an idle workspace costs nothing, and news arrives in about a second.
//
// These public, read-only queries check the device key as the HTTP API checks it.
import { v } from 'convex/values';
import { query, type QueryCtx } from './_generated/server';
import type { Doc } from './_generated/dataModel';
import { existingAgent, feedMessages, fitsDevice, stillVisible } from './agentApi';
import { sha256 } from './keys';
import { access, fail, foldersOf, keyAgents, namedRunnerAgents, WORKSPACE_KEY_NO_DEVICE } from './lib/access';
import { movedRunRefusal, startersLive } from './lib/runPolicy';
import { takeVisible } from './lib/scan';
import { mayPush } from './lib/sessionRoute';

async function liveAgent(ctx: Parameters<typeof existingAgent>[0], token: string, agent: string, runner = false) {
  const { key, me } = await existingAgent(ctx, await sha256(token), agent, runner);
  if (runner && key.scope) fail('forbidden', WORKSPACE_KEY_NO_DEVICE);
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
  args: { token: v.string(), agent: v.string(), device: v.string(), agents: v.optional(v.array(v.string())) },
  returns: v.object({
    queued: v.array(v.object({ id: v.id('runs'), expiresAt: v.number() })),
    cancelled: v.array(v.id('runs')),
    update: v.union(v.number(), v.null()),
  }),
  handler: async (ctx, a) => {
    // The runner subscribes under its device's first agent, which may be archived: the device's others carry on.
    const { key, me } = await liveAgent(ctx, a.token, a.agent, true);
    return await runnerWork(ctx, key, me, a.device, a.agents);
  },
});

/** What runnerWatch returns, exported so tests can measure it. */
export async function runnerWork(ctx: QueryCtx, key: Doc<'apiKeys'>, me: Doc<'members'>, _device: string, names?: string[]) {
    // Older kits omit the host list. Their watch still uses the device-wide window.
    const agents = names ? await watchedAgents(ctx, key, names) : (await takeVisible(keyAgents(ctx, key._id, me.workspaceId), 200, (m) => !m.archivedAt)).rows;
    // Like runner_poll, skip expired runs and runs that fail its visibility or moved-device checks.
    // Runs skipped by these checks do not use up the 20.
    const now = Date.now();
    const queued = [];
    for (const agent of agents) {
      const { rows } = await takeVisible(
        ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', agent._id).eq('status', 'queued')).filter((q) => q.gt(q.field('expiresAt'), now)),
        20, async (r) => {
          const folders = await foldersOf(ctx, me.workspaceId);
          return (await startersLive(ctx, r)) && (await stillVisible(ctx, r, agent, folders)) && !(await movedRunRefusal(ctx, key, r)) && (await fitsDevice(ctx, key, folders, r));
        }, 100,
      );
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
    const ac = access(ctx, me);
    const { rows } = await takeVisible(
      ctx.db
        .query('notifications')
        .withIndex('by_recipientId_and_sessionId_and_doneAt', (q) => q.eq('recipientId', me._id).eq('sessionId', session._id).eq('doneAt', undefined).gt('_creationTime', a.since))
        .order('asc'),
      20,
      async (n) => (await ac.seesNotice(n)) && (await mayPush(ctx, key, n.actorId)),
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

async function watchedAgents(ctx: QueryCtx, key: Doc<'apiKeys'>, names: string[]) {
  const agents = [];
  for (const name of names.slice(0, 20)) {
    const { me: host } = await existingAgent(ctx, key.tokenHash, name, true);
    if (host && !host.archivedAt) agents.push(host, ...await namedRunnerAgents(ctx, key, host));
  }
  return agents;
}
