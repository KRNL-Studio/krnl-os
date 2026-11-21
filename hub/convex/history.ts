/*
 * History: your own Claude Code / Codex transcripts, imported by the local CLI
 * (public/agent/atlas-history.mjs). Everything here is private to one user. The
 * browser reaches it as the signed-in user; the CLI and the agent tools reach it
 * with a device key, which stands for the person who made the key, through
 * `historyOwner` and nowhere else. No workspace role, grant, room code or invited
 * key ever opens another person's history.
 */
import { v } from 'convex/values';
import { paginationOptsValidator } from 'convex/server';
import { internalMutation, mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { fail, foreignStarters, HISTORY_CLOSED, requireUser } from './lib/access';
import { internal } from './_generated/api';
import { limiter } from './agentLimits';
import { keyFor } from './keys';
import { removeSecrets } from '../public/agent/atlas-redact.mjs';
import { cascade } from './lib/purge';
import { decodeCursor, encodeCursor, exportable, hopsFrom, pageOf, walk, type Db } from './lib/exportWalk';
import { without } from './lib/exportRows';

const TEXT_MAX = 1024 * 1024;
const BATCH_MAX = 600;
const role = v.union(v.literal('user'), v.literal('assistant'));

const sessionIn = v.object({
  source: v.string(),
  id: v.string(),
  parent: v.optional(v.string()),
  automated: v.optional(v.boolean()),
  title: v.optional(v.string()),
  project: v.optional(v.string()), // exports have no folder; they name their source
  cwd: v.optional(v.string()),
  branch: v.optional(v.string()),
  startedAt: v.number(),
  from: v.number(), // seq of messages[0]
  messages: v.array(v.object({ role, at: v.number(), text: v.string() })),
});

/** The one way text is cleaned on the server: messages and titles as they arrive (`ingest`), labels as they are
 *  written, and everything already stored (`rescrub`). Taking a secret out of text that has none changes nothing,
 *  and doing it twice changes nothing the second time. Cut a label to length after this, never before:
 *  a cut through the middle of a key leaves a piece too short for any rule to find. */
const scrub = (text: string) => removeSecrets(text).text;

const projectOf = (cwd?: string) => cwd?.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'General';

const nameOf = (s: { title: string; heading?: string }) => s.heading ?? s.title;

/** Keep the slim map row in step with its session. */
async function syncNode(ctx: MutationCtx, id: Id<'historySessions'>) {
  const s = await ctx.db.get('historySessions', id);
  if (!s || s.automated) return;
  const row = { userId: s.userId, sessionId: s._id, title: nameOf(s).slice(0, 80), project: s.project, source: s.source, topic: s.topic, kind: s.kind, outcome: s.outcome, flagged: s.flagged, endedAt: s.endedAt, messages: s.messageCount };
  const old = await ctx.db.query('historyNodes').withIndex('by_sessionId', (q) => q.eq('sessionId', id)).unique();
  if (old) await ctx.db.replace('historyNodes', old._id, row);
  else await ctx.db.insert('historyNodes', row);
}

/** Add messages to sessions. Idempotent: a message the server already holds is skipped,
 *  and a batch that starts beyond what the server holds is refused (the client
 *  learns the count and starts again from there). */
export async function ingest(ctx: MutationCtx, userId: Id<'users'>, received: (typeof sessionIn.type)[]) {
  if (received.reduce((n, s) => n + s.messages.length, 0) > BATCH_MAX) fail('bad_request', `At most ${BATCH_MAX} messages per call`);
  for (const session of received) {
    for (const message of session.messages) {
      if (new TextEncoder().encode(message.text).byteLength > TEXT_MAX) fail('bad_request', 'A history message exceeds 1 MiB; split it before importing');
    }
  }
  // The importer and the browser take secrets out before sending, but this is what keeps one in a database:
  // an older importer, a new kind of secret, or a caller that skipped both. Redacting again changes nothing
  // already clean, and everything below, the comparison with what is held included, sees the redacted text.
  const sessions = received.map((s) => ({
    ...s,
    ...(s.title === undefined ? {} : { title: scrub(s.title) }),
    messages: s.messages.map((m) => ({ ...m, text: scrub(m.text) })),
  }));
  const out: { id: string; count: number; changed?: boolean }[] = [];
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
        ...(s.automated ? { automated: true, parent: s.parent?.slice(0, 80) } : {}),
        searchText: (s.title || 'Untitled').slice(0, 160),
      });
      row = (await ctx.db.get('historySessions', id))!;
    }
    if (s.from > row.messageCount) {
      out.push({ id: s.id, count: row.messageCount });
      continue;
    }
    // The incoming messages the server already holds must be the same messages. A branch that was
    // regenerated or switched since the last import is left as it is and reported; it is never
    // appended onto a different earlier branch, and it does not stop the rest of the batch.
    const shared = Math.min(row.messageCount, s.from + s.messages.length) - s.from;
    if (shared > 0) {
      const held = await ctx.db
        .query('historyMessages')
        .withIndex('by_sessionId_and_seq', (q) => q.eq('sessionId', row._id).gte('seq', s.from))
        .take(shared);
      // What is held may have been saved before a rule existed, so it is compared as it would be saved now.
      if (held.some((m, i) => m.role !== s.messages[i].role || scrub(m.text) !== s.messages[i].text)) {
        out.push({ id: s.id, count: row.messageCount, changed: true });
        continue;
      }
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
        text: m.text,
        project: row.project,
        source: row.source,
      });
      endedAt = Math.max(endedAt, m.at);
    }
    const count = row.messageCount + fresh.length;
    if (fresh.length) await ctx.db.patch('historySessions', row._id, { messageCount: count, endedAt, startedAt: Math.min(row.startedAt, s.startedAt) });
    if (fresh.length || s.from === 0) await syncNode(ctx, row._id);
    out.push({ id: s.id, count });
  }
  return out;
}

