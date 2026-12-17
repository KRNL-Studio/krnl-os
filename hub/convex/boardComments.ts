/* Comments on a board's cards (KOB-107): talk about a card beside the board, without changing what it says.
   A thread starts with a comment that names its card by the card's id inside board.json, so it stays on the
   card wherever the card goes. Replies name the comment that starts their thread. Anyone who may comment on
   boards there writes, replies, resolves and reopens; a comment is removed by whoever wrote it, an editor of
   the board or an admin, and removing the first comment of a thread removes the thread. */
import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { access, fail, isAdmin, memberOf, requireMember, type Level } from './lib/access';
import { findCard, replayBoard } from './lib/boardOps';
import { mentionIds, plain } from './lib/mentions';
import { directoryOf } from './lib/directory';
import { notify } from './lib/notify';

type Ctx = QueryCtx | MutationCtx;

/** How many comments a board shows. Past this the oldest are left out, and the list says so. */
export const MAX_BOARD_COMMENTS = 2000;
const MAX_BODY = 10_000;
const CARD_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** How many changes past the snapshot are read to name a card in an inbox item. */
const MAX_OPS_TO_NAME = 2000;
/** How many of a thread's comments are read to find who wrote in it. */
const MAX_THREAD_READ = 500;

/** A board `me` may reach at `need`. One they cannot see is answered as one that is not there. */
export async function commentableBoard(ctx: Ctx, me: Doc<'members'>, board: Doc<'boards'> | null, need: Level) {
  const ac = access(ctx, me);
  if (!board || board.archived || board.workspaceId !== me.workspaceId || !(await ac.can(board, 'boards', 'view')))
    fail('not_found', 'No such board');
  if (need !== 'view' && !(await ac.can(board, 'boards', need)))
    fail('forbidden', need === 'comment' ? 'You cannot comment on this board' : 'You cannot change this board');
  return board;
}

function bodyOf(body: string) {
  const text = body.trim();
  if (!text || text.length > MAX_BODY) fail('bad_request', 'Write a comment of 10,000 characters or less');
  return text;
}

export type BoardThread = {
  _id: Id<'boardComments'>;
  cardId: string;
  resolved: boolean;
  resolvedBy: string | null;
  comments: { _id: Id<'boardComments'>; body: string; author: string; at: number; canRemove: boolean }[];
};

/** A board's threads, oldest first, each with its replies in order, as the app and the agent API read them. */
export async function boardThreads(ctx: Ctx, me: Doc<'members'>, board: Doc<'boards'>) {
  const ac = access(ctx, me);
  const canEdit = await ac.can(board, 'boards', 'edit');
  const rows = await ctx.db
    .query('boardComments')
    .withIndex('by_boardId', (q) => q.eq('boardId', board._id))
    .order('desc')
    .take(MAX_BOARD_COMMENTS + 1);
  const truncated = rows.length > MAX_BOARD_COMMENTS;
  const kept = rows.slice(0, MAX_BOARD_COMMENTS).reverse();
  const names = new Map<Id<'members'>, string>();
  const nameOf = async (id: Id<'members'>) => {
    if (!names.has(id)) names.set(id, (await ctx.db.get('members', id))?.name ?? 'Former member');
    return names.get(id)!;
  };
  const threads = new Map<Id<'boardComments'>, BoardThread>();
  for (const c of kept) {
    const comment = {
      _id: c._id,
      body: c.body,
      author: await nameOf(c.by),
      at: c._creationTime,
      canRemove: c.by === me._id || canEdit || isAdmin(me),
    };
    if (!c.threadId) {
      threads.set(c._id, {
        _id: c._id,
        cardId: c.cardId,
        resolved: c.resolvedAt !== undefined,
        resolvedBy: c.resolvedBy ? await nameOf(c.resolvedBy) : null,
        comments: [comment],
      });
    } else threads.get(c.threadId)?.comments.push(comment);
  }
  return { threads: [...threads.values()], truncated, canComment: await ac.can(board, 'boards', 'comment') };
}

/** What a card is called in an inbox item: the first words on it, as the canvas names it (cardName). */
async function cardNameOf(ctx: MutationCtx, board: Doc<'boards'>, cardId: string) {
  const later = await ctx.db
    .query('boardOps')
    .withIndex('by_boardId', (q) => q.eq('boardId', board._id).gt('_creationTime', board.snapshotAt))
    .take(MAX_OPS_TO_NAME);
  try {
    const hit = findCard(replayBoard(board.board, later.map((o) => o.op)), cardId);
    for (const part of (hit?.card.components ?? []) as { text?: unknown; title?: unknown }[]) {
      const words = [part.text, part.title].find((x) => typeof x === 'string' && x.trim()) as string | undefined;
      if (words) return words.trim().split('\n')[0].slice(0, 60);
    }
  } catch {
    // A board too long to replay still gets its notice, without the card's words.
  }
  return 'Untitled card';
}

