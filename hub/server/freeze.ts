// The write freeze for the move to the Rust core (docs/cutover.md). With ATLAS_WRITE_FREEZE=1 the legacy app
// keeps answering reads and refuses every change, so the export taken afterwards misses nothing. Off unless
// that variable is exactly "1".
//
// Postgres alone cannot do this: default_transaction_read_only only sets a default, and the engine opens
// every write transaction as `read write` explicitly, which overrides it. So the engine refuses a write
// transaction itself (engine/runtime.ts transact and recordUpload), and the routes that write outside it
// (uploads, the scheduled jobs, the backup service) answer 503 (handler.ts).
//
// A few writes only count calls, in tables no export carries. They go on, so sign-in and public forms
// still answer while frozen (KEEPS_WRITING), and the engine refuses any other table they reach.
import { AsyncLocalStorage } from 'node:async_hooks';
import { ConvexError } from 'convex/values';

export const FROZEN_MESSAGE = 'KRNL OS is moving to its new server. Changes are paused until the move is done; you can still read everything.';

/** Whether writes are frozen, read on every call so a test can turn it on and off. */
export function writesFrozen(env: Record<string, string | undefined> = process.env): boolean {
  return env.ATLAS_WRITE_FREEZE === '1';
}

/**
 * The mutations that still write while frozen, and the only tables they may write: the rate limiter's buckets
 * (its component, for sign-in codes, forms, room codes and device keys) and when a sign-in started (signIns).
 * convex/lib/purge.ts leaves both out of every export, so the export taken during the freeze misses nothing.
 * An agent's read still answers, but its session is not marked seen: that mutation also touches the key and
 * the agent's member row, which the export carries (convex/agentDispatch.ts).
 */
const KEEPS_WRITING = new Set(['signInLimits:take', 'publicLimits:take', 'signIns:started']);
const WRITABLE = new Set(['signIns']);

export function keepsWriting(component: string, udfPath: string): boolean {
  return component === 'rateLimiter' || (component === '' && KEEPS_WRITING.has(udfPath));
}

const counting = new AsyncLocalStorage<true>();

/** A table a mutation `keepsWriting` names may write while frozen (engine/runtime.ts noteWrite refuses the rest). */
export function writableWhileFrozen(component: string, table: string): boolean {
  return component === 'rateLimiter' || (component === '' && WRITABLE.has(table));
}

/** Run one of the mutations `keepsWriting` names: its own transaction may write while frozen. */
export function stillWriting<T>(run: () => Promise<T>): Promise<T> {
  return counting.run(true, run);
}

/** Whether a write transaction must be refused now: frozen, and not inside `stillWriting`. */
export function writeRefused(): boolean {
  return writesFrozen() && !counting.getStore();
}

/** What a refused change throws: a person sees the message (src/lib/errors.ts errorText). */
export function frozenError(): ConvexError<{ code: 'frozen'; message: string }> {
  return new ConvexError({ code: 'frozen', message: FROZEN_MESSAGE });
}
