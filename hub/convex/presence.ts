import { v } from 'convex/values';
import { Presence } from '@convex-dev/presence';
import { components } from './_generated/api';
import { mutation, query } from './_generated/server';
import { fail, memberOf } from './lib/access';

export const presence = new Presence(components.presence);

/** One presence room per workspace; the user id is the member id. */
export const heartbeat = mutation({
  args: { roomId: v.string(), userId: v.string(), sessionId: v.string(), interval: v.number() },
  handler: async (ctx, { roomId, userId, sessionId, interval }) => {
    const ws = ctx.db.normalizeId('workspaces', roomId);
    if (!ws) fail('bad_request', 'Unknown room');
    const me = await memberOf(ctx, ws);
    if (!me || me._id !== userId) fail('forbidden', 'Not you');
    return await presence.heartbeat(ctx, roomId, userId, sessionId, interval);
  },
});

export const list = query({
  args: { roomToken: v.string() },
  handler: async (ctx, { roomToken }) => presence.list(ctx, roomToken),
});

export const disconnect = mutation({
  args: { sessionToken: v.string() },
  handler: async (ctx, { sessionToken }) => presence.disconnect(ctx, sessionToken),
});
