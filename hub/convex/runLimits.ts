import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import { runSettings } from './schema';
import { assertCan, fail, memberOf, requireMember } from './lib/access';
import { accessOut, deviceAccess, deviceFor } from './lib/runPolicy';

/** Device policy only; project agents:edit is still checked when a run starts. */
export const availability = query({
  args: { workspaceId: v.id('workspaces'), refreshAt: v.optional(v.number()) },
  returns: v.array(v.object({ agentId: v.id('members'), access: accessOut })),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return [];
    const agents = await ctx.db.query('members').withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', workspaceId).eq('kind', 'agent')).take(500);
    const cache = new Map<string, Awaited<ReturnType<typeof deviceAccess>>>();
    const out = [];
    for (const agent of agents) {
      if (agent.removed) continue;
      const device = await deviceFor(ctx, agent);
      let access;
      if (device) {
        access = cache.get(device.key._id) ?? await deviceAccess(ctx, device.key, device.owner, me);
        cache.set(device.key._id, access);
      } else {
        access = { allowed: false, reason: `${agent.name} has no connected device with an active human owner. Ask its owner to reconnect it on the Agents page.`, used: 0, usageCapped: false, limit: null, remaining: null };
      }
      out.push({ agentId: agent._id, access });
    }
    return out;
  },
});

export const devices = query({
  args: { workspaceId: v.id('workspaces'), refreshAt: v.optional(v.number()) },
  returns: v.array(v.object({
    keyId: v.id('apiKeys'), label: v.string(), ownerId: v.id('members'), ownerName: v.string(),
    settings: v.optional(runSettings), access: accessOut,
    usage: v.array(v.object({ memberId: v.id('members'), access: accessOut })),
  })),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return [];
    const keys = await ctx.db.query('apiKeys').withIndex('by_workspaceId', (q) => q.eq('workspaceId', workspaceId)).take(200);
    const out = [];
    for (const key of keys) {
      if (key.revoked) continue;
      const owner = await ctx.db.get('members', key.createdBy);
      if (!owner || owner.removed || owner.kind !== 'human' || owner.workspaceId !== workspaceId) continue;
      const own = owner._id === me._id;
      const usage = [];
      if (own) {
        for (const id of new Set([owner._id, ...(key.runSettings?.allowed ?? [])])) {
          const person = await ctx.db.get('members', id);
          if (!person || person.removed || person.workspaceId !== workspaceId) continue;
          usage.push({ memberId: id, access: await deviceAccess(ctx, key, owner, person) });
        }
      }
      // Never expose the key, its hash, or other people's quotas to a non-owner.
      out.push({ keyId: key._id, label: key.label, ownerId: owner._id, ownerName: owner.name,
        settings: own ? key.runSettings ?? { allowed: [], dailyLimit: 20, overrides: [] } : undefined,
        access: await deviceAccess(ctx, key, owner, me), usage });
    }
    return out;
  },
});

export const update = mutation({
  args: { keyId: v.id('apiKeys'), settings: runSettings },
  returns: v.null(),
  handler: async (ctx, { keyId, settings }) => {
    const key = await ctx.db.get('apiKeys', keyId);
    if (!key || key.revoked) fail('not_found', 'That device is no longer connected');
    const me = await requireMember(ctx, key.workspaceId);
    if (me.kind !== 'human' || key.createdBy !== me._id) fail('forbidden', 'Only the person who owns this device can change who starts runs');
    await assertCan(ctx, me, undefined, 'agents', 'edit');
    const validLimit = (n: number) => Number.isSafeInteger(n) && n >= 0;
    if (!validLimit(settings.dailyLimit) || settings.overrides.some((o) => o.limit !== null && !validLimit(o.limit))) {
      fail('bad_request', 'Use a non-negative whole-number daily limit, or unlimited for a person');
    }
    if (settings.allowed.length > 500 || settings.overrides.length > 500) fail('bad_request', 'Too many people');
    const allowed = [...new Set(settings.allowed)].filter((id) => id !== me._id);
    for (const id of allowed) {
      const person = await ctx.db.get('members', id);
      if (!person || person.removed || person.kind !== 'human' || person.workspaceId !== key.workspaceId) fail('bad_request', 'Pick current people from this workspace');
    }
    if (new Set(settings.overrides.map((o) => o.memberId)).size !== settings.overrides.length || settings.overrides.some((o) => !allowed.includes(o.memberId))) {
      fail('bad_request', 'Set one override per allowed person');
    }
    await ctx.db.patch('apiKeys', keyId, { runSettings: { ...settings, allowed } });
    return null;
  },
});
