import { homeScopedKey, saveHomeItem } from '@/homes/scope';

/** A blank title saves as "Untitled", so the two are the same title. */
export function normalizeTitle(value: string) {
  return value.trim() || 'Untitled';
}

/**
 * What a change of the server's title does to the title field the reader may be typing in:
 * - `same`: nothing changed.
 * - `echo`: this is our own save coming back; the field already shows it.
 * - `take`: the field was clean, so it follows the server.
 * - `offer`: the reader has unsaved typing; keep it and offer the new title instead.
 */
export function serverTitleChange(draft: string, previous: string, next: string): 'same' | 'echo' | 'take' | 'offer' {
  if (previous === next) return 'same';
  if (normalizeTitle(draft) === normalizeTitle(next)) return 'echo';
  if (normalizeTitle(draft) === normalizeTitle(previous)) return 'take';
  return 'offer';
}

/** Marks the button that takes someone else's title, so leaving the title field for it does not save the reader's own. */
export const TAKE_TITLE = 'data-take-title';

/**
 * Whether leaving the title field saves what the reader typed. Moving to "Use new title" does not: pressing it would
 * otherwise send the reader's title first, so everyone else saw it while this tab showed the other one.
 */
export function blurSavesTitle(next: EventTarget | null): boolean {
  return !(next instanceof Element && next.closest(`[${TAKE_TITLE}]`));
}

/** How long the title waits after the last keystroke before it saves. */
export const TITLE_SAVE_MS = 600;

/**
 * The server showed `serverTitle`. When it is one of the titles this tab sent (`sent`, oldest
 * first), returns what is still in flight after it; the earlier ones are acknowledged too, since
 * writes arrive in order. Returns null when the title did not come from this tab, so a rename by
 * someone else is never mistaken for an echo of our own save.
 */
export function acknowledgeTitle(sent: readonly string[], serverTitle: string): string[] | null {
  const at = sent.indexOf(normalizeTitle(serverTitle));
  return at < 0 ? null : sent.slice(at + 1);
}

/**
 * Resolves once `pending()` is false. Rejects when that takes longer than `timeoutMs`: the
 * edits behind it have not reached the server, so the caller must not discard them.
 */
export function untilSaved(pending: () => boolean, timeoutMs = 10_000, intervalMs = 150): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (!pending()) return resolve();
      if (Date.now() - started > timeoutMs)
        return reject(new Error('Some edits have not saved yet. Wait a moment, then try again.'));
      setTimeout(check, intervalMs);
    };
    check();
  });
}

/** What the line at the foot of the page says about the reader's typing. `saved` shows nothing. */
export type SaveStatus = 'saved' | 'saving' | 'retrying' | 'offline';

/**
 * Typing that has not reached the server says nothing for a moment, then `saving`. It is
 * `retrying` once a send has failed or it has waited too long, and `offline` while the browser
 * has no connection.
 */
export function saveStatus({
  pendingSince,
  failed,
  online,
  now,
}: {
  pendingSince: number | null;
  failed: boolean;
  online: boolean;
  now: number;
}): SaveStatus {
  if (pendingSince === null) return 'saved';
  if (!online) return 'offline';
  if (failed || now - pendingSince > SLOW_SAVE_MS) return 'retrying';
  return now - pendingSince < QUIET_SAVE_MS ? 'saved' : 'saving';
}
export const QUIET_SAVE_MS = 1_500;
export const SLOW_SAVE_MS = 5_000;

/** Waits before the next send of unsaved typing: 1s, 2s, 4s and so on, at most 30s. */
export function retryDelay(attempt: number) {
  return Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt));
}

/** Unsaved typing kept on this device, so a reload, a crash or a lost connection cannot lose it. */
export type PageBackup = { blocks: unknown[]; savedAt: number };

const BACKUP_PREFIX = 'atlas.unsaved.';
/** One page's backup key in the home it was typed in (src/homes/scope.ts): Local keeps the key it always had.
 *  The home is always given by the caller, from the editor's own client, never read from the open home:
 *  an editor closing on a switch keeps its typing after the next home has opened. */
const backupKey = (docId: string, homeId: string) => homeScopedKey(BACKUP_PREFIX + docId, homeId);
const BACKUP_MAX_AGE = 30 * 24 * 60 * 60 * 1000;

/** The same age and shape checks for recovery and for the removal warning. */
export function keptPageBackup(raw: string | null, now: number): PageBackup | null {
  const backup = JSON.parse(raw ?? 'null') as PageBackup | null;
  return Array.isArray(backup?.blocks) && typeof backup.savedAt === 'number' && now - backup.savedAt <= BACKUP_MAX_AGE
    ? backup : null;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function store(): Store | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function writeBackup(docId: string, blocks: unknown[], homeId: string, now = Date.now(), storage = store()) {
  try {
    return saveHomeItem(storage, backupKey(docId, homeId), JSON.stringify({ blocks, savedAt: now } satisfies PageBackup));
  } catch {
    // Full or blocked storage: the status line still says the typing is unsaved.
    return false;
  }
}

export function clearBackup(docId: string, homeId: string, storage = store()) {
  try {
    storage?.removeItem(backupKey(docId, homeId));
  } catch {
    // Nothing to clear.
  }
}

/**
 * The typing kept for this page, when it differs from what the page now holds. A backup that
 * matches the page has saved after all, and an old one is stale; both are cleared.
 */
export function readBackup(
  docId: string,
  current: unknown[],
  homeId: string,
  now = Date.now(),
  storage = store(),
): PageBackup | null {
  let backup: PageBackup | null;
  try {
    const raw = storage?.getItem(backupKey(docId, homeId));
    if (!raw) return null;
    backup = keptPageBackup(raw, now);
  } catch {
    clearBackup(docId, homeId, storage);
    return null;
  }
  if (!backup || JSON.stringify(backup.blocks) === JSON.stringify(current)) {
    clearBackup(docId, homeId, storage);
    return null;
  }
  return backup;
}
