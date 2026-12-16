import { v } from 'convex/values';
import { mutation, type MutationCtx } from './_generated/server';
import type { Doc } from './_generated/dataModel';
import { fail, isAdmin, requireMember, permsFor } from './lib/access';
import { pickColor } from './lib/colors';
import { assertKeyFree, insertProject, KEY_MAX, retireKey, workspaceProjects } from './lib/projectKeys';

export const create = mutation({
  args: { workspaceId: v.id('workspaces'), name: v.string(), color: v.optional(v.string()) },
  returns: v.id('projects'),
  handler: async (ctx, { workspaceId, name, color }) => {
    const me = await requireMember(ctx, workspaceId);
    if (me.role === 'guest') fail('forbidden', 'Guests cannot create projects');
    const clean = name.trim().slice(0, 80);
    if (!clean) fail('bad_request', 'Give the project a name');
    return (await insertProject(ctx, { workspaceId, name: clean, color: color ?? pickColor(clean) }))._id;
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
    await updateProjectFor(ctx, await requireMember(ctx, project.workspaceId), project, patch);
    return null;
  },
});
export type ProjectPatch = {
  name?: string;
  key?: string;
  color?: string;
  description?: string;
  status?: Doc<'projects'>['status'];
};
/** Whether `me` may change a project at all: owners, admins and anyone who can edit its issues. */
export async function assertMayChangeProject(ctx: MutationCtx, me: Doc<'members'>, project: Doc<'projects'>) {
  const p = await permsFor(ctx, me, project._id);
  if (!isAdmin(me) && p.issues !== 'edit') fail('forbidden', 'You cannot change this project');
  // Said only to someone who may change it, so no one else learns it is going.
  if (project.deletingAt) fail('bad_request', 'This project is being deleted for good');
}
/** The one place a project's key changes (KOB-54). Owners, admins and anyone who can edit its issues may change it. */
export async function updateProjectFor(ctx: MutationCtx, me: Doc<'members'>, project: Doc<'projects'>, patch: ProjectPatch) {
  const projectId = project._id;
  await assertMayChangeProject(ctx, me, project);
  const out: ProjectPatch = {};
  if (patch.name !== undefined) {
    out.name = patch.name.trim().slice(0, 80);
    if (!out.name) fail('bad_request', 'Name cannot be empty');
  }
  if (patch.key !== undefined) {
    out.key = patch.key.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, KEY_MAX);
    if (!out.key) fail('bad_request', 'Key needs a letter or digit');
    // Issue keys like ATL-12 must name one issue, so no two projects in a workspace share a key.
    await assertKeyFree(ctx, project, await workspaceProjects(ctx, project.workspaceId), out.key);
  }
  if (patch.color !== undefined) {
    if (!/^#[0-9a-f]{6}$/i.test(patch.color)) fail('bad_request', 'A colour is a hex value like #4f46e5');
    out.color = patch.color;
  }
  if (patch.description !== undefined) out.description = patch.description.slice(0, 2000);
  if (patch.status !== undefined) out.status = patch.status;
  if (out.key !== undefined) await retireKey(ctx, project, out.key);
  await ctx.db.patch('projects', projectId, out);
}