export const HISTORY_RUN = 'History is private to the device owner; runs cannot read it';
export const HISTORY_INVITED = "History is private to the owner's own devices; invited agents cannot read it";
export const HISTORY_WORKSPACE_KEY = "key: history is private to the owner's own devices; a workspace API key reads no one's history";

/** The one way from a device key to a person's history. Everything that reads or writes history for
 *  a key (the CLI's /api/history, the agent API's history actions) gets the owner here, so the
 *  refusals live in one place: a run's token never opens it, an invited agent's key is not one of
 *  the owner's devices, and a device holding a run someone else started stays closed until it ends. */
export async function historyOwner(ctx: QueryCtx, key: Doc<'apiKeys'>, run?: Doc<'runs'> | null): Promise<Id<'users'>> {
  if (run) fail('forbidden', HISTORY_RUN);
  if (key.invited) fail('forbidden', HISTORY_INVITED);
  if (key.scope) fail('forbidden', HISTORY_WORKSPACE_KEY);
  if ((await foreignStarters(ctx, key)).length) fail('forbidden', HISTORY_CLOSED);
  const creator = await ctx.db.get('members', key.createdBy);
  if (!creator?.userId || creator.removed) fail('forbidden', 'This key was not made by a person who can own history');
  return creator.userId;
}

export const ingestWithKey = internalMutation({
  args: { tokenHash: v.string(), sessions: v.array(sessionIn) },
  returns: v.array(v.object({ id: v.string(), count: v.number(), changed: v.optional(v.boolean()) })),
  handler: async (ctx, { tokenHash, sessions }) => {
    const key = await keyFor(ctx, tokenHash);
    if (!key) fail('unauthorized', 'That key is not valid');
    const userId = await historyOwner(ctx, key);
    const { ok, retryAfter } = await limiter.limit(ctx, 'historyIngest', { key: tokenHash });
    if (!ok) fail('rate_limited', `Too many history uploads; try again in ${Math.ceil((retryAfter ?? 1000) / 1000)}s`);
    return ingest(ctx, userId, sessions);
  },
});


// ------------------------------------------------------------ labels
// Written by the user's own Claude, judged by Jev, both run by the CLI; see atlas-history-label.mjs.

const itemIn = v.object({ type: v.union(v.literal('decision'), v.literal('open')), seq: v.number(), text: v.string() });
// kind and outcome: Claude's answers, sent only when there is no Jev to judge them.
export const writtenIn = v.object({ source: v.string(), id: v.string(), summary: v.string(), topic: v.string(), kind: v.optional(v.string()), outcome: v.optional(v.string()), count: v.number(), items: v.array(itemIn) });
export const judgedIn = v.object({
  source: v.string(),
  id: v.string(),
  kind: v.string(),
  outcome: v.string(),
  topic: v.string(),
  conf: v.object({ kind: v.number(), outcome: v.number(), topic: v.number() }),
  items: v.array(v.object({ id: v.id('historyItems'), conf: v.number(), state: v.optional(v.union(v.literal('superseded'), v.literal('resolved'))) })),
});
const LOW = 0.6; // Jev answers below this are kept but flagged

const sessionBy = (ctx: QueryCtx, userId: Id<'users'>, source: string, id: string) =>
  ctx.db.query('historySessions').withIndex('by_userId_and_source_and_sourceId', (q) => q.eq('userId', userId).eq('source', source).eq('sourceId', id)).unique();

const labelText = (s: { title: string; heading?: string; summary?: string; topic?: string; kind?: string; outcome?: string }) => [s.heading, s.title, s.summary, s.topic, s.kind, s.outcome].filter(Boolean).join(' · ');

/** A few messages from the start, middle and end of a session: enough to write about it. */
async function digest(ctx: QueryCtx, s: Doc<'historySessions'>, first = 10, last = 8) {
  const at = (q: (x: any) => any, desc = false, n = 1) => ctx.db.query('historyMessages').withIndex('by_sessionId_and_seq', q).order(desc ? 'desc' : 'asc').take(n);
  const rows = new Map<number, Doc<'historyMessages'>>();
  for (const m of await at((x) => x.eq('sessionId', s._id), false, first)) rows.set(m.seq, m);
  if (s.messageCount > first) for (const m of await at((x) => x.eq('sessionId', s._id), true, last)) rows.set(m.seq, m);
  if (s.messageCount > 40) {
    for (let k = 1; k <= 8; k++) for (const m of await at((x) => x.eq('sessionId', s._id).eq('seq', first + Math.floor(((s.messageCount - first - last) * k) / 9)))) rows.set(m.seq, m);
  }
  return [...rows.values()].sort((a, b) => a.seq - b.seq).map((m) => ({ seq: m.seq, role: m.role, text: m.text.slice(0, m.role === 'user' ? 600 : 450) }));
}

const nodes = (ctx: QueryCtx, userId: Id<'users'>) => ctx.db.query('historyNodes').withIndex('by_userId_and_endedAt', (q) => q.eq('userId', userId)).order('desc').take(4000);
const everything = (ctx: QueryCtx, userId: Id<'users'>) => ctx.db.query('historySessions').withIndex('by_userId_and_endedAt', (q) => q.eq('userId', userId)).order('desc').take(4000);
/** Conversations you had. Helper threads are kept and searchable, but not summarised, mapped or listed unless asked for. */
const all = async (ctx: QueryCtx, userId: Id<'users'>) => (await everything(ctx, userId)).filter((s) => !s.automated);

