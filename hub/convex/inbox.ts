import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import schema from './schema';
import { access, fail, memberOf, requireMember } from './lib/access';

const item = v.object({
  n: schema.doc('notifications'),
  actor: v.optional(v.object({ name: v.string(), kind: v.union(v.literal('human'), v.literal('agent')) })),
  projectId: v.optional(v.id('projects')),
  // The thread to open for a message: its root, even when the message is a reply.
  threadId: v.optional(v.id('messages')),
});

/** How many rows one call to unreadCount or markAllRead works through. */
const PAGE = 500;

/** Open notifications nobody has read yet, newest first. */
function unread(ctx: QueryCtx | MutationCtx, recipientId: Id<'members'>) {
  return ctx.db
    .query('notifications')
    .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', recipientId).eq('doneAt', undefined))
    .order('desc')
    .filter((q) => q.eq(q.field('readAt'), undefined));
}

/** What needs me: open items first, newest first. Nothing about what is now in a folder I cannot see. */
export const list = query({
  args: { workspaceId: v.id('workspaces'), done: v.optional(v.boolean()) },
  returns: v.array(item),
  handler: async (ctx, { workspaceId, done }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return [];
    const rows = done
      ? await ctx.db
          .query('notifications')
          .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', me._id).gt('doneAt', 0))
          .order('desc')
          .take(100)
      : await ctx.db
          .query('notifications')
          .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', me._id).eq('doneAt', undefined))
          .order('desc')
          .take(200);
    const out = [];
    const ac = access(ctx, me);
    for (const n of rows) {
      if (!(await ac.seesNotice(n))) continue;
      const actor = n.actorId ? await ctx.db.get('members', n.actorId) : null;
      let projectId: Id<'projects'> | undefined;
      if (n.issueId) projectId = (await ctx.db.get('issues', n.issueId))?.projectId;
      else if (n.channelId) projectId = (await ctx.db.get('channels', n.channelId))?.projectId;
      else if (n.docId) projectId = (await ctx.db.get('docs', n.docId))?.projectId;
      let threadId: Id<'messages'> | undefined;
      if (n.messageId) {
        const message = await ctx.db.get('messages', n.messageId);
        threadId = message ? (message.parentId ?? message._id) : undefined;
      }
      out.push({ n, actor: actor ? { name: actor.name, kind: actor.kind } : undefined, projectId, threadId });
    }
    return out;
  },
});

/** The unread count the badge shows. It looks only at unread items, so a long run of read ones
 *  cannot hide a new one. */
export const unreadCount = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.number(),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return 0;
    const page = await unread(ctx, me._id).paginate({ numItems: PAGE, cursor: null });
    const ac = access(ctx, me);
    let count = 0;
    for (const n of page.page) if (await ac.seesNotice(n)) count++;
    return count;
  },
});

async function mine(ctx: MutationCtx, id: Id<'notifications'>): Promise<Doc<'notifications'>> {
  const n = await ctx.db.get('notifications', id);
  if (!n) fail('not_found', 'Already gone');
  const me = await requireMember(ctx, n.workspaceId);
  if (n.recipientId !== me._id) fail('forbidden', 'Not yours');
  return n;
}

export const markRead = mutation({
  args: { id: v.id('notifications') },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const n = await mine(ctx, id);
    if (!n.readAt) await ctx.db.patch('notifications', id, { readAt: Date.now() });
    return null;
  },
});

export const setDone = mutation({
  args: { id: v.id('notifications'), done: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { id, done }) => {
    await mine(ctx, id);
    await ctx.db.patch('notifications', id, done ? { doneAt: Date.now(), readAt: Date.now() } : { doneAt: undefined });
    return null;
  },
});

/** How many open items one call to markAllDone moves to Done. */
const DONE_PAGE = 200;

/** The caller's open items. The index is on the recipient, and a member belongs to one workspace,
 *  so this is only ever the caller's items in the workspace they named. */
function open(ctx: MutationCtx, recipientId: Id<'members'>) {
  return ctx.db
    .query('notifications')
    .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', recipientId).eq('doneAt', undefined));
}

/** Move up to 200 of the caller's open items in this workspace to Done. Returns true when more
 *  remain: a done item leaves the index, so each call starts from the open items still left. */
export const markAllDone = mutation({
  args: { workspaceId: v.id('workspaces') },
  returns: v.boolean(),
  handler: async (ctx, { workspaceId }) => {
    const me = await requireMember(ctx, workspaceId);
    const page = await open(ctx, me._id).paginate({ numItems: DONE_PAGE, cursor: null });
    const now = Date.now();
    for (const n of page.page) await ctx.db.patch('notifications', n._id, { doneAt: now, readAt: now });
    return !page.isDone;
  },
});

/** Mark up to 500 unread open items read. Returns true when more remain: the unread ones are
 *  found directly, so each call makes progress however many read items sit above them. */
export const markAllRead = mutation({
  args: { workspaceId: v.id('workspaces') },
  returns: v.boolean(),
  handler: async (ctx, { workspaceId }) => {
    const me = await requireMember(ctx, workspaceId);
    const page = await unread(ctx, me._id).paginate({ numItems: PAGE, cursor: null });
    const now = Date.now();
    for (const n of page.page) await ctx.db.patch('notifications', n._id, { readAt: now });
    return !page.isDone;
  },
});
