import type { MutationCtx, QueryCtx } from '../_generated/server';
import { fail } from './access';

/** Deleting a workspace or an account asks for a sign-in this recent (KOB-17). */
export const RECENT_SIGN_IN_MS = 10 * 60_000;
export const SIGN_IN_AGAIN = 'Sign in again to confirm. Deleting needs a sign-in from the last 10 minutes.';

/** Whether the caller's session started in the last 10 minutes. A refresh keeps a session, and a new sign-in starts
 *  one (server/session.ts notes it), so this is how long ago the person last proved who they are. */
export async function signedInRecently(ctx: QueryCtx | MutationCtx) {
  const sid = (await ctx.auth.getUserIdentity())?.sessionId;
  if (typeof sid !== 'string' || !sid) return false;
  const started = await ctx.db
    .query('signIns')
    .withIndex('by_sid', (q) => q.eq('sid', sid))
    .order('desc')
    .first();
  return !!started && Date.now() - started.at <= RECENT_SIGN_IN_MS;
}

export async function requireRecentSignIn(ctx: QueryCtx | MutationCtx) {
  if (!(await signedInRecently(ctx))) fail('reauth', SIGN_IN_AGAIN);
}
