import { v } from 'convex/values';
import { query } from './_generated/server';
import { fail, memberOf } from './lib/access';
import { topicFor } from '../server/engine/runtime';

/* Who is online is Realtime presence, kept by the browsers themselves on one
   channel per workspace (src/backend/presence.ts); nothing is written here.
   This hands a member the channel's name, which only members can learn. */
export const room = query({
  args: { roomId: v.string() },
  returns: v.object({ topic: v.string(), memberId: v.id('members') }),
  handler: async (ctx, { roomId }) => {
    const ws = ctx.db.normalizeId('workspaces', roomId);
    if (!ws) fail('bad_request', 'Unknown room');
    const me = await memberOf(ctx, ws);
    if (!me) fail('forbidden', 'You are not in this workspace');
    return { topic: topicFor(`presence:${ws}`), memberId: me._id };
  },
});
