import { v } from 'convex/values';
import { mutation } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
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
  const siblings = await ctx.db
    .query('channels')
    .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', workspaceId).eq('projectId', projectId))
    .take(200);
  // Only names you can see clash: a channel in a folder you are not in may share one, and is never revealed.
  const ac = access(ctx, me);
  for (const c of siblings) if (c.name === n && (await ac.open(c.folderId))) fail('conflict', `#${n} already exists here`);
  return await ctx.db.insert('channels', { workspaceId, projectId, folderId, name: n, topic: topic?.slice(0, 200) });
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
    if (name !== undefined) {
      patch.name = clean(name);
      if (!patch.name) fail('bad_request', 'Give the channel a name');
    }
    if (topic !== undefined) patch.topic = topic.slice(0, 200);
    await ctx.db.patch('channels', channelId, patch);
    return null;
  },
});

/** Delete a channel and everything said in it. Admins only; general stays. */
export const remove = mutation({
  args: { channelId: v.id('channels') },
  returns: v.null(),
  handler: async (ctx, { channelId }) => {
    const c = await ctx.db.get('channels', channelId);
    if (!c) fail('not_found', 'No such channel');
    const me = await requireMember(ctx, c.workspaceId);
    if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can delete channels');
    await assertCanAt(ctx, me, c, 'chat', 'view', 'channel');
    if (c.name === 'general') fail('bad_request', 'Every room keeps its general channel');
    const batch = await ctx.db.query('messages').withIndex('by_channelId_and_parentId', (q) => q.eq('channelId', channelId)).take(500);
    for (const m of batch) await ctx.db.delete('messages', m._id);
    if (batch.length === 500) fail('bad_request', 'This channel is large; delete it again to finish');
    await ctx.db.delete('channels', channelId);
    return null;
  },
});
