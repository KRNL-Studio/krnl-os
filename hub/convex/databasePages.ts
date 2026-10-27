import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { access, atLeast, fail, isAdmin, requireMember, type Level } from './lib/access';
import { databaseFor } from './databases';

type Ctx = QueryCtx | MutationCtx;

async function rowAccess(ctx: Ctx, databaseId: Id<'databases'>, rowId: Id<'databaseRows'>, need: Level = 'view') {
  const database = await ctx.db.get('databases', databaseId);
  if (!database) fail('not_found', 'No such database');
  return await rowFor(ctx, await requireMember(ctx, database.workspaceId), databaseId, rowId, need);
}
/** A row `me` may reach at `need`, with its database. */
export async function rowFor(
  ctx: Ctx,
  me: Doc<'members'>,
  databaseId: Id<'databases'>,
  rowId: Id<'databaseRows'>,
  need: Level = 'view',
) {
  const database = await databaseFor(ctx, me, databaseId, need);
  const row = await ctx.db.get('databaseRows', rowId);
  if (!row || row.archived || row.databaseId !== databaseId) fail('not_found', 'No such row');
  return { me, row, database };
}
/** A row's comments, newest first, 50 a page, as the app and the agent API both read them. */
export async function rowComments(ctx: Ctx, me: Doc<'members'>, database: Doc<'databases'>, rowId: Id<'databaseRows'>, cursor?: string) {
  const canEdit = atLeast((await access(ctx, me).at(database)).docs, 'edit');
  const page = await ctx.db
    .query('databaseComments')
    .withIndex('by_rowId', (q) => q.eq('rowId', rowId))
    .order('desc')
    .paginate({ numItems: 50, cursor: cursor ?? null });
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
}
export const comments = query({
  args: { databaseId: v.id('databases'), rowId: v.id('databaseRows'), cursor: v.optional(v.string()) },
  returns: v.any(),
  handler: async (ctx, a) => {
    const { me, database } = await rowAccess(ctx, a.databaseId, a.rowId);
    return await rowComments(ctx, me, database, a.rowId, a.cursor);
  },
});
export const comment = mutation({
  args: { databaseId: v.id('databases'), rowId: v.id('databaseRows'), body: v.string() },
  returns: v.id('databaseComments'),
  handler: async (ctx, a) => {
    const { me, row } = await rowAccess(ctx, a.databaseId, a.rowId, 'comment');
    return await commentOnRow(ctx, me, row, a.body);
  },
});
/** Comment on a row `me` may comment on, as the app and the agent API both do it. */
export async function commentOnRow(ctx: MutationCtx, me: Doc<'members'>, row: Doc<'databaseRows'>, body: string) {
  if (!body.trim() || body.length > 10_000) fail('bad_request', 'Write a comment of 10,000 characters or less');
  return ctx.db.insert('databaseComments', {
    workspaceId: me.workspaceId,
    databaseId: row.databaseId,
    rowId: row._id,
    body: body.trim(),
    by: me._id,
  });
}
export const removeComment = mutation({
  args: { commentId: v.id('databaseComments') },
  returns: v.null(),
  handler: async (ctx, a) => {
    const c = await ctx.db.get('databaseComments', a.commentId);
    if (!c) fail('not_found', 'No such comment');
    const database = await ctx.db.get('databases', c.databaseId);
    if (!database) fail('not_found', 'No such comment');
    await removeRowComment(ctx, await requireMember(ctx, database.workspaceId), c);
    return null;
  },
});
/** Remove a comment on a row, as the app and the agent API both do it: its author, or someone with edit access to
 *  docs where it is. */
export async function removeRowComment(ctx: MutationCtx, me: Doc<'members'>, c: Doc<'databaseComments'>) {
  const { database } = await rowFor(ctx, me, c.databaseId, c.rowId, 'comment');
  if (c.by !== me._id && !isAdmin(me) && !atLeast((await access(ctx, me).at(database)).docs, 'edit'))
    fail('forbidden', 'You can only remove your own comment');
  await ctx.db.delete('databaseComments', c._id);
}