/** Sessions that need a summary (new, or grown a lot since), with what the writer needs to read. */
export async function pendingWrite(ctx: QueryCtx, userId: Id<'users'>, limit: number, idleMs = 0) {
  const rows = await all(ctx, userId);
  // idleMs: leave sessions still being written alone; the watcher labels them once they have been quiet a while.
  const need = rows.filter((s) => Date.now() - s.endedAt >= idleMs && s.messageCount >= 2 && (!s.writtenAt || s.messageCount >= (s.labeledCount ?? 0) * 1.5 + 10)).slice(0, limit);
  // Topic names already in use, so the writer reuses one when it fits instead of inventing a near-duplicate.
  const names = topicCounts(rows);
  const topics = Object.fromEntries(Object.entries(names).map(([p, n]) => [p, Object.entries(n).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([t]) => t)]));
  return { topics, sessions: await Promise.all(need.map(async (s) => ({ source: s.source, id: s.sourceId, project: s.project, title: s.title, count: s.messageCount, messages: await digest(ctx, s) }))) };
}

function topicCounts(rows: Doc<'historySessions'>[]) {
  const topics: Record<string, Record<string, number>> = {};
  for (const s of rows) if (s.topic) topics[s.project] = { ...topics[s.project], [s.topic]: (topics[s.project]?.[s.topic] ?? 0) + 1 };
  return topics;
}

/** Sessions with a summary but no judgement yet, and the topic names the writer used in each project. */
export async function pendingJudge(ctx: QueryCtx, userId: Id<'users'>, limit: number) {
  const rows = await all(ctx, userId);
  const topics = topicCounts(rows);
  const need = rows.filter((s) => s.writtenAt && (!s.judgedAt || s.judgedAt < s.writtenAt)).slice(0, limit);
  const sessions = await Promise.all(
    need.map(async (s) => {
      const d = await digest(ctx, s, 2, 3);
      const items = await ctx.db.query('historyItems').withIndex('by_sessionId', (q) => q.eq('sessionId', s._id)).take(20);
      return {
        source: s.source, id: s.sourceId, project: s.project, title: s.title, summary: s.summary ?? '', topic: s.topic ?? '',
        opening: d.find((m) => m.role === 'user')?.text ?? '', ending: d.slice(-3).map((m) => `${m.role}: ${m.text}`).join('\n'),
        items: items.map((i) => ({ id: i._id, type: i.type, text: i.text })),
      };
    }),
  );
  return { sessions, topics };
}

export async function applyWritten(ctx: MutationCtx, userId: Id<'users'>, results: (typeof writtenIn.type)[]) {
  for (const r of results) {
    const s = await sessionBy(ctx, userId, r.source, r.id);
    if (!s) continue;
    const summary = scrub(r.summary).slice(0, 600);
    const topic = scrub(r.topic).slice(0, 60);
    // Claude's kind and outcome stand until Jev judges the session (it has no judgedAt, or an older one, so it waits for
    // Jev), and never replace Jev's: a device with no key, or a writer that answers late, leaves them be. A session
    // labelled before KOB-57 has no labelledBy, and then only Jev could have set its kind.
    const jevs = s.labelledBy === 'jev' || (!s.labelledBy && s.kind !== undefined);
    const label = !jevs && r.kind && r.outcome ? { kind: scrub(r.kind).slice(0, 40), outcome: scrub(r.outcome).slice(0, 40), labelledBy: 'claude' as const, conf: undefined, flagged: undefined } : undefined;
    await ctx.db.patch('historySessions', s._id, { summary, topic, ...label, writtenAt: Date.now(), labeledCount: r.count, searchText: labelText({ ...s, summary, topic, ...label }) });
    await syncNode(ctx, s._id);
    for (const old of await ctx.db.query('historyItems').withIndex('by_sessionId', (q) => q.eq('sessionId', s._id)).take(50)) await ctx.db.delete('historyItems', old._id);
    for (const i of r.items.slice(0, 12)) {
      const m = await ctx.db.query('historyMessages').withIndex('by_sessionId_and_seq', (q) => q.eq('sessionId', s._id).eq('seq', i.seq)).unique();
      await ctx.db.insert('historyItems', { userId, sessionId: s._id, type: i.type, seq: m ? i.seq : 0, text: scrub(i.text).slice(0, 400), project: s.project, topic, at: m?.at ?? s.startedAt });
    }
  }
}

export async function applyJudged(ctx: MutationCtx, userId: Id<'users'>, results: (typeof judgedIn.type)[]) {
  for (const r of results) {
    const s = await sessionBy(ctx, userId, r.source, r.id);
    if (!s) continue;
    const flagged = Math.min(r.conf.kind, r.conf.outcome, r.conf.topic) < LOW;
    const kind = scrub(r.kind);
    const outcome = scrub(r.outcome);
    const topic = scrub(r.topic).slice(0, 60);
    await ctx.db.patch('historySessions', s._id, { kind, outcome, topic, conf: r.conf, flagged, labelledBy: 'jev', judgedAt: Date.now(), searchText: labelText({ ...s, kind, outcome, topic }) });
    await syncNode(ctx, s._id);
    for (const i of r.items) {
      const item = await ctx.db.get('historyItems', i.id);
      if (item && item.userId === userId) await ctx.db.patch('historyItems', i.id, { conf: i.conf, topic, flagged: i.conf < LOW && !i.state, ...(i.state ? { state: i.state } : {}) });
    }
  }
}


