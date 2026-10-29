import { v } from 'convex/values';
import { RateLimiter, MINUTE } from '@convex-dev/rate-limiter';
import { components } from './_generated/api';
import { internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc } from './_generated/dataModel';
import { perms as permsV } from './schema';
import { ALL_EDIT, assertOpen, closingAt, currentMembers, fail, isAdmin, keyAgents, requireMember } from './lib/access';
import { takeVisible } from './lib/scan';
import { DISCONNECTED, failQueued } from './runs';

export async function sha256(text: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 32 random bytes, URL-safe, after a prefix that says what it is. */
export function newSecret(prefix: string) {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return prefix + b64;
}

const newKey = () => newSecret('atlas_');

/** Rate-limit key for the caller's network address (ctx.client, set by the transport). The address is
 *  hashed before it reaches the limiter's table; a caller with no known address shares one bucket. */
export async function callerKey(ctx: object): Promise<string> {
  const ip = (ctx as { client?: { ip?: string | null } }).client?.ip;
  return ip ? `ip:${await sha256(`atlas-client-ip:${ip}`)}` : 'ip:unknown';
}

// Unauthenticated attempts are charged to the caller's address, so one client cannot use up the
// allowance of everyone else. The `…All` buckets are a generous ceiling over every caller together.
const limiter = new RateLimiter(components.rateLimiter, {
  redeemPairing: { kind: 'token bucket', rate: 20, period: MINUTE, capacity: 20 },
  redeemPairingAll: { kind: 'token bucket', rate: 200, period: MINUTE, capacity: 200 },
});

const PAIR_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PAIR_TTL = 15 * MINUTE;

/** Start connecting a device: a one-time code for the setup command. The
 *  device trades it for a key, so no key is ever copied by hand. */
export const startPairing = mutation({
  args: { workspaceId: v.id('workspaces'), label: v.string(), perms: v.optional(permsV), invited: v.optional(v.boolean()) },
  returns: v.object({ pairingId: v.id('pairings'), code: v.string() }),
  handler: async (ctx, { workspaceId, label, perms, invited }) => {
    const me = await requireMember(ctx, workspaceId);
    if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can connect devices');
    await assertOpen(ctx, workspaceId);
    const name = label.trim().slice(0, 60);
    if (!name) fail('bad_request', 'Name the device');
    const bytes = new Uint8Array(14);
    crypto.getRandomValues(bytes);
    const code = [...bytes].map((b) => PAIR_ALPHABET[b % PAIR_ALPHABET.length]).join('');
    const pairingId = await ctx.db.insert('pairings', {
      workspaceId,
      label: name,
      perms: perms ?? ALL_EDIT,
      codeHash: await sha256(code),
      expiresAt: Date.now() + PAIR_TTL,
      createdBy: me._id,
      ...(invited ? { invited: true } : {}),
    });
    return { pairingId, code };
  },
});

/** The setup page watches this to show the device arriving. */
export const pairing = query({
  args: { pairingId: v.id('pairings') },
  returns: v.union(
    v.null(),
    v.object({
      state: v.union(v.literal('waiting'), v.literal('connected'), v.literal('expired')),
      device: v.optional(v.string()),
      found: v.array(v.object({ name: v.string(), ready: v.boolean(), note: v.optional(v.string()) })),
    }),
  ),
  handler: async (ctx, { pairingId }) => {
    const p = await ctx.db.get('pairings', pairingId);
    if (!p) return null;
    const me = await requireMember(ctx, p.workspaceId);
    if (p.createdBy !== me._id && !isAdmin(me)) return null;
    const state = p.keyId ? ('connected' as const) : p.expiresAt < Date.now() ? ('expired' as const) : ('waiting' as const);
    return { state, device: p.device, found: p.found ?? [] };
  },
});

/** The device side of pairing, called from POST /api/pair. */
export const redeemPairing = internalMutation({
  args: {
    code: v.string(),
    device: v.string(),
    found: v.array(v.object({ name: v.string(), ready: v.boolean(), note: v.optional(v.string()) })),
  },
  returns: v.union(
    v.object({ ok: v.literal(true), key: v.string(), workspace: v.string(), label: v.string(), invited: v.boolean() }),
    v.object({ ok: v.literal(false), error: v.string() }),
  ),
  handler: async (ctx, { code, device, found }) => {
    // Returned, not thrown, so the rate-limit count sticks.
    const attempt = await limiter.limit(ctx, 'redeemPairing', { key: await callerKey(ctx) });
    if (!attempt.ok || !(await limiter.limit(ctx, 'redeemPairingAll')).ok)
      return { ok: false as const, error: 'Too many tries; wait a minute' };
    const codeHash = await sha256(code.trim().toUpperCase());
    const p = await ctx.db.query('pairings').withIndex('by_codeHash', (q) => q.eq('codeHash', codeHash)).unique();
    if (!p || p.keyId || p.expiresAt < Date.now()) return { ok: false as const, error: 'That code is used or expired. Ask for a new one: in KRNL OS, Invite people or agents → An agent (or Agents → Connect a device).' };
    const key = newKey();
    const keyId = await ctx.db.insert('apiKeys', {
      workspaceId: p.workspaceId,
      label: p.label,
      tokenHash: await sha256(key),
      hint: key.slice(-4),
      perms: p.perms,
      createdBy: p.createdBy,
      revoked: false,
      ...(p.invited ? { invited: true } : {}),
    });
    await ctx.db.patch('pairings', p._id, { keyId, device: device.slice(0, 60), found: found.slice(0, 10) });
    // Setting a device up again takes over its agents, and the named agents
    // that run as them, so history and mentions carry on. An invitation never does: the device name it
    // reports is not proof of ownership, so an invited key only ever gets identities of its own.
    if (!p.invited) {
      // Only agents on a key the same person made: two people's machines can share a name.
      // Archived ones too, so one restored later is on the device's new key.
      const { rows: hosts } = await takeVisible(currentMembers(ctx, p.workspaceId, 'agent', { archived: true }), 500, async (m) => {
        if (!m.agent?.keyId || m.agent.hostId || !m.name.endsWith(`@${device}`)) return false;
        const old = await ctx.db.get('apiKeys', m.agent.keyId);
        return !!old && old.createdBy === p.createdBy && !old.invited;
      });
      for (const host of hosts) {
        // Its named agents run on the same key as it does.
        const named = await keyAgents(ctx, host.agent!.keyId!, p.workspaceId).filter((q) => q.eq(q.field('agent.hostId'), host._id)).take(200);
        for (const m of [host, ...named]) await ctx.db.patch('members', m._id, { agent: { ...m.agent!, keyId } });
      }
    }
    const workspace = await ctx.db.get('workspaces', p.workspaceId);
    return { ok: true as const, key, workspace: workspace?.name ?? 'KRNL OS', label: p.label, invited: !!p.invited };
  },
});

/** Make a key for a device by hand. The key is returned once and never stored. */
export const create = mutation({
  args: { workspaceId: v.id('workspaces'), label: v.string(), perms: v.optional(permsV) },
  returns: v.object({ id: v.id('apiKeys'), key: v.string() }),
  handler: async (ctx, { workspaceId, label, perms }) => {
    const me = await requireMember(ctx, workspaceId);
    if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can make agent keys');
    await assertOpen(ctx, workspaceId);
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
    return await Promise.all(keys.map(async (k) => ({
      _id: k._id,
      label: k.label,
      hint: k.hint,
      perms: k.perms,
      lastUsedAt: k.lastUsedAt,
      revoked: k.revoked,
      createdAt: k._creationTime,
      agents: (await keyAgents(ctx, k._id, workspaceId).take(200)).map((a) => a.name),
    })));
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
    await disconnectKey(ctx, k);
    return null;
  },
});

/** A device's key stops working. Runs waiting for the device will never start: they end now, and whoever
 *  asked hears. Runs going on it stop too, because a run's token works only while its device's key does. */
export async function disconnectKey(ctx: MutationCtx, key: Doc<'apiKeys'>) {
  if (!key.revoked) await ctx.db.patch('apiKeys', key._id, { revoked: true });
  for (;;) {
    const waiting = await ctx.db
      .query('runs')
      .withIndex('by_deviceKeyId_and_status', (q) => q.eq('deviceKeyId', key._id).eq('status', 'queued'))
      .take(200);
    if (!waiting.length) return;
    for (const run of waiting) await failQueued(ctx, run, DISCONNECTED);
  }
}

/** The key behind a bearer token, if it is live. A key in a workspace waiting to be deleted is refused, saying so
 *  (KOB-17): its devices stop the moment deletion is asked for. */
export async function keyFor(ctx: QueryCtx | MutationCtx, tokenHash: string) {
  const k = await ctx.db.query('apiKeys').withIndex('by_tokenHash', (q) => q.eq('tokenHash', tokenHash)).unique();
  if (!k || k.revoked) return null;
  await assertOpen(ctx, k.workspaceId);
  return k;
}

/** A live agent key, for the remote MCP endpoint: the agent it speaks as by default. */
export const agentKey = internalQuery({
  args: { tokenHash: v.string() },
  returns: v.union(v.null(), v.object({ label: v.string() })),
  handler: async (ctx, { tokenHash }) => {
    const key = await ctx.db.query('apiKeys').withIndex('by_tokenHash', (q) => q.eq('tokenHash', tokenHash)).unique();
    return key && !key.revoked && !(await closingAt(ctx, key.workspaceId)) ? { label: key.label } : null;
  },
});
