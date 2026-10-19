import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';

/** Every table whose rows claim a stored file. A file no row in these tables claims is deleted after a
 *  day (server/files.ts, sweepFiles), and `claimsOf` reads each of them.
 *  tests/media-tables.test.ts fails when a table in the schema holds a file and is missing here. */
export const MEDIA_TABLES = ['docMedia', 'boardMedia', 'issueMedia'] as const;
export type MediaTable = (typeof MEDIA_TABLES)[number];

/** Every row that claims a stored file, two at most per table. Its type has one key per MEDIA_TABLES
 *  entry, so a table added there does not compile until it is read here too. */
export async function claimsOf(ctx: QueryCtx | MutationCtx, storageId: Id<'_storage'>) {
  const claims: { [T in MediaTable]: Doc<T>[] } = {
    docMedia: await ctx.db.query('docMedia').withIndex('by_storageId', (q) => q.eq('storageId', storageId)).take(2),
    boardMedia: await ctx.db.query('boardMedia').withIndex('by_storageId', (q) => q.eq('storageId', storageId)).take(2),
    issueMedia: await ctx.db.query('issueMedia').withIndex('by_storageId', (q) => q.eq('storageId', storageId)).take(2),
  };
  return { ...claims, count: MEDIA_TABLES.reduce((n, t) => n + claims[t].length, 0) };
}
