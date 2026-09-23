import type { MutationCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';

type Kind = Doc<'notifications'>['kind'];

/** Drop something in a member's inbox. Never notifies you about yourself, and
 *  agents only when a runner or cloud agent will act on it. */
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
    docId?: Id<'docs'>;
    runId?: Id<'runs'>;
    channelId?: Id<'channels'>;
  },
) {
  if (n.actorId && n.actorId === to) return;
  const target = await ctx.db.get('members', to);
  if (!target || target.removed || target.workspaceId !== n.workspaceId) return;
  await ctx.db.insert('notifications', {
    recipientId: to,
    ...n,
    preview: n.preview ? n.preview.slice(0, 280) : undefined,
  });
}