/** Projects with sessions whose topics have not been grouped yet, with every recent session of each so the grouping sees them together. */
export async function pendingCluster(ctx: QueryCtx, userId: Id<'users'>) {
  const rows = (await all(ctx, userId)).filter((s) => s.writtenAt);
  const byProject = new Map<string, Doc<'historySessions'>[]>();
  for (const s of rows) byProject.set(s.project, [...(byProject.get(s.project) ?? []), s]);
  const out: Record<string, { source: string; id: string; title: string; summary: string; topic: string; settled: boolean }[]> = {};
  for (const [project, ss] of byProject) {
    if (!ss.some((s) => !s.clusteredAt || s.writtenAt! > s.clusteredAt)) continue;
    out[project] = ss.slice(0, 160).map((s) => ({ source: s.source, id: s.sourceId, title: nameOf(s).slice(0, 90), summary: (s.summary ?? '').slice(0, 260), topic: s.topic ?? '', settled: !!s.clusteredAt && s.writtenAt! <= s.clusteredAt }));
  }
  return out;
}

export async function applyRetopic(ctx: MutationCtx, userId: Id<'users'>, results: { source: string; id: string; topic: string; heading?: string }[]) {
  for (const r of results) {
    const s = await sessionBy(ctx, userId, r.source, r.id);
    if (!s) continue;
    const topic = scrub(r.topic).slice(0, 60);
    const heading = (r.heading && scrub(r.heading).slice(0, 90)) || s.heading;
    // judgedAt is cleared so the judge picks the topic (and labels) up again.
    // Only a session that moved to another topic goes back to the judge; the rest keep their labels.
    await ctx.db.patch('historySessions', s._id, { topic, heading, clusteredAt: Date.now(), ...(topic !== s.topic ? { judgedAt: undefined } : {}), searchText: labelText({ ...s, heading, topic }) });
    for (const i of await ctx.db.query('historyItems').withIndex('by_sessionId', (q) => q.eq('sessionId', s._id)).take(50)) await ctx.db.patch('historyItems', i._id, { topic });
    await syncNode(ctx, s._id);
  }
}

/** Everything the cross-session pass compares: decisions and open items by topic, and what each session ended up saying. */
export async function crosscheck(ctx: QueryCtx, userId: Id<'users'>) {
  const sessions = (await all(ctx, userId)).filter((s) => s.judgedAt);
  const items = [];
  for (const s of sessions) for (const i of await ctx.db.query('historyItems').withIndex('by_sessionId', (q) => q.eq('sessionId', s._id)).take(20)) items.push({ id: i._id, created: i._creationTime, session: s._id, type: i.type, project: i.project, topic: i.topic ?? '', at: i.at, text: i.text, conf: i.conf ?? 0, state: i.state });
  return { items, sessions: sessions.map((s) => ({ id: s._id, project: s.project, topic: s.topic ?? '', at: s.endedAt, judged: s.judgedAt ?? 0, summary: s.summary ?? '' })) };
}

export async function applyItemStates(ctx: MutationCtx, userId: Id<'users'>, states: { id: Id<'historyItems'>; state: 'superseded' | 'resolved' }[]) {
  for (const x of states) {
    const i = await ctx.db.get('historyItems', x.id);
    if (i && i.userId === userId) await ctx.db.patch('historyItems', x.id, { state: x.state });
  }
}

/** Move one session (and everything denormalised from it) to another project, a thousand messages per call. */
export async function reprojectSession(ctx: MutationCtx, userId: Id<'users'>, r: { source: string; id: string; project: string; fromSeq: number }) {
  const s = await sessionBy(ctx, userId, r.source, r.id);
  const project = r.project.slice(0, 60);
  if (!s || s.project === project) return { next: null, changed: false };
  const rows = await ctx.db.query('historyMessages').withIndex('by_sessionId_and_seq', (q) => q.eq('sessionId', s._id).gte('seq', r.fromSeq)).take(1000);
  for (const m of rows) if (m.project !== project) await ctx.db.patch('historyMessages', m._id, { project });
  if (rows.length === 1000) return { next: rows[rows.length - 1].seq + 1, changed: false };
  for (const i of await ctx.db.query('historyItems').withIndex('by_sessionId', (q) => q.eq('sessionId', s._id)).take(50)) await ctx.db.patch('historyItems', i._id, { project });
  await ctx.db.patch('historySessions', s._id, { project });
  await syncNode(ctx, s._id);
  return { next: null, changed: true };
}

/** The watcher says it is on, whether it labels with Claude, and whether it has a key for Jev. */
async function watching(ctx: MutationCtx, userId: Id<'users'>, said: { claude?: boolean; jev?: boolean }) {
  await ctx.db.patch('users', userId, { historyWatch: { at: Date.now(), claude: said.claude === true, jev: said.jev === true } });
  return null;
}

/** The CLI's calls beyond importing, all under the device key. */
export const labelOp = internalMutation({
  args: { tokenHash: v.string(), op: v.string(), limit: v.optional(v.number()), idleMs: v.optional(v.number()), claude: v.optional(v.boolean()), jev: v.optional(v.boolean()), written: v.optional(v.array(writtenIn)), judged: v.optional(v.array(judgedIn)), retopic: v.optional(v.array(v.object({ source: v.string(), id: v.string(), topic: v.string(), heading: v.optional(v.string()) }))), reproject: v.optional(v.object({ source: v.string(), id: v.string(), project: v.string(), fromSeq: v.number() })), states: v.optional(v.array(v.object({ id: v.id('historyItems'), state: v.union(v.literal('superseded'), v.literal('resolved')) }))) },
  returns: v.any(),
  handler: async (ctx, a) => {
    const key = await keyFor(ctx, a.tokenHash);
    if (!key) fail('unauthorized', 'That key is not valid');
    const userId = await historyOwner(ctx, key);
    const limit = Math.min(a.limit ?? 20, 40);
    if (a.op === 'pending_write') return await pendingWrite(ctx, userId, limit, a.idleMs);
    if (a.op === 'pending_judge') return await pendingJudge(ctx, userId, limit);
    if (a.op === 'crosscheck') return await crosscheck(ctx, userId);
    if (a.op === 'written') return await applyWritten(ctx, userId, a.written ?? []);
    if (a.op === 'judged') return await applyJudged(ctx, userId, a.judged ?? []);
    if (a.op === 'pending_cluster') return await pendingCluster(ctx, userId);
    if (a.op === 'retopic') return await applyRetopic(ctx, userId, a.retopic ?? []);
    if (a.op === 'reproject') return await reprojectSession(ctx, userId, a.reproject!);
    if (a.op === 'item_states') return await applyItemStates(ctx, userId, a.states ?? []);
    if (a.op === 'watching') return await watching(ctx, userId, a);
    return fail('bad_request', `Unknown op ${a.op}`);
  },
});

