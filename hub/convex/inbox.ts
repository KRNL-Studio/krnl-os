import { v } from 'convex/values';
import type { Infer } from 'convex/values';
import { internalMutation, mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import schema from './schema';
import { access, fail, memberOf, requireMember } from './lib/access';
import { takeVisible } from './lib/scan';
import { live } from './lib/sessionRoute';
import { BULK_LIMIT, formOf, isOlder, isSnoozed, OPEN_LIMIT, SNOOZE_LIMIT_MS } from '../shared/inbox';

/** Where an item came from. Items with the same key are one row in the inbox, and one dot in the badge. */
const source = v.object({
  key: v.string(),
  kind: v.union(v.literal('form'), v.literal('issue'), v.literal('agent'), v.literal('thread'), v.literal('channel'), v.literal('doc'), v.literal('board'), v.literal('item')),
  name: v.string(),
});

const item = v.object({
  n: schema.doc('notifications'),
  actor: v.optional(v.object({ name: v.string(), kind: v.union(v.literal('human'), v.literal('agent')) })),
  projectId: v.optional(v.id('projects')),
  // The thread to open for a message: its root, even when the message is a reply.
  threadId: v.optional(v.id('messages')),
  source,
  // A question that has waited a week with nothing happening: listed apart, and not in the badge.
  older: v.boolean(),
});

/** How many unread items the badge looks at. */
const PAGE = 500;

/** How many rows a listing reads while it looks for ones it can show. Snoozed and refused rows are
 *  skipped without using up the page, but a person with thousands of them still gets an answer. */
const BUDGET = 2000;

/** Open notifications nobody has read yet, newest first. */
function unread(ctx: QueryCtx | MutationCtx, recipientId: Id<'members'>) {
  return ctx.db
    .query('notifications')
    .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', recipientId).eq('doneAt', undefined))
    .order('desc')
    .filter((q) => q.eq(q.field('readAt'), undefined));
}

/** The caller's open items, newest first. The index is on the recipient, and a member belongs to one
 *  workspace, so this is only ever the caller's items in the workspace they named. */
function open(ctx: QueryCtx | MutationCtx, recipientId: Id<'members'>) {
  return ctx.db
    .query('notifications')
    .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', recipientId).eq('doneAt', undefined))
    .order('desc');
}

/** Documents many items share (people, channels, issues), read once per call. */
function lookups(ctx: QueryCtx) {
  const memo = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    if (!memo.has(key)) memo.set(key, load());
    return memo.get(key) as Promise<T>;
  };
  return {
    member: (id: Id<'members'>) => once(id, () => ctx.db.get('members', id)),
    issue: (id: Id<'issues'>) => once(id, () => ctx.db.get('issues', id)),
    channel: (id: Id<'channels'>) => once(id, () => ctx.db.get('channels', id)),
    doc: (id: Id<'docs'>) => once(id, () => ctx.db.get('docs', id)),
    board: (id: Id<'boards'>) => once(id, () => ctx.db.get('boards', id)),
    message: (id: Id<'messages'>) => once(id, () => ctx.db.get('messages', id)),
  };
}

/**
 * What an item is, and where it came from. One place decides this, for the list and the badge both,
 * so the rows on screen and the number on the sidebar cannot disagree.
 *
 * The source is what a person would say it was about: a form, an issue, an agent, a thread, a channel.
 * A form comes first (its responses are not about anything else), then an issue, then an agent, then
 * where a message was said. A question never shares a row with other kinds: it needs an answer, and a
 * routine report on top would hide it.
 */
