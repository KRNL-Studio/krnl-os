import { v } from 'convex/values';
import { RateLimiter, MINUTE, HOUR } from '@convex-dev/rate-limiter';
import { components } from './_generated/api';
import { internalMutation } from './_generated/server';
import { callerKey } from './keys';

/* Sign-in is open to anyone, and each code costs an email and a WorkOS call (a code sent), or is one
   guess at six digits (a code tried). WorkOS itself only slows these down (three sends and ten tries a
   minute for one address, and a code lasts ten minutes), which leaves an address open to about a
   hundred guesses at each code. So both are limited here, twice: by the address the mail goes to, so
   nobody can flood one inbox or grind at one code, and by the caller's network address (callerKey, the
   same hashed key that limits room codes and forms), so one client cannot work through many addresses.

   A code stops working after five tries. The tries bucket refills one a quarter of an hour, slower than
   a code lives, so those five are all a code gets; sending a new code gives the next one its own five.
   Sends are capped per address (three in ten minutes, ten a day), which caps new codes, so one address
   can be guessed at no more than fifty times a day. A real person types a code once, or twice. */
const limiter = new RateLimiter(components.rateLimiter, {
  codeSentToAddress: { kind: 'token bucket', rate: 3, period: 10 * MINUTE, capacity: 3 },
  codeSentToAddressDaily: { kind: 'token bucket', rate: 10, period: 24 * HOUR, capacity: 10 },
  codeSentByClient: { kind: 'token bucket', rate: 20, period: HOUR, capacity: 20 },
  codeTriedForAddress: { kind: 'token bucket', rate: 1, period: 15 * MINUTE, capacity: 5 },
  codeTriedByClient: { kind: 'token bucket', rate: 30, period: 15 * MINUTE, capacity: 30 },
});

type Name = 'codeSentToAddress' | 'codeSentToAddressDaily' | 'codeSentByClient' | 'codeTriedForAddress' | 'codeTriedByClient';
type Scope = 'address' | 'client';

/**
 * Count one sign-in code request or attempt. `emailHash` is the SHA-256 of the lower-cased address
 * (server/session.ts): the address itself never reaches a function, and the answer never depends
 * on whether the address has an account, because nothing here looks.
 *
 * Every limit is looked at before any is used, so a refusal costs nothing: a client that is already
 * refused cannot go on to use up an address's allowance and lock its owner out, and an address
 * that is refused does not use up the client's.
 */
export const take = internalMutation({
  args: { action: v.union(v.literal('send'), v.literal('verify')), emailHash: v.string() },
  returns: v.union(
    v.object({ ok: v.literal(true) }),
    v.object({ ok: v.literal(false), retryAfter: v.number(), scope: v.union(v.literal('address'), v.literal('client')) }),
  ),
  handler: async (ctx, { action, emailHash }) => {
    const client = await callerKey(ctx);
    const counted: [Name, string, Scope][] =
      action === 'send'
        ? [
            ['codeSentByClient', client, 'client'],
            ['codeSentToAddress', emailHash, 'address'],
            ['codeSentToAddressDaily', emailHash, 'address'],
          ]
        : [
            ['codeTriedByClient', client, 'client'],
            ['codeTriedForAddress', emailHash, 'address'],
          ];
    // Refused until the last of the limits that refuse has room again.
    let refused: { retryAfter: number; scope: Scope } | null = null;
    for (const [name, key, scope] of counted) {
      const status = await limiter.check(ctx, name, { key });
      if (!status.ok && (!refused || (status.retryAfter ?? MINUTE) > refused.retryAfter)) refused = { retryAfter: status.retryAfter ?? MINUTE, scope };
    }
    if (refused) return { ok: false as const, ...refused };
    for (const [name, key] of counted) await limiter.limit(ctx, name, { key });
    // A new code is a new code: it starts with all five tries.
    if (action === 'send') await limiter.reset(ctx, 'codeTriedForAddress', { key: emailHash });
    return { ok: true as const };
  },
});
