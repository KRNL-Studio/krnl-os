import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import schema from './schema';
import { access, fail, memberOf, requireMember } from './lib/access';

const item = v.object({
  n: schema.doc('notifications'),
  actor: v.optional(v.object({ name: v.string(), kind: v.union(v.literal('human'), v.literal('agent')) })),
  projectId: v.optional(v.id('projects')),
});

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
      out.push({ n, actor: actor ? { name: actor.name, kind: actor.kind } : undefined, projectId });
    }
    return out;
  },
});

export const unreadCount = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.number(),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return 0;
    const rows = await ctx.db
      .query('notifications')
      .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', me._id).eq('doneAt', undefined))
      .take(100);
    const ac = access(ctx, me);
    let count = 0;
    for (const n of rows) if (!n.readAt && (await ac.seesNotice(n))) count++;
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

export const markAllRead = mutation({
  args: { workspaceId: v.id('workspaces') },
  returns: v.null(),
  handler: async (ctx, { workspaceId }) => {
    const me = await requireMember(ctx, workspaceId);
    const rows = await ctx.db
      .query('notifications')
      .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', me._id).eq('doneAt', undefined))
      .take(500);
    const now = Date.now();
    for (const n of rows) if (!n.readAt) await ctx.db.patch('notifications', n._id, { readAt: now });
    return null;
  },
});
