import { useSyncExternalStore } from 'react';
import { everySeen } from '@/lib/everySeen';

/** One clock for every bar on the page, read again each second while anything watches it. */
let clockNow = Date.now();
const clockListeners = new Set<() => void>();
let stopClock: (() => void) | undefined;
function watchClock(listener: () => void) {
  clockListeners.add(listener);
  if (!stopClock) {
    clockNow = Date.now();
    stopClock = everySeen(() => {
      clockNow = Date.now();
      for (const l of [...clockListeners]) l();
    }, 1000);
  }
  return () => {
    clockListeners.delete(listener);
    if (!clockListeners.size) {
      stopClock?.();
      stopClock = undefined;
    }
  };
}
const still = () => () => {};

/** The time now, read again every second while `on`. */
export function useNow(on: boolean): number {
  return useSyncExternalStore(on ? watchClock : still, () => clockNow, () => clockNow);
}
