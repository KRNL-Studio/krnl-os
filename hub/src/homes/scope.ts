/* Keys for what the app keeps in the browser for one home: board changes waiting to be sent, document drafts,
   an export's staged files, the last place in the desktop app. The Local home keeps the keys it always had,
   so nothing saved before homes existed is lost; a remote home's are its own, so nothing written for one
   home is ever sent to, or shown in, another. */
import { LOCAL_HOME_ID } from './types';

const MARK = 'krnl.home.';
/** What every key kept for a remote home starts with. */
export const homeKeyPrefix = (homeId: string) => `${MARK}${homeId}:`;
const prefixOf = homeKeyPrefix;

/** `key` for `homeId`: unchanged for the Local home (or when no home is known), and otherwise behind a prefix
 *  naming the home, so keys that are found by their own prefix (a document's drafts) still are. */
export function homeScopedKey(key: string, homeId: string | null | undefined): string {
  return !homeId || homeId === LOCAL_HOME_ID ? key : `${prefixOf(homeId)}${key}`;
}

/** Drop everything kept in `storage` for a home that was removed. */
export function forgetHomeData(homeId: string, storage: Storage | null = safeStorage()) {
  if (!storage || homeId === LOCAL_HOME_ID) return;
  try {
    const prefix = prefixOf(homeId);
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k?.startsWith(prefix)) keys.push(k);
    }
    for (const k of keys) storage.removeItem(k);
  } catch {
    /* storage blocked */
  }
}

export function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}
