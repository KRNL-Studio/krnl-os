import { v } from 'convex/values';
import { env, internalQuery, mutation, query } from './_generated/server';
import { fail, isAdmin, requireMember } from './lib/access';

/* Model API keys for cloud agents, one per provider per workspace, sealed with
   AES-GCM under SECRETS_KEY (a deployment env var, 32 random bytes as base64).
   The key itself never leaves the server after it is saved. */

const PROVIDERS = ['anthropic', 'openai'] as const;

async function aesKey() {
  const raw = env.SECRETS_KEY;
  if (!raw) fail('not_configured', 'This deployment has no SECRETS_KEY set, so it cannot store API keys');
  const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  if (bytes.length !== 32) fail('not_configured', 'SECRETS_KEY must be 32 bytes, base64');
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function seal(plain: string) {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(), new TextEncoder().encode(plain)));
  return b64(iv) + '.' + b64(ct);
}

export async function open(sealed: string) {
  const [iv, ct] = sealed.split('.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await aesKey(), unb64(ct));
  return new TextDecoder().decode(pt);
}

export const set = mutation({
  args: { workspaceId: v.id('workspaces'), provider: v.union(v.literal('anthropic'), v.literal('openai')), key: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { workspaceId, provider, key }) => {
    const me = await requireMember(ctx, workspaceId);
    if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can manage model keys');
    const existing = await ctx.db
      .query('secrets')
      .withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', workspaceId).eq('name', provider))
      .unique();
    if (key === null) {
      if (existing) await ctx.db.delete('secrets', existing._id);
      return null;
    }
    const clean = key.trim();
    if (clean.length < 20) fail('bad_request', 'That does not look like an API key');
    const row = { workspaceId, name: provider, ciphertext: await seal(clean), hint: clean.slice(-4) };
    if (existing) await ctx.db.replace('secrets', existing._id, row);
    else await ctx.db.insert('secrets', row);
    return null;
  },
});

/** Which providers have a key, and its last four characters. Never the key. */
export const list = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.array(v.object({ provider: v.string(), hint: v.string() })),
  handler: async (ctx, { workspaceId }) => {
    const me = await requireMember(ctx, workspaceId);
    if (!isAdmin(me)) return [];
    const out = [];
    for (const p of PROVIDERS) {
      const s = await ctx.db.query('secrets').withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', workspaceId).eq('name', p)).unique();
      if (s) out.push({ provider: p, hint: s.hint });
    }
    return out;
  },
});

export const sealed = internalQuery({
  args: { workspaceId: v.id('workspaces'), provider: v.string() },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { workspaceId, provider }) => {
    const s = await ctx.db.query('secrets').withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', workspaceId).eq('name', provider)).unique();
    return s?.ciphertext ?? null;
  },
});
