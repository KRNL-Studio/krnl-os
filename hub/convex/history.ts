/*
 * History: your own Claude Code / Codex transcripts, imported by the local CLI
 * (public/agent/atlas-history.mjs). Everything here is private to one user. The
 * browser reaches it as the signed-in user; the CLI and the agent tools reach it
 * with a device key, which stands for the person who made the key. No workspace
 * role, grant or room code ever opens another person's history.
 */
import { v } from 'convex/values';
import { paginationOptsValidator } from 'convex/server';
import { internalMutation, mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { fail, requireUser } from './lib/access';
import { internal } from './_generated/api';
import { keyFor } from './keys';

const TEXT_MAX = 8000;
const BATCH_MAX = 600;
const role = v.union(v.literal('user'), v.literal('assistant'));

const sessionIn = v.object({
  source: v.string(),
  id: v.string(),
  title: v.optional(v.string()),
  project: v.optional(v.string()), // exports have no folder; they name their source
  cwd: v.optional(v.string()),
  branch: v.optional(v.string()),
  startedAt: v.number(),
  from: v.number(), // seq of messages[0]
  messages: v.array(v.object({ role, at: v.number(), text: v.string() })),
});

const projectOf = (cwd?: string) => cwd?.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '(none)';

/** Add messages to sessions. Idempotent: a message the server already holds is skipped,
 *  and a batch that starts beyond what the server holds is refused (the client
 *  learns the count and starts again from there). */
export async function ingest(ctx: MutationCtx, userId: Id<'users'>, sessions: (typeof sessionIn.type)[]) {
  if (sessions.reduce((n, s) => n + s.messages.length, 0) > BATCH_MAX) fail('bad_request', `At most ${BATCH_MAX} messages per call`);
  const out: { id: string; count: number }[] = [];
  for (const s of sessions) {
    let row = await ctx.db
      .query('historySessions')
      .withIndex('by_userId_and_source_and_sourceId', (q) => q.eq('userId', userId).eq('source', s.source.slice(0, 20)).eq('sourceId', s.id.slice(0, 80)))
      .unique();
    if (!row) {
      const project = s.project?.slice(0, 60) || projectOf(s.cwd);
      const id = await ctx.db.insert('historySessions', {
        userId,
        source: s.source.slice(0, 20),
        sourceId: s.id.slice(0, 80),
        title: (s.title || 'Untitled').slice(0, 160),
        project,
        cwd: s.cwd?.slice(0, 300),
        branch: s.branch?.slice(0, 100),
        startedAt: s.startedAt,
        endedAt: s.startedAt,
        messageCount: 0,
      });
      row = (await ctx.db.get('historySessions', id))!;
    }
    if (s.from > row.messageCount) {
      out.push({ id: s.id, count: row.messageCount });
      continue;
    }
    const fresh = s.messages.slice(row.messageCount - s.from);
    let endedAt = row.endedAt;
    for (const [i, m] of fresh.entries()) {
      await ctx.db.insert('historyMessages', {
        userId,
        sessionId: row._id,
        seq: row.messageCount + i,
        role: m.role,
        at: m.at,
        text: m.text.slice(0, TEXT_MAX),
        project: row.project,
        source: row.source,
      });
      endedAt = Math.max(endedAt, m.at);
    }
    const count = row.messageCount + fresh.length;
    if (fresh.length) await ctx.db.patch('historySessions', row._id, { messageCount: count, endedAt, startedAt: Math.min(row.startedAt, s.startedAt) });
    out.push({ id: s.id, count });
  }
  return out;
}

/** The person a device key stands for: whoever made it. */
export async function keyOwner(ctx: QueryCtx, key: Doc<'apiKeys'>): Promise<Id<'users'>> {
  const creator = await ctx.db.get('members', key.createdBy);
  if (!creator?.userId || creator.removed) fail('forbidden', 'This key was not made by a person who can own history');
  return creator.userId;
}

export const ingestWithKey = internalMutation({
  args: { tokenHash: v.string(), sessions: v.array(sessionIn) },
  returns: v.array(v.object({ id: v.string(), count: v.number() })),
  handler: async (ctx, { tokenHash, sessions }) => {
    const key = await keyFor(ctx, tokenHash);
    if (!key) fail('unauthorized', 'That key is not valid');
    return ingest(ctx, await keyOwner(ctx, key), sessions);
  },
});

// ------------------------------------------------------------ reading

function snippet(text: string, q: string, width = 260) {
  const terms = q.toLowerCase().split(/\s+/).filter((t) => t.length > 1);
  const lower = text.toLowerCase();
  const at = Math.max(0, Math.min(...terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0), text.length));
  const from = Math.max(0, at - 60);
  return (from ? '… ' : '') + text.slice(from, from + width).replace(/\s+/g, ' ') + (from + width < text.length ? ' …' : '');
}

