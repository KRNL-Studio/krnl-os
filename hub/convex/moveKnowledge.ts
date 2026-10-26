import { v } from 'convex/values';
import { internalMutation, mutation } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { access, fail, FOLDER_LIMIT, isAdmin, requireMember, visibleProjectIds } from './lib/access';
import { MAX_DEPTH } from './folders';

/*
 * Before a project is deleted for good (KOB-35), an owner or admin can move its docs, databases and boards to
 * another project, so they outlive it. The folders they are filed in come too, under one new folder named after
 * the old project, each letting in the same people. Issues, channels and the rest go with the project.
 * While the move goes on, neither project can be deleted for good (deleteForever.ts).
 */

/** Docs, databases and boards moved in one call; the rest are moved by the next call. */
export const MOVED_PER_CALL = 200;

export const start = mutation({
  args: { projectId: v.id('projects'), to: v.id('projects') },
  returns: v.object({ done: v.boolean() }),
  handler: async (ctx, { projectId, to }) => {
    const from = await ctx.db.get('projects', projectId);
    if (!from) fail('not_found', 'No such project');
    const me = await requireMember(ctx, from.workspaceId);
    if (me.kind !== 'human' || !isAdmin(me))
      fail('forbidden', 'Only an owner or admin can move a project’s docs, databases and boards');
    if (from.status !== 'archived') fail('bad_request', 'Archive the project first');
    if (from.moving) fail('bad_request', 'Its docs, databases and boards are moving already');
    const target = await ctx.db.get('projects', to);
    const visible = await visibleProjectIds(ctx, me);
    if (!target || target.workspaceId !== from.workspaceId || !(visible === 'all' || visible.has(to)))
      fail('not_found', 'No such project to move them to');
    if (to === projectId || target.status === 'archived') fail('bad_request', 'Choose a project that is not archived');

    // Every folder in the workspace is read for access checks, so the copies must fit under the same cap.
    const all = await access(ctx, me).folders();
    const theirs = [...all.values()].filter((f) => f.projectId === projectId);
    if (all.truncated || all.size + theirs.length + 1 > FOLDER_LIMIT)
      fail('bad_request', 'This workspace has too many folders to copy these. Delete some empty folders first.');
    const depth = (f: Doc<'folders'>) => {
      let n = 1;
      for (let p = f.parentId && all.get(f.parentId); p && n <= MAX_DEPTH; p = p.parentId && all.get(p.parentId)) n++;
      return n;
    };
    const ordered = theirs.map((f) => ({ f, depth: depth(f) })).sort((a, b) => a.depth - b.depth);
    if (ordered.some((x) => x.depth + 1 > MAX_DEPTH))
      fail('bad_request', 'Its folders go too deep to fit under one more. Move the deepest ones up first.');

    const last = [...all.values()]
      .filter((f) => f.projectId === to && !f.parentId)
      .sort((a, b) => b.order - a.order)[0];
    const top = await ctx.db.insert('folders', {
      workspaceId: from.workspaceId,
      projectId: to,
      name: from.name,
      order: (last?.order ?? 0) + 1,
    });
    // Parents before children, so each copy has its parent's copy to go under.
    const copies = new Map<Id<'folders'>, Id<'folders'>>();
    for (const { f } of ordered) {
      copies.set(
        f._id,
        await ctx.db.insert('folders', {
          workspaceId: from.workspaceId,
          projectId: to,
          parentId: (f.parentId && copies.get(f.parentId)) || top,
          name: f.name,
          order: f.order,
          ...(f.restrictedTo ? { restrictedTo: f.restrictedTo } : {}),
        }),
      );
    }
    await ctx.db.patch('projects', projectId, {
      moving: { to, top, folders: [...copies].map(([was, now]) => ({ from: was, to: now })) },
    });
    return { done: await moveSome(ctx, projectId) };
  },
});

/** Moves the next docs, databases and boards, and schedules the rest. True once all of them are moved. */
async function moveSome(ctx: MutationCtx, projectId: Id<'projects'>) {
  const from = await ctx.db.get('projects', projectId);
  if (!from?.moving) return true;
  const { to, top } = from.moving;
  const copies = new Map(from.moving.folders.map((f) => [f.from, f.to]));
  const place = (folderId: Id<'folders'> | undefined) => (folderId && copies.get(folderId)) || top;
  const ws = from.workspaceId;
  let moved = 0;

  const docs = await ctx.db
    .query('docs')
    .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', ws).eq('projectId', projectId))
    .take(MOVED_PER_CALL);
  for (const d of docs) {
    // A child page, and a database's row or template page, goes wherever its parent goes, with no folder of its own.
    const inherits = d.parentId || d.databaseRowId || d.databaseTemplateId;
    await ctx.db.patch('docs', d._id, { projectId: to, folderId: inherits ? undefined : place(d.folderId) });
  }
  moved += docs.length;
  if (moved < MOVED_PER_CALL) {
    const databases = await ctx.db
      .query('databases')
      .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', ws).eq('projectId', projectId))
      .take(MOVED_PER_CALL - moved);
    for (const d of databases) await ctx.db.patch('databases', d._id, { projectId: to, folderId: place(d.folderId) });
    moved += databases.length;
  }
  if (moved < MOVED_PER_CALL) {
    const boards = await ctx.db
      .query('boards')
      .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', ws).eq('projectId', projectId))
      .take(MOVED_PER_CALL - moved);
    for (const b of boards) await ctx.db.patch('boards', b._id, { projectId: to, folderId: place(b.folderId) });
    moved += boards.length;
  }
  if (moved < MOVED_PER_CALL) {
    await ctx.db.patch('projects', projectId, { moving: undefined });
    return true;
  }
  await ctx.scheduler.runAfter(0, internal.moveKnowledge.step, { projectId });
  return false;
}

export const step = internalMutation({
  args: { projectId: v.id('projects') },
  returns: v.null(),
  handler: async (ctx, { projectId }) => {
    await moveSome(ctx, projectId);
    return null;
  },
});
