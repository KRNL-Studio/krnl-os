// The library behind live changes. It comes with the first answers and not with the app: nobody waits for it to read a page.
import type { REALTIME_SUBSCRIBE_STATES } from '@supabase/realtime-js';
import { isChunkError, reloadForUpdate } from '../lib/chunkReload';

// What the library calls these, without its code.
export const SUBSCRIBED = 'SUBSCRIBED' as REALTIME_SUBSCRIBE_STATES.SUBSCRIBED;
export const CHANNEL_ERROR = 'CHANNEL_ERROR' as REALTIME_SUBSCRIBE_STATES.CHANNEL_ERROR;

const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 60_000;

/** The library, asked for until it comes: without it a page would never hear of a change, and say nothing. Null once `signal` aborts. */
export async function realtimeLibrary(signal: AbortSignal) {
  for (let wait = FIRST_WAIT_MS; !signal.aborted; wait = Math.min(wait * 2, LONGEST_WAIT_MS)) {
    try {
      return await import('@supabase/realtime-js');
    } catch (error) {
      // A release may have taken the file away. Then only a reload helps.
      if (isChunkError(error)) reloadForUpdate();
      await new Promise<void>((next) => {
        const timer = setTimeout(next, wait);
        signal.addEventListener('abort', () => (clearTimeout(timer), next()), { once: true });
      });
    }
  }
  return null;
}
