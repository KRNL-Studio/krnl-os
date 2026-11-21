import { v } from 'convex/values';
import { internalMutation } from './_generated/server';
import { purge, recoverPurges, rootOf } from './lib/purge';
import { activeDeletion } from './lib/access';

/*
 * Deleting for good, as the rest of the service will call it. Internal only: no client, agent or MCP
 * tool reaches these yet. The walk and the map of what hangs off what are in lib/purge.ts.
 */

const progress = v.object({
  deletionId: v.id('deletions'),
  done: v.boolean(),
  removed: v.object({ rows: v.number(), files: v.number(), bytes: v.number() }),
});

/**
 * Start removing a root: a doc, database, database row, board, channel, message, issue, project, workspace or account.
 * Refused with a ConvexError, and nothing written, while a message still has replies (they are other
 * people's, so step 2 leaves a "deleted" line instead) or a run is queued or running beneath the root.
 */
export const start = internalMutation({
  args: {
    root: v.union(
      v.object({ kind: v.literal('doc'), id: v.id('docs') }),
      v.object({ kind: v.literal('database'), id: v.id('databases') }),
      v.object({ kind: v.literal('row'), id: v.id('databaseRows') }),
      v.object({ kind: v.literal('board'), id: v.id('boards') }),
      v.object({ kind: v.literal('channel'), id: v.id('channels') }),
      v.object({ kind: v.literal('message'), id: v.id('messages') }),
      v.object({ kind: v.literal('issue'), id: v.id('issues') }),
      v.object({ kind: v.literal('project'), id: v.id('projects') }),
      v.object({ kind: v.literal('workspace'), id: v.id('workspaces') }),
      v.object({ kind: v.literal('user'), id: v.id('users') }),
    ),
    // Who asked: absent when the service started it, as a scheduled deletion does.
    by: v.optional(v.union(v.id('members'), v.id('users'))),
  },
  returns: progress,
  handler: async (ctx, { root, by }) => await purge(ctx, root, { by }),
});

/** The next batch of a purge that `start` or an earlier `step` could not finish in one call. */
export const step = internalMutation({
  args: { deletionId: v.id('deletions') },
  returns: progress,
  handler: async (ctx, { deletionId }) => {
    const log = await ctx.db.get('deletions', deletionId);
    const root = log && !log.finishedAt ? rootOf(ctx, log) : null;
    const { scheduledFunctionId } = await ctx.meta.getRequestMetadata();
    if (!log || !root || log.next !== (scheduledFunctionId ?? undefined) ||
      deletionId !== (await activeDeletion(ctx, log.rootId))?._id) return { deletionId, done: true, removed: { rows: 0, files: 0, bytes: 0 } };
    return await purge(ctx, root, { deletionId });
  },
});


/** Gives interrupted purges another batch even after their normal pages are closed. */
export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    await recoverPurges(ctx);
    return null;
  },
});