export type Hit = { sessionId: Id<'historySessions'>; seq: number; role: 'user' | 'assistant'; at: number; text: string; title: string; project: string; source: string };

export async function searchHistory(ctx: QueryCtx, userId: Id<'users'>, a: { q: string; project?: string; source?: string; limit?: number }): Promise<Hit[]> {
  const q = a.q.trim().slice(0, 200);
  if (q.length < 2) return [];
  const rows = await ctx.db
    .query('historyMessages')
    .withSearchIndex('search_text', (s) => {
      let x = s.search('text', q).eq('userId', userId);
      if (a.project) x = x.eq('project', a.project);
      if (a.source) x = x.eq('source', a.source);
      return x;
    })
    .take(Math.min(Math.max(a.limit ?? 30, 1), 60));
  const titles = new Map<Id<'historySessions'>, string>();
  const out: Hit[] = [];
  for (const m of rows) {
    if (!titles.has(m.sessionId)) titles.set(m.sessionId, (await ctx.db.get('historySessions', m.sessionId))?.title ?? '');
    out.push({ sessionId: m.sessionId, seq: m.seq, role: m.role, at: m.at, text: snippet(m.text, q), title: titles.get(m.sessionId)!, project: m.project, source: m.source });
  }
  return out;
}

/** A run of messages from one session, if it is the user's. */
export async function sessionWindow(ctx: QueryCtx, userId: Id<'users'>, sessionId: Id<'historySessions'>, from: number, limit: number) {
  const s = await ctx.db.get('historySessions', sessionId);
  if (!s || s.userId !== userId) return null;
  const start = Math.max(0, from);
  const rows = await ctx.db
    .query('historyMessages')
    .withIndex('by_sessionId_and_seq', (q) => q.eq('sessionId', sessionId).gte('seq', start).lt('seq', start + Math.min(Math.max(limit, 1), 200)))
    .collect();
  return { session: s, from: start, messages: rows.map((m) => ({ seq: m.seq, role: m.role, at: m.at, text: m.text })) };
}

const hitV = v.object({
  sessionId: v.id('historySessions'),
  seq: v.number(),
  role,
  at: v.number(),
  text: v.string(),
  title: v.string(),
  project: v.string(),
  source: v.string(),
});

export const search = query({
  args: { q: v.string(), project: v.optional(v.string()), source: v.optional(v.string()) },
  returns: v.array(hitV),
  handler: async (ctx, a) => searchHistory(ctx, (await requireUser(ctx))._id, a),
});

export const list = query({
  args: { paginationOpts: paginationOptsValidator, project: v.optional(v.string()) },
  handler: async (ctx, { paginationOpts, project }) => {
    const user = await requireUser(ctx);
    const q = project
      ? ctx.db.query('historySessions').withIndex('by_userId_and_project_and_endedAt', (x) => x.eq('userId', user._id).eq('project', project))
      : ctx.db.query('historySessions').withIndex('by_userId_and_endedAt', (x) => x.eq('userId', user._id));
    return await q.order('desc').paginate(paginationOpts);
  },
});

/** Projects to filter by, busiest first. */
export const projects = query({
  args: {},
  returns: v.array(v.object({ name: v.string(), sessions: v.number() })),
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    const rows = await ctx.db.query('historySessions').withIndex('by_userId_and_endedAt', (q) => q.eq('userId', user._id)).take(5000);
    const n = new Map<string, number>();
    for (const s of rows) n.set(s.project, (n.get(s.project) ?? 0) + 1);
    return [...n].map(([name, sessions]) => ({ name, sessions })).sort((a, b) => b.sessions - a.sessions).slice(0, 60);
  },
});

export const messages = query({
  args: { sessionId: v.id('historySessions'), from: v.number(), limit: v.optional(v.number()) },
  handler: async (ctx, { sessionId, from, limit }) => sessionWindow(ctx, (await requireUser(ctx))._id, sessionId, from, limit ?? 60),
});

// ------------------------------------------------------------ delete my history

export const clear = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    await ctx.scheduler.runAfter(0, internal.history.clearBatch, { userId: (await requireUser(ctx))._id });
    return null;
  },
});

export const clearBatch = internalMutation({
  args: { userId: v.id('users') },
  returns: v.null(),
  handler: async (ctx, { userId }) => {
    const sessions = await ctx.db.query('historySessions').withIndex('by_userId_and_endedAt', (q) => q.eq('userId', userId)).take(8);
    for (const s of sessions) {
      const rows = await ctx.db.query('historyMessages').withIndex('by_sessionId_and_seq', (q) => q.eq('sessionId', s._id)).take(1000);
      for (const m of rows) await ctx.db.delete('historyMessages', m._id);
      if (rows.length < 1000) await ctx.db.delete('historySessions', s._id);
    }
    if (sessions.length) await ctx.scheduler.runAfter(0, internal.history.clearBatch, { userId });
    return null;
  },
});
