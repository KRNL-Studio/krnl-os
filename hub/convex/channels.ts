import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { access, assertCanAt, fail, isAdmin, requireMember } from './lib/access';
import { takeVisible } from './lib/scan';
import { deciderFor, deleteForeverFor } from './deleteForever';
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
 *  not in may share one, and is never revealed, and so may an archived one, which is in no list.
 *  #general always clashes, as every room has one. `self` is the channel being named. */
async function assertNameFree(ctx: MutationCtx, me: Doc<'members'>, projectId: Id<'projects'> | undefined, n: string, self?: Id<'channels'>) {
  if (n === GENERAL) fail('conflict', `#${n} already exists here`);
  const siblings = await ctx.db
    .query('channels')
    .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', me.workspaceId).eq('projectId', projectId))
    .take(200);
  const ac = access(ctx, me);
  for (const c of siblings)
    if (c.name === n && c._id !== self && !c.archivedAt && (await ac.open(c.folderId)))
      fail('conflict', `#${n} already exists here. Rename one of them first.`);
}

export const update = mutation({
  args: { channelId: v.id('channels'), name: v.optional(v.string()), topic: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { channelId, name, topic }) => {
    const c = await ctx.db.get('channels', channelId);
    if (!c) fail('not_found', 'No such channel');
    await updateChannel(ctx, await requireMember(ctx, c.workspaceId), c, { name, topic });
    return null;
  },
});

/** Rename a channel or set its topic, with edit access to chat where it is: the browser, and agents over the API. */
export async function updateChannel(ctx: MutationCtx, me: Doc<'members'>, c: Doc<'channels'>, { name, topic }: { name?: string; topic?: string }) {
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
  await ctx.db.patch('channels', c._id, patch);
}

/** Delete a channel and everything said in it, for good. Owners and admins only; general stays. The
 *  purge (lib/purge.ts) takes a large channel in batches, and the channel goes once it is empty. */
export const remove = mutation({
  args: { channelId: v.id('channels'), confirm: v.string() },
  returns: v.null(),
  handler: async (ctx, { channelId, confirm }) => {
    const c = await ctx.db.get('channels', channelId);
    if (!c) fail('not_found', 'No such channel');
    await deleteForeverFor(ctx, await requireMember(ctx, c.workspaceId), { kind: 'channel', id: channelId }, confirm);
    return null;
  },
});

/** Archive a channel, or restore it. Owners and admins only; general stays. An archived channel is out of
 *  every list, keeps what was said, and takes no new messages until it is restored. */
export const setArchived = mutation({
  args: { channelId: v.id('channels'), archived: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { channelId, archived }) => {
    const c = await ctx.db.get('channels', channelId);
    if (!c) fail('not_found', 'No such channel');
    await archiveChannel(ctx, await requireMember(ctx, c.workspaceId), c, archived);
    return null;
  },
});

/** Archive or restore a channel `me` can see. An agent decides as its device's owner, never in a run (deciderFor). */
export async function archiveChannel(ctx: MutationCtx, me: Doc<'members'>, c: Doc<'channels'>, archived: boolean) {
  await assertCanAt(ctx, me, c, 'chat', 'view', 'channel');
  if (!isAdmin(await deciderFor(ctx, me, 'decide'))) fail('forbidden', 'Only an owner or admin can archive a channel');
  if (c.name === GENERAL) fail('bad_request', 'Every room keeps its general channel');
  if (!archived) await assertNameFree(ctx, me, c.projectId, c.name, c._id);
  await ctx.db.patch('channels', c._id, { archivedAt: archived ? Date.now() : undefined });
}

/** The workspace's archived channels an owner or admin can see, newest archived first. */
export const archived = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.array(
    v.object({ _id: v.id('channels'), name: v.string(), projectId: v.optional(v.id('projects')), archivedAt: v.number() }),
  ),
  handler: async (ctx, { workspaceId }) => {
    const me = await requireMember(ctx, workspaceId);
    if (!isAdmin(me)) return [];
    const ac = access(ctx, me);
    const { rows } = await takeVisible(
      ctx.db.query('channels').withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', workspaceId)),
      200,
      async (c) => !!c.archivedAt && (await ac.open(c.folderId)),
    );
    return rows
      .map((c) => ({ _id: c._id, name: c.name, projectId: c.projectId, archivedAt: c.archivedAt! }))
      .sort((a, b) => b.archivedAt - a.archivedAt);
  },
});
