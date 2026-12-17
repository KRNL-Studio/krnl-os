import { v } from 'convex/values';
import { paginationOptsValidator, paginationResultValidator } from 'convex/server';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import schema, { messageKind } from './schema';
import { access, assertCanAt, atLeast, fail, foldersOf, isAdmin, lets, memberOf, NONE, permsAt, permsFor, requireMember, seesOwn, widens } from './lib/access';
import { directoryOf } from './lib/directory';
import { mentionIds, plain } from './lib/mentions';
import { notify } from './lib/notify';
import { onAgentAddressed, RUN_REFUSAL_ACK } from './lib/agentHooks';
import { deviceFor } from './lib/runPolicy';
import { DELETED_BODY, isDeleted, noteReply } from './lib/threads';
import { purge } from './lib/purge';
import { assertFoldersSettled } from './lib/moves';
import { deciderFor } from './deleteForever';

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
  return { message: messageBody(message) === message.body ? message : { ...message, body: RUN_REFUSAL_ACK, issueId: undefined }, author: await author, names: await namesFor(ctx, message.mentions, cache) };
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
    return r ? { channel: r.channel, canPost: !r.channel.archivedAt && atLeast(r.perms.chat, 'comment') } : null;
  },
});

export type PostArgs = {
  channelId: Id<'channels'>;
  body: string;
  sendId?: string;
  parentId?: Id<'messages'>;
  kind?: Doc<'messages'>['kind'];
  needsReply?: boolean;
  issueId?: Id<'issues'>;
  runId?: Id<'runs'>;
  /** The agent session posting it (KOB-13), so a reply in its thread reaches that session. */
  sessionId?: Id<'liveSessions'>;
};

/** What a post or an edit did not do, so the sender is never left thinking it did: the people it
 *  mentioned who cannot see the channel (and whether the sender can let them in), and whether a
 *  question reached anyone at all. */
const reach = {
  notTold: v.array(v.object({ id: v.id('members'), name: v.string(), canShare: v.boolean() })),
  nobodyTold: v.boolean(),
};
export type Reach = { notTold: { id: Id<'members'>; name: string; canShare: boolean }[]; nobodyTold: boolean };

type Folders = Awaited<ReturnType<typeof foldersOf>>;

/** Whether a member can see a channel on their own, with no runs counted, so a mention there reaches
 *  them. An agent's device owner must be let into its folders too, as when it is handed work. */
async function hears(ctx: QueryCtx, folders: Folders, m: Doc<'members'>, channel: Doc<'channels'>) {
  if (!(await seesOwn(ctx, folders, m, channel, 'chat'))) return false;
  return m.kind !== 'agent' || (await lets(ctx, folders, channel.folderId, m));
}

/** Who a body mentions: members of this workspace who are still in it and whom the sender's directory shows. Of
 *  those, `hear` can see the channel and are told; `notTold` cannot, and are reported to the sender instead. */
/** The handle after an agent's mention, `<@id>#7f3a`: the UI shows it as @claude-code@rog#7f3a. */
const sessionHandle = (body: string, id: Id<'members'>) => body.match(new RegExp(`<@${id}>#([a-z0-9]{4,40})\\b`))?.[1];

async function mentionsIn(ctx: MutationCtx, me: Doc<'members'>, channel: Doc<'channels'>, body: string) {
  const folders = await foldersOf(ctx, me.workspaceId);
  const directory = await directoryOf(ctx, me);
  const out = {
    mentions: [] as Id<'members'>[],
    names: new Map<string, string>(),
    hear: [] as Doc<'members'>[],
    notTold: [] as Reach['notTold'],
    // An agent mentioned with one of its sessions, `@claude-code@rog#7f3a` (KOB-13): that session hears it.
    sessions: new Map<Id<'members'>, Id<'liveSessions'>>(),
  };
  for (const raw of mentionIds(body)) {
    const id = ctx.db.normalizeId('members', raw);
    const m = id ? await ctx.db.get('members', id) : null;
    if (!m || m.workspaceId !== me.workspaceId || m.removed) continue;
    // Someone hidden from a guest stays an id in the text, named to no one.
    if (directory && !(await directory(m))) continue;
    out.mentions.push(m._id);
    out.names.set(m._id, m.name);
    const handle = m.kind === 'agent' ? sessionHandle(body, m._id) : undefined;
    const session = handle
      ? await ctx.db.query('liveSessions').withIndex('by_agentId_and_handle', (q) => q.eq('agentId', m._id).eq('handle', handle)).unique()
      : null;
    if (session) out.sessions.set(m._id, session._id);
    // An archived agent keeps its name in the text and is told nothing (KOB-3).
    if (m.archivedAt) continue;
    if (await hears(ctx, folders, m, channel)) out.hear.push(m);
    else out.notTold.push({ id: m._id, name: m.name, canShare: canShare(me, m, channel) });
  }
  return out;
}

