import { v } from 'convex/values';
import { action, internalMutation, internalQuery, query } from './_generated/server';
import { internal } from './_generated/api';
import type { ActionCtx, QueryCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { access, fail, isAdmin, requireMember } from './lib/access';
import {
  boundArgs,
  carriesKrnlSource,
  delegatedRole,
  LINK_MESSAGES,
  permitted,
  remote,
  seal,
  serviceOrigin,
  unseal,
} from './lib/whatChanged';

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
    if (!result.ok) {
      // what changed? answers 401 for a token it does not know or has revoked, and 403 for one made for another product.
      if (result.error?.code === 'unauthorized') fail('token_rejected', LINK_MESSAGES.tokenRejected);
      if (result.error?.code === 'forbidden') fail('token_scope', LINK_MESSAGES.tokenOtherProduct);
      fail('service_error', `what changed? could not link this product: ${result.error?.message ?? 'no reason given'}`);
    }
    const products = result.data?.products;
    if (!Array.isArray(products)) fail('service_unreachable', LINK_MESSAGES.notWhatChanged);
    if (products.length > 1) fail('token_scope', LINK_MESSAGES.tokenMoreProducts);
    if (products.length !== 1 || products[0].id !== args.productId) fail('token_scope', LINK_MESSAGES.tokenOtherProduct);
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
/** The one way a command reaches the linked product: live project rights, the bound product and the sealed credential. */
async function dispatch(ctx: ActionCtx, projectId: Id<'projects'>, command: string, args: unknown) {
  const r = await ctx.runQuery(internal.whatChanged.authority, { projectId });
  const link = r.project.whatChanged;
  if (!link) fail('bad_request', 'Link a product first');
  if (!permitted(command, r.role)) fail('forbidden', 'This operation is not available with your current project access');
  if (!args || typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args).length > 1_000_000)
    fail('bad_request', 'Invalid command arguments');
  return await remote(link.origin, unseal(link.credential, projectId), {
    command,
    args: boundArgs(args as Record<string, unknown>, link.productId),
    productId: link.productId,
    maxRole: r.role,
    actor: { id: r.member._id, name: r.member.name },
  });
}
export const command = action({
  args: { projectId: v.id('projects'), command: v.string(), args: v.any() },
  returns: v.any(),
  handler: async (ctx, input): Promise<Awaited<ReturnType<typeof remote>>> => {
    if (input.args && typeof input.args === 'object' && carriesKrnlSource(input.command, input.args))
      fail('bad_request', 'Use Capture completed issues for KRNL OS issues, so the server checks them first');
    return await dispatch(ctx, input.projectId, input.command, input.args);
  },
});

/** Read the issue again at capture time, including folder visibility. Never trust browser copy. */
export const issueCapture = internalQuery({
  args: { projectId: v.id('projects'), issueId: v.id('issues') },
  handler: async (ctx, { projectId, issueId }) => {
    const r = await rights(ctx, projectId);
    if (r.role === 'viewer') fail('forbidden', 'You need edit access to capture an issue');
    const issue = await ctx.db.get('issues', issueId);
    if (!issue || issue.projectId !== projectId || !(await access(ctx, r.member).can(issue, 'issues', 'view')))
      fail('not_found', 'No such issue in this project');
    if (issue.status !== 'done') fail('bad_request', 'Complete the issue before capturing it');
    const key = `${r.project.key}-${issue.number}`;
    const origin = process.env.ATLAS_PUBLIC_URL;
    if (!origin) fail('bad_request', 'Set the KRNL OS public URL before capturing issue sources');
    const url = new URL(`/w/${r.project.workspaceId}/p/${projectId}/issues/${issueId}`, origin).href;
    return {
      title: issue.title,
      body: issue.description ?? '',
      kind: 'improvement',
      sources: [{ type: 'krnl', id: `issue:${issueId}`, url, label: key }],
    };
  },
});

/** Same dispatcher as every other command, with the source built here. Capture never approves or publishes. */
export const captureIssue = action({
  args: { projectId: v.id('projects'), issueId: v.id('issues') },
  returns: v.any(),
  handler: async (ctx, args): Promise<Awaited<ReturnType<typeof remote>>> => {
    const entry = await ctx.runQuery(internal.whatChanged.issueCapture, args);
    return await dispatch(ctx, args.projectId, 'entry.create', entry);
  },
});
