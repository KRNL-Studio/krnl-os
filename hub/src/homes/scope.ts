/* Keys for what the app keeps in the browser for one home: board changes waiting to be sent, document drafts,
   an export's staged files, the last place in the desktop app. The Local home keeps the keys it always had,
   so nothing saved before homes existed is lost; a remote home's are its own, so nothing written for one
   home is ever sent to, or shown in, another. */
import { LOCAL_HOME_ID } from './types';

const MARK = 'krnl.home.';
/** What every key kept for a remote home starts with. */
export const homeKeyPrefix = (homeId: string) => `${MARK}${homeId}:`;
const prefixOf = homeKeyPrefix;

/** The unscoped key: for a remote home's key (`krnl.home.<id>:<rest>`), `<rest>`; otherwise `key` itself. */
export function unscopedHomeKey(key: string): string {
  if (!key.startsWith(MARK)) return key;
  const end = key.indexOf(':');
  return end > MARK.length ? key.slice(end + 1) : key;
}

/** `key` for `homeId`: unchanged for the Local home (or when no home is known), and otherwise behind a prefix
 *  naming the home, so keys that are found by their own prefix (a document's drafts) still are. */
export function homeScopedKey(key: string, homeId: string | null | undefined): string {
  return !homeId || homeId === LOCAL_HOME_ID ? key : `${prefixOf(homeId)}${key}`;
}

// Outside the home prefix so a late write from another window still sees the removal.
const removedKey = (id: string) => `krnl.removedHome.${id}`;

export function homeRemoved(key: string, storage: Pick<Storage, 'getItem'> | null = safeStorage()) {
  const end = key.indexOf(':');
  if (!key.startsWith(MARK) || end < MARK.length) return false;
  return storage?.getItem(removedKey(key.slice(MARK.length, end))) === '1';
}

export function saveHomeItem(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null, key: string, value: string) {
  if (!storage || homeRemoved(key, storage)) return false;
  storage.setItem(key, value);
  // The other window can remove the home between the check and the write.
  if (!homeRemoved(key, storage)) return true;
  storage.removeItem(key);
  return false;
}

export function markHomeRemoved(homeId: string, storage = safeStorage()) {
  if (homeId === LOCAL_HOME_ID || !storage) throw new Error('This device cannot record the removal.');
  const key = removedKey(homeId);
  // Another window may have already marked this home removed: rolling back here must not clear its marker.
  const had = storage.getItem(key) === '1';
  if (!had) storage.setItem(key, '1');
  return () => {
    if (!had) storage.removeItem(key);
  };
}

/** Drop everything kept in `storage` for a home that was removed. */
export function forgetHomeData(homeId: string, storage: Storage | null = safeStorage()) {
  if (homeId === LOCAL_HOME_ID) return;
  if (!storage) throw new Error('Could not delete local data for this home. Try again.');
  try {
    const prefix = prefixOf(homeId);
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k?.startsWith(prefix)) keys.push(k);
    }
    for (const k of keys) storage.removeItem(k);
  } catch {
    throw new Error('Could not delete local data for this home. Try again.');
  }
}

export function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}