async function describe(look: ReturnType<typeof lookups>, n: Doc<'notifications'>) {
  const actor = n.actorId ? await look.member(n.actorId) : null;
  const issue = n.issueId ? await look.issue(n.issueId) : null;
  const channel = n.channelId ? await look.channel(n.channelId) : null;
  const message = n.messageId ? await look.message(n.messageId) : null;
  const doc = n.docId ? await look.doc(n.docId) : null;
  const board = n.boardId ? await look.board(n.boardId) : null;
  const via = !channel && message ? await look.channel(message.channelId) : channel;

  const form = formOf(n);
  let from: Infer<typeof source>;
  if (form !== null) from = { key: `form:${form}`, kind: 'form', name: form };
  else if (n.issueId) from = { key: `issue:${n.issueId}`, kind: 'issue', name: issue?.title ?? n.title };
  else if (n.boardId) from = { key: `board:${n.boardId}:${n.cardId}`, kind: 'board', name: n.title };
  else if (actor?.kind === 'agent') from = { key: `agent:${actor._id}`, kind: 'agent', name: actor.name };
  else if (message?.parentId) from = { key: `thread:${message.parentId}`, kind: 'thread', name: `Thread in #${via?.name ?? 'chat'}` };
  else if (via) from = { key: `channel:${via._id}`, kind: 'channel', name: `#${via.name}` };
  else if (n.docId) from = { key: `doc:${n.docId}`, kind: 'doc', name: doc?.title ?? n.title };
  else from = { key: `item:${n._id}`, kind: 'item', name: n.title };
  if (n.kind === 'question') from = { ...from, key: `${from.key}:question` };

  let projectId: Id<'projects'> | undefined;
  if (issue) projectId = issue.projectId;
  else if (channel) projectId = channel.projectId;
  else if (doc) projectId = doc.projectId;
  else if (board) projectId = board.projectId;
  // A notice for several issues (KOB-52) opens where the first is; its reader can see each (seesNotice).
  else if (n.issueIds?.length) projectId = (await look.issue(n.issueIds[0]))?.projectId;
  return {
    n,
    actor: actor ? { name: actor.name, kind: actor.kind } : undefined,
    projectId,
    threadId: message ? (message.parentId ?? message._id) : undefined,
    source: from,
  };
}

/** Items from `rows`, newest first, that the caller can still see and `also` accepts. Items about what is
 *  now in a folder they cannot reach are skipped as the walk goes, so they never use up the page. */
async function visible(ctx: QueryCtx, me: Doc<'members'>, rows: AsyncIterable<Doc<'notifications'>>, limit: number, also: (n: Doc<'notifications'>) => boolean) {
  const ac = access(ctx, me);
  const { rows: found } = await takeVisible(rows, limit, async (n) => also(n) && (await ac.seesNotice(n)), BUDGET);
  return found;
}

/** What needs me: open items first, newest first, each with the source it came from. Done items on request.
 *  Nothing about what is now in a folder I cannot see. A snoozed item is not here until its time has passed. */
export const list = query({
  args: { workspaceId: v.id('workspaces'), done: v.optional(v.boolean()) },
  returns: v.array(item),
  handler: async (ctx, { workspaceId, done }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return [];
    const now = Date.now();
    const look = lookups(ctx);
    const rows = done
      ? await visible(
          ctx,
          me,
          ctx.db
            .query('notifications')
            .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', me._id).gt('doneAt', 0))
            .order('desc'),
          100,
          () => true,
        )
      : await visible(ctx, me, open(ctx, me._id), OPEN_LIMIT, (n) => !isSnoozed(n, now));
    const out = [];
    for (const n of rows) out.push({ ...(await describe(look, n)), older: !done && isOlder(n, now) });
    return out;
  },
});

/** What I have put off, soonest first. They are still mine and still open: they come back by themselves. */
export const snoozed = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.array(item),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return [];
    const now = Date.now();
    const rows = await visible(ctx, me, open(ctx, me._id), OPEN_LIMIT, (n) => isSnoozed(n, now));
    const look = lookups(ctx);
    const out = [];
    for (const n of rows.sort((a, b) => a.snoozedUntil! - b.snoozedUntil!)) out.push({ ...(await describe(look, n)), older: false });
    return out;
  },
});

/** The number the badge shows: how many rows of the inbox have something unread. Items from one source are
 *  one row, snoozed items are not here, and neither are questions that have gone stale. It looks only at
 *  unread items, so a long run of read ones cannot hide a new one. */
export const unreadCount = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.number(),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return 0;
    const now = Date.now();
    const look = lookups(ctx);
    const rows = await visible(ctx, me, unread(ctx, me._id), PAGE, (n) => !isSnoozed(n, now));
    const sources = new Set<string>();
    for (const n of rows) if (!isOlder(n, now)) sources.add((await describe(look, n)).source.key);
    return sources.size;
  },
});

/** How many questions wait on me: open, not snoozed and not moved to Older. The sidebar's Inbox count is orange
 *  while this is above nought, and grey when only FYI items are unread (docs/design/kernel-ui-spec.md 2.4). */
export const waitingCount = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.number(),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return 0;
    const now = Date.now();
    const rows = await visible(ctx, me, open(ctx, me._id), PAGE, (n) => n.kind === 'question' && !isSnoozed(n, now) && !isOlder(n, now));
    return rows.length;
  },
});

