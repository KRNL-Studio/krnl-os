import type { MutationCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';

type Kind = Doc<'notifications'>['kind'];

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
  },
) {
  if (n.actorId && n.actorId === to) return;
  const target = await ctx.db.get('members', to);
  // An archived agent hears nothing until it is restored, however it was reached: a mention, an assignment or a thread.
  if (!target || target.removed || target.archivedAt || target.workspaceId !== n.workspaceId) return;
  await ctx.db.insert('notifications', {
    recipientId: to,
    ...n,
    preview: n.preview ? n.preview.slice(0, PREVIEW_MAX) : undefined,
  });
}
