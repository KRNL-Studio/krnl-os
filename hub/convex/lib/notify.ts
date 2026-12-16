import type { MutationCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { actingRuns } from './access';
import { pushKeyOf, recordedRun, sessionFor } from './sessionRoute';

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
  // An item a run wrote is pushed into a session only when everyone the run answers to may push (mayPush). Of the
  // runs it may have been written in, it records one that may not push (recordedRun). When those runs cannot all be
  // read, it goes to no one session, so it is pushed nowhere.
  const actor = sessionId && n.actorId ? await ctx.db.get('members', n.actorId) : null;
  const runs = actor ? await actingRuns(ctx, actor) : [];
  if (!runs) sessionId = undefined;
  const actorRun = sessionId && runs?.length ? recordedRun(await pushKeyOf(ctx, target), runs) : undefined;
  // A sibling session that has gone: the agent would only be telling itself.
  if (n.actorId === to && !sessionId) return;
  await ctx.db.insert('notifications', {
    recipientId: to,
    ...item,
    sessionId,
    actorRunId: actorRun?._id,
    preview: n.preview ? n.preview.slice(0, PREVIEW_MAX) : undefined,
  });
}