// ------------------------------------------------------------ re-scrub what was saved before the rules
// Messages and titles saved before KOB-31 met only the older rules of the importer, if any. This walks what is
// stored and takes the secrets out with the same `scrub`, a page at a time. Run from scripts/rescrub-history.ts.

/** Most rows one call reads, and most characters of text: a page stops at whichever comes first. */
export const RESCRUB_ROWS = 200;
export const RESCRUB_CHARS = 4_000_000;
/** Rows fetched at a time, so that a page of the largest messages is never held whole. */
const RESCRUB_READ = 10;

const LABEL_FIELDS = ['title', 'summary', 'topic', 'heading', 'kind', 'outcome'] as const;

/** A session and what hangs off it, cleaned, and only the rows in which something changed: the session
 *  itself, its decisions, and (through `syncNode`) its row on the map. */
async function scrubSession(ctx: MutationCtx, s: Doc<'historySessions'>, dryRun: boolean) {
  let changed = false;
  for (const item of await ctx.db.query('historyItems').withIndex('by_sessionId', (q) => q.eq('sessionId', s._id)).take(100)) {
    const text = scrub(item.text);
    const topic = item.topic === undefined ? undefined : scrub(item.topic);
    if (text === item.text && topic === item.topic) continue;
    changed = true;
    if (!dryRun) await ctx.db.patch('historyItems', item._id, { text, topic });
  }
  const patch: Partial<Pick<Doc<'historySessions'>, (typeof LABEL_FIELDS)[number] | 'searchText'>> = {};
  for (const field of LABEL_FIELDS) {
    const clean = s[field] === undefined ? undefined : scrub(s[field]);
    if (clean !== s[field]) patch[field] = clean;
  }
  // The text search reads `searchText`, which is made from the fields above, so it follows them.
  const search = Object.keys(patch).length ? labelText({ ...s, ...patch }) : s.searchText;
  const cleanSearch = search === undefined ? undefined : scrub(search);
  if (cleanSearch !== s.searchText) patch.searchText = cleanSearch;
  if (!Object.keys(patch).length) return changed;
  if (!dryRun) {
    await ctx.db.patch('historySessions', s._id, patch);
    await syncNode(ctx, s._id);
  }
  return true;
}

/** The next `n` rows of a table after a cursor, in the order of an index.
 *  The index is one whose keys are exact: strings and a whole number. Not `_creationTime`, which a database that
 *  prints a double with too few digits hands back cut (KOB-61), so that a page skips or repeats rows; and not `_id`,
 *  which has no index to walk. The cursor holds the keys of the last row seen. The rows after it are the rest of
 *  its last key, then the rest of the key before that, as a pager would. */
type Rows<T> = (after: string | null, n: number) => Promise<T[]>;

/** The keys a cursor holds, which this job handed out as JSON in an array. */
function keysOf(cursor: string, count: number) {
  try {
    const keys: unknown = JSON.parse(cursor);
    if (Array.isArray(keys) && keys.length === count) return keys;
  } catch {
    // fall through to the refusal
  }
  return fail('bad_request', 'That is not a cursor this job gave out');
}

const sessionsAfter = (ctx: QueryCtx): Rows<Doc<'historySessions'>> => async (after, n) => {
  const rows = () => ctx.db.query('historySessions').withIndex('by_userId_and_source_and_sourceId', (q) => q);
  if (after === null) return rows().take(n);
  const [userId, source, sourceId] = keysOf(after, 3) as [Id<'users'>, string, string];
  const out = await ctx.db.query('historySessions').withIndex('by_userId_and_source_and_sourceId', (q) => q.eq('userId', userId).eq('source', source).gt('sourceId', sourceId)).take(n);
  if (out.length < n) out.push(...(await ctx.db.query('historySessions').withIndex('by_userId_and_source_and_sourceId', (q) => q.eq('userId', userId).gt('source', source)).take(n - out.length)));
  if (out.length < n) out.push(...(await ctx.db.query('historySessions').withIndex('by_userId_and_source_and_sourceId', (q) => q.gt('userId', userId)).take(n - out.length)));
  return out;
};
const sessionCursor = (s: Doc<'historySessions'>) => JSON.stringify([s.userId, s.source, s.sourceId]);

const messagesAfter = (ctx: QueryCtx): Rows<Doc<'historyMessages'>> => async (after, n) => {
  if (after === null) return ctx.db.query('historyMessages').withIndex('by_sessionId_and_seq', (q) => q).take(n);
  const [sessionId, seq] = keysOf(after, 2) as [Id<'historySessions'>, number];
  const out = await ctx.db.query('historyMessages').withIndex('by_sessionId_and_seq', (q) => q.eq('sessionId', sessionId).gt('seq', seq)).take(n);
  if (out.length < n) out.push(...(await ctx.db.query('historyMessages').withIndex('by_sessionId_and_seq', (q) => q.gt('sessionId', sessionId)).take(n - out.length)));
  return out;
};
const messageCursor = (m: Doc<'historyMessages'>) => JSON.stringify([m.sessionId, m.seq]);

