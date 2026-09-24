import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import schema from './schema';
import { currentUser, fail } from './lib/access';

const userDoc = schema.doc('users');

export const me = query({
  args: {},
  returns: v.union(userDoc, v.null()),
  handler: async (ctx) => currentUser(ctx),
});

/** Called once the browser has a session. Sign-up made the row; this returns it. */
export const ensure = mutation({
  args: {},
  returns: v.id('users'),
  handler: async (ctx) => {
    const user = await currentUser(ctx);
    if (!user) fail('unauthenticated', 'Sign in first');
    return user._id;
  },
});

export const rename = mutation({
  args: { name: v.string() },
  returns: v.null(),
  handler: async (ctx, { name }) => {
    const user = await currentUser(ctx);
    if (!user) fail('unauthenticated', 'Sign in first');
    const clean = name.trim().slice(0, 60);
    if (!clean) fail('bad_request', 'Name cannot be empty');
    await ctx.db.patch('users', user._id, { name: clean });
    // Keep the name people see in every workspace in step.
    const rows = await ctx.db
      .query('members')
      .withIndex('by_userId_and_workspaceId', (q) => q.eq('userId', user._id))
      .take(200);
    for (const m of rows) await ctx.db.patch('members', m._id, { name: clean });
    return null;
  },
});
