import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';

/** Everyone who has spoken in a thread: its root's author and every replier. The root keeps this
 *  list (`voices`) as replies arrive, so no reader has to scan the replies to find them. A thread
 *  from before the list existed is read once, from its first 200 replies, and kept from then on. */
export async function threadVoices(ctx: QueryCtx | MutationCtx, root: Doc<'messages'>): Promise<Id<'members'>[]> {
  if (root.voices) return root.voices;
  const earlier = await ctx.db.query('messages').withIndex('by_parentId', (q) => q.eq('parentId', root._id)).take(200);
  return [...new Set<Id<'members'>>([root.authorId, ...earlier.map((m) => m.authorId)])];
}

/** Record a reply in its thread: the count, when it was last replied to, and its voices. Returns the
 *  voices, so the caller can tell each of them. Every path that adds a reply goes through here. */
export async function noteReply(ctx: MutationCtx, root: Doc<'messages'>, reply: { authorId: Id<'members'>; at: number }) {
  const voices = [...new Set([...(await threadVoices(ctx, root)), reply.authorId])];
  await ctx.db.patch('messages', root._id, {
    replyCount: (root.replyCount ?? 0) + 1,
    lastReplyAt: reply.at,
    voices,
  });
  return voices;
}

/** What a deleted root keeps in place of its words, so its thread stays (messages.ts, removeMessage). */
export const DELETED_BODY = '_This message was deleted._';

/** Whether a message was deleted. A root deleted before `deletedAt` existed is known by its words. */
export function isDeleted(m: Doc<'messages'>) {
  return m.deletedAt !== undefined || (m.body === DELETED_BODY && m.editedAt !== undefined);
}
