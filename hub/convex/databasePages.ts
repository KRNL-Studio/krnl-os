import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { access, atLeast, fail, isAdmin, requireMember, type Level } from './lib/access';
import { databaseFor } from './databases';

async function rowAccess(
  ctx: QueryCtx | MutationCtx,
  databaseId: Id<'databases'>,
  rowId: Id<'databaseRows'>,
  need: Level = 'view',
) {
  const database = await ctx.db.get('databases', databaseId);
  if (!database) fail('not_found', 'No such database');
  const me = await requireMember(ctx, database.workspaceId);
  await databaseFor(ctx, me, databaseId, need);
  const row = await ctx.db.get('databaseRows', rowId);
  if (!row || row.archived || row.databaseId !== databaseId) fail('not_found', 'No such row');
  return { me, row, database };
}
export const comments = query({
  args: { databaseId: v.id('databases'), rowId: v.id('databaseRows'), cursor: v.optional(v.string()) },
  returns: v.any(),
  handler: async (ctx, a) => {
    const { me, database } = await rowAccess(ctx, a.databaseId, a.rowId);
    const canEdit = atLeast((await access(ctx, me).at(database)).docs, 'edit');
    const page = await ctx.db
      .query('databaseComments')
      .withIndex('by_rowId', (q) => q.eq('rowId', a.rowId))
      .order('desc')
      .paginate({ numItems: 50, cursor: a.cursor ?? null });
    return {
      ...page,
      page: await Promise.all(
        page.page.map(async (c) => ({
          ...c,
          author: (await ctx.db.get('members', c.by))?.name ?? 'Former member',
          canRemove: c.by === me._id || canEdit || isAdmin(me),
        })),
      ),
    };
  },
});
export const comment = mutation({
  args: { databaseId: v.id('databases'), rowId: v.id('databaseRows'), body: v.string() },
  returns: v.id('databaseComments'),
  handler: async (ctx, a) => {
    const { me } = await rowAccess(ctx, a.databaseId, a.rowId, 'comment');
    if (!a.body.trim() || a.body.length > 10_000) fail('bad_request', 'Write a comment of 10,000 characters or less');
    return ctx.db.insert('databaseComments', {
      workspaceId: me.workspaceId,
      databaseId: a.databaseId,
      rowId: a.rowId,
      body: a.body.trim(),
      by: me._id,
    });
  },
});
export const removeComment = mutation({
  args: { commentId: v.id('databaseComments') },
  returns: v.null(),
  handler: async (ctx, a) => {
    const c = await ctx.db.get('databaseComments', a.commentId);
    if (!c) fail('not_found', 'No such comment');
    const { me, database } = await rowAccess(ctx, c.databaseId, c.rowId, 'comment');
    if (c.by !== me._id && !isAdmin(me) && !atLeast((await access(ctx, me).at(database)).docs, 'edit'))
      fail('forbidden', 'You can only remove your own comment');
    await ctx.db.delete('databaseComments', c._id);
    return null;
  },
});
