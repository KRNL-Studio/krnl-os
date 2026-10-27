import { v } from 'convex/values';
import { mutation, type MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { fail, requireMember } from './lib/access';
import { addFor, databaseFor, updateFor } from './databases';
import { databaseDescendants } from '../server/engine/runtime';
import { refreshComputed } from './lib/databaseComputed';

async function recordParent(
  ctx: MutationCtx,
  me: Doc<'members'>,
  databaseId: Id<'databases'>,
  rowId: Id<'databaseRows'>,
  before: unknown,
  after: unknown,
  batchId: string,
) {
  await ctx.db.insert('databaseChanges', {
    workspaceId: me.workspaceId,
    databaseId,
    rowId,
    propertyId: '__parent',
    before: before ?? null,
    after: after ?? null,
    by: me._id,
    at: Date.now(),
    batchId,
    undoDatabaseId: databaseId,
  });
}
export async function setParentFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  databaseId: Id<'databases'>,
  rowId: Id<'databaseRows'>,
  parentId: Id<'databaseRows'> | null,
  batchId: string,
) {
  const database = await databaseFor(ctx, me, databaseId, 'edit');
  // A move sets the row's edited time and by, which a conversion may have staged already, as an edit does.
  if (database.conversion) fail('conflict', 'A property is being converted. Try again when it finishes.');
  const row = await ctx.db.get('databaseRows', rowId);
  if (!row || row.archived || row.databaseId !== databaseId) fail('not_found', 'No such row');
  const parent = parentId ? await ctx.db.get('databaseRows', parentId) : null;
  if (parentId && (!parent || parent.archived || parent.databaseId !== databaseId)) fail('not_found', 'No such parent');
  const ancestors = parent ? [...(parent.ancestors ?? []), parent._id] : [];
  if (ancestors.includes(rowId)) fail('bad_request', 'A row cannot be its own ancestor');
  const descendants = await databaseDescendants(databaseId, rowId);
  const previous = row.ancestors?.length ?? 0;
  if (ancestors.length >= 5 || descendants.some((r) => ancestors.length + (r.ancestors?.length ?? 0) - previous >= 5))
    fail('bad_request', 'Sub-items can be at most five levels deep');
  const hierarchyOrder = [...(parent?.hierarchyOrder ?? (parent ? [parent.order] : [])), row.order];
  const now = Date.now();
  const values = { ...row.values };
  for (const p of database.properties) {
    if (p.type === 'edited_time') values[p.id] = now;
    if (p.type === 'edited_by') values[p.id] = me._id;
  }
  await recordParent(ctx, me, databaseId, rowId, row.parentId, parentId, batchId);
  await ctx.db.patch('databaseRows', rowId, {
    parentId: parentId ?? undefined,
    ancestors,
    hierarchyOrder,
    values,
    editedAt: now,
    editedBy: me._id,
  });
  for (const child of descendants)
    await ctx.db.patch('databaseRows', child._id as Id<'databaseRows'>, {
      ancestors: [...ancestors, ...(child.ancestors ?? []).slice(previous)] as Id<'databaseRows'>[],
      hierarchyOrder: [...hierarchyOrder, ...(child.hierarchyOrder ?? [child.order]).slice(previous + 1)],
    });
  // Their derived expansion indicators change even when neither parent's cells do.
  for (const id of new Set([row.parentId, parentId])) if (id) await ctx.db.patch('databaseRows', id, {});
  // Edited time and edited by changed, so stored formulas and rollups that read them must follow.
  // Edited time and edited by changed, so stored formulas and rollups that read them must follow.
  await refreshComputed(ctx, [rowId]);
}
export async function hierarchyUpdate(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  row: Doc<'databaseRows'>,
  order: number | undefined,
  archived: boolean | undefined,
  archiveChildren: boolean | undefined,
  batchId: string,
) {
  if (order !== undefined) {
    const path = [...(row.hierarchyOrder ?? [row.order])];
    path[path.length - 1] = order;
    await ctx.db.patch('databaseRows', row._id, { hierarchyOrder: path });
    const prefix = row.ancestors?.length ?? 0;
    for (const child of await databaseDescendants(database._id, row._id)) {
      const childPath = [...(child.hierarchyOrder ?? [child.order])];
      childPath[prefix] = order;
      await ctx.db.patch('databaseRows', child._id as Id<'databaseRows'>, { hierarchyOrder: childPath });
    }
  }
  if (archived === true && !row.archived) {
    const descendants = (await databaseDescendants(database._id, row._id)).filter((r) => !r.archived);
    if (descendants.length && archiveChildren === undefined)
      fail('bad_request', 'Choose whether to archive the sub-items');
    if (archiveChildren) {
      // Leaves first keeps each archive independent and updates the canonical count.
      for (const child of descendants.sort((a, b) => (b.ancestors?.length ?? 0) - (a.ancestors?.length ?? 0)))
        await updateFor(
          ctx,
          me,
          await databaseFor(ctx, me, database._id, 'edit'),
          child._id as Id<'databaseRows'>,
          {},
          batchId,
          undefined,
          true,
          true,
        );
    } else {
      for (const child of descendants.filter((r) => r.parentId === row._id))
        await setParentFor(ctx, me, database._id, child._id as Id<'databaseRows'>, row.parentId ?? null, batchId);
    }
  }
}
const args = { databaseId: v.id('databases'), rowId: v.id('databaseRows') };
export const setParent = mutation({
  args: { ...args, parentId: v.union(v.id('databaseRows'), v.null()) },
  returns: v.any(),
  handler: async (ctx, a) => {
    const database = await ctx.db.get('databases', a.databaseId);
    if (!database) fail('not_found', 'No such database');
    const me = await requireMember(ctx, database.workspaceId);
    const batchId = crypto.randomUUID();
    await setParentFor(ctx, me, a.databaseId, a.rowId, a.parentId, batchId);
    return { batchId };
  },
});
export const add = mutation({
  args,
  returns: v.any(),
  handler: async (ctx, a) => {
    const database = await ctx.db.get('databases', a.databaseId);
    if (!database) fail('not_found', 'No such database');
    const me = await requireMember(ctx, database.workspaceId);
    await databaseFor(ctx, me, a.databaseId, 'edit');
    const result = await addFor(ctx, me, a.databaseId, [{}]);
    await setParentFor(ctx, me, a.databaseId, result.ids[0], a.rowId, result.batchId);
    return result;
  },
});
