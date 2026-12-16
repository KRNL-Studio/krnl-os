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

/** What a remote home still holds in `storage` that has not reached its server: boards with changes waiting to
 *  be sent, and pages with typing not yet saved there. Removing the home throws these away, so its confirm counts
 *  them. The key shapes are the ones `src/boards/outbox.ts`, `src/docs/saveState.ts` and `src/docs/nativeSync.ts`
 *  write; each is kept only while something is unsent. */
export function unsentHomeData(
  homeId: string,
  storage: Storage | null = safeStorage(),
): { boards: number; changes: number; pages: number } {
  let boards = 0;
  let changes = 0;
  const pages = new Set<string>();
  if (!storage || homeId === LOCAL_HOME_ID) return { boards: 0, changes: 0, pages: 0 };
  try {
    const prefix = prefixOf(homeId);
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (!k?.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      const board = /^atlas\.canvas\.outbox\.(.+)$/.exec(rest);
      if (board) {
        const pending = queued(storage.getItem(k));
        if (pending) boards++;
        changes += pending;
        continue;
      }
      // A backup of unsaved typing, or a page's journal of edits not yet sent (behind the person's id, or not).
      const page = /(?:^|\.)atlas\.(?:unsaved|native-doc-draft\.v1)\.([^.]+)/.exec(rest);
      if (page) pages.add(page[1]);
    }
  } catch {
    /* storage blocked */
  }
  return { boards, changes, pages: pages.size };
}

function queued(text: string | null): number {
  try {
    const value: unknown = JSON.parse(text ?? '[]');
    return Array.isArray(value) ? value.length : 0;
  } catch {
    return 0;
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}
