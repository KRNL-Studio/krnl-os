import { v } from 'convex/values';
import { query } from './_generated/server';
import { takeVisible } from './lib/scan';
import { requireMember, fail } from './lib/access';
import { computed } from '../shared/databases';
import { databaseFor, viewsOf, visibleView } from './databases';
import { liveDocument } from './prosemirror';
import { documentBlocks, documentMarkdown } from './lib/document';
import { relationProperties, restrictedRelations, visibleRelationQuery } from './lib/databaseRelations';

const ARCHIVE_PAGE = 100;

/**
 * The export walks rows by their sequence number, which is unique in a database and never
 * changes. A cursor built from `_creationTime` can rewind when Postgres prints that float with
 * fewer digits than it stores, and the page then repeats rows (KOB-34).
 */
export const archivePage = query({
  args: { databaseId: v.id('databases'), cursor: v.optional(v.string()) },
  returns: v.any(),
  handler: async (ctx, a) => {
    const db = await ctx.db.get('databases', a.databaseId);
    if (!db) fail('not_found', 'No such database');
    const me = await requireMember(ctx, db.workspaceId);
    const database = await databaseFor(ctx, me, a.databaseId);
    const hidden = await restrictedRelations(ctx, me, database.properties);
    if (database.conversion) fail('conflict', 'Finish the property conversion before exporting');
    const after = a.cursor === undefined ? null : Number(a.cursor);
    if (after !== null && !Number.isFinite(after)) fail('bad_request', 'This export cursor is not valid. Start the export again.');
    const found = await ctx.db
      .query('databaseRows')
      .withIndex('by_databaseId_and_sequence', (q) =>
        after === null ? q.eq('databaseId', a.databaseId) : q.eq('databaseId', a.databaseId).gt('sequence', after),
      )
      .take(ARCHIVE_PAGE + 1);
    const page = found.slice(0, ARCHIVE_PAGE);
    const rows = [];
    for (const row of page) {
      const doc = row.pageId ? await ctx.db.get('docs', row.pageId) : null;
      if (doc && (doc.databaseRowId !== row._id || doc.workspaceId !== database.workspaceId))
        fail('not_found', 'Invalid row page');
      const live = doc ? await liveDocument(ctx, doc._id) : null;
      const attachments = doc
        ? (
            await takeVisible(
              ctx.db.query('docMedia').withIndex('by_docId', (q) => q.eq('docId', doc._id)),
              1001,
              (f) => !f.removedAt,
            )
          ).rows
        : [];
      const comments = await ctx.db
        .query('databaseComments')
        .withIndex('by_rowId', (q) => q.eq('rowId', row._id))
        .take(1001);
      rows.push({
        ...row,
        values: Object.fromEntries(
          Object.entries(row.values).filter(([id]) =>
            !hidden.has(id) && database.properties.some((p) => p.id === id && !computed(p.type)),
          ),
        ),
        computedErrors: undefined,
        page:
          live && doc
            ? {
                metadata: doc,
                revision: doc.revision ?? 0,
                baseVersion: live.version,
                blocks: documentBlocks(live.doc),
                markdown: documentMarkdown(live.doc),
                attachments: attachments.slice(0, 1000),
                attachmentsComplete: attachments.length <= 1000,
              }
            : null,
        comments: comments.slice(0, 1000),
        commentsComplete: comments.length <= 1000,
      });
    }
    const first = a.cursor === undefined;
    const views = first ? await viewsOf(ctx, a.databaseId) : undefined;
    return {
      database: first ? { ...database, properties: relationProperties(database.properties, hidden) } : undefined,
      views: views?.filter((view) => visibleView(view, me)).map((view) => ({ ...view, config: visibleRelationQuery(view.config, hidden) })),
      rows,
      cursor: found.length > ARCHIVE_PAGE ? String(page[page.length - 1].sequence) : null,
    };
  },
});

export const archiveDetails = query({
  args: {
    databaseId: v.id('databases'),
    rowId: v.id('databaseRows'),
    resource: v.union(v.literal('comments'), v.literal('attachments')),
    cursor: v.optional(v.string()),
  },
  returns: v.any(),
  handler: async (ctx, a) => {
    const db = await ctx.db.get('databases', a.databaseId);
    if (!db) fail('not_found', 'No such database');
    await databaseFor(ctx, await requireMember(ctx, db.workspaceId), db._id);
    const row = await ctx.db.get('databaseRows', a.rowId);
    if (!row || row.databaseId !== db._id) fail('not_found', 'No such row');
    if (a.resource === 'comments')
      return ctx.db
        .query('databaseComments')
        .withIndex('by_rowId', (q) => q.eq('rowId', row._id))
        .paginate({ numItems: 100, cursor: a.cursor ?? null });
    const doc = row.pageId ? await ctx.db.get('docs', row.pageId) : null;
    if (!doc) return { page: [], isDone: true, continueCursor: '' };
    if (doc.databaseRowId !== row._id || doc.workspaceId !== db.workspaceId) fail('not_found', 'Invalid row page');
    return ctx.db
      .query('docMedia')
      .withIndex('by_docId', (q) => q.eq('docId', doc._id))
      // eslint-disable-next-line @convex-dev/no-filter-in-query -- files taken off the page stay out; a page can come back short, and the cursor carries on
      .filter((q) => q.eq(q.field('removedAt'), undefined))
      .paginate({ numItems: 100, cursor: a.cursor ?? null });
  },
});
