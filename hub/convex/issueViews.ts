import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { issueViewShape } from './schema';
import { access, atLeast, fail, memberOf, requireMember } from './lib/access';
import { cleanView, isDefaultView } from '../shared/issueView';

/*
 * Saved views of a project's issues: filters and a sort kept under a name. They are private. Every
 * row names the member it belongs to, and each function below reads or writes only the caller's own:
 * the listing goes through the (project, member) index with the caller's id, and a change to one
 * view starts from `mine`, which refuses anyone else. There is no way to ask for another person's.
 */

/** Views one person can keep in one project. */
export const VIEWS_MAX = 50;
export const NAME_MAX = 60;

const saved = v.object({ _id: v.id('issueViews'), name: v.string(), view: issueViewShape });

function cleanName(raw: string) {
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name) fail('bad_request', 'Give the view a name');
  if (name.length > NAME_MAX) fail('bad_request', `A name can be at most ${NAME_MAX} characters`);
  return name;
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The caller's own views in a project. */
function ownedBy(ctx: QueryCtx, projectId: Id<'projects'>, memberId: Id<'members'>) {
  return ctx.db
    .query('issueViews')
    .withIndex('by_projectId_and_memberId', (q) => q.eq('projectId', projectId).eq('memberId', memberId))
    .take(VIEWS_MAX);
}

/** The project and the caller as a member of its workspace, when they may see its issues. */
async function readableAs(ctx: QueryCtx, projectId: Id<'projects'>) {
  const project = await ctx.db.get('projects', projectId);
  if (!project) return null;
  const me = await memberOf(ctx, project.workspaceId);
  if (!me) return null;
  if (!atLeast((await access(ctx, me).perms(projectId)).issues, 'view')) return null;
  return { project, me };
}

/** One of the caller's views. Another person's is refused, as is one in a workspace the caller has left. */
async function mine(ctx: MutationCtx, viewId: Id<'issueViews'>): Promise<Doc<'issueViews'>> {
  const row = await ctx.db.get('issueViews', viewId);
  if (!row) fail('not_found', 'No such view');
  const me = await requireMember(ctx, row.workspaceId);
  if (row.memberId !== me._id) fail('forbidden', 'This is not your view');
  return row;
}

/** My saved views in a project, by name. */
export const list = query({
  args: { projectId: v.id('projects') },
  returns: v.array(saved),
  handler: async (ctx, { projectId }) => {
    const who = await readableAs(ctx, projectId);
    if (!who) return [];
    const rows = await ownedBy(ctx, projectId, who.me._id);
    return rows
      .map(({ _id, name, view }) => ({ _id, name, view }))
      .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base', numeric: true }));
  },
});

/** Keep the filters and sort under a name. A name I already use keeps its place and takes the new filters. */
export const save = mutation({
  args: { projectId: v.id('projects'), name: v.string(), view: issueViewShape },
  returns: v.object({ id: v.id('issueViews'), replaced: v.boolean() }),
  handler: async (ctx, a) => {
    if (!(await ctx.db.get('projects', a.projectId))) fail('not_found', 'No such project');
    const who = await readableAs(ctx, a.projectId);
    if (!who) fail('forbidden', 'You need access to issues here');
    const { project, me } = who;
    const name = cleanName(a.name);
    const view = cleanView(a.view);
    if (isDefaultView(view)) fail('bad_request', 'Choose a filter or a sort to save');
    const existing = await ownedBy(ctx, a.projectId, me._id);
    const same = existing.find((e) => sameName(e.name, name));
    if (same) {
      await ctx.db.patch('issueViews', same._id, { name, view });
      return { id: same._id, replaced: true };
    }
    if (existing.length >= VIEWS_MAX)
      fail('bad_request', `You can keep up to ${VIEWS_MAX} views in a project. Delete one first`);
    const id = await ctx.db.insert('issueViews', {
      workspaceId: project.workspaceId,
      projectId: a.projectId,
      memberId: me._id,
      name,
      view,
    });
    return { id, replaced: false };
  },
});

export const rename = mutation({
  args: { viewId: v.id('issueViews'), name: v.string() },
  returns: v.null(),
  handler: async (ctx, { viewId, name }) => {
    const row = await mine(ctx, viewId);
    const next = cleanName(name);
    const others = await ownedBy(ctx, row.projectId, row.memberId);
    if (others.some((o) => o._id !== row._id && sameName(o.name, next)))
      fail('conflict', `You already have a view called "${next}"`);
    await ctx.db.patch('issueViews', row._id, { name: next });
    return null;
  },
});

export const remove = mutation({
  args: { viewId: v.id('issueViews') },
  returns: v.null(),
  handler: async (ctx, { viewId }) => {
    const row = await mine(ctx, viewId);
    await ctx.db.delete('issueViews', row._id);
    return null;
  },
});
