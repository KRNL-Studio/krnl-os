import { useSyncExternalStore } from 'react';

/** One clock for every bar on the page, read again each second while anything watches it. */
let clockNow = Date.now();
const clockListeners = new Set<() => void>();
let clockTimer: ReturnType<typeof setInterval> | null = null;
function watchClock(listener: () => void) {
  clockListeners.add(listener);
  if (!clockTimer) {
    clockNow = Date.now();
    clockTimer = setInterval(() => {
      clockNow = Date.now();
      for (const l of [...clockListeners]) l();
    }, 1000);
  }
  return () => {
    clockListeners.delete(listener);
    if (!clockListeners.size && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };
}
const still = () => () => {};

/** The time now, read again every second while `on`. */
export function useNow(on: boolean): number {
  return useSyncExternalStore(on ? watchClock : still, () => clockNow, () => clockNow);
}
