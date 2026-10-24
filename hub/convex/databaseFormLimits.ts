import { RateLimiter, MINUTE, HOUR } from '@convex-dev/rate-limiter';
import { components } from './_generated/api';
import { FORM_DAILY_MAX } from '../shared/databaseFormHtml';

const DAY = 24 * HOUR;

export const formLimiter = new RateLimiter(components.rateLimiter, {
  formIP: { kind: 'token bucket', rate: 10, period: MINUTE, capacity: 10 },
  formTotal: { kind: 'token bucket', rate: 100, period: MINUTE, capacity: 100 },
  // Saved responses only, counted per form. The window counts down from FORM_DAILY_MAX whatever the owner
  // allows, so a new number applies at once (see `roomToday`).
  formDaily: { kind: 'fixed window', rate: FORM_DAILY_MAX, period: DAY },
  // Hits on the bot trap, counted per form and apart from the two budgets above, so bots never spend what
  // real people share. It is a count, not a gate: a bot is always told it worked.
  formTrapped: { kind: 'fixed window', rate: 1_000_000, period: DAY },
});

/** Whether the form can take one more response today. Of the FORM_DAILY_MAX tokens in the window, a response
 *  uses one, so "fewer than `limit` taken" is the same as "at least FORM_DAILY_MAX - limit + 1 left". */
export async function roomToday(ctx: Parameters<typeof formLimiter.check>[0], formId: string, limit: number) {
  return (await formLimiter.check(ctx, 'formDaily', { key: formId, count: FORM_DAILY_MAX - limit + 1 })).ok;
}
