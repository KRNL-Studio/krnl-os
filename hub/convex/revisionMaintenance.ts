import { v } from 'convex/values';
import { internalMutation } from './_generated/server';
import { internal } from './_generated/api';
import { isRestoreRevision, OLD_HISTORY_BYTES } from './lib/revisions';

/** Bounded transactions, not a whole history scan inside an accepted write.
 * First protect legacy restore sources, then thin old ordinary snapshots. */
export const compact = internalMutation({
  args: {
    docId: v.id('docs'),
    cutoff: v.number(),
    phase: v.optional(v.union(v.literal('protect'), v.literal('thin'))),
    cursor: v.optional(v.string()),
    hour: v.optional(v.number()),
    authors: v.optional(v.array(v.string())),
    oldBytes: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, a): Promise<null> => {
    if (!(await ctx.db.get('docs', a.docId))) return null;
    if ((a.phase ?? 'protect') === 'protect') {
      const rows = await ctx.db
        .query('docRevisions')
        .withIndex('by_docId_and_revision', (q) => q.eq('docId', a.docId))
        .order('desc')
        .paginate({ numItems: 50, cursor: a.cursor ?? null });
      // eslint-disable-next-line atlas/filter-after-limit -- a cursor walk: compact reschedules itself until every revision is read, so a skipped one hides nothing (until 2027-04-30, needs Rohit's approval)
      for (const row of rows.page) {
        if (!isRestoreRevision(row)) continue;
        const sourceRevision = row.restoredFrom ?? Number(row.reason?.match(/restore revision (\d+)/i)?.[1]);
        if (!Number.isSafeInteger(sourceRevision) || sourceRevision < 1) continue;
        const source = await ctx.db
          .query('docRevisions')
          .withIndex('by_docId_and_revision', (q) => q.eq('docId', a.docId).eq('revision', sourceRevision))
          .unique();
        if (source && !source.protected) await ctx.db.patch('docRevisions', source._id, { protected: true });
      }
      await ctx.scheduler.runAfter(
        0,
        internal.revisionMaintenance.compact,
        rows.isDone ? { docId: a.docId, cutoff: a.cutoff, phase: 'thin' } : { ...a, cursor: rows.continueCursor },
      );
      return null;
    }
    const first = await ctx.db
      .query('docRevisions')
      .withIndex('by_docId_and_revision', (q) => q.eq('docId', a.docId))
      .first();
    const latest = await ctx.db
      .query('docRevisions')
      .withIndex('by_docId_and_revision', (q) => q.eq('docId', a.docId))
      .order('desc')
      .first();
    const rows = await ctx.db
      .query('docRevisions')
      .withIndex('by_docId_and_createdAt', (q) => q.eq('docId', a.docId).lt('createdAt', a.cutoff))
      .order('desc')
      .paginate({ numItems: 50, cursor: a.cursor ?? null });
    let hour = a.hour;
    let authors = new Set(a.authors ?? []);
    let oldBytes = a.oldBytes ?? 0;
    // eslint-disable-next-line atlas/filter-after-limit -- a cursor walk: compact reschedules itself until every revision is read, so a skipped one hides nothing (until 2027-04-30, needs Rohit's approval)
    for (const row of rows.page) {
      if (
        row._id === first?._id ||
        row._id === latest?._id ||
        row.protected ||
        isRestoreRevision(row) ||
        row.kind === 'status' ||
        (row.updatedAt ?? row.createdAt) >= a.cutoff
      )
        continue;
      const bucket = Math.floor(row.createdAt / 3_600_000);
      if (bucket !== hour) {
        hour = bucket;
        authors = new Set();
      }
      const bytes = new TextEncoder().encode(JSON.stringify(row)).byteLength;
      const firstByAuthor = !authors.has(row.createdBy);
      authors.add(row.createdBy);
      if (firstByAuthor && oldBytes + bytes <= OLD_HISTORY_BYTES) {
        oldBytes += bytes;
      } else await ctx.db.delete('docRevisions', row._id);
    }
    if (!rows.isDone)
      await ctx.scheduler.runAfter(0, internal.revisionMaintenance.compact, {
        ...a,
        cursor: rows.continueCursor,
        hour,
        authors: [...authors],
        oldBytes,
      });
    return null;
  },
});
