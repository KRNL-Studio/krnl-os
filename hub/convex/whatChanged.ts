import { v } from 'convex/values';
import { action, internalMutation, internalQuery, query } from './_generated/server';
import { internal } from './_generated/api';
import type { QueryCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { access, fail, isAdmin, requireMember } from './lib/access';
import { boundArgs, delegatedRole, permitted, remote, seal, serviceOrigin, unseal } from './lib/whatChanged';

async function rights(ctx: QueryCtx, projectId: Id<'projects'>) {
  const project = await ctx.db.get('projects', projectId);
  if (!project) fail('not_found', 'No such project');
  const member = await requireMember(ctx, project.workspaceId);
  // Agents use their existing agent transport. Never lend them a human integration credential.
  if (member.kind !== 'human') fail('forbidden', 'Use a human session');
  const perms = await access(ctx, member).perms(projectId);
  const role = delegatedRole(isAdmin(member), perms.issues, perms.docs);
  if (!role) fail('forbidden', 'You need access to issues and knowledge in this project');
  return { project, member, role, canManage: isAdmin(member) };
}
export const status = query({
  args: { projectId: v.id('projects') },
  returns: v.object({
    linked: v.boolean(),
    origin: v.union(v.string(), v.null()),
    productId: v.union(v.string(), v.null()),
    canManage: v.boolean(),
    role: v.union(v.literal('publisher'), v.literal('editor'), v.literal('viewer')),
  }),
  handler: async (ctx, { projectId }) => {
    const r = await rights(ctx, projectId);
    return {
      linked: !!r.project.whatChanged,
      origin: r.project.whatChanged?.origin ?? null,
      productId: r.project.whatChanged?.productId ?? null,
      canManage: r.canManage,
      role: r.role,
    };
  },
});
export const authority = internalQuery({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => await rights(ctx, projectId),
});
export const save = internalMutation({
  args: {
    projectId: v.id('projects'),
    link: v.union(v.null(), v.object({ origin: v.string(), productId: v.string(), credential: v.string() })),
  },
  returns: v.null(),
  handler: async (ctx, { projectId, link }) => {
    const r = await rights(ctx, projectId);
    if (!r.canManage) fail('forbidden', 'Only an owner or admin can link a product');
    await ctx.db.patch('projects', projectId, { whatChanged: link ?? undefined });
    return null;
  },
});
export const link = action({
  args: { projectId: v.id('projects'), origin: v.string(), productId: v.string(), token: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const r = await ctx.runQuery(internal.whatChanged.authority, { projectId: args.projectId });
    if (!r.canManage) fail('forbidden', 'Only an owner or admin can link a product');
    if (!args.productId.trim() || args.productId.length > 200 || !args.token || args.token.length > 4096)
      fail('bad_request', 'Enter a product and its scoped integration credential');
    const origin = serviceOrigin(args.origin);
    const result = await remote(origin, args.token, {
      command: 'workspace.get',
      args: { productId: args.productId },
      productId: args.productId,
      maxRole: 'viewer',
      actor: { id: r.member._id, name: r.member.name },
    });
    if (
      !result.ok ||
      !Array.isArray(result.data?.products) ||
      result.data.products.length !== 1 ||
      result.data.products[0].id !== args.productId
    )
      fail('bad_request', 'The credential must grant exactly the linked product');
    await ctx.runMutation(internal.whatChanged.save, {
      projectId: args.projectId,
      link: { origin, productId: args.productId, credential: seal(args.token, args.projectId) },
    });
    return null;
  },
});
export const unlink = action({
  args: { projectId: v.id('projects') },
  returns: v.null(),
  handler: async (ctx, args) => {
    await ctx.runMutation(internal.whatChanged.save, { ...args, link: null });
    return null;
  },
});
export const command = action({
  args: { projectId: v.id('projects'), command: v.string(), args: v.any() },
  returns: v.any(),
  handler: async (ctx, input): Promise<Awaited<ReturnType<typeof remote>>> => {
    const r = await ctx.runQuery(internal.whatChanged.authority, { projectId: input.projectId });
    const link = r.project.whatChanged;
    if (!link) fail('bad_request', 'Link a product first');
    if (!permitted(input.command, r.role))
      fail('forbidden', 'This operation is not available with your current project access');
    if (
      !input.args ||
      typeof input.args !== 'object' ||
      Array.isArray(input.args) ||
      JSON.stringify(input.args).length > 1_000_000
    )
      fail('bad_request', 'Invalid command arguments');
    return await remote(link.origin, unseal(link.credential, input.projectId), {
      command: input.command,
      args: boundArgs(input.args, link.productId),
      productId: link.productId,
      maxRole: r.role,
      actor: { id: r.member._id, name: r.member.name },
    });
  },
});