/** Only an owner or admin chooses who sees what, and only a person can be let into a project's
 *  channel from a message. A workspace channel would need workspace-wide access, which is more
 *  than a mention should open. */
const canShare = (me: Doc<'members'>, m: Doc<'members'>, channel: Doc<'channels'>) => isAdmin(me) && m.kind === 'human' && !!channel.projectId;

async function whereOf(ctx: QueryCtx, channel: Doc<'channels'>) {
  if (!channel.projectId) return '#' + channel.name;
  return (await ctx.db.get('projects', channel.projectId))?.name ?? '#' + channel.name;
}

/** Tell the people a message mentions, once each. `told` collects who has heard. */
async function tellMentioned(
  ctx: MutationCtx,
  by: Doc<'members'>,
  message: Doc<'messages'>,
  to: Doc<'members'>[],
  where: string,
  preview: string,
  told: Set<Id<'members'>>,
  sessions = new Map<Id<'members'>, Id<'liveSessions'>>(),
) {
  for (const x of to) {
    // An agent's session may name another session of the same agent (KOB-13).
    const sibling = x._id === by._id && sessions.has(x._id) && sessions.get(x._id) !== message.sessionId;
    if (told.has(x._id) && !sibling) continue;
    told.add(x._id);
    await notify(ctx, x._id, {
      workspaceId: by.workspaceId,
      kind: message.needsReply ? 'question' : 'mention',
      actorId: by._id,
      title: `${by.name} mentioned you in ${where}`,
      preview,
      messageId: message._id,
      channelId: message.channelId,
      sessionId: sessions.get(x._id),
      actorSessionId: message.sessionId,
    });
  }
}

/** Agents that were addressed get to work. An agent's result is its report, not a hand-off: the
 *  agents it names hear in their inbox, but no run starts ("@lead done" spends nothing). */
async function addressAgents(
  ctx: MutationCtx,
  me: Doc<'members'>,
  channel: Doc<'channels'>,
  message: Doc<'messages'>,
  to: Doc<'members'>[],
  sessions = new Map<Id<'members'>, Id<'liveSessions'>>(),
) {
  if (me.kind === 'agent' && message.kind === 'result') return;
  for (const x of to) {
    if (x.kind === 'agent')
      await onAgentAddressed(ctx, { agent: x, by: me, messageId: message._id, channel, rootId: message.parentId ?? message._id, session: sessions.get(x._id) });
  }
}

/** Who hears a question that mentions nobody who can see it: everyone else in the thread it was
 *  asked in. An agent asking outside a thread asks the person it works for: whoever started its
 *  run, or else its device's owner. A person asking the room is told that nobody heard. */
async function askees(ctx: MutationCtx, me: Doc<'members'>, channel: Doc<'channels'>, voices: Id<'members'>[], runId?: Id<'runs'>) {
  const folders = await foldersOf(ctx, me.workspaceId);
  const out: Doc<'members'>[] = [];
  for (const id of voices) {
    const x = id === me._id ? null : await ctx.db.get('members', id);
    // An archived agent is told nothing (lib/notify.ts), so it is not one the question was asked of.
    if (x && !x.removed && !x.archivedAt && (await hears(ctx, folders, x, channel))) out.push(x);
  }
  if (out.length || me.kind !== 'agent') return out;
  const run = runId ? await ctx.db.get('runs', runId) : null;
  const starter = run && run.agentId === me._id ? await ctx.db.get('members', run.requestedBy) : null;
  const person = starter?.kind === 'human' ? starter : (await deviceFor(ctx, me))?.owner;
  return person && !person.removed && (await hears(ctx, folders, person, channel)) ? [person] : [];
}

