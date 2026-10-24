import { v } from 'convex/values';
import { RateLimiter, MINUTE } from '@convex-dev/rate-limiter';
import { components } from './_generated/api';
import { internalMutation } from './_generated/server';
import { callerKey } from './keys';

/**
 * Pages anyone on the internet can open without signing in. Each costs a database read, so each is limited
 * per network address (the one the transport reports, see server/clientAddress.ts). Sending answers to a
 * public form has its own limits in databaseFormLimits.ts. A flood from many addresses at once is for the
 * platform's firewall; this stops one address from using the database as a free service.
 */
const limiter = new RateLimiter(components.rateLimiter, {
  formPage: { kind: 'token bucket', rate: 60, period: MINUTE, capacity: 60 },
  devmodeFrame: { kind: 'token bucket', rate: 60, period: MINUTE, capacity: 60 },
});

/** Takes one turn for the caller's address. `retryAfter` is in milliseconds. */
export const take = internalMutation({
  args: { page: v.union(v.literal('formPage'), v.literal('devmodeFrame')) },
  returns: v.object({ ok: v.boolean(), retryAfter: v.number() }),
  handler: async (ctx, a) => {
    const turn = await limiter.limit(ctx, a.page, { key: await callerKey(ctx) });
    return { ok: turn.ok, retryAfter: turn.retryAfter ?? 0 };
  },
});
