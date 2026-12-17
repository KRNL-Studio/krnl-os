import { v } from 'convex/values';
import { mutation } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Doc } from './_generated/dataModel';
import type { Infer } from 'convex/values';
import { access, assertCanAt, requireMember } from './lib/access';
import { eachOnce, manyV } from './lib/many';
import { updateDoc } from './docs';
import { updateBoard } from './boards';
import { archiveChannel } from './channels';
import { assertMayChangeProject, updateProjectFor } from './projects';

// Archiving and restoring several things at once (KOB-146): pages, boards, channels and projects, from a list or an
// archive view. Each goes as it would alone, by its own rule; one that cannot is skipped, saying why.

export const archivable = v.union(
  v.object({ kind: v.literal('doc'), id: v.id('docs') }),
  v.object({ kind: v.literal('database'), id: v.id('databases') }),
  v.object({ kind: v.literal('board'), id: v.id('boards') }),
  v.object({ kind: v.literal('channel'), id: v.id('channels') }),
  v.object({ kind: v.literal('project'), id: v.id('projects') }),
);
export type Archivable = Infer<typeof archivable>;

const GONE = 'it has gone, or you cannot see it';

// Each case checks access before it says whether the thing is archived, so one hidden from `me` gets the same
// answer either way.
async function archiveOne(ctx: MutationCtx, me: Doc<'members'>, t: Archivable, archived: boolean) {
  const already = archived ? 'it is archived already' : 'it is not archived';
  switch (t.kind) {
    case 'doc': {
      const doc = await ctx.db.get('docs', t.id);
      if (!doc || doc.workspaceId !== me.workspaceId) return GONE;
      await assertCanAt(ctx, me, await access(ctx, me).docPlace(doc), 'docs', 'edit', 'doc');
      if (doc.archived === archived) return already;
      await updateDoc(ctx, me, doc, { archived });
      return;
    }
    case 'database':
      return 'a database is not archived: delete it forever instead';
    case 'board': {
      const board = await ctx.db.get('boards', t.id);
      if (!board || board.workspaceId !== me.workspaceId) return GONE;
      await assertCanAt(ctx, me, board, 'boards', 'edit', 'board');
      if (board.archived === archived) return already;
      await updateBoard(ctx, me, board, { archived });
      return;
    }
    case 'channel': {
      const channel = await ctx.db.get('channels', t.id);
      if (!channel || channel.workspaceId !== me.workspaceId) return GONE;
      await assertCanAt(ctx, me, channel, 'chat', 'view', 'channel');
      if (!!channel.archivedAt === archived) return already;
      await archiveChannel(ctx, me, channel, archived);
      return;
    }
    case 'project': {
      const project = await ctx.db.get('projects', t.id);
      if (!project || project.workspaceId !== me.workspaceId) return GONE;
      await assertMayChangeProject(ctx, me, project);
      if ((project.status === 'archived') === archived) return already;
      await updateProjectFor(ctx, me, project, { status: archived ? 'archived' : 'active' });
      return;
    }
  }
}

export async function archiveManyFor(ctx: MutationCtx, me: Doc<'members'>, targets: Archivable[], archived: boolean) {
  const byId = new Map(targets.map((t) => [t.id as string, t]));
  return await eachOnce([...byId.keys()], 'things', (id) => archiveOne(ctx, me, byId.get(id)!, archived));
}

/** Archive several pages, boards, channels or projects, or restore them, with archived false. */
export const setMany = mutation({
  args: { workspaceId: v.id('workspaces'), targets: v.array(archivable), archived: v.boolean() },
  returns: manyV,
  handler: async (ctx, { workspaceId, targets, archived }) =>
    await archiveManyFor(ctx, await requireMember(ctx, workspaceId), targets, archived),
});
