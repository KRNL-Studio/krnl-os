import type { QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { v } from 'convex/values';
import { takeVisible } from './scan';
import { CLAIM_LAPSE_MS } from '../../shared/claims';

export const SESSION = v.object({ cli: v.union(v.literal('claude'), v.literal('codex')), id: v.string(), cwd: v.optional(v.string()) });
export type SessionRef = { cli: 'claude' | 'codex'; id: string; cwd?: string };
export const validSessionId = (id: string) => /^[A-Za-z0-9-]{8,100}$/.test(id);

/*
 * Which of an agent's sessions an inbox item is for (KOB-13). The first that applies and is still live wins:
 *   1. the session a mention named, `@claude-code@rog#7f3a`;
 *   2. the session holding the claim on the issue the item is about;
 *   3. the session that last posted in the thread the item is about.
 * Otherwise the item is the agent's, shared: every session sees it at check-in, and the first to mark it done takes
 * it. A session that has ended, or has not been heard from for as long as a claim lasts, is passed over, so its
 * items reach a session that is there.
 */

/** The session, if it is the agent's and is still there. */
export async function live(ctx: QueryCtx, agentId: Id<'members'>, id: Id<'liveSessions'> | undefined) {
  if (!id) return undefined;
  const s = await ctx.db.get('liveSessions', id);
  return s && s.agentId === agentId && s.endedAt === undefined && Date.now() - s.lastSeenAt < CLAIM_LAPSE_MS
    ? s._id
    : undefined;
}

/** The session of the agent that last posted in the thread a message is in. */
async function lastInThread(ctx: QueryCtx, agentId: Id<'members'>, messageId: Id<'messages'>) {
  const m = await ctx.db.get('messages', messageId);
  const rootId = m?.parentId ?? m?._id;
  if (!rootId) return undefined;
  // Its newest reply in the thread, looking back over the last 100; else the root, if it started the thread.
  const mine = (r: Doc<'messages'>) => r.authorId === agentId && r.sessionId !== undefined;
  const { rows } = await takeVisible(
    ctx.db
      .query('messages')
      .withIndex('by_parentId', (q) => q.eq('parentId', rootId))
      .order('desc'),
    1,
    mine,
    100,
  );
  const found = rows[0] ?? (await ctx.db.get('messages', rootId));
  return found && mine(found) ? found.sessionId : undefined;
}

export async function sessionFor(
  ctx: QueryCtx,
  agentId: Id<'members'>,
  n: { sessionId?: Id<'liveSessions'>; issueId?: Id<'issues'>; messageId?: Id<'messages'> },
) {
  const named = await live(ctx, agentId, n.sessionId);
  if (named) return named;
  if (n.issueId) {
    const claim = (await ctx.db.get('issues', n.issueId))?.claim;
    const holder = claim?.memberId === agentId ? await live(ctx, agentId, claim.sessionId) : undefined;
    if (holder) return holder;
  }
  if (n.messageId) return await live(ctx, agentId, await lastInThread(ctx, agentId, n.messageId));
  return undefined;
}

/** Whether an item's sender may push into the device owner's running sessions (KOB-15): the owner, the owner's own
 *  agents, or someone the owner turned push on for. Anyone else's items wait in the inbox. */
export async function mayPush(ctx: QueryCtx, key: Doc<'apiKeys'>, actorId: Id<'members'> | undefined) {
  if (!actorId) return false;
  if (actorId === key.createdBy || key.runSettings?.push?.includes(actorId)) return true;
  const actor = await ctx.db.get('members', actorId);
  const actorKey = actor?.kind === 'agent' && actor.agent?.keyId ? await ctx.db.get('apiKeys', actor.agent.keyId) : null;
  return !!actorKey && !actorKey.invited && actorKey.createdBy === key.createdBy;
}
