import type { QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { v } from 'convex/values';
import { foreignStarters } from './access';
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

/** Whether a member may push into the sessions on a device key: its owner, or someone the owner turned push on for. */
const pushesInto = (key: Doc<'apiKeys'>) => (id: Id<'members'>) => id === key.createdBy || !!key.runSettings?.push?.includes(id);

/** What decides whether an item may be pushed: who acted, what it records of the runs it may have been written in
 *  (recordedFrom), and for a run's own notice, that run. */
export type PushFrom = Partial<Pick<Doc<'notifications'>, 'actorId' | 'actorRunId' | 'actorRunPeople' | 'kind' | 'runId'>>;

/** Whether an item's sender may push into the device owner's running sessions (KOB-15): the owner, the owner's own
 *  agents, or someone the owner turned push on for. An item a run wrote, or a run's own notice, is pushed only when
 *  every person the run answers to is one of those people, as a run resumes an interactive session only for its owner
 *  (docs/folders.md). Anyone else's items wait in the inbox. */
export async function mayPush(ctx: QueryCtx, key: Doc<'apiKeys'>, n: PushFrom) {
  const { actorId } = n;
  if (!actorId) return false;
  const pushes = pushesInto(key);
  // Everyone any run it may have been written in answers to must be someone who may push. An item that records a run but no one
  // those runs answer to waits: it is from before they were kept, or its runs answer to no one.
  if (n.actorRunId && !n.actorRunPeople?.length) return false;
  if (n.actorRunPeople && !n.actorRunPeople.every(pushes)) return false;
  for (const runId of [n.actorRunId, n.kind === 'run' ? n.runId : undefined]) {
    if (!runId) continue;
    const run = await ctx.db.get('runs', runId);
    if (!run || !runPushes(key, run)) return false;
  }
  const actor = await ctx.db.get('members', actorId);
  const actorKey = actor?.kind === 'agent' && actor.agent?.keyId ? await ctx.db.get('apiKeys', actor.agent.keyId) : null;
  // While a run someone else started is held on the actor's device, its process can call with the device key
  // (docs/folders.md), so each of that run's starters must be someone who may push too.
  if (actorKey && !(await foreignStarters(ctx, actorKey)).every((s) => !!s && pushes(s._id))) return false;
  if (pushes(actorId)) return true;
  // The owner's own agents: those on a device the owner connected. A workspace API key's agent answers to whoever holds
  // the key, not to the owner who made it (KOB-144).
  return !!actorKey && !actorKey.invited && !actorKey.scope && actorKey.createdBy === key.createdBy;
}

/** The people a run answers to: its accountable starters, or for a run from before they were kept, the one who
 *  stood behind it (lib/access.ts, foreignRun). */
function answersTo(run: Doc<'runs'>) {
  return run.accountableStarterIds ?? [run.requesterOwnerId ?? run.starterId ?? run.requestedBy];
}

/** Whether what a run wrote may be pushed into the sessions on a key: it answers to someone, and everyone it answers
 *  to may push. A run that names no one answers to no one who may. */
function runPushes(key: Doc<'apiKeys'>, run: Doc<'runs'>) {
  const people = answersTo(run).filter((id): id is Id<'members'> => !!id);
  return people.length > 0 && people.every(pushesInto(key));
}

/** What an item records of the runs it may have been written in (lib/notify.ts, runsBehind), for push into the
 *  sessions on `key`: everyone any of them answers to, and one run, whose people may not all push when there is such
 *  a run, otherwise the first. So the check at push time errs only towards refusing, whichever of them wrote it,
 *  whichever is let go of first, and whomever the owner lets push later. */
export function recordedFrom(key: Doc<'apiKeys'> | null, runs: Doc<'runs'>[]): PushFrom {
  if (!runs.length) return {};
  const run = (key && runs.find((r) => !runPushes(key, r))) || runs[0];
  const people = new Set(runs.flatMap((r) => answersTo(r).filter((id): id is Id<'members'> => !!id)));
  return { actorRunId: run._id, actorRunPeople: [...people] };
}
