/*
 * What the History pages need from the browser: all of the map's decisions and open work in one
 * read, and an import you do yourself by uploading an account export (claude.ai, ChatGPT).
 * The CLI's own path is in history.ts; both end in the same idempotent `ingest`.
 */
import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import { requireUser } from './lib/access';
import { ingest } from './history';

const itemType = v.union(v.literal('decision'), v.literal('open'));

/** Decisions and open work of every project, for the map (text cut short; the full text is in the session). */
export const mapItemsAll = query({
  args: {},
  returns: v.array(v.object({ id: v.id('historyItems'), session: v.id('historySessions'), type: itemType, seq: v.number(), text: v.string(), state: v.optional(v.union(v.literal('superseded'), v.literal('resolved'))), flagged: v.optional(v.boolean()) })),
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    const items = await ctx.db.query('historyItems').withIndex('by_userId_and_project_and_at', (q) => q.eq('userId', user._id)).take(4000);
    return items.map((i) => ({ id: i._id, session: i.sessionId, type: i.type, seq: i.seq, text: i.text.slice(0, 140), state: i.state, flagged: i.flagged }));
  },
});

/** How many messages the server already holds of each conversation imported from an export. */
export const importedCounts = query({
  args: { source: v.string() },
  returns: v.array(v.object({ id: v.string(), count: v.number() })),
  handler: async (ctx, { source }) => {
    const user = await requireUser(ctx);
    const rows = await ctx.db
      .query('historySessions')
      .withIndex('by_userId_and_source_and_sourceId', (q) => q.eq('userId', user._id).eq('source', source.slice(0, 20)))
      .take(8000);
    return rows.map((r) => ({ id: r.sourceId, count: r.messageCount }));
  },
});

/** The same as the CLI's upload, as the signed-in user. Idempotent: what the server holds is skipped. */
export const ingestMine = mutation({
  args: {
    sessions: v.array(
      v.object({
        source: v.string(),
        id: v.string(),
        title: v.optional(v.string()),
        project: v.optional(v.string()),
        startedAt: v.number(),
        from: v.number(),
        messages: v.array(v.object({ role: v.union(v.literal('user'), v.literal('assistant')), at: v.number(), text: v.string() })),
      }),
    ),
  },
  returns: v.array(v.object({ id: v.string(), count: v.number() })),
  handler: async (ctx, { sessions }) => ingest(ctx, (await requireUser(ctx))._id, sessions),
});
