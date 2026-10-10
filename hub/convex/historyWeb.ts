/*
 * What the History pages need from the browser: all of the map's decisions and open work in one
 * read, and an import you do yourself by uploading an account export (claude.ai, ChatGPT).
 * The CLI's own path is in history.ts; both end in the same idempotent `ingest`.
 */
import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { Doc } from './_generated/dataModel';
import { requireUser } from './lib/access';
import { ingest } from './history';

const itemType = v.union(v.literal('decision'), v.literal('open'));

const MAP_SESSIONS = 4000;
const MAP_ITEMS = 4000;
const SESSIONS_PER_READ = 50;
const ITEMS_PER_SESSION = 200;

/** Decisions and open work of the sessions the map draws, for the map (text cut short; the full text is in the session).
 *  Items are read for the same newest sessions the map shows, newest first, so the two windows agree. */
export const mapItemsAll = query({
  args: {},
  returns: v.array(v.object({ id: v.id('historyItems'), session: v.id('historySessions'), type: itemType, seq: v.number(), text: v.string(), state: v.optional(v.union(v.literal('superseded'), v.literal('resolved'))), flagged: v.optional(v.boolean()) })),
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    const sessions = await ctx.db.query('historyNodes').withIndex('by_userId_and_endedAt', (q) => q.eq('userId', user._id)).order('desc').take(MAP_SESSIONS);
    const out: Doc<'historyItems'>[] = [];
    for (let i = 0; i < sessions.length && out.length < MAP_ITEMS; i += SESSIONS_PER_READ) {
      const batch = await Promise.all(
        sessions.slice(i, i + SESSIONS_PER_READ).map((s) =>
          ctx.db.query('historyItems').withIndex('by_sessionId', (q) => q.eq('sessionId', s.sessionId)).take(ITEMS_PER_SESSION),
        ),
      );
      for (const items of batch) out.push(...items.slice(0, MAP_ITEMS - out.length));
    }
    return out.map((i) => ({ id: i._id, session: i.sessionId, type: i.type, seq: i.seq, text: i.text.slice(0, 140), state: i.state, flagged: i.flagged }));
  },
});

/** How many messages the server already holds of each conversation imported from an export. */
export const importedCounts = query({
  args: { source: v.string() },
  returns: v.array(v.object({ id: v.string(), count: v.number(), changed: v.optional(v.boolean()) })),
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
  returns: v.array(v.object({ id: v.string(), count: v.number(), changed: v.optional(v.boolean()) })),
  handler: async (ctx, { sessions }) => ingest(ctx, (await requireUser(ctx))._id, sessions),
});
