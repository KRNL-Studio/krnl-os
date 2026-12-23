import { useSyncExternalStore } from 'react';
import { saveHomeItem } from '@/homes/scope';

/* A value kept in this browser under one key, current in every tab that shows it. */

/** Sent in this tab when a value changes. Other tabs hear the browser's own storage event. */
const CHANGED = 'krnl:kept';

export function readKept(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Whether it was kept: storage can be full or blocked. */
export function keep(key: string, value: string): boolean {
  let kept = false;
  try {
    kept = saveHomeItem(window.localStorage, key, value);
  } catch {
    // Nothing is kept, so whatever it answers is asked again.
  }
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: key }));
  return kept;
}

export function useKept(key: string): string | null {
  return useSyncExternalStore(
    (changed) => {
      const here = (e: Event) => (e as CustomEvent<string>).detail === key && changed();
      const elsewhere = (e: StorageEvent) => (e.key === key || e.key === null) && changed();
      window.addEventListener(CHANGED, here);
      window.addEventListener('storage', elsewhere);
      return () => {
        window.removeEventListener(CHANGED, here);
        window.removeEventListener('storage', elsewhere);
      };
    },
    () => readKept(key),
    () => null,
  );
}