/** A live session sees its own and shared notices. A notice is shared once its session goes quiet. */
export function noticeVisibility(ctx: QueryCtx, me: Doc<'members'>, session?: Id<'liveSessions'>) {
  const ac = access(ctx, me);
  const elsewhere = new Map<Id<'liveSessions'>, Promise<boolean>>();
  return async (n: Doc<'notifications'>) => {
    if (session && n.sessionId && n.sessionId !== session) {
      const id = n.sessionId;
      if (!elsewhere.has(id)) elsewhere.set(id, live(ctx, me._id, id).then(Boolean));
      if (await elsewhere.get(id)) return false;
    }
    return ac.seesNotice(n);
  };
}

async function mine(ctx: MutationCtx, id: Id<'notifications'>): Promise<Doc<'notifications'>> {
  const n = await ctx.db.get('notifications', id);
  if (!n) fail('not_found', 'Already gone');
  const me = await requireMember(ctx, n.workspaceId);
  if (n.recipientId !== me._id) fail('forbidden', 'Not yours');
  if (!(await noticeVisibility(ctx, me)(n))) fail('not_found', 'Already gone');
  return n;
}

export const markRead = mutation({
  args: { id: v.id('notifications') },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const n = await mine(ctx, id);
    if (!n.readAt) await ctx.db.patch('notifications', id, { readAt: Date.now() });
    return null;
  },
});

export const setDone = mutation({
  args: { id: v.id('notifications'), done: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { id, done }) => {
    await mine(ctx, id);
    await ctx.db.patch('notifications', id, done ? { doneAt: Date.now(), readAt: Date.now(), snoozedUntil: undefined } : { doneAt: undefined });
    return null;
  },
});

/** How long after moving items to Done they can still be moved back in one go. */
const UNDO_MS = 10 * 60_000;

/** Move one item to Done, stamped with `at`. An unread item is read at the same moment, so
 *  restoreDone can tell which ones to make unread again. A snooze it was under ends. */
async function moveToDone(ctx: MutationCtx, n: Doc<'notifications'>, at: number) {
  await ctx.db.patch('notifications', n._id, { doneAt: at, readAt: n.readAt ?? at, snoozedUntil: undefined });
}

/** Move up to 200 of the caller's items to Done at once: a group, or the list as the page showed it.
 *  Only the ids named move, so what was not on the page (snoozed, older, arrived since) stays open.
 *  Returns the stamp to pass to restoreDone to undo it. */
export const markManyDone = mutation({
  args: { workspaceId: v.id('workspaces'), ids: v.array(v.id('notifications')) },
  returns: v.number(),
  handler: async (ctx, { workspaceId, ids }) => (await markManyDoneFor(ctx, await requireMember(ctx, workspaceId), ids)).at,
});

/** markManyDone for the app and the agent API's done: the stamp to undo it by, and how many moved. */
export async function markManyDoneFor(ctx: MutationCtx, me: Doc<'members'>, ids: Id<'notifications'>[], session?: Id<'liveSessions'>) {
  if (ids.length > BULK_LIMIT) fail('bad_request', `At most ${BULK_LIMIT} items at once`);
  const at = Date.now();
  const seesNotice = noticeVisibility(ctx, me, session);
  let moved = 0;
  for (const id of ids) {
    const n = await ctx.db.get('notifications', id);
    if (n && n.recipientId === me._id && !n.doneAt && (await seesNotice(n))) {
      await moveToDone(ctx, n, at);
      moved++;
    }
  }
  return { at, moved };
}

/** Move up to 200 of the caller's items from Done back to open (KOB-52): the ones ticked on the Done tab.
 *  Items that are not the caller's, or not done, are left alone. */
export const reopenMany = mutation({
  args: { workspaceId: v.id('workspaces'), ids: v.array(v.id('notifications')) },
  returns: v.number(),
  handler: async (ctx, { workspaceId, ids }) => await reopenManyFor(ctx, await requireMember(ctx, workspaceId), ids),
});

/** reopenMany for the app and the agent API's done with done: false. Returns how many moved back. */
export async function reopenManyFor(ctx: MutationCtx, me: Doc<'members'>, ids: Id<'notifications'>[], session?: Id<'liveSessions'>) {
  if (ids.length > BULK_LIMIT) fail('bad_request', `At most ${BULK_LIMIT} items at once`);
  const seesNotice = noticeVisibility(ctx, me, session);
  let moved = 0;
  for (const id of new Set(ids)) {
    const n = await ctx.db.get('notifications', id);
    if (n && n.recipientId === me._id && n.doneAt && (await seesNotice(n))) {
      await ctx.db.patch('notifications', id, { doneAt: undefined });
      moved++;
    }
  }
  return moved;
}

