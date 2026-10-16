import { v } from 'convex/values';
import { internalMutation, mutation } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { access, assertCanAt, fail, isAdmin, requireMember } from './lib/access';
import { visibleFolder } from './folders';

const clean = (name: string) =>
  name.trim().toLowerCase().replace(/^#/, '').replace(/[^a-z0-9-_ ]/g, '').replace(/\s+/g, '-').slice(0, 40);

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    projectId: v.optional(v.id('projects')),
    folderId: v.optional(v.id('folders')),
    name: v.string(),
    topic: v.optional(v.string()),
  },
  returns: v.id('channels'),
  handler: async (ctx, { workspaceId, ...a }) => await createChannel(ctx, await requireMember(ctx, workspaceId), a),
});

/** Add a channel as a member: the browser, and agents over the API. */
export async function createChannel(
  ctx: MutationCtx,
  me: Doc<'members'>,
  { projectId, folderId, name, topic }: { projectId?: Id<'projects'>; folderId?: Id<'folders'>; name: string; topic?: string },
) {
  const workspaceId = me.workspaceId;
  if (projectId) {
    const p = await ctx.db.get('projects', projectId);
    if (!p || p.workspaceId !== workspaceId) fail('not_found', 'No such project');
  }
  if (folderId) {
    if (!projectId) fail('bad_request', 'Only things in a project go in its folders');
    await visibleFolder(access(ctx, me), folderId, projectId);
  }
  await assertCanAt(ctx, me, { projectId, folderId }, 'chat', 'edit', 'folder');
  if (!projectId && me.role === 'guest') fail('forbidden', 'Guests cannot add workspace channels');
  const n = clean(name);
  if (!n) fail('bad_request', 'Give the channel a name');
  await assertNameFree(ctx, me, projectId, n);
  return await ctx.db.insert('channels', { workspaceId, projectId, folderId, name: n, topic: topic?.slice(0, 200) });
}

const GENERAL = 'general';

/** A room's channel names are its own. Only names you can see clash: a channel in a folder you are
 *  not in may share one, and is never revealed. #general always clashes, as every room has one. */
async function assertNameFree(ctx: MutationCtx, me: Doc<'members'>, projectId: Id<'projects'> | undefined, n: string) {
  if (n === GENERAL) fail('conflict', `#${n} already exists here`);
  const siblings = await ctx.db
    .query('channels')
    .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', me.workspaceId).eq('projectId', projectId))
    .take(200);
  const ac = access(ctx, me);
  for (const c of siblings) if (c.name === n && (await ac.open(c.folderId))) fail('conflict', `#${n} already exists here`);
}

export const update = mutation({
  args: { channelId: v.id('channels'), name: v.optional(v.string()), topic: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { channelId, name, topic }) => {
    const c = await ctx.db.get('channels', channelId);
    if (!c) fail('not_found', 'No such channel');
    const me = await requireMember(ctx, c.workspaceId);
    await assertCanAt(ctx, me, c, 'chat', 'edit', 'channel');
    const patch: { name?: string; topic?: string } = {};
    if (name !== undefined && clean(name) !== c.name) {
      patch.name = clean(name);
      if (!patch.name) fail('bad_request', 'Give the channel a name');
      // Every room keeps one #general: agents and new members land there.
      if (c.name === GENERAL) fail('bad_request', 'Every room keeps its general channel, so it cannot be renamed');
      await assertNameFree(ctx, me, c.projectId, patch.name);
    }
    if (topic !== undefined) patch.topic = topic.slice(0, 200);
    await ctx.db.patch('channels', channelId, patch);
    return null;
  },
});

/** Messages deleted per transaction: a channel can hold far more than one transaction may write. */
const CLEAR_BATCH = 500;

/** Delete the next batch of a channel's messages. True when the channel has none left. */
async function clearBatch(ctx: MutationCtx, channelId: Id<'channels'>) {
  const batch = await ctx.db.query('messages').withIndex('by_channelId_and_parentId', (q) => q.eq('channelId', channelId)).take(CLEAR_BATCH);
  for (const m of batch) await ctx.db.delete('messages', m._id);
  return batch.length < CLEAR_BATCH;
}

/** Delete a channel and everything said in it. Admins only; general stays. A large channel is
 *  emptied in batches, each committed as it goes, and the channel goes once it is empty. */
export const remove = mutation({
  args: { channelId: v.id('channels') },
  returns: v.null(),
  handler: async (ctx, { channelId }) => {
    const c = await ctx.db.get('channels', channelId);
    if (!c) fail('not_found', 'No such channel');
    const me = await requireMember(ctx, c.workspaceId);
    if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can delete channels');
    await assertCanAt(ctx, me, c, 'chat', 'view', 'channel');
    if (c.name === GENERAL) fail('bad_request', 'Every room keeps its general channel');
    if (await clearBatch(ctx, channelId)) await ctx.db.delete('channels', channelId);
    else await ctx.scheduler.runAfter(0, internal.channels.finishRemoval, { channelId });
    return null;
  },
});

/** Keeps emptying a channel that `remove` started, batch by batch, then deletes the channel. */
export const finishRemoval = internalMutation({
  args: { channelId: v.id('channels') },
  returns: v.null(),
  handler: async (ctx, { channelId }) => {
    if (!(await ctx.db.get('channels', channelId))) return null;
    if (await clearBatch(ctx, channelId)) await ctx.db.delete('channels', channelId);
    else await ctx.scheduler.runAfter(0, internal.channels.finishRemoval, { channelId });
    return null;
  },
});
