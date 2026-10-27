import { v } from 'convex/values';
import { internalMutation, mutation } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { access, fail, FOLDER_LIMIT, isAdmin, requireMember, visibleProjectIds } from './lib/access';
import { MAX_DEPTH } from './folders';
import { stalled } from './lib/moves';

/*
 * Before a project is deleted for good (KOB-35), an owner or admin can move its docs, databases and boards to
 * another project, so they outlive it. The folders they are filed in come too, under one new folder named after
 * the old project, each letting in the same people. Issues, channels and the rest go with the project.
 * While the move goes on, neither project can be deleted for good (deleteForever.ts) and neither one's folders
 * can change (lib/moves.ts), and each batch files what it moves by the folder it is in when it moves.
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
    if (from.deletingAt) fail('bad_request', 'This project is being deleted for good');
    if (from.status !== 'archived') fail('bad_request', 'Archive the project first');
    if (from.moving) {
      // A move whose next batch failed carries on from where it stopped, to the same project.
      if (from.moving.to !== to || !(await stalled(ctx, from.moving.next)))
        fail('bad_request', 'Its docs, databases and boards are moving already');
      return { done: await moveSome(ctx, projectId) };
    }
    if (from.movingIn)
      fail('bad_request', 'Another project’s docs, databases and boards are moving into it. Try once they are there.');
    const target = await ctx.db.get('projects', to);
    const visible = await visibleProjectIds(ctx, me);
    if (!target || target.workspaceId !== from.workspaceId || !(visible === 'all' || visible.has(to)))
      fail('not_found', 'No such project to move them to');
    if (to === projectId || target.status === 'archived' || target.deletingAt)
      fail('bad_request', 'Choose a project that is not archived');
    if (target.moving) fail('bad_request', 'That project’s own docs are moving to another project. Choose another.');
    if (target.movingIn) fail('bad_request', 'Another project’s docs are moving into that one. Try once they are there.');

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
    await ctx.db.patch('projects', to, { movingIn: projectId });
    return { done: await moveSome(ctx, projectId) };
  },
});

/**
 * Where something filed in `folderId` goes in the project it moves to: the copy of its folder. A folder with no copy
 * yet, or whose copy has gone, is copied now as it is, so nothing lands in a folder wider than the one it left. One
 * that cannot be found lets in only owners and admins (lib/access.ts), and so does the folder made for it.
 */
function placer(ctx: MutationCtx, from: Doc<'projects'> & { moving: NonNullable<Doc<'projects'>['moving']> }) {
  const { to } = from.moving;
  const copies = new Map(from.moving.folders.map((f) => [f.from, f.to]));
  let top = from.moving.top;
  const there = async (id: Id<'folders'>) => (await ctx.db.get('folders', id))?.projectId === to;
  const make = async (f: Pick<Doc<'folders'>, 'name' | 'order' | 'restrictedTo'>, parentId?: Id<'folders'>) =>
    await ctx.db.insert('folders', {
      workspaceId: from.workspaceId,
      projectId: to,
      ...(parentId ? { parentId } : {}),
      name: f.name,
      order: f.order,
      ...(f.restrictedTo ? { restrictedTo: f.restrictedTo } : {}),
    });
  const place = async (folderId: Id<'folders'> | undefined, depth = 0): Promise<Id<'folders'>> => {
    if (!folderId) {
      if (!(await there(top))) {
        const last = await ctx.db
          .query('folders')
          .withIndex('by_workspaceId_and_projectId_and_order', (q) =>
            q.eq('workspaceId', from.workspaceId).eq('projectId', to),
          )
          .order('desc')
          .first();
        top = await make({ name: from.name, order: (last?.order ?? 0) + 1 });
      }
      return top;
    }
    const copy = copies.get(folderId);
    if (copy && (await there(copy))) return copy;
    const f = await ctx.db.get('folders', folderId);
    const made =
      f && f.projectId === from._id && depth < MAX_DEPTH
        ? await make(f, await place(f.parentId, depth + 1))
        : await make({ name: 'Owners and admins only', order: 0, restrictedTo: [] }, await place(undefined));
    copies.set(folderId, made);
    return made;
  };
  const save = async (next: Id<'_scheduled_functions'>) =>
    await ctx.db.patch('projects', from._id, {
      moving: { to, top, folders: [...copies].map(([was, now]) => ({ from: was, to: now })), next },
    });
  return { place, save };
}

/** Moves the next docs, databases and boards, and schedules the rest. True once all of them are moved. */
async function moveSome(ctx: MutationCtx, projectId: Id<'projects'>) {
  const from = await ctx.db.get('projects', projectId);
  if (!from?.moving) return true;
  const { to } = from.moving;
  const { place, save } = placer(ctx, { ...from, moving: from.moving });
  const ws = from.workspaceId;
  let moved = 0;

  const docs = await ctx.db
    .query('docs')
    .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', ws).eq('projectId', projectId))
    .take(MOVED_PER_CALL);
  for (const d of docs) {
    // A child page, and a database's row or template page, goes wherever its parent goes, with no folder of its own.
    const inherits = d.parentId || d.databaseRowId || d.databaseTemplateId;
    await ctx.db.patch('docs', d._id, { projectId: to, folderId: inherits ? undefined : await place(d.folderId) });
  }
  moved += docs.length;
  if (moved < MOVED_PER_CALL) {
    const databases = await ctx.db
      .query('databases')
      .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', ws).eq('projectId', projectId))
      .take(MOVED_PER_CALL - moved);
    for (const d of databases)
      await ctx.db.patch('databases', d._id, { projectId: to, folderId: await place(d.folderId) });
    moved += databases.length;
  }
  if (moved < MOVED_PER_CALL) {
    const boards = await ctx.db
      .query('boards')
      .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', ws).eq('projectId', projectId))
      .take(MOVED_PER_CALL - moved);
    for (const b of boards) await ctx.db.patch('boards', b._id, { projectId: to, folderId: await place(b.folderId) });
    moved += boards.length;
  }
  if (moved < MOVED_PER_CALL) {
    await ctx.db.patch('projects', projectId, { moving: undefined });
    if ((await ctx.db.get('projects', to))?.movingIn === projectId)
      await ctx.db.patch('projects', to, { movingIn: undefined });
    return true;
  }
  await save(await ctx.scheduler.runAfter(0, internal.moveKnowledge.step, { projectId }));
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
