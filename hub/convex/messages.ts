import { v } from 'convex/values';
import { paginationOptsValidator, paginationResultValidator } from 'convex/server';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import schema, { messageKind } from './schema';
import { access, assertCanAt, atLeast, fail, isAdmin, memberOf, permsAt, requireMember, widens } from './lib/access';
import { mentionIds, plain } from './lib/mentions';
import { notify } from './lib/notify';
import { onAgentAddressed } from './lib/agentHooks';
import { noteReply } from './lib/threads';

const author = v.object({
  _id: v.id('members'),
  name: v.string(),
  kind: v.union(v.literal('human'), v.literal('agent')),
  avatarUrl: v.optional(v.string()),
});

const item = v.object({
  message: schema.doc('messages'),
  author,
  // Everyone mentioned, so the client can render @Name without another query.
  names: v.record(v.string(), v.string()),
});

type Cache = { authors: Map<string, ReturnType<typeof authorOf>>; names: Map<string, Promise<string | null>> };
const newCache = (): Cache => ({ authors: new Map(), names: new Map() });

async function authorOf(ctx: QueryCtx, id: Id<'members'>) {
  const m = await ctx.db.get('members', id);
  const user = m?.userId ? await ctx.db.get('users', m.userId) : null;
  return { _id: id, name: m?.name ?? 'Someone', kind: m?.kind ?? ('human' as const), avatarUrl: user?.avatarUrl };
}

/** Everyone in a page is looked up once, however many messages they wrote or were mentioned in. */
async function namesFor(ctx: QueryCtx, ids: string[], cache: Cache) {
  const out: Record<string, string> = {};
  for (const id of ids) {
    if (!cache.names.has(id)) {
      const mid = ctx.db.normalizeId('members', id);
      cache.names.set(id, mid ? ctx.db.get('members', mid).then((m) => m?.name ?? null) : Promise.resolve(null));
    }
    const name = await cache.names.get(id)!;
    if (name) out[id] = name;
  }
  return out;
}

async function enrich(ctx: QueryCtx, message: Doc<'messages'>, cache: Cache) {
  let author = cache.authors.get(message.authorId);
  if (!author) cache.authors.set(message.authorId, (author = authorOf(ctx, message.authorId)));
  return { message, author: await author, names: await namesFor(ctx, message.mentions, cache) };
}

/** Read access to a channel for the signed-in user, or null. */
async function readable(ctx: QueryCtx, channelId: Id<'channels'>) {
  const channel = await ctx.db.get('channels', channelId);
  if (!channel) return null;
  const me = await memberOf(ctx, channel.workspaceId);
  if (!me) return null;
  const p = await permsAt(ctx, me, channel);
  return atLeast(p.chat, 'view') ? { channel, me, perms: p } : null;
}

