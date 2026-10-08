import { RateLimiter, MINUTE } from '@convex-dev/rate-limiter';
import { components } from './_generated/api';

export const formLimiter = new RateLimiter(components.rateLimiter, {
  formIP: { kind: 'token bucket', rate: 10, period: MINUTE, capacity: 10 },
  formTotal: { kind: 'token bucket', rate: 100, period: MINUTE, capacity: 100 },
});