/** Post as a member — a person from the browser, or an agent over the API.
 *  Permission is checked here, so every caller gets the same rules. */
export async function post(ctx: MutationCtx, me: Doc<'members'>, a: PostArgs): Promise<Id<'messages'>> {
  return (await postMessage(ctx, me, a)).id;
}

/** `post`, and what it did not reach. */
export async function postMessage(ctx: MutationCtx, me: Doc<'members'>, a: PostArgs): Promise<{ id: Id<'messages'>; reach: Reach }> {
  const channel = await ctx.db.get('channels', a.channelId);
  if (!channel || channel.workspaceId !== me.workspaceId) fail('not_found', 'No such channel');
  await assertCanAt(ctx, me, channel, 'chat', 'comment', 'channel');
  if (channel.archivedAt) fail('bad_request', archivedText(channel));
  // Keep the words of a post about an issue inside its project and folder audience.
  if (a.issueId) {
    const issue = await ctx.db.get('issues', a.issueId);
    const ac = access(ctx, me);
    if (!issue || issue.workspaceId !== me.workspaceId || !(await ac.open(issue.folderId))) fail('not_found', 'No such issue');
    if (issue.projectId !== channel.projectId) fail('bad_request', 'Post about the issue in a channel in its project, or comment on the issue.');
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

  const found = await mentionsIn(ctx, me, channel, body);
  // A draft outlives the RPC receipt. Check after access, in the same transaction as the insert.
  if (a.sendId !== undefined) {
    const sendId = a.sendId;
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(sendId)) fail('bad_request', 'Invalid message send id');
    const prior = await ctx.db
      .query('messages')
      .withIndex('by_send', (q) => q.eq('sendId', sendId).eq('authorId', me._id).eq('channelId', channel._id).eq('parentId', root?._id))
      .first();
    if (prior) return { id: prior._id, reach: { notTold: found.notTold, nobodyTold: !!prior.noOneAsked } };
  }
  const now = Date.now();
  const id = await ctx.db.insert('messages', {
    workspaceId: me.workspaceId,
    channelId: a.channelId,
    parentId: root?._id,
    authorId: me._id,
    sendId: a.sendId,
    body,
    kind: a.kind ?? 'note',
    mentions: found.mentions,
    needsReply: a.needsReply || undefined,
    issueId: a.issueId,
    runId: a.runId,
    sessionId: a.sessionId,
  });
  // The channel doc is read by every open workspace and channel view, so touching it on every
  // message would wake them all. A minute of precision is plenty for "last active".
  if (!channel.lastMessageAt || now - channel.lastMessageAt > 60_000) await ctx.db.patch('channels', channel._id, { lastMessageAt: now });
  // A reply tells the thread's author and whoever else has spoken in it.
  const voices = root ? await noteReply(ctx, root, { authorId: me._id, at: now }) : [];

  const message = (await ctx.db.get('messages', id))!;
  const preview = plain(body, found.names);
  const where = await whereOf(ctx, channel);
  const told = new Set<Id<'members'>>([me._id]);
  await tellMentioned(ctx, me, message, found.hear, where, preview, told, found.sessions);
  let nobodyTold = false;
  if (a.needsReply && told.size === 1) {
    const asked = await askees(ctx, me, channel, voices, a.runId);
    for (const to of asked) {
      told.add(to._id);
      await notify(ctx, to._id, {
        workspaceId: me.workspaceId,
        kind: 'question',
        actorId: me._id,
        title: `${me.name} asked a question in ${where}`,
        preview,
        messageId: id,
        channelId: channel._id,
      });
    }
    nobodyTold = !asked.length;
    // Say so on the question itself, so it does not sit in the channel as "Needs a reply" for no one.
    if (nobodyTold) await ctx.db.patch('messages', id, { noOneAsked: true });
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
  await addressAgents(ctx, me, channel, message, found.hear, found.sessions);
  return { id, reach: { notTold: found.notTold, nobodyTold } };
}

const sendArgs = {
  channelId: v.id('channels'),
  body: v.string(),
  sendId: v.optional(v.string()),
  parentId: v.optional(v.id('messages')),
  kind: v.optional(messageKind),
  needsReply: v.optional(v.boolean()),
};

async function sendAs(ctx: MutationCtx, a: { channelId: Id<'channels'>; body: string; sendId?: string; parentId?: Id<'messages'>; kind?: Doc<'messages'>['kind']; needsReply?: boolean }) {
  const channel = await ctx.db.get('channels', a.channelId);
  if (!channel) fail('not_found', 'No such channel');
  const me = await requireMember(ctx, channel.workspaceId);
  return await postMessage(ctx, me, { ...a, kind: a.kind === 'system' ? 'note' : a.kind });
}

/** Send a message. The app uses `deliver`, which also says who it did not reach. */
export const send = mutation({
  args: sendArgs,
  returns: v.id('messages'),
  handler: async (ctx, a) => (await sendAs(ctx, a)).id,
});

/** Send a message, and say who it did not reach, so the app can tell the sender. */
export const deliver = mutation({
  args: sendArgs,
  returns: v.object({ id: v.id('messages'), ...reach }),
  handler: async (ctx, a) => {
    const { id, reach } = await sendAs(ctx, a);
    return { id, ...reach };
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

/** Why nothing changes in an archived channel. Its messages can still be deleted. */
export const archivedText = (channel: Doc<'channels'>) => `#${channel.name} is archived. An owner or admin can restore it.`;

/** Whether this member may still change a message, or delete it: they must be able to comment in its
 *  channel, where the channel is filed now. Viewing is not enough. In an archived channel a message can
 *  be deleted and nothing else. The app and the agent API both check it here. */
export async function assertCanWrite(ctx: MutationCtx, me: Doc<'members'>, m: Doc<'messages'>, to: 'change' | 'delete' = 'change') {
  const channel = await ctx.db.get('channels', m.channelId);
  if (!channel) fail('not_found', 'That message is gone');
  await assertCanAt(ctx, me, channel, 'chat', 'comment', 'message');
  if (to === 'change' && channel.archivedAt) fail('bad_request', archivedText(channel));
}

/** Edit your own message. Mentions follow the same rules as a post, and anyone mentioned for the
 *  first time is told, as they would have been had the message said so from the start. */
export const edit = mutation({
  args: { id: v.id('messages'), body: v.string() },
  returns: v.object(reach),
  handler: async (ctx, { id, body }) => {
    const { m, me, channel } = await own(ctx, id);
    return await editMessage(ctx, me, m, channel, body);
  },
});

/** Edit a message, as the app and the agent API both do it: only its author, while they may still write in its
 *  channel. Returns who the new mentions did not reach. */
export async function editMessage(ctx: MutationCtx, me: Doc<'members'>, m: Doc<'messages'>, channel: Doc<'channels'>, body: string) {
  const id = m._id;
  // One you cannot see is gone, before anything says whose it is.
  if (!atLeast((await permsAt(ctx, me, channel)).chat, 'view')) fail('not_found', 'That message is gone');
  if (m.authorId !== me._id) fail('forbidden', 'You can only edit your own messages');
  if (isDeleted(m)) fail('bad_request', 'That message was deleted, so it cannot be edited');
  await assertCanWrite(ctx, me, m);
  const clean = body.trim();
  if (!clean) fail('bad_request', 'A message cannot be empty; delete it instead');
  if (clean.length > 20000) fail('bad_request', 'That message is too long');
  const found = await mentionsIn(ctx, me, channel, clean);
  await ctx.db.patch('messages', id, { body: clean, mentions: found.mentions, editedAt: Date.now() });
  const before = new Set<Id<'members'>>(m.mentions);
  const fresh = found.hear.filter((x) => !before.has(x._id));
  const message = { ...m, body: clean, mentions: found.mentions };
  await tellMentioned(ctx, me, message, fresh, await whereOf(ctx, channel), plain(clean, found.names), new Set([me._id]), found.sessions);
  if (m.noOneAsked && fresh.length) await ctx.db.patch('messages', id, { noOneAsked: undefined });
  await addressAgents(ctx, me, channel, message, fresh, found.sessions);
  return { notTold: found.notTold.filter((x) => !before.has(x.id)), nobodyTold: false };
}

export const remove = mutation({
  args: { id: v.id('messages') },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const { m, me } = await own(ctx, id);
    if (m.authorId !== me._id && !isAdmin(me)) fail('forbidden', 'You can only delete your own messages');
    await assertCanWrite(ctx, me, m, 'delete');
    await removeMessage(ctx, m, me);
    return null;
  },
});

/** The most messages one delete takes (KOB-148): more than a person selects by hand, and few enough for one request. */
export const DELETE_MANY_MAX = 100;
const skip = v.object({ id: v.string(), reason: v.string() });

/** Delete several messages at once (KOB-148): your own, or anyone's for an owner or admin. */
export const removeMany = mutation({
  args: { workspaceId: v.id('workspaces'), ids: v.array(v.id('messages')) },
  returns: v.object({ deleted: v.number(), skipped: v.array(skip) }),
  handler: async (ctx, { workspaceId, ids }) => {
    const me = await requireMember(ctx, workspaceId);
    return await removeManyFor(ctx, me, ids, isAdmin(me));
  },
});

/** Each message is checked as one delete is. One that cannot go is skipped, saying why, and the rest still go. The app
 *  and the agent API (delete_message with ids, own messages only) both delete many here. */
export async function removeManyFor(ctx: MutationCtx, me: Doc<'members'>, ids: string[], anyones: boolean) {
  if (ids.length > DELETE_MANY_MAX) fail('bad_request', `ids: delete at most ${DELETE_MANY_MAX} messages at once`);
  let deleted = 0;
  const skipped: { id: string; reason: string }[] = [];
  const can = access(ctx, me);
  for (const raw of new Set(ids)) {
    const id = ctx.db.normalizeId('messages', raw);
    const m = id ? await ctx.db.get('messages', id) : null;
    const channel = m && m.workspaceId === me.workspaceId ? await ctx.db.get('channels', m.channelId) : null;
    if (!m || !channel || !(await can.can(channel, 'chat', 'view'))) skipped.push({ id: raw, reason: 'gone' });
    else if (isDeleted(m)) skipped.push({ id: raw, reason: 'already deleted' });
    else if (m.authorId !== me._id && !anyones) skipped.push({ id: raw, reason: 'not yours' });
    else if (!(await can.can(channel, 'chat', 'comment'))) skipped.push({ id: raw, reason: 'you cannot write in its channel' });
    else {
      await removeMessage(ctx, m, me);
      deleted++;
    }
  }
  return { deleted, skipped };
}

/** Delete a message, as the app and the agent API both do it, for good (lib/purge.ts). A reply goes
 *  and its thread's count drops; a root with replies keeps its thread: the text goes, the place stays,
 *  and it is marked deleted so nobody can edit it back. That empty line goes too once the last reply
 *  does (KOB-35), whichever way it was deleted. Inbox items about a message go with it, and so does every agent's check-in, which
 *  reads the same items. */
export async function removeMessage(ctx: MutationCtx, m: Doc<'messages'>, by: Doc<'members'>) {
  // A reply's thread is seen to once the reply has gone, in whichever call that is (lib/purge.ts, replyGone).
  if (m.parentId) {
    await purge(ctx, { kind: 'message', id: m._id }, { by: by._id });
    return;
  }
  const replies = await ctx.db
    .query('messages')
    .withIndex('by_parentId', (q) => q.eq('parentId', m._id))
    .take(1);
  if (replies.length) {
    await ctx.db.patch('messages', m._id, {
      body: DELETED_BODY,
      mentions: [],
      deletedAt: Date.now(),
      editedAt: undefined,
      needsReply: undefined,
      noOneAsked: undefined,
      resolved: undefined,
    });
  } else await purge(ctx, { kind: 'message', id: m._id }, { by: by._id });
}

/** Let someone a message mentioned into its channel, and tell them about it. Owners and admins
 *  only, as with every choice of who sees what. They get chat access to the project if they had
 *  none, and a place on each folder above the channel that kept them out; nothing else changes. */
export const shareMention = mutation({
  args: { messageId: v.id('messages'), memberId: v.id('members') },
  returns: v.null(),
  handler: async (ctx, { messageId, memberId }) => {
    const { m, me, channel } = await own(ctx, messageId);
    await shareMentionFor(ctx, me, m, channel, memberId);
    return null;
  },
});

/** The body of shareMention, for a message and channel `me` can see: the browser, and agents over the API. An agent
 *  decides as its device's owner, never in a run (deciderFor). */
export async function shareMentionFor(ctx: MutationCtx, me: Doc<'members'>, m: Doc<'messages'>, channel: Doc<'channels'>, memberId: Id<'members'>) {
  const decider = await deciderFor(ctx, me, 'decide');
  if (!isAdmin(decider)) fail('forbidden', 'Only an owner or admin can choose who sees a channel');
  if (channel.archivedAt) fail('bad_request', archivedText(channel));
  if (isDeleted(m) || !m.mentions.includes(memberId)) fail('bad_request', 'That message does not mention them');
  const target = await ctx.db.get('members', memberId);
  if (!target || target.workspaceId !== me.workspaceId || target.removed) fail('not_found', 'That person is not in this workspace');
  if (!canShare(decider, target, channel)) fail('bad_request', 'Only a person can be let into a project’s channel from here. Change their access in Settings instead.');
  const projectId = channel.projectId!;
  if (!atLeast((await permsFor(ctx, target, projectId)).chat, 'view')) {
    const grant = await ctx.db
      .query('grants')
      .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', memberId).eq('projectId', projectId))
      .unique();
    if (grant) await ctx.db.patch('grants', grant._id, { perms: { ...grant.perms, chat: 'comment' } });
    else await ctx.db.insert('grants', { workspaceId: me.workspaceId, memberId, projectId, perms: { ...NONE, chat: 'comment' } });
  }
  for (let id = channel.folderId, i = 0; id && i < 20; i++) {
    const f = await ctx.db.get('folders', id);
    if (!f) fail('not_found', 'That channel’s folder is gone');
    id = f.parentId;
    if (!f.restrictedTo || f.restrictedTo.includes(memberId)) continue;
    if (f.restrictedTo.length >= 500) fail('bad_request', `${f.name} cannot let in anyone else`);
    // Opening a folder is changing it, which waits for a move through the project to finish (lib/moves.ts).
    await assertFoldersSettled(ctx, projectId);
    await ctx.db.patch('folders', f._id, { restrictedTo: [...f.restrictedTo, memberId] });
  }
  const author = await ctx.db.get('members', m.authorId);
  if (author) {
    const names = new Map<string, string>();
    for (const x of m.mentions) names.set(x, (await ctx.db.get('members', x))?.name ?? 'someone');
    await tellMentioned(ctx, author, m, [target], await whereOf(ctx, channel), plain(m.body, names), new Set());
    if (m.noOneAsked) await ctx.db.patch('messages', m._id, { noOneAsked: undefined });
  }
}

/** Close a question (or reopen it). */
export const resolve = mutation({
  args: { id: v.id('messages'), resolved: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { id, resolved }) => {
    const { me, channel } = await own(ctx, id);
    await assertCanAt(ctx, me, channel, 'chat', 'comment', 'message');
    if (channel.archivedAt) fail('bad_request', archivedText(channel));
    await ctx.db.patch('messages', id, { resolved });
    return null;
  },
});

/** Old system refusals recorded details in chat. The asker's notice keeps them. */
export function messageBody(message: Doc<'messages'>) {
  return message.kind === 'system' && message.body.startsWith('Run not started: ') ? RUN_REFUSAL_ACK : message.body;
}
