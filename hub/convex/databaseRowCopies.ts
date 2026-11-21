import { v } from 'convex/values';
import { mutation } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { fail, requireMember } from './lib/access';
import { eachOnce, manyV } from './lib/many';
import { addFor, databaseFor } from './databases';
import { setParentFor } from './databaseSubitems';
import { copyTemplatePage } from './databaseTemplates';
import { automatic, type Values } from '../shared/databases';

/**
 * Copies rows (KOB-146): each one's values, its page and the files on it, as a new row at the end of the database, a
 * sub-item under the same parent. What the database fills in itself (created time and by, IDs, formulas, rollups) is
 * the copy's own. One undo takes all the copies away.
 */
export async function duplicateRowsFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  databaseId: Id<'databases'>,
  rowIds: Id<'databaseRows'>[],
) {
  const database = await databaseFor(ctx, me, databaseId, 'edit');
  const batchId = crypto.randomUUID();
  const ids: Id<'databaseRows'>[] = [];
  const result = await eachOnce(rowIds, 'rows', async (id) => {
    const row = await ctx.db.get('databaseRows', id);
    if (!row || row.databaseId !== databaseId || row.archived) return 'it has gone, or it is archived';
    // Files are on the row's page, so they are copied with it and put in after.
    const values: Values = {};
    const files: Values = {};
    for (const p of database.properties) {
      if (automatic(p.type) || row.values[p.id] === undefined) continue;
      (p.type === 'files' ? files : values)[p.id] = row.values[p.id];
    }
    const [copy] = (await addFor(ctx, me, databaseId, [values], undefined, batchId, '')).ids;
    if (row.parentId) await setParentFor(ctx, me, databaseId, copy, row.parentId, batchId);
    if (row.pageId) {
      const copied = await copyTemplatePage(ctx, me, databaseId, copy, row.pageId);
      const kept: Values = {};
      for (const [p, list] of Object.entries(files)) kept[p] = (list as string[]).flatMap((f) => copied.get(f) ?? []);
      const now = (await ctx.db.get('databaseRows', copy))!;
      await ctx.db.patch('databaseRows', copy, { values: { ...now.values, ...kept } });
    }
    ids.push(copy);
  });
  return { ...result, ids, batchId };
}

/** Duplicate several rows of one database, as Duplicate does on checked rows. */
export const duplicate = mutation({
  args: { databaseId: v.id('databases'), rowIds: v.array(v.id('databaseRows')) },
  returns: v.object({ ...manyV.fields, ids: v.array(v.id('databaseRows')), batchId: v.string() }),
  handler: async (ctx, { databaseId, rowIds }) => {
    const database = await ctx.db.get('databases', databaseId);
    if (!database) fail('not_found', 'No such database');
    return await duplicateRowsFor(ctx, await requireMember(ctx, database.workspaceId), databaseId, rowIds);
  },
});