/** Tell people about a comment (KOB-156): whoever it @mentions, and on a reply everyone else who wrote in the
 *  thread. Only people who can see the board hear of it, and `notify` leaves out the writer. */
async function tellPeople(ctx: MutationCtx, me: Doc<'members'>, board: Doc<'boards'>, comment: Doc<'boardComments'>) {
  const names = new Map<string, string>();
  const mentioned: Doc<'members'>[] = [];
  const directory = await directoryOf(ctx, me);
  for (const raw of mentionIds(comment.body)) {
    const id = ctx.db.normalizeId('members', raw);
    const m = id ? await ctx.db.get('members', id) : null;
    // Someone hidden from a guest stays an id in the text, named to no one and told nothing (messages.ts, mentionsIn).
    if (m && m.workspaceId === board.workspaceId && (!directory || (await directory(m)))) {
      names.set(m._id, m.name);
      mentioned.push(m);
    }
  }
  const writers = new Set<Id<'members'>>();
  if (comment.threadId) {
    const start = await ctx.db.get('boardComments', comment.threadId);
    if (start) writers.add(start.by);
    const replies = await ctx.db
      .query('boardComments')
      .withIndex('by_threadId', (q) => q.eq('threadId', comment.threadId))
      .take(MAX_THREAD_READ);
    for (const r of replies) writers.add(r.by);
  }
  const heard: { to: Doc<'members'>; kind: 'mention' | 'comment' }[] = mentioned.map((to) => ({ to, kind: 'mention' }));
  for (const id of writers) {
    const to = mentioned.some((m) => m._id === id) ? null : await ctx.db.get('members', id);
    if (to) heard.push({ to, kind: 'comment' });
  }
  let title: string | null = null;
  for (const { to, kind } of heard) {
    if (to._id === me._id || !(await access(ctx, to).can(board, 'boards', 'view'))) continue;
    title ??= `${board.name}: ${await cardNameOf(ctx, board, comment.cardId)}`;
    await notify(ctx, to._id, {
      workspaceId: board.workspaceId,
      kind,
      actorId: me._id,
      title,
      preview: plain(comment.body, names),
      boardId: board._id,
      cardId: comment.cardId,
      boardCommentId: comment._id,
    });
  }
}

/** A removed comment takes its inbox items with it: their previews quote it. */
async function dropNotices(ctx: MutationCtx, commentId: Id<'boardComments'>) {
  for (;;) {
    const items = await ctx.db
      .query('notifications')
      .withIndex('by_boardCommentId', (q) => q.eq('boardCommentId', commentId))
      .take(200);
    if (!items.length) return;
    for (const n of items) await ctx.db.delete('notifications', n._id);
  }
}

/** Start a thread on a card. */
export async function commentOnCard(
  ctx: MutationCtx,
  me: Doc<'members'>,
  board: Doc<'boards'>,
  cardId: string,
  body: string,
) {
  if (!CARD_ID.test(cardId)) fail('bad_request', 'cardId must be the id of a card on the board');
  await commentableBoard(ctx, me, board, 'comment');
  const id = await ctx.db.insert('boardComments', {
    workspaceId: board.workspaceId,
    boardId: board._id,
    cardId,
    body: bodyOf(body),
    by: me._id,
  });
  await tellPeople(ctx, me, board, (await ctx.db.get('boardComments', id))!);
  return id;
}

/** The comment that starts a thread, and its board, for `me` at `need`. */
export async function threadFor(ctx: Ctx, me: Doc<'members'>, threadId: Id<'boardComments'>, need: Level) {
  const start = await ctx.db.get('boardComments', threadId);
  if (!start || start.workspaceId !== me.workspaceId || start.threadId) fail('not_found', 'No such comment thread');
  const board = await commentableBoard(ctx, me, await ctx.db.get('boards', start.boardId), need);
  return { start, board };
}

