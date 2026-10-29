import { v } from 'convex/values';
import { internalMutation } from './_generated/server';

/** A row this old has done its job: nothing asks about a sign-in older than 10 minutes. */
const KEEP_MS = 24 * 60 * 60_000;

/** A new sign-in session started (server/session.ts, KOB-17). Old rows go as new ones come. */
export const started = internalMutation({
  args: { sid: v.string() },
  returns: v.null(),
  handler: async (ctx, { sid }) => {
    const now = Date.now();
    if (sid.length > 200) return null;
    await ctx.db.insert('signIns', { sid, at: now });
    const old = await ctx.db
      .query('signIns')
      .withIndex('by_at', (q) => q.lt('at', now - KEEP_MS))
      .take(20);
    for (const row of old) await ctx.db.delete('signIns', row._id);
    return null;
  },
});
