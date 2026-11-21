// Sub-issues, one level deep (KOB-127). KOB-9, KOB-52, KOB-48 and KOB-75 stayed open across many pull requests with
// their progress only in comments. A parent keeps a count of its children ("3 of 7 done"), recounted whenever a child
// joins or leaves, changes status, or is deleted.
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { access, fail } from './access';
import { addActivity } from './issueActivity';

/** The most sub-issues one issue can have. */
export const CHILDREN_MAX = 100;

export const isClosed = (status: Doc<'issues'>['status']) => status === 'done' || status === 'canceled';

export async function keyOf(ctx: QueryCtx, issue: Doc<'issues'>) {
  const project = await ctx.db.get('projects', issue.projectId);
  return `${project?.key ?? '?'}-${issue.number}`;
}

/** An issue's children, at most CHILDREN_MAX of them. */
export async function childrenOf(ctx: QueryCtx, parentId: Id<'issues'>) {
  return await ctx.db
    .query('issues')
    .withIndex('by_parentId', (q) => q.eq('parentId', parentId))
    .take(CHILDREN_MAX);
}

/** Counts a parent's children again: done of those not canceled. A parent left with none drops its count. */
export async function recountChildren(ctx: MutationCtx, parentId: Id<'issues'> | undefined) {
  if (!parentId) return;
  const parent = await ctx.db.get('issues', parentId);
  if (!parent) return;
  // Every child is read: CHILDREN_MAX is the most a parent can have, not a page of them.
  const all = await childrenOf(ctx, parentId);
  const kids = all.filter((c) => c.status !== 'canceled');
  const children = all.length
    ? { done: kids.filter((c) => c.status === 'done').length, total: kids.length }
    : undefined;
  if (children?.done !== parent.children?.done || children?.total !== parent.children?.total)
    await ctx.db.patch('issues', parentId, { children });
}

/** Refuses a parent that would make the family more than one level deep, or cross projects. `child` is the issue
 *  being given the parent, or null for one not made yet. */
export async function assertParent(
  ctx: QueryCtx,
  parent: Doc<'issues'>,
  child: Doc<'issues'> | null,
  projectId: Id<'projects'>,
) {
  const parentKey = await keyOf(ctx, parent);
  if (child && child._id === parent._id) fail('bad_request', 'An issue cannot be its own sub-issue');
  if (parent.projectId !== projectId)
    fail('bad_request', `${parentKey} is in another project. A sub-issue belongs to its parent's project`);
  if (parent.parentId) fail('bad_request', `${parentKey} is a sub-issue itself. Sub-issues go one level deep`);
  if (child && (await childrenOf(ctx, child._id)).length)
    fail('bad_request', `${await keyOf(ctx, child)} has sub-issues of its own. Sub-issues go one level deep`);
  if ((await childrenOf(ctx, parent._id)).length >= CHILDREN_MAX)
    fail('bad_request', `${parentKey} has ${CHILDREN_MAX} sub-issues, the most an issue can have`);
}

/** Refuses closing a parent with open children unless the caller confirms. A hidden open child
 *  makes the refusal generic. */
export async function assertMayClose(ctx: QueryCtx, me: Doc<'members'>, issue: Doc<'issues'>, key: string) {
  const open = (await childrenOf(ctx, issue._id)).filter((c) => !isClosed(c.status));
  if (!open.length) return;
  const ac = access(ctx, me);
  for (const c of open) if (!(await ac.can(c, 'issues', 'view'))) fail('conflict', `${key} has open sub-issues. Close them first, or confirm closing it with them open.`);
  const keys = await Promise.all(open.slice(0, 5).map((c) => keyOf(ctx, c)));
  fail('conflict', `${key} has ${open.length === 1 ? '1 open sub-issue' : `${open.length} open sub-issues`} (${keys.join(', ')}${open.length > 5 ? ', …' : ''}). Close them first, or confirm closing it with them open.`);
}

/** Takes an issue out of its family: from its parent, and its children from it. For a move to another project and
 *  for deleting it. Each side's activity says so. */
export async function leaveFamily(ctx: MutationCtx, issue: Doc<'issues'>, by: Id<'members'>, why: string) {
  const key = await keyOf(ctx, issue);
  if (issue.parentId) {
    const parent = await ctx.db.get('issues', issue.parentId);
    await ctx.db.patch('issues', issue._id, { parentId: undefined });
    if (parent) {
      await recountChildren(ctx, parent._id);
      await addActivity(ctx, parent._id, { authorId: by, kind: 'change', body: `removed sub-issue ${key}: ${why}` });
    }
  }
  const kids = await childrenOf(ctx, issue._id);
  for (const c of kids) {
    await ctx.db.patch('issues', c._id, { parentId: undefined });
    await addActivity(ctx, c._id, { authorId: by, kind: 'change', body: `is no longer a sub-issue of ${key}: ${why}` });
  }
  if (kids.length) await ctx.db.patch('issues', issue._id, { children: undefined });
}
