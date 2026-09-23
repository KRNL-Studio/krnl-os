import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import { perms as permsV } from './schema';
import { ALL_EDIT, fail, isAdmin, requireMember } from './lib/access';

export async function sha256(text: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function newKey() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return 'atlas_' + b64;
}

/** Make a key for a device. The key is returned once and never stored. */
export const create = mutation({
  args: { workspaceId: v.id('workspaces'), label: v.string(), perms: v.optional(permsV) },
  returns: v.object({ id: v.id('apiKeys'), key: v.string() }),
  handler: async (ctx, { workspaceId, label, perms }) => {
    const me = await requireMember(ctx, workspaceId);
    if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can make agent keys');
    const name = label.trim().slice(0, 60);
    if (!name) fail('bad_request', 'Name the device this key is for');
    const key = newKey();
    const id = await ctx.db.insert('apiKeys', {
      workspaceId,
      label: name,
      tokenHash: await sha256(key),
      hint: key.slice(-4),
      perms: perms ?? ALL_EDIT,
      createdBy: me._id,
      revoked: false,
    });
    return { id, key };
  },
});

export const list = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.array(
    v.object({
      _id: v.id('apiKeys'),
      label: v.string(),
      hint: v.string(),
      perms: permsV,
      lastUsedAt: v.optional(v.number()),
      revoked: v.boolean(),
      createdAt: v.number(),
      agents: v.array(v.string()),
    }),
  ),
  handler: async (ctx, { workspaceId }) => {
    const me = await requireMember(ctx, workspaceId);
    if (!isAdmin(me)) return [];
    const keys = await ctx.db.query('apiKeys').withIndex('by_workspaceId', (q) => q.eq('workspaceId', workspaceId)).order('desc').take(100);
    const agents = await ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', workspaceId).eq('kind', 'agent'))
      .take(500);
    return keys.map((k) => ({
      _id: k._id,
      label: k.label,
      hint: k.hint,
      perms: k.perms,
      lastUsedAt: k.lastUsedAt,
      revoked: k.revoked,
      createdAt: k._creationTime,
      agents: agents.filter((a) => a.agent?.keyId === k._id && !a.removed).map((a) => a.name),
    }));
  },
});

export const revoke = mutation({
  args: { keyId: v.id('apiKeys') },
  returns: v.null(),
  handler: async (ctx, { keyId }) => {
    const k = await ctx.db.get('apiKeys', keyId);
    if (!k) fail('not_found', 'No such key');
    const me = await requireMember(ctx, k.workspaceId);
    if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can revoke keys');
    await ctx.db.patch('apiKeys', keyId, { revoked: true });
    return null;
  },
});

/** The key behind a bearer token, if it is live. */
export async function keyFor(ctx: QueryCtx | MutationCtx, tokenHash: string) {
  const k = await ctx.db.query('apiKeys').withIndex('by_tokenHash', (q) => q.eq('tokenHash', tokenHash)).unique();
  return k && !k.revoked ? k : null;
}