/** One page of the walk. `read` fetches the next rows after a cursor, `weigh` says how much text a row holds
 *  and `scrubRow` cleans one, answering whether it had to. A page ends at its row limit or its text limit, and
 *  always holds at least one row, so a walk always moves on. */
async function rescrubPage<T>(
  { cursor, limit }: { cursor: string | null; limit: number },
  read: Rows<T>,
  cursorOf: (row: T) => string,
  weigh: (row: T) => number,
  scrubRow: (row: T) => Promise<boolean>,
) {
  const rows = Math.min(Math.max(Math.floor(limit), 1), RESCRUB_ROWS);
  let scanned = 0;
  let changed = 0;
  let chars = 0;
  let last = cursor;
  for (;;) {
    const want = Math.min(RESCRUB_READ, rows - scanned);
    const batch = await read(last, want);
    for (const row of batch) {
      scanned++;
      last = cursorOf(row);
      chars += weigh(row);
      if (await scrubRow(row)) changed++;
      if (scanned >= rows || chars >= RESCRUB_CHARS) return { scanned, changed, nextCursor: last };
    }
    if (batch.length < want) return { scanned, changed, nextCursor: null };
  }
}

/** Takes the secrets out of one page of stored history: every message, and every session's title and labels
 *  with its decisions. Resumable (the cursor is where the last page ended), idempotent (what is clean is not
 *  written, so it keeps its row as it was) and bounded (a page is at most RESCRUB_ROWS rows and RESCRUB_CHARS
 *  characters). It answers with counts and a cursor, never text. With `dryRun` it counts and writes nothing.
 *  A session counts as changed when the session, its map row or any of its decisions was. */
