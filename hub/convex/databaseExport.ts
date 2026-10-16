import { v } from 'convex/values';
import { query } from './_generated/server';
import { takeVisible } from './lib/scan';
import { requireMember, fail } from './lib/access';
import { computed } from '../shared/databases';
import { databaseFor, viewsOf, visibleView } from './databases';
import { liveDocument } from './prosemirror';
import { documentBlocks, documentMarkdown } from './lib/document';

export const archivePage = query({
  args: { databaseId: v.id('databases'), cursor: v.optional(v.string()) },
  returns: v.any(),
  handler: async (ctx, a) => {
    const db = await ctx.db.get('databases', a.databaseId);
    if (!db) fail('not_found', 'No such database');
    const me = await requireMember(ctx, db.workspaceId);
    const database = await databaseFor(ctx, me, a.databaseId);
    if (database.conversion) fail('conflict', 'Finish the property conversion before exporting');
    const page = await ctx.db
      .query('databaseRows')
      .withIndex('by_databaseId', (q) => q.eq('databaseId', a.databaseId))
      .paginate({ numItems: 100, cursor: a.cursor ?? null });
    const rows = [];
    for (const row of page.page) {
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
            database.properties.some((p) => p.id === id && !computed(p.type)),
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
    const views = !a.cursor
      ? await viewsOf(ctx, a.databaseId)
      : undefined;
    return {
      database: !a.cursor ? database : undefined,
      views: views?.filter((view) => visibleView(view, me)),
      rows,
      cursor: page.isDone ? null : page.continueCursor,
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