/** Mark up to 200 of the caller's items read at once. */
export const markManyRead = mutation({
  args: { workspaceId: v.id('workspaces'), ids: v.array(v.id('notifications')) },
  returns: v.null(),
  handler: async (ctx, { workspaceId, ids }) => {
    const me = await requireMember(ctx, workspaceId);
    if (ids.length > BULK_LIMIT) fail('bad_request', `At most ${BULK_LIMIT} items at once`);
    const now = Date.now();
    for (const id of ids) {
      const n = await ctx.db.get('notifications', id);
      if (n && n.recipientId === me._id && !n.readAt) await ctx.db.patch('notifications', id, { readAt: now });
    }
    return null;
  },
});

/** Undo markManyDone: move the caller's items stamped `at` back to open, and make the ones that were
 *  unread unread again. Works through up to 200 a call and returns true when more remain. Only
 *  recent stamps count, so this stays an undo. */
export const restoreDone = mutation({
  args: { workspaceId: v.id('workspaces'), at: v.number() },
  returns: v.boolean(),
  handler: async (ctx, { workspaceId, at }) => {
    const me = await requireMember(ctx, workspaceId);
    if (Date.now() - at > UNDO_MS) fail('bad_request', 'Too late to undo. Move items back from the Done tab.');
    const { rows, truncated } = await takeVisible(
      ctx.db.query('notifications').withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', me._id).eq('doneAt', at)),
      BULK_LIMIT,
      noticeVisibility(ctx, me),
    );
    for (const n of rows) {
      await ctx.db.patch(
        'notifications',
        n._id,
        n.readAt === at ? { doneAt: undefined, readAt: undefined } : { doneAt: undefined },
      );
    }
    return truncated;
  },
});

/**
 * Put up to 200 of the caller's open items away until `until`. They leave the list and the badge, and
 * come back by themselves, unread, so a read one is a reminder too. Items that are not the caller's, and
 * ones already in Done, are left alone. Returns how many were snoozed.
 *
 * The state is on the item, which has one recipient, so a snooze is that person's alone. A scheduled
 * `wake` ends it at `until`, so a page that is open hears about it; the listings also treat a snooze that
 * has run out as over, so nothing waits on the schedule.
 */
export const snooze = mutation({
  args: { workspaceId: v.id('workspaces'), ids: v.array(v.id('notifications')), until: v.number() },
  returns: v.number(),
  handler: async (ctx, { workspaceId, ids, until }) => {
    const me = await requireMember(ctx, workspaceId);
    if (ids.length > BULK_LIMIT) fail('bad_request', `At most ${BULK_LIMIT} items at once`);
    const now = Date.now();
    if (!(until > now)) fail('bad_request', 'Snooze until a time in the future');
    if (until - now > SNOOZE_LIMIT_MS) fail('bad_request', 'Snooze for a year at most');
    const asleep: Id<'notifications'>[] = [];
    for (const id of new Set(ids)) {
      const n = await ctx.db.get('notifications', id);
      if (!n || n.recipientId !== me._id || n.doneAt) continue;
      await ctx.db.patch('notifications', id, { snoozedUntil: until, returnedAt: undefined, readAt: undefined });
      asleep.push(id);
    }
    if (asleep.length) await ctx.scheduler.runAt(until, internal.inbox.wake, { ids: asleep });
    return asleep.length;
  },
});

/** Bring up to 200 snoozed items back now. Like `wake`, it counts as a return, so a question's week starts again. */
export const unsnooze = mutation({
  args: { workspaceId: v.id('workspaces'), ids: v.array(v.id('notifications')) },
  returns: v.null(),
  handler: async (ctx, { workspaceId, ids }) => {
    const me = await requireMember(ctx, workspaceId);
    if (ids.length > BULK_LIMIT) fail('bad_request', `At most ${BULK_LIMIT} items at once`);
    const now = Date.now();
    for (const id of new Set(ids)) {
      const n = await ctx.db.get('notifications', id);
      if (n && n.recipientId === me._id && n.snoozedUntil !== undefined) await ctx.db.patch('notifications', id, { snoozedUntil: undefined, returnedAt: now });
    }
    return null;
  },
});

/** End the snooze of items whose time has come (scheduled by `snooze`). Writing the item is what tells an open
 *  page to look again. An item snoozed again for later, brought back early or finished meanwhile is left as it is. */
export const wake = internalMutation({
  args: { ids: v.array(v.id('notifications')) },
  returns: v.null(),
  handler: async (ctx, { ids }) => {
    const now = Date.now();
    for (const id of ids) {
      const n = await ctx.db.get('notifications', id);
      if (n && n.snoozedUntil !== undefined && n.snoozedUntil <= now) await ctx.db.patch('notifications', id, { snoozedUntil: undefined, returnedAt: n.snoozedUntil });
    }
    return null;
  },
});
