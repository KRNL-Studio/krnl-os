import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import { currentUser, fail } from './lib/access';
import { takeVisible } from './lib/scan';
import schema from './schema';
import { TERMS_VERSION } from '../shared/legal';

// Built from the schema, so a field added there is never refused here (KOB-17 added one and `me` failed).
const userDoc = v.object({
  _id: v.id('users'),
  _creationTime: v.number(),
  ...schema.tables.users.validator.fields,
});

export const me = query({
  args: {},
  returns: v.union(userDoc, v.null()),
  handler: async (ctx) => currentUser(ctx),
});

/** The WorkOS environment Atlas signed in with until October 2026 (provisioned by Convex, staging). */
export const FORMER_ISSUER = 'https://api.workos.com/user_management/client_01M3P7ZS712SZF53RQCWRNZYFH';

/** Called once the browser has a session: creates or refreshes the user row. */
export const ensure = mutation({
  // WorkOS access tokens carry no name or picture, so the browser passes the
  // profile it got at sign-in. It is only a display name: identity always comes
  // from the token.
  args: { name: v.optional(v.string()), email: v.optional(v.string()), avatarUrl: v.optional(v.string()) },
  returns: v.id('users'),
  handler: async (ctx, hint) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) fail('unauthenticated', 'Sign in first');
    const name =
      identity.name ||
      hint.name?.trim().slice(0, 60) ||
      [identity.givenName, identity.familyName].filter(Boolean).join(' ') ||
      identity.email?.split('@')[0] ||
      hint.email?.split('@')[0] ||
      'Someone';
    // A WorkOS sign-in says who someone is, so an email the browser offers is not kept: a person signed in
    // without one has none on file. Only local development's stand-in sign-in takes the browser's.
    const email = identity.email ?? (identity.tokenIdentifier.startsWith('https://api.workos.com/') ? undefined : hint.email);
    const avatarUrl = identity.pictureUrl ?? (hint.avatarUrl?.startsWith('https://') ? hint.avatarUrl : undefined);
    const existing = await currentUser(ctx);
    if (existing) {
      const patch: { email?: string; avatarUrl?: string; name?: string } = {};
      if (email && email !== existing.email) patch.email = email;
      if (avatarUrl && avatarUrl !== existing.avatarUrl) patch.avatarUrl = avatarUrl;
      // Replace the placeholder once a real name is known.
      if (existing.name === 'Someone' && name !== 'Someone') patch.name = name;
      if (Object.keys(patch).length) await ctx.db.patch('users', existing._id, patch);
      return existing._id;
    }
    // First sign-in through the production WorkOS environment: the same person keeps their
    // account. Only an email the signed token itself vouches for counts (never the browser's
    // hint), and only an account last signed in through the environment Atlas moved from.
    if (identity.email && identity.emailVerified === true) {
      // Two are enough to tell that the account is not the only one.
      const { rows: former } = await takeVisible(ctx.db.query('users').withIndex('by_email', (q) => q.eq('email', identity.email)), 2, (u) =>
        !!u.tokenIdentifier?.startsWith(`${FORMER_ISSUER}|`),
      );
      if (former.length === 1) {
        await ctx.db.patch('users', former[0]._id, {
          tokenIdentifier: identity.tokenIdentifier,
          previousTokenIdentifier: former[0].tokenIdentifier,
          ...(avatarUrl && avatarUrl !== former[0].avatarUrl ? { avatarUrl } : {}),
        });
        return former[0]._id;
      }
    }
    return await ctx.db.insert('users', {
      tokenIdentifier: identity.tokenIdentifier,
      name,
      email,
      avatarUrl,
    });
  },
});

/** Accepting the Terms (KOB-16): the version is recorded on the account, with the time. Only the current version is
 *  accepted, so an old tab cannot record an older one. */
export const acceptTerms = mutation({
  args: { version: v.number() },
  returns: v.null(),
  handler: async (ctx, { version }) => {
    const user = await currentUser(ctx);
    if (!user) fail('unauthenticated', 'Sign in first');
    if (version !== TERMS_VERSION) fail('bad_request', 'These Terms have changed. Reload the page to read the current ones.');
    if (user.terms?.version !== version) await ctx.db.patch('users', user._id, { terms: { version, at: Date.now() } });
    return null;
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
