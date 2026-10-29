// The database half of the sign-in hand-off to what changed? and what's true? (server/sso.ts has the routes).
//
// A code is made when a signed-in person is sent back to the other app, and traded for an ID token by
// that app's server. It works once, for 60 seconds. Only its hash is kept here.
import { v } from 'convex/values';
import { RateLimiter, MINUTE } from '@convex-dev/rate-limiter';
import { components } from './_generated/api';
import { internalMutation } from './_generated/server';
import { callerKey } from './keys';
import { SSO_CODE_SECONDS, WHAT_CHANGED_CLIENT_ID, WHATS_TRUE_CLIENT_ID } from '../shared/sso';

const LIFETIME = SSO_CODE_SECONDS * 1000;
/** Codes nobody traded are removed by the next code that is made, this many at a time. */
const SWEEP = 50;
/** How long an app may keep asking about a session it was handed, after it last did (KOB-134). */
const HANDED_FOR = 30 * 24 * 60 * MINUTE;
/** A check renews the row at most this often, so asking every few minutes is not a write each time. */
const RENEW_AFTER = 24 * 60 * MINUTE;
const clientId = v.union(v.literal(WHAT_CHANGED_CLIENT_ID), v.literal(WHATS_TRUE_CLIENT_ID));

// In line with mcpOAuth.ts. Before the client is known (anyone can send a request), every call is charged
// to the caller's address, and to a generous ceiling over every caller together, so one address cannot use
// up the allowance of the rest and a flood cannot reach WorkOS. Once the client has shown its secret, each
// call is charged to the client on its own, so a flood of one cannot starve the others.
const limiter = new RateLimiter(components.rateLimiter, {
  ssoAuthorize: { kind: 'token bucket', rate: 60, period: MINUTE, capacity: 60 },
  ssoCaller: { kind: 'token bucket', rate: 120, period: MINUTE, capacity: 120 },
  ssoAll: { kind: 'token bucket', rate: 1200, period: MINUTE, capacity: 1200 },
  ssoToken: { kind: 'token bucket', rate: 120, period: MINUTE, capacity: 120 },
  ssoCheck: { kind: 'token bucket', rate: 600, period: MINUTE, capacity: 600 },
  ssoRevoke: { kind: 'token bucket', rate: 120, period: MINUTE, capacity: 120 },
});
const CLIENT = { token: 'ssoToken', check: 'ssoCheck', revoke: 'ssoRevoke' } as const;

/** Counts one request. `caller`: by network address, before anything about the request is believed
 *  (authorize and resume are only ever counted this way). `client`: by the client named in `client`, once it
 *  has authenticated. */
export const limit = internalMutation({
  args: {
    action: v.union(v.literal('authorize'), v.literal('token'), v.literal('check'), v.literal('revoke')),
    stage: v.union(v.literal('caller'), v.literal('client')),
    client: v.optional(v.union(v.literal(WHAT_CHANGED_CLIENT_ID), v.literal(WHATS_TRUE_CLIENT_ID))),
  },
  returns: v.union(v.object({ ok: v.literal(true) }), v.object({ ok: v.literal(false), retryAfter: v.number() })),
  handler: async (ctx, { action, stage, client }) => {
    if (action === 'authorize') {
      if (stage !== 'caller') throw new Error('Authorize is only limited by caller');
      const status = await limiter.limit(ctx, 'ssoAuthorize', { key: await callerKey(ctx) });
      return status.ok ? { ok: true as const } : { ok: false as const, retryAfter: status.retryAfter ?? MINUTE };
    }
    if (stage === 'client' && !client) throw new Error('A client is limited by its client id');
    const spent =
      stage === 'client'
        ? [await limiter.limit(ctx, CLIENT[action], { key: client })]
        : [await limiter.limit(ctx, 'ssoCaller', { key: await callerKey(ctx) }), await limiter.limit(ctx, 'ssoAll')];
    const refused = spent.find((status) => !status.ok);
    return refused ? { ok: false as const, retryAfter: refused.retryAfter ?? MINUTE } : { ok: true as const };
  },
});

/** Keeps a code: its hash, who it was made for, and what the exchange must match. */
export const issue = internalMutation({
  args: {
    codeHash: v.string(),
    clientId: v.string(),
    redirectUri: v.string(),
    challenge: v.string(),
    nonce: v.string(),
    sub: v.string(),
    email: v.string(),
    name: v.string(),
    emailVerified: v.boolean(),
    sid: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = Date.now();
    const expired = await ctx.db
      .query('ssoCodes')
      .withIndex('by_creation_time', (q) => q.lt('_creationTime', now - LIFETIME))
      .take(SWEEP);
    for (const row of expired) await ctx.db.delete('ssoCodes', row._id);
    await ctx.db.insert('ssoCodes', { ...args, expiresAt: now + LIFETIME });
    // This app may now check and end this session, and only an app it was handed to may (KOB-134).
    const handed = await ctx.db
      .query('ssoSessions')
      .withIndex('by_sid_client', (q) => q.eq('sid', args.sid).eq('clientId', args.clientId))
      .unique();
    if (handed) await ctx.db.patch('ssoSessions', handed._id, { at: now });
    else await ctx.db.insert('ssoSessions', { sid: args.sid, clientId: args.clientId, at: now });
    const stale = await ctx.db
      .query('ssoSessions')
      .withIndex('by_at', (q) => q.lt('at', now - HANDED_FOR))
      .take(SWEEP);
    for (const row of stale) await ctx.db.delete('ssoSessions', row._id);
    return null;
  },
});

/** Whether this session was handed to this app, so it may ask about it or end it (KOB-134). Asking keeps it. */
export const handedTo = internalMutation({
  args: { clientId, sid: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { clientId, sid }) => {
    const row = await ctx.db
      .query('ssoSessions')
      .withIndex('by_sid_client', (q) => q.eq('sid', sid).eq('clientId', clientId))
      .unique();
    const now = Date.now();
    if (!row || row.at < now - HANDED_FOR) return false;
    if (row.at < now - RENEW_AFTER) await ctx.db.patch('ssoSessions', row._id, { at: now });
    return true;
  },
});

/** The session has ended: no app has anything left to ask about it. */
export const ended = internalMutation({
  args: { sid: v.string() },
  returns: v.null(),
  handler: async (ctx, { sid }) => {
    // Two apps at most can hold one session, so this is every row for it.
    const rows = await ctx.db
      .query('ssoSessions')
      .withIndex('by_sid_client', (q) => q.eq('sid', sid))
      .take(10);
    for (const row of rows) await ctx.db.delete('ssoSessions', row._id);
    return null;
  },
});

/** Uses a code up: deletes its row and returns it, so a second exchange finds nothing. Whether the row is
 *  still in date, and whether it was made for this client and address, is for the caller to check: the code
 *  is gone either way. */
export const consume = internalMutation({
  args: { codeHash: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      clientId: v.string(),
      redirectUri: v.string(),
      challenge: v.string(),
      nonce: v.string(),
      sub: v.string(),
      email: v.string(),
      name: v.string(),
      emailVerified: v.boolean(),
      sid: v.string(),
      expiresAt: v.number(),
    }),
  ),
  handler: async (ctx, { codeHash }) => {
    const row = await ctx.db
      .query('ssoCodes')
      .withIndex('by_codeHash', (q) => q.eq('codeHash', codeHash))
      .unique();
    if (!row) return null;
    await ctx.db.delete('ssoCodes', row._id);
    const { _id, _creationTime, codeHash: _hash, ...claims } = row;
    return claims;
  },
});
