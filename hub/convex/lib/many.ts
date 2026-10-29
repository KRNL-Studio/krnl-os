import { ConvexError, v } from 'convex/values';
import { fail } from './access';

/** The most people, keys, connections or runs one change takes (KOB-147): more than a list shows at once. */
export const MANY_MAX = 100;

/** What a change to several returns: how many it made, and each it skipped, saying why. */
export const manyV = v.object({ done: v.number(), skipped: v.array(v.object({ id: v.string(), reason: v.string() })) });

/**
 * Does `act` to each id once (KOB-147). One refused is skipped in the refusal's own words, and the rest still go;
 * `act` may also return a reason of its own to skip one. Each refusal comes before its writes, so a skipped one
 * leaves nothing half done.
 */
export async function eachOnce<T extends string>(ids: T[], what: string, act: (id: T) => Promise<string | void>) {
  if (ids.length > MANY_MAX) fail('bad_request', `ids: change at most ${MANY_MAX} ${what} at once, not ${ids.length}`);
  let done = 0;
  const skipped: { id: string; reason: string }[] = [];
  for (const id of new Set(ids)) {
    try {
      const reason = await act(id);
      if (reason) skipped.push({ id, reason });
      else done++;
    } catch (e) {
      if (!(e instanceof ConvexError)) throw e;
      skipped.push({ id, reason: (e.data as { message?: string }).message ?? 'it was refused' });
    }
  }
  return { done, skipped };
}
