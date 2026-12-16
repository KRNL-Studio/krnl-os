import type { MutationCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { actingRuns } from './access';
import { recordedFrom, sessionFor } from './sessionRoute';

type Kind = Doc<'notifications'>['kind'];

/** A workspace's owners who are people and still members: everyone a digest goes to, read by an index that
 *  holds nobody else, so the read is as long as the list of who hears. */
export async function* ownersOf(ctx: MutationCtx, workspaceId: Id<'workspaces'>) {
  // A person let back in with a room code is marked `removed: false`; one who never left has no mark.
  for (const removed of [undefined, false]) {
    yield* ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_role_and_kind_and_removed', (q) =>
        q.eq('workspaceId', workspaceId).eq('role', 'owner').eq('kind', 'human').eq('removed', removed),
      );
  }
}

/** Every run what `actor` writes now may have been written in (lib/access.ts, actingRuns), with the run a message it
 *  posted was posted in: a run's own report is posted as it ends, once it may already be let go of. Null when they
 *  cannot all be read. */
export async function runsBehind(ctx: MutationCtx, actor: Doc<'members'>, messageId?: Id<'messages'>) {
  const runs = await actingRuns(ctx, actor);
  const posted = runs && messageId ? await ctx.db.get('messages', messageId) : null;
  const own = posted?.runId && posted.authorId === actor._id && !runs?.some((r) => r._id === posted.runId) ? await ctx.db.get('runs', posted.runId) : null;
  return runs && own ? [...runs, own] : runs;
}

/** The longest preview an item keeps. */
export const PREVIEW_MAX = 280;

/** Drop something in a member's inbox. Never notifies you about yourself, or an archived agent, and
 *  agents only when a runner will act on it. */
export async function notify(
  ctx: MutationCtx,
  to: Id<'members'>,
  n: {
    workspaceId: Id<'workspaces'>;
    kind: Kind;
    actorId?: Id<'members'>;
    title: string;
    preview?: string;
    messageId?: Id<'messages'>;
    issueId?: Id<'issues'>;
    issueIds?: Id<'issues'>[];
    docId?: Id<'docs'>;
    blockId?: string;
    runId?: Id<'runs'>;
    channelId?: Id<'channels'>;
    boardId?: Id<'boards'>;
    cardId?: string;
    boardCommentId?: Id<'boardComments'>;
    /** The session a mention named (`@claude-code@rog#7f3a`). It is used only while that session is live. */
    sessionId?: Id<'liveSessions'>;
    /** The session acting. One session of an agent may name another of the same agent; nothing else reaches yourself. */
    actorSessionId?: Id<'liveSessions'>;
  }, resolved?: { sessionId: Id<'liveSessions'> | undefined },
) {
  const { actorSessionId, ...item } = n;
  const sibling = n.sessionId !== undefined && n.sessionId !== actorSessionId;
  if (n.actorId && n.actorId === to && !sibling) return;
  const target = await ctx.db.get('members', to);
  // An archived agent hears nothing until it is restored, however it was reached: a mention, an assignment or a thread.
  if (!target || target.removed || target.archivedAt || target.workspaceId !== n.workspaceId) return;
  let sessionId = target.kind === 'agent' ? (resolved ? resolved.sessionId : await sessionFor(ctx, target._id, n)) : undefined;
  // An item a run may have written is pushed into a session only when everyone those runs answer to may push
  // (mayPush), so it records them (recordedFrom). When the runs cannot all be read, it goes to no one session, so it
  // is pushed nowhere.
  const actor = sessionId && n.actorId ? await ctx.db.get('members', n.actorId) : null;
  const runs = actor ? await runsBehind(ctx, actor, n.messageId) : [];
  if (!runs) sessionId = undefined;
  const key = sessionId && runs?.length && target.agent?.keyId ? await ctx.db.get('apiKeys', target.agent.keyId) : null;
  const from = sessionId && runs ? recordedFrom(key, runs) : {};
  // A sibling session that has gone: the agent would only be telling itself.
  if (n.actorId === to && !sessionId) return;
  await ctx.db.insert('notifications', {
    recipientId: to,
    ...item,
    sessionId,
    actorRunId: from.actorRunId,
    actorRunPeople: from.actorRunPeople,
    preview: n.preview ? n.preview.slice(0, PREVIEW_MAX) : undefined,
  });
}
