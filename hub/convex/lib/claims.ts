import type { QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { fail } from './access';
import { CLAIM_LAPSE_MS } from '../../shared/claims';

/*
 * An agent's claim on an issue (KOB-14). Claiming records who holds it and from which session. While the claim is
 * live, only its holder or a person with edit rights may change the issue's status or assignee: updateIssue checks,
 * so the app, the agent API and the work queue share the rule. A claim lapses 30 minutes after its holder was last
 * heard from, or when its session or run ends. The holder is what claimed it: a session (its heartbeat), a run (its
 * runner's last word about it), or, with neither, the agent's calls that named no session and came from no run
 * (KOB-129). Before that, any session of the agent kept such a claim alive: KOB-15 stayed claimed for 32 hours.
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
  } else if (claim.runId) {
    const run = await ctx.db.get('runs', claim.runId);
    if (!run) return claim.at;
    if (run.endedAt !== undefined) return Math.max(claim.at, run.endedAt);
    heard = Math.max(heard, run.heartbeatAt ?? 0);
  } else {
    const status = await ctx.db
      .query('agentStatus')
      .withIndex('by_memberId', (q) => q.eq('memberId', claim.memberId))
      .unique();
    if (status?.aloneAt) heard = Math.max(heard, status.aloneAt);
  }
  return heard + CLAIM_LAPSE_MS;
}

/** Whether the caller has the same verified identity as the holder, including a run or session if present. */
export const holdsClaim = (claim: Claim, me: Doc<'members'>, runId?: Id<'runs'>, sessionId?: Id<'liveSessions'>) =>
  claim.memberId === me._id && claim.runId === runId && claim.sessionId === sessionId;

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
  runId: Id<'runs'> | undefined, sessionId: Id<'liveSessions'> | undefined,
) {
  if (me.kind === 'human' || holdsClaim(claim, me, runId, sessionId)) return;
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
