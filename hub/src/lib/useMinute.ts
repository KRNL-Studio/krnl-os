import { useSyncExternalStore } from 'react';
import { everySeen } from './everySeen';

/*
 * One clock for every "3m ago" on screen: it ticks each minute while anything shows it, so a list of a few hundred
 * rows shares one timer instead of each row keeping the time it mounted at (which never aged, and showed "now" for
 * as long as the page stayed open on a row changed after it opened).
 */

const MINUTE = 60_000;
const listeners = new Set<() => void>();
let now = Date.now();
let stop: (() => void) | undefined;

function subscribe(listener: () => void) {
  listeners.add(listener);
  stop ??= everySeen(() => {
    now = Date.now();
    for (const l of listeners) l();
  }, MINUTE);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      stop?.();
      stop = undefined;
    }
  };
}

function snapshot() {
  // Nothing has watched the clock for a while (or the system clock moved): start from the time now, not the last tick.
  if (!stop && Math.abs(Date.now() - now) >= MINUTE) now = Date.now();
  return now;
}

/** The time now, refreshed once a minute while a component shows it. */
export function useMinute(): number {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
