import { convexAuth } from '@convex-dev/auth/server';
import { Password } from '@convex-dev/auth/providers/Password';
import { ConvexError } from 'convex/values';
import type { MutationCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';

/* Sign-in lives in this deployment: email and password, no outside service. */
export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [
    Password({
      profile(params) {
        const email = String(params.email ?? '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ConvexError({ code: 'bad_request', message: 'Enter a valid email' });
        const name = String(params.name ?? '').trim().slice(0, 60);
        return { email, name: name || email.split('@')[0] };
      },
      validatePasswordRequirements(password) {
        if (password.length < 8) throw new ConvexError({ code: 'bad_request', message: 'Use at least 8 characters' });
      },
    }),
  ],
  callbacks: {
    async createOrUpdateUser(generic, { existingUserId, profile }) {
      const ctx = generic as unknown as MutationCtx;
      if (existingUserId) return existingUserId as Id<'users'>;
      const email = profile.email!;
      // An account from before Convex Auth: link it once, so its workspaces,
      // messages and issues carry on.
      const legacy = (await ctx.db.query('users').withIndex('email', (q) => q.eq('email', email)).take(10)).find((u) => u.tokenIdentifier);
      if (legacy) {
        await ctx.db.patch('users', legacy._id, { tokenIdentifier: undefined });
        return legacy._id;
      }
      return await ctx.db.insert('users', { email, name: String(profile.name ?? email.split('@')[0]) });
    },
  },
});