/** Reply in a thread. A reply to a resolved thread opens it again: there is more to say. */
export async function replyInThread(ctx: MutationCtx, me: Doc<'members'>, threadId: Id<'boardComments'>, body: string) {
  const { start, board } = await threadFor(ctx, me, threadId, 'comment');
  const id = await ctx.db.insert('boardComments', {
    workspaceId: start.workspaceId,
    boardId: start.boardId,
    cardId: start.cardId,
    threadId: start._id,
    body: bodyOf(body),
    by: me._id,
  });
  if (start.resolvedAt !== undefined)
    await ctx.db.patch('boardComments', start._id, { resolvedAt: undefined, resolvedBy: undefined });
  await tellPeople(ctx, me, board, (await ctx.db.get('boardComments', id))!);
  return id;
}

export async function resolveThread(
  ctx: MutationCtx,
  me: Doc<'members'>,
  threadId: Id<'boardComments'>,
  resolved: boolean,
) {
  const { start } = await threadFor(ctx, me, threadId, 'comment');
  if (resolved === (start.resolvedAt !== undefined)) return;
  await ctx.db.patch(
    'boardComments',
    start._id,
    resolved ? { resolvedAt: Date.now(), resolvedBy: me._id } : { resolvedAt: undefined, resolvedBy: undefined },
  );
}

/** Remove a comment: its writer's, or anyone's for an editor of the board or an admin. The first comment of a
 *  thread takes its replies with it. */
export async function removeBoardComment(ctx: MutationCtx, me: Doc<'members'>, commentId: Id<'boardComments'>) {
  const c = await ctx.db.get('boardComments', commentId);
  if (!c || c.workspaceId !== me.workspaceId) fail('not_found', 'No such comment');
  const board = await commentableBoard(ctx, me, await ctx.db.get('boards', c.boardId), 'comment');
  if (c.by !== me._id && !isAdmin(me) && !(await access(ctx, me).can(board, 'boards', 'edit')))
    fail('forbidden', 'You can only remove your own comment');
  if (!c.threadId) {
    for (;;) {
      const replies = await ctx.db
        .query('boardComments')
        .withIndex('by_threadId', (q) => q.eq('threadId', c._id))
        .take(200);
      if (!replies.length) break;
      for (const r of replies) {
        await dropNotices(ctx, r._id);
        await ctx.db.delete('boardComments', r._id);
      }
    }
  }
  await dropNotices(ctx, c._id);
  await ctx.db.delete('boardComments', c._id);
}

const thread = v.object({
  _id: v.id('boardComments'),
  cardId: v.string(),
  resolved: v.boolean(),
  resolvedBy: v.union(v.string(), v.null()),
  comments: v.array(
    v.object({
      _id: v.id('boardComments'),
      body: v.string(),
      author: v.string(),
      at: v.number(),
      canRemove: v.boolean(),
    }),
  ),
});

export const list = query({
  args: { boardId: v.id('boards') },
  returns: v.union(v.null(), v.object({ threads: v.array(thread), truncated: v.boolean(), canComment: v.boolean() })),
  handler: async (ctx, { boardId }) => {
    const board = await ctx.db.get('boards', boardId);
    if (!board) return null;
    const me = await memberOf(ctx, board.workspaceId);
    if (!me || board.archived || !(await access(ctx, me).can(board, 'boards', 'view'))) return null;
    return await boardThreads(ctx, me, board);
  },
});

export const add = mutation({
  args: { boardId: v.id('boards'), cardId: v.string(), body: v.string() },
  returns: v.id('boardComments'),
  handler: async (ctx, a) => {
    const board = await ctx.db.get('boards', a.boardId);
    if (!board) fail('not_found', 'No such board');
    return await commentOnCard(ctx, await requireMember(ctx, board.workspaceId), board, a.cardId, a.body);
  },
});

/** The member a thread's or comment's caller is, in the workspace the comment is in. */
async function callerFor(ctx: MutationCtx, commentId: Id<'boardComments'>) {
  const c = await ctx.db.get('boardComments', commentId);
  if (!c) fail('not_found', 'No such comment');
  return await requireMember(ctx, c.workspaceId);
}

export const reply = mutation({
  args: { threadId: v.id('boardComments'), body: v.string() },
  returns: v.id('boardComments'),
  handler: async (ctx, a) => await replyInThread(ctx, await callerFor(ctx, a.threadId), a.threadId, a.body),
});

export const resolve = mutation({
  args: { threadId: v.id('boardComments'), resolved: v.boolean() },
  returns: v.null(),
  handler: async (ctx, a) => {
    await resolveThread(ctx, await callerFor(ctx, a.threadId), a.threadId, a.resolved);
    return null;
  },
});

export const remove = mutation({
  args: { commentId: v.id('boardComments') },
  returns: v.null(),
  handler: async (ctx, a) => {
    await removeBoardComment(ctx, await callerFor(ctx, a.commentId), a.commentId);
    return null;
  },
});
