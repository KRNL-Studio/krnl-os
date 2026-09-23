import { v } from 'convex/values';
import { mutation } from './_generated/server';
import { fail, isAdmin, requireMember, permsFor } from './lib/access';
import { pickColor, projectKey } from './lib/colors';

export const create = mutation({
  args: { workspaceId: v.id('workspaces'), name: v.string(), color: v.optional(v.string()) },
  returns: v.id('projects'),
  handler: async (ctx, { workspaceId, name, color }) => {
    const me = await requireMember(ctx, workspaceId);
    if (me.role === 'guest') fail('forbidden', 'Guests cannot create projects');
    const clean = name.trim().slice(0, 80);
    if (!clean) fail('bad_request', 'Give the project a name');
    const last = await ctx.db
      .query('projects')
      .withIndex('by_workspaceId_and_order', (q) => q.eq('workspaceId', workspaceId))
      .order('desc')
      .first();
    const projectId = await ctx.db.insert('projects', {
      workspaceId,
      name: clean,
      key: projectKey(clean),
      color: color ?? pickColor(clean),
      status: 'active',
      nextIssueNumber: 1,
      order: (last?.order ?? 0) + 1,
    });
    await ctx.db.insert('channels', { workspaceId, projectId, name: 'general', topic: `Talk about ${clean}` });
    return projectId;
  },
});

export const update = mutation({
  args: {
    projectId: v.id('projects'),
    name: v.optional(v.string()),
    key: v.optional(v.string()),
    color: v.optional(v.string()),
    description: v.optional(v.string()),
    status: v.optional(v.union(v.literal('active'), v.literal('paused'), v.literal('done'), v.literal('archived'))),
  },
  returns: v.null(),
  handler: async (ctx, { projectId, ...patch }) => {
    const project = await ctx.db.get('projects', projectId);
    if (!project) fail('not_found', 'No such project');
    const me = await requireMember(ctx, project.workspaceId);
    const p = await permsFor(ctx, me, projectId);
    if (!isAdmin(me) && p.issues !== 'edit') fail('forbidden', 'You cannot change this project');
    const out: typeof patch = {};
    if (patch.name !== undefined) {
      out.name = patch.name.trim().slice(0, 80);
      if (!out.name) fail('bad_request', 'Name cannot be empty');
    }
    if (patch.key !== undefined) {
      out.key = patch.key.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
      if (!out.key) fail('bad_request', 'Key needs a letter or digit');
    }
    if (patch.color !== undefined) out.color = patch.color;
    if (patch.description !== undefined) out.description = patch.description.slice(0, 2000);
    if (patch.status !== undefined) out.status = patch.status;
    await ctx.db.patch('projects', projectId, out);
    return null;
  },
});