export const rescrub = internalMutation({
  args: { table: v.union(v.literal('historyMessages'), v.literal('historySessions')), cursor: v.union(v.string(), v.null()), limit: v.number(), dryRun: v.optional(v.boolean()) },
  returns: v.object({ scanned: v.number(), changed: v.number(), nextCursor: v.union(v.string(), v.null()) }),
  handler: async (ctx, { table, cursor, limit, dryRun }) => {
    const page = { cursor, limit };
    const dry = dryRun ?? false;
    if (table === 'historySessions')
      return rescrubPage(page, sessionsAfter(ctx), sessionCursor, (s) => LABEL_FIELDS.reduce((n, field) => n + (s[field]?.length ?? 0), s.searchText?.length ?? 0), (s) => scrubSession(ctx, s, dry));
    return rescrubPage(page, messagesAfter(ctx), messageCursor, (m) => m.text.length, async (m) => {
      const text = scrub(m.text);
      if (text === m.text) return false;
      if (!dry) await ctx.db.patch('historyMessages', m._id, { text });
      return true;
    });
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

export type Hit = { automated?: boolean; sessionId: Id<'historySessions'>; seq: number; role: 'user' | 'assistant'; at: number; text: string; title: string; project: string; source: string };

type Facets = { project?: string; kind?: string; outcome?: string; topic?: string };
const facetOk = (s: Doc<'historySessions'> | null, f: Facets) => !!s && (!f.kind || s.kind === f.kind) && (!f.outcome || s.outcome === f.outcome) && (!f.topic || s.topic === f.topic);

export async function searchHistory(ctx: QueryCtx, userId: Id<'users'>, a: Facets & { q: string; source?: string; limit?: number }): Promise<Hit[]> {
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
  const sessions = new Map<Id<'historySessions'>, Doc<'historySessions'> | null>();
  const out: Hit[] = [];
  for (const m of rows) {
    if (!sessions.has(m.sessionId)) sessions.set(m.sessionId, await ctx.db.get('historySessions', m.sessionId));
    const s = sessions.get(m.sessionId)!;
    if (facetOk(s, a)) out.push({ automated: s.automated, sessionId: m.sessionId, seq: m.seq, role: m.role, at: m.at, text: snippet(m.text, q), title: nameOf(s), project: m.project, source: m.source });
  }
  return out;
}

export type SessionHit = { sessionId: Id<'historySessions'>; title: string; project: string; source: string; summary?: string; kind?: string; outcome?: string; topic?: string; flagged?: boolean; endedAt: number };
export type ItemHit = { id: Id<'historyItems'>; sessionId: Id<'historySessions'>; seq: number; type: 'decision' | 'open'; text: string; state?: 'superseded' | 'resolved'; flagged?: boolean; project: string; topic?: string; at: number; title: string };

/** Sessions found by their summary or labels, and decisions or open work found by their words. */
export async function searchLabels(ctx: QueryCtx, userId: Id<'users'>, a: Facets & { q: string }) {
  const q = a.q.trim().slice(0, 200);
  if (q.length < 2) return { sessions: [] as SessionHit[], items: [] as ItemHit[] };
  const found = await ctx.db
    .query('historySessions')
    .withSearchIndex('search_labels', (s) => {
      let x = s.search('searchText', q).eq('userId', userId);
      if (a.project) x = x.eq('project', a.project);
      if (a.kind) x = x.eq('kind', a.kind);
      if (a.outcome) x = x.eq('outcome', a.outcome);
      if (a.topic) x = x.eq('topic', a.topic);
      return x;
    })
    .take(8);
  const rows = await ctx.db
    .query('historyItems')
    .withSearchIndex('search_items', (s) => {
      const x = s.search('text', q).eq('userId', userId);
      return a.project ? x.eq('project', a.project) : x;
    })
    .take(12);
  const items: ItemHit[] = [];
  for (const i of rows) {
    const s = await ctx.db.get('historySessions', i.sessionId);
    if (facetOk(s, a)) items.push({ id: i._id, sessionId: i.sessionId, seq: i.seq, type: i.type, text: i.text, state: i.state, flagged: i.flagged, project: i.project, topic: i.topic, at: i.at, title: nameOf(s!) });
  }
  return {
    sessions: found.map((s) => ({ sessionId: s._id, title: nameOf(s), project: s.project, source: s.source, summary: s.summary, kind: s.kind, outcome: s.outcome, topic: s.topic, flagged: s.flagged, endedAt: s.endedAt })),
    items,
  };
}

/** Text bytes a window may hold in each direction. A single message is always included, so a
 *  window never comes back empty while messages remain; the cursors say where the next one starts. */
const WINDOW_BYTES = 1024 * 1024;
const WINDOW_READ = 8;

/** Messages of a session in seq order, forward from `start` (up to `end`) or backward from `start`
 *  (down to `floor`), stopping once the byte budget is spent. Reads are small batches, so memory is bounded. */
async function windowRows(ctx: QueryCtx, sessionId: Id<'historySessions'>, bounds: { from: number; to: number }, backward: boolean) {
  const rows: Doc<'historyMessages'>[] = [];
  let bytes = 0;
  let edge = backward ? bounds.to : bounds.from;
  let full = false;
  while (!full && (backward ? edge > bounds.from : edge < bounds.to)) {
    const lo = backward ? bounds.from : edge;
    const hi = backward ? edge : bounds.to;
    const batch = await ctx.db
      .query('historyMessages')
      .withIndex('by_sessionId_and_seq', (q) => q.eq('sessionId', sessionId).gte('seq', lo).lt('seq', hi))
      .order(backward ? 'desc' : 'asc')
      .take(WINDOW_READ);
    if (!batch.length) break;
    for (const m of batch) {
      const size = new TextEncoder().encode(m.text).byteLength;
      if (rows.length && bytes + size > WINDOW_BYTES) {
        full = true;
        break;
      }
      rows.push(m);
      bytes += size;
      edge = backward ? m.seq : m.seq + 1;
    }
  }
  return rows;
}

/** A run of messages from one session, if it is the user's. `next` and `prev` are the sequence
 *  numbers where the following and the preceding window start, so a client pages by what came back. */
export async function sessionWindow(ctx: QueryCtx, userId: Id<'users'>, sessionId: Id<'historySessions'>, from: number, limit: number) {
  const s = await ctx.db.get('historySessions', sessionId);
  if (!s || s.userId !== userId) return null;
  const start = Math.max(0, from);
  const size = Math.min(Math.max(limit, 1), 200);
  const forward = await windowRows(ctx, sessionId, { from: start, to: start + size }, false);
  const next = forward.length ? forward[forward.length - 1].seq + 1 : start;
  const earlier = start > 0 ? await windowRows(ctx, sessionId, { from: Math.max(0, start - size), to: start }, true) : [];
  const prev = earlier.length ? earlier[earlier.length - 1].seq : start;
  const rows = forward;
  const items = await ctx.db.query('historyItems').withIndex('by_sessionId', (q) => q.eq('sessionId', sessionId)).take(20);
  const parent = s.parent ? await sessionBy(ctx, userId, s.source, s.parent) : null;
  const children = await ctx.db
    .query('historySessions')
    .withIndex('by_userId_and_parent', (q) => q.eq('userId', userId).eq('parent', s.sourceId))
    .filter((q) => q.eq(q.field('source'), s.source))
    .take(30);
  return {
    session: s,
    parent: parent ? { id: parent._id, title: nameOf(parent) } : null,
    children: children.map((c) => ({ id: c._id, title: nameOf(c), messages: c.messageCount })),
    from: start,
    next,
    prev,
    messages: rows.map((m) => ({ seq: m.seq, role: m.role, at: m.at, text: m.text })),
    items: items.map((i) => ({ type: i.type, seq: i.seq, text: i.text, state: i.state, flagged: i.flagged })),
  };
}

const hitV = v.object({
  automated: v.optional(v.boolean()),
  sessionId: v.id('historySessions'),
  seq: v.number(),
  role,
  at: v.number(),
  text: v.string(),
  title: v.string(),
  project: v.string(),
  source: v.string(),
});

const facetArgs = { project: v.optional(v.string()), kind: v.optional(v.string()), outcome: v.optional(v.string()), topic: v.optional(v.string()) };
const sessionHitV = v.object({ sessionId: v.id('historySessions'), title: v.string(), project: v.string(), source: v.string(), summary: v.optional(v.string()), kind: v.optional(v.string()), outcome: v.optional(v.string()), topic: v.optional(v.string()), flagged: v.optional(v.boolean()), endedAt: v.number() });
const itemHitV = v.object({ id: v.id('historyItems'), sessionId: v.id('historySessions'), seq: v.number(), type: v.union(v.literal('decision'), v.literal('open')), text: v.string(), state: v.optional(v.union(v.literal('superseded'), v.literal('resolved'))), flagged: v.optional(v.boolean()), project: v.string(), topic: v.optional(v.string()), at: v.number(), title: v.string() });

export const search = query({
  args: { q: v.string(), source: v.optional(v.string()), ...facetArgs },
  returns: v.object({ messages: v.array(hitV), sessions: v.array(sessionHitV), items: v.array(itemHitV) }),
  handler: async (ctx, a) => {
    const user = await requireUser(ctx);
    return { messages: await searchHistory(ctx, user._id, a), ...(await searchLabels(ctx, user._id, a)) };
  },
});

export const list = query({
  args: { paginationOpts: paginationOptsValidator, automated: v.optional(v.boolean()), ...facetArgs },
  handler: async (ctx, { paginationOpts, project, kind, outcome, topic, automated }) => {
    const user = await requireUser(ctx);
    const q = project
      ? ctx.db.query('historySessions').withIndex('by_userId_and_project_and_endedAt', (x) => x.eq('userId', user._id).eq('project', project))
      : ctx.db.query('historySessions').withIndex('by_userId_and_endedAt', (x) => x.eq('userId', user._id));
    return await q.order('desc').filter((x) => x.and(automated ? true : x.neq(x.field('automated'), true), kind ? x.eq(x.field('kind'), kind) : true, outcome ? x.eq(x.field('outcome'), outcome) : true, topic ? x.eq(x.field('topic'), topic) : true)).paginate(paginationOpts);
  },
});

/** What the map draws: sessions with their labels. Decisions and open work come separately, only when asked for. */
export const map = query({
  args: {},
  returns: v.array(v.object({ id: v.id('historySessions'), title: v.string(), project: v.string(), source: v.string(), topic: v.optional(v.string()), kind: v.optional(v.string()), outcome: v.optional(v.string()), flagged: v.optional(v.boolean()), endedAt: v.number(), messages: v.number() })),
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    return (await nodes(ctx, user._id)).map((n) => ({ id: n.sessionId, title: n.title, project: n.project, source: n.source, topic: n.topic, kind: n.kind, outcome: n.outcome, flagged: n.flagged, endedAt: n.endedAt, messages: n.messages }));
  },
});

/** Decisions and open work of one project (the map shows them per project to stay light). */
export const mapItems = query({
  args: { project: v.string() },
  returns: v.array(v.object({ id: v.id('historyItems'), session: v.id('historySessions'), type: v.union(v.literal('decision'), v.literal('open')), seq: v.number(), text: v.string(), state: v.optional(v.union(v.literal('superseded'), v.literal('resolved'))), flagged: v.optional(v.boolean()) })),
  handler: async (ctx, { project }) => {
    const user = await requireUser(ctx);
    const items = await ctx.db.query('historyItems').withIndex('by_userId_and_project_and_at', (q) => q.eq('userId', user._id).eq('project', project)).order('desc').take(1500);
    return items.map((i) => ({ id: i._id, session: i.sessionId, type: i.type, seq: i.seq, text: i.text.slice(0, 140), state: i.state, flagged: i.flagged }));
  },
});

/** Whether your history watcher has ever said it is on, and who labels your sessions. */
export const watcher = query({
  args: {},
  returns: v.union(v.null(), v.object({ at: v.number(), claude: v.boolean(), jev: v.boolean() })),
  handler: async (ctx) => (await requireUser(ctx)).historyWatch ?? null,
});

/** What you can filter by: kinds, outcomes and (within a project) topics, with counts. */
export const facets = query({
  args: { project: v.optional(v.string()) },
  returns: v.object({ kinds: v.array(v.string()), outcomes: v.array(v.string()), topics: v.array(v.string()) }),
  handler: async (ctx, { project }) => {
    const user = await requireUser(ctx);
    const rows = await nodes(ctx, user._id);
    const top = (f: (s: Doc<'historyNodes'>) => string | undefined, of = rows) => {
      const n = new Map<string, number>();
      for (const s of of) if (f(s)) n.set(f(s)!, (n.get(f(s)!) ?? 0) + 1);
      return [...n].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([k]) => k);
    };
    return { kinds: top((s) => s.kind), outcomes: top((s) => s.outcome), topics: top((s) => s.topic, rows.filter((s) => !project || s.project === project)) };
  },
});

/** Projects to filter by, busiest first. */
export const projects = query({
  args: {},
  returns: v.array(v.object({ name: v.string(), sessions: v.number() })),
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    const rows = await nodes(ctx, user._id);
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
      if (rows.length < 1000) {
        for (const i of await ctx.db.query('historyItems').withIndex('by_sessionId', (q) => q.eq('sessionId', s._id)).take(100)) await ctx.db.delete('historyItems', i._id);
        for (const n of await ctx.db.query('historyNodes').withIndex('by_sessionId', (q) => q.eq('sessionId', s._id)).take(5)) await ctx.db.delete('historyNodes', n._id);
        await ctx.db.delete('historySessions', s._id);
      }
    }
    if (sessions.length) await ctx.scheduler.runAfter(0, internal.history.clearBatch, { userId });
    return null;
  },
});

