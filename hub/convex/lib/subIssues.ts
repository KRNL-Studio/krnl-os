// Sub-issues, one level deep (KOB-127). KOB-9, KOB-52, KOB-48 and KOB-75 stayed open across many pull requests with
// their progress only in comments. A parent keeps a count of its children ("3 of 7 done"), recounted whenever a child
// joins or leaves, changes status, or is deleted.
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { access, fail, isAdmin, type Access } from './access';
import { issueAt } from './issueKeys';
import { projectsWithKey, workspaceProjects } from './projectKeys';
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
  const children = childTotals(all);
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

/** Refuses closing a parent with visible open children unless the caller confirms. */
export async function assertMayClose(ctx: QueryCtx, me: Doc<'members'>, issue: Doc<'issues'>, key: string) {
  const open = (await visibleChildren(ctx, access(ctx, me), issue)).filter((c) => !isClosed(c.status));
  if (!open.length) return;
  const keys = await Promise.all(open.slice(0, 5).map((c) => keyOf(ctx, c)));
  fail('conflict', `${key} has ${open.length === 1 ? '1 open sub-issue' : `${open.length} open sub-issues`} (${keys.join(', ')}${open.length > 5 ? ', …' : ''}). Close them first, or confirm closing it with them open.`);
}

export async function visibleParent(ctx: QueryCtx, ac: Access, issue: Doc<'issues'>) {
  const parent = issue.parentId ? await ctx.db.get('issues', issue.parentId) : null;
  return parent && parent.workspaceId === issue.workspaceId && (await ac.can(parent, 'issues', 'view')) ? parent : null;
}

export async function visibleChildren(ctx: QueryCtx, ac: Access, issue: Doc<'issues'>) {
  const visible = [];
  for (const child of await childrenOf(ctx, issue._id))
    if (child.workspaceId === issue.workspaceId && await ac.can(child, 'issues', 'view')) visible.push(child);
  return visible;
}

export function childTotals(children: Doc<'issues'>[]) {
  if (!children.length) return undefined;
  const counted = children.filter((c) => c.status !== 'canceled');
  return { done: counted.filter((c) => c.status === 'done').length, total: counted.length };
}

export async function projectIssueFamily(ctx: QueryCtx, ac: Access, issue: Doc<'issues'>) {
  return {
    ...issue,
    parentId: (await visibleParent(ctx, ac, issue))?._id,
    children: issue.children ? childTotals(await visibleChildren(ctx, ac, issue)) : undefined,
  };
}

/** Old family activity stored a key in its text. Resolve it through the project's historical keys and moves. */
export async function visibleFamilyActivity(ctx: QueryCtx, ac: Access, entry: Doc<'issueActivity'>) {
  if (entry.kind !== 'change') return true;
  let related = entry.relatedIssueId ? await ctx.db.get('issues', entry.relatedIssueId) : null;
  if (!entry.relatedIssueId) {
    const match = /^(?:added sub-issue |removed sub-issue |made it a sub-issue of |took it out of |is no longer a sub-issue of )([A-Za-z0-9]+)-(\d+)(?:$|: )/.exec(entry.body);
    if (!match) return entry.body !== 'took it out of its parent' || isAdmin(ac.me);
    const projects = await projectsWithKey(ctx, await workspaceProjects(ctx, ac.me.workspaceId), match[1]);
    if (projects.length === 1) related = await issueAt(ctx, projects[0]._id, Number(match[2]));
    if (related && related._creationTime > entry._creationTime) related = null;
  }
  // Workspace administrators can read the history even after the related issue has been deleted.
  return related ? related.workspaceId === ac.me.workspaceId && await ac.can(related, 'issues', 'view') : isAdmin(ac.me);
}

/** Check every edge before a move or deletion can write to another issue. */
export async function assertMayLeaveFamily(ctx: QueryCtx, me: Doc<'members'>, issue: Doc<'issues'>) {
  const ac = access(ctx, me);
  const parent = issue.parentId ? await ctx.db.get('issues', issue.parentId) : null;
  const children = await childrenOf(ctx, issue._id);
  for (const relative of parent ? [parent, ...children] : children)
    if (relative.workspaceId !== issue.workspaceId || !(await ac.can(relative, 'issues', 'edit'))) fail('not_found', 'No such issue');
  return { parent, children };
}

/** Takes an issue out of its family. For a move to another project and for deleting it. */
export async function leaveFamily(ctx: MutationCtx, issue: Doc<'issues'>, me: Doc<'members'>, why: string) {
  const { parent, children } = await assertMayLeaveFamily(ctx, me, issue);
  const key = await keyOf(ctx, issue);
  if (issue.parentId) {
    await ctx.db.patch('issues', issue._id, { parentId: undefined });
    if (parent) {
      await recountChildren(ctx, parent._id);
      await addActivity(ctx, parent._id, { authorId: me._id, kind: 'change', body: `removed sub-issue ${key}: ${why}`, relatedIssueId: issue._id });
    }
  }
  for (const child of children) {
    await ctx.db.patch('issues', child._id, { parentId: undefined });
    await addActivity(ctx, child._id, { authorId: me._id, kind: 'change', body: `is no longer a sub-issue of ${key}: ${why}`, relatedIssueId: issue._id });
  }
  if (children.length) await ctx.db.patch('issues', issue._id, { children: undefined });
}
