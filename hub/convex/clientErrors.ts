// Errors the app reports about itself (KOB-39). The server records them from two places: the
// browser's error boundaries, through POST /api/client-error, and an RPC call that failed with a server
// error. Both land here, so one error seen a hundred times is one row with a count.
import { v } from 'convex/values';
import type { Id } from './_generated/dataModel';
import { internalMutation } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import { memberOf } from './lib/access';
import { cleanMessage, cleanRoute, fingerprintOf } from './lib/clientErrors';

/** Only the newest rows by last seen are kept. */
export const MAX_CLIENT_ERRORS = 1000;

/** The workspace, when the reporter is a member of it. A report never names a workspace its sender is not in. */
async function reporterWorkspace(ctx: MutationCtx, raw: string | undefined): Promise<Id<'workspaces'> | undefined> {
  const id = raw ? ctx.db.normalizeId('workspaces', raw) : null;
  return id && (await memberOf(ctx, id)) ? id : undefined;
}

export const record = internalMutation({
  args: {
    source: v.union(v.literal('browser'), v.literal('server')),
    message: v.string(),
    route: v.string(),
    workspaceId: v.optional(v.string()),
    commit: v.optional(v.string()),
    /** More than one when this instance held back repeats of a server error (server/clientErrors.ts). */
    count: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const message = cleanMessage(args.message);
    const route = cleanRoute(args.route);
    const workspaceId = await reporterWorkspace(ctx, args.workspaceId);
    const fingerprint = await fingerprintOf({ source: args.source, workspaceId, message, route });
    const count = Math.min(Math.max(Math.floor(args.count ?? 1), 1), 100_000);
    const now = Date.now();
    const seen = await ctx.db
      .query('clientErrors')
      .withIndex('by_fingerprint', (q) => q.eq('fingerprint', fingerprint))
      .first();
    if (seen) {
      await ctx.db.patch('clientErrors', seen._id, { lastSeen: now, count: seen.count + count });
      return null;
    }
    await ctx.db.insert('clientErrors', {
      ...(workspaceId ? { workspaceId } : {}),
      source: args.source,
      fingerprint,
      message,
      route,
      ...(args.commit ? { commit: args.commit.slice(0, 64) } : {}),
      firstSeen: now,
      lastSeen: now,
      count,
    });
    // A new row can only push the table one over, so this is one read of the cap and at most a few deletes.
    const newest = await ctx.db
      .query('clientErrors')
      .withIndex('by_lastSeen')
      .order('desc')
      .take(MAX_CLIENT_ERRORS + 1);
    for (const old of newest.slice(MAX_CLIENT_ERRORS)) await ctx.db.delete('clientErrors', old._id);
    return null;
  },
});
