// Per-key budgets for the agent API, so one runaway agent or poll loop cannot use up the
// workspace's plan. Live subscriptions (agentLive.ts) are the normal way to wait for news;
// these limits are for clients that still poll.
import { RateLimiter, MINUTE } from '@convex-dev/rate-limiter';
import { components } from './_generated/api';

export const limiter = new RateLimiter(components.rateLimiter, {
  // Reads: an agent looking things up while it works. Polling for news belongs on the live feed.
  agentRead: { kind: 'token bucket', rate: 60, period: MINUTE, capacity: 60 },
  // Writes: posts, check-ins, issue changes.
  agentWrite: { kind: 'token bucket', rate: 120, period: MINUTE, capacity: 120 },
  // A runner asks for work when its live subscription says there is some, plus a heartbeat.
  // Old runners polled every 5 seconds; this caps them at one call every 15 seconds.
  runnerPoll: { kind: 'token bucket', rate: 4, period: MINUTE, capacity: 4 },
  // History uploads from a device's watcher.
  historyIngest: { kind: 'token bucket', rate: 30, period: MINUTE, capacity: 30 },
  // Shared by browser, device and OAuth Sheets imports, keyed by member rather than transport.
  sheetFetch: { kind: 'token bucket', rate: 20, period: MINUTE, capacity: 20 },
});
