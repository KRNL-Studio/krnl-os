import { useSyncExternalStore } from 'react';
import { activeHomeId } from '@/homes/active';
import { homeScopedKey, safeStorage, saveHomeItem } from '@/homes/scope';
import type { Kept } from './steps';

/* What first run keeps on this device until it is over, for one person in one home. */

const keyFor = (userId: string) => homeScopedKey(`atlas.start.${userId}`, activeHomeId());
const listeners = new Set<() => void>();
/** The last text read, so the same text is the same object. It also stands in where the browser keeps nothing. */
let latest: { key: string; text: string | null; kept: Kept | null } | undefined;

function read(key: string): Kept | null {
  const text = safeStorage()?.getItem(key) ?? null;
  if (latest?.key === key && latest.text === text) return latest.kept;
  let kept: Kept | null = null;
  try {
    const value: unknown = JSON.parse(text ?? 'null');
    if (value && typeof value === 'object') kept = value;
  } catch {
    /* Something else wrote here: first run starts again. */
  }
  latest = { key, text, kept };
  return kept;
}

export function keep(userId: string, change: Kept | null) {
  const key = keyFor(userId);
  const kept = change && { ...read(key), ...change };
  const text = kept && JSON.stringify(kept);
  const storage = safeStorage();
  try {
    if (text) saveHomeItem(storage, key, text);
    else storage?.removeItem(key);
  } catch {
    /* Without room for it, a closed tab starts again. */
  }
  latest = { key, text: storage?.getItem(key) ?? null, kept };
  listeners.forEach((fn) => fn());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

export const useKept = (userId: string | undefined) =>
  useSyncExternalStore(subscribe, () => (userId ? read(keyFor(userId)) : null));
