import type { QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { fail } from './access';
import { CLAIM_LAPSE_MS } from '../../shared/claims';

/*
 * An agent's claim on an issue (KOB-14). Claiming records who holds it and from which session. While the claim is
 * live, only its holder or a person with edit rights may change the issue's status or assignee: updateIssue checks,
 * so the app, the agent API and the work queue share the rule. A claim lapses 30 minutes after its holder was last
 * heard from (its session's heartbeat, or the agent's when it claimed without one), or when its session ends.
 * Finishing, handing the issue back, reassigning it, or posting a result releases it.
 */

export type Claim = NonNullable<Doc<'issues'>['claim']>;

/** When the claim lapses. In the past for a holder who has left, been archived or whose session has gone. */
export async function claimLapsesAt(ctx: QueryCtx, claim: Claim) {
  const holder = await ctx.db.get('members', claim.memberId);
  if (!holder || holder.removed || holder.archivedAt) return claim.at;
  let heard = claim.at;
  if (claim.sessionId) {
    const session = await ctx.db.get('liveSessions', claim.sessionId);
    if (!session) return claim.at;
    if (session.endedAt !== undefined && session.endedAt >= claim.at) return session.endedAt;
    heard = Math.max(heard, session.lastSeenAt);
  } else {
    const status = await ctx.db
      .query('agentStatus')
      .withIndex('by_memberId', (q) => q.eq('memberId', claim.memberId))
      .unique();
    if (status) heard = Math.max(heard, status.lastSeen);
  }
  return heard + CLAIM_LAPSE_MS;
}

/** Whether the caller is the claim's holder. A call that says no session (a run, or an older kit) is not told apart. */
export const holdsClaim = (claim: Claim, me: Doc<'members'>, sessionId: Id<'liveSessions'> | undefined) =>
  claim.memberId === me._id && (!claim.sessionId || !sessionId || sessionId === claim.sessionId);

/** Who holds the claim, as a person reads it: the agent, and its session's handle when it has one. */
export async function claimHolder(ctx: QueryCtx, claim: Claim): Promise<{ by: string; session?: string }> {
  const holder = await ctx.db.get('members', claim.memberId);
  const session = claim.sessionId ? await ctx.db.get('liveSessions', claim.sessionId) : null;
  const by = holder?.name ?? 'Someone who has left';
  return session ? { by, session: session.handle } : { by };
}

/** Refuse anyone but the holder or a person while the claim is live, naming the holder and when it lapses. */
export async function assertMayMoveClaimed(
  ctx: QueryCtx,
  me: Doc<'members'>,
  claim: Claim,
  sessionId: Id<'liveSessions'> | undefined,
) {
  if (me.kind === 'human' || holdsClaim(claim, me, sessionId)) return;
  const lapsesAt = await claimLapsesAt(ctx, claim);
  if (Date.now() >= lapsesAt) return;
  const { by, session } = await claimHolder(ctx, claim);
  const who =
    session && claim.memberId === me._id ? `Your session ${session}` : session ? `${by} (session ${session})` : by;
  fail(
    'conflict',
    `${who} holds this issue. Until the claim lapses at ${new Date(lapsesAt).toISOString()}, 30 minutes after it was last heard from, only it or a person can change the status or assignee. Comment on the issue or ask in its channel instead.`,
  );
}