/** Top-level messages, newest first, a page at a time. */
export const list = query({
  args: { channelId: v.id('channels'), paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(item),
  handler: async (ctx, { channelId, paginationOpts }) => {
    const r = await readable(ctx, channelId);
    if (!r) return { page: [], isDone: true, continueCursor: '' };
    const res = await ctx.db
      .query('messages')
      .withIndex('by_channelId_and_parentId', (q) => q.eq('channelId', channelId).eq('parentId', undefined))
      .order('desc')
      .paginate(paginationOpts);
    const cache = newCache();
    const page = [];
    for (const m of res.page) page.push(await enrich(ctx, m, cache));
    return { ...res, page };
  },
});

/** Replies shown at first, and added each time "load earlier replies" is pressed. */
const THREAD_PAGE = 200;

/** A thread: the root and its newest replies, oldest first. `hasEarlier` says older replies exist. */
export const thread = query({
  args: { rootId: v.id('messages'), limit: v.optional(v.number()) },
  returns: v.union(v.null(), v.object({ root: item, replies: v.array(item), hasEarlier: v.boolean() })),
  handler: async (ctx, { rootId, limit }) => {
    const root = await ctx.db.get('messages', rootId);
    if (!root || !(await readable(ctx, root.channelId))) return null;
    const size = Math.min(Math.max(Math.floor(limit ?? THREAD_PAGE), 1), 2000);
    const rows = await ctx.db
      .query('messages')
      .withIndex('by_parentId', (q) => q.eq('parentId', rootId))
      .order('desc')
      .take(size + 1);
    const cache = newCache();
    const replies = [];
    for (const m of rows.slice(0, size).reverse()) replies.push(await enrich(ctx, m, cache));
    return { root: await enrich(ctx, root, cache), replies, hasEarlier: rows.length > size };
  },
});

export const channel = query({
  args: { channelId: v.id('channels') },
  returns: v.union(v.null(), v.object({ channel: schema.doc('channels'), canPost: v.boolean() })),
  handler: async (ctx, { channelId }) => {
    const r = await readable(ctx, channelId);
    return r ? { channel: r.channel, canPost: atLeast(r.perms.chat, 'comment') } : null;
  },
});

export type PostArgs = {
  channelId: Id<'channels'>;
  body: string;
  parentId?: Id<'messages'>;
  kind?: Doc<'messages'>['kind'];
  needsReply?: boolean;
  issueId?: Id<'issues'>;
  runId?: Id<'runs'>;
};

/** Post as a member — a person from the browser, or an agent over the API.
 *  Permission is checked here, so every caller gets the same rules. */
export async function post(ctx: MutationCtx, me: Doc<'members'>, a: PostArgs): Promise<Id<'messages'>> {
  const channel = await ctx.db.get('channels', a.channelId);
  if (!channel || channel.workspaceId !== me.workspaceId) fail('not_found', 'No such channel');
  await assertCanAt(ctx, me, channel, 'chat', 'comment', 'channel');
  // A post about an issue goes nowhere wider than the issue: its words would reach people its folder keeps out.
  if (a.issueId) {
    const issue = await ctx.db.get('issues', a.issueId);
    const ac = access(ctx, me);
    if (!issue || issue.workspaceId !== me.workspaceId || !(await ac.open(issue.folderId))) fail('not_found', 'No such issue');
    if (widens(await ac.folders(), issue.folderId, channel.folderId)) {
      fail('bad_request', 'That issue is in a folder fewer people can see than this channel. Post about it in a channel in its folder, or comment on the issue.');
    }
  }
  const body = a.body.trim();
  if (!body) fail('bad_request', 'Say something first');
  if (body.length > 20000) fail('bad_request', 'That message is too long');

  let root: Doc<'messages'> | null = null;
  if (a.parentId) {
    root = await ctx.db.get('messages', a.parentId);
    if (!root || root.channelId !== a.channelId) fail('not_found', 'No such thread');
    if (root.parentId) root = await ctx.db.get('messages', root.parentId); // threads are one level deep
  }

  // Only people and agents in this workspace can be mentioned.
  const mentions: Id<'members'>[] = [];
  const names = new Map<string, string>();
  for (const raw of mentionIds(body)) {
    const id = ctx.db.normalizeId('members', raw);
    const m = id ? await ctx.db.get('members', id) : null;
    if (m && m.workspaceId === me.workspaceId && !m.removed) {
      mentions.push(m._id);
      names.set(m._id, m.name);
    }
  }

  const now = Date.now();
  const id = await ctx.db.insert('messages', {
    workspaceId: me.workspaceId,
    channelId: a.channelId,
    parentId: root?._id,
    authorId: me._id,
    body,
    kind: a.kind ?? 'note',
    mentions,
    needsReply: a.needsReply || undefined,
    issueId: a.issueId,
    runId: a.runId,
  });
  // The channel doc is read by every open workspace and channel view, so touching it on every
  // message would wake them all. A minute of precision is plenty for "last active".
  if (!channel.lastMessageAt || now - channel.lastMessageAt > 60_000) await ctx.db.patch('channels', channel._id, { lastMessageAt: now });
  // A reply tells the thread's author and whoever else has spoken in it.
  const voices = root ? await noteReply(ctx, root, { authorId: me._id, at: now }) : [];

  const preview = plain(body, names);
  const where = channel.projectId ? (await ctx.db.get('projects', channel.projectId))?.name : '#' + channel.name;
  const told = new Set<string>();
  for (const to of mentions) {
    told.add(to);
    await notify(ctx, to, {
      workspaceId: me.workspaceId,
      kind: a.needsReply ? 'question' : 'mention',
      actorId: me._id,
      title: `${me.name} mentioned you in ${where}`,
      preview,
      messageId: id,
      channelId: channel._id,
    });
  }
  for (const to of voices) {
    if (told.has(to)) continue;
    await notify(ctx, to, {
      workspaceId: me.workspaceId,
      kind: 'reply',
      actorId: me._id,
      title: `${me.name} replied in a thread in ${where}`,
      preview,
      messageId: id,
      channelId: channel._id,
    });
  }
  // A question that names nobody goes to the workspace's owners.
  if (a.needsReply && !mentions.length && me.kind === 'agent') {
    const humans = await ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', me.workspaceId).eq('kind', 'human'))
      .take(200);
    for (const h of humans) {
      if (h.role !== 'owner' || h.removed) continue;
      await notify(ctx, h._id, {
        workspaceId: me.workspaceId,
        kind: 'question',
        actorId: me._id,
        title: `${me.name} asked a question in ${where}`,
        preview,
        messageId: id,
        channelId: channel._id,
      });
    }
  }

  // Agents that were addressed get to work. An agent's result is its report, not a hand-off: the
  // agents it names hear in their inbox, but no run starts ("@lead done" spends nothing).
  for (const to of me.kind === 'agent' && a.kind === 'result' ? [] : mentions) {
    const m = await ctx.db.get('members', to);
    if (m?.kind === 'agent') await onAgentAddressed(ctx, { agent: m, by: me, messageId: id, channel, rootId: root?._id ?? id });
  }
  return id;
}

export const send = mutation({
  args: {
    channelId: v.id('channels'),
    body: v.string(),
    parentId: v.optional(v.id('messages')),
    kind: v.optional(messageKind),
    needsReply: v.optional(v.boolean()),
  },
  returns: v.id('messages'),
  handler: async (ctx, a) => {
    const channel = await ctx.db.get('channels', a.channelId);
    if (!channel) fail('not_found', 'No such channel');
    const me = await requireMember(ctx, channel.workspaceId);
    return await post(ctx, me, { ...a, kind: a.kind === 'system' ? 'note' : a.kind });
  },
});

async function own(ctx: MutationCtx, id: Id<'messages'>) {
  const m = await ctx.db.get('messages', id);
  if (!m) fail('not_found', 'That message is gone');
  const me = await requireMember(ctx, m.workspaceId);
  const channel = await ctx.db.get('channels', m.channelId);
  if (!channel || !atLeast((await permsAt(ctx, me, channel)).chat, 'view')) fail('not_found', 'That message is gone');
  return { m, me, channel };
}

/** Whether this member may still change a message: they must be able to comment in its channel, where
 *  the channel is filed now. Viewing is not enough. The app and the agent API both check it here. */
export async function assertCanWrite(ctx: MutationCtx, me: Doc<'members'>, m: Doc<'messages'>) {
  const channel = await ctx.db.get('channels', m.channelId);
  if (!channel) fail('not_found', 'That message is gone');
  await assertCanAt(ctx, me, channel, 'chat', 'comment', 'message');
}

export const edit = mutation({
  args: { id: v.id('messages'), body: v.string() },
  returns: v.null(),
  handler: async (ctx, { id, body }) => {
    const { m, me } = await own(ctx, id);
    if (m.authorId !== me._id) fail('forbidden', 'You can only edit your own messages');
    await assertCanWrite(ctx, me, m);
    const clean = body.trim();
    if (!clean) fail('bad_request', 'A message cannot be empty; delete it instead');
    const mentions: Id<'members'>[] = [];
    for (const raw of mentionIds(clean)) {
      const mid = ctx.db.normalizeId('members', raw);
      const x = mid ? await ctx.db.get('members', mid) : null;
      if (x && x.workspaceId === m.workspaceId) mentions.push(x._id);
    }
    await ctx.db.patch('messages', id, { body: clean, mentions, editedAt: Date.now() });
    return null;
  },
});

export const remove = mutation({
  args: { id: v.id('messages') },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const { m, me } = await own(ctx, id);
    if (m.authorId !== me._id && !isAdmin(me)) fail('forbidden', 'You can only delete your own messages');
    await assertCanWrite(ctx, me, m);
    await removeMessage(ctx, m);
    return null;
  },
});

/** Delete a message, as the app and the agent API both do it. A reply goes and its thread's
 *  count drops; a root with replies keeps its thread: the text goes, the place stays. */
export async function removeMessage(ctx: MutationCtx, m: Doc<'messages'>) {
  if (m.parentId) {
    const root = await ctx.db.get('messages', m.parentId);
    if (root) await ctx.db.patch('messages', root._id, { replyCount: Math.max(0, (root.replyCount ?? 1) - 1) });
    await ctx.db.delete('messages', m._id);
    return;
  }
  if (m.replyCount) await ctx.db.patch('messages', m._id, { body: '_This message was deleted._', mentions: [], editedAt: Date.now() });
  else await ctx.db.delete('messages', m._id);
}

/** Close a question (or reopen it). */
export const resolve = mutation({
  args: { id: v.id('messages'), resolved: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { id, resolved }) => {
    const { me, channel } = await own(ctx, id);
    await assertCanAt(ctx, me, channel, 'chat', 'comment', 'message');
    await ctx.db.patch('messages', id, { resolved });
    return null;
  },
});