// ------------------------------------------------------------ export my data

/** The History tables a person's own export carries (convex/exports.ts). tests/purge-map.test.ts keeps this
 *  list equal to the tables the map says go in a personal export and belong to History. */
export const HISTORY_EXPORT = ['historySessions', 'historyMessages', 'historyItems'] as const;
export type HistoryExport = (typeof HISTORY_EXPORT)[number];
export const isHistoryExport = (table: string): table is HistoryExport => (HISTORY_EXPORT as readonly string[]).includes(table);

/**
 * One page of the signed-in person's own History, for their export. The walk starts at their user row
 * and goes down through their sessions, so it can only reach rows that are theirs; each row is checked
 * against their id as well. No workspace role, grant or key comes into it, as everywhere in this file.
 */
export async function exportHistoryPage(ctx: QueryCtx, user: Doc<'users'>, table: HistoryExport, cursor: string | null) {
  const rule = cascade[table].export;
  const hops = hopsFrom('users', table, exportable);
  if (!hops || 'skip' in rule) fail('bad_request', 'That table is not exported');
  const scope = `personal:${user._id}:${table}`;
  const never = rule.never;
  const page = await pageOf(walk(ctx.db as unknown as Db, hops, user, decodeCursor(cursor, scope), async () => true, async (row) => row.userId === user._id), async (step) => {
    if (step.row.userId !== user._id) return null;
    const row = without(step.row, never);
    return { value: row, chars: JSON.stringify(row).length };
  });
  return { rows: page.rows.map((r) => r.value), cursor: page.cursor && encodeCursor(scope, page.cursor) };
}
