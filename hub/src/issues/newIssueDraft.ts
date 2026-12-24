/* A New issue being written, kept in this browser so a reload, a crash or a stray Escape cannot lose it (audit F03).
   Pages keep their unsaved typing the same way (src/docs/saveState.ts): in localStorage, under a key for the home it
   was typed in (src/homes/scope.ts). Here the key also names the workspace and the person, so a draft is never
   offered in another workspace, or to someone else signed in on the same browser.

   Each opening of the dialog writes its own entry, so two tabs never write over each other. While a dialog is open it
   holds a Web Lock named after its entry; another tab offers only the drafts nobody holds, so it never offers the one
   still being written next door. A tab that closes or crashes lets go of its lock, and its draft is offered again.

   One draft is in one dialog at a time. Restoring moves it: under the entry's lock, taken only if nobody holds it, the
   entry is read again, copied into the restoring dialog's own entry and marked as moved. Two dialogs that were offered
   the same draft cannot both restore it, since the second finds it moved. Without Web Locks (plain http on a
   self-hosted server, an old WebKit) a dialog cannot tell a draft still open next door from one left behind, so it
   may offer it; restoring still moves it, and the dialog it came from hears of the move (a `storage` event) and lets
   it go rather than keep a second copy. A dialog also reads its own entry before each write, so it rarely writes over
   the mark before it hears of it: only when the two tabs act within the same moment.

   While Create is sending, the entry is marked `sending` and its lock is held until the create ends, whether the dialog
   stays open or not, so no other dialog offers or restores it. If the create fails, the draft is kept as it was. A
   sending entry nobody holds was left by a tab that went away mid-send: it is offered with a note that the issue may
   have been made already, rather than lost. */
import { homeScopedKey, saveHomeItem, unscopedHomeKey } from '@/homes/scope';
import { DESCRIPTION_MAX } from './limits';

export type IssueDraft = {
  savedAt: number;
  projectId: string;
  title: string;
  description: string;
  status: string;
  priority: number;
  assigneeId: string | null;
  due: string;
  folderId: string | null;
  labels: string[];
  /** A label typed and not yet added. It goes with the issue, so it is kept too. */
  label: string;
  /** Set when it was started as a sub-issue. */
  parent: { _id: string; key: string } | null;
  /** Set while its issue is being made, and left set if the tab went away before the answer came. */
  sending?: true;
};

export type KeptDraft = { id: string; draft: IssueDraft };

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;
/** The part of the Web Locks API used here. With `ifAvailable`, `hold` gets null when someone else has the lock. */
export type Locks = {
  request: <T>(
    name: string,
    options: { mode: 'exclusive'; ifAvailable?: boolean },
    hold: (lock: unknown) => Promise<T> | T,
  ) => Promise<T>;
  query: () => Promise<{ held?: { name?: string }[] }>;
};

const PREFIX = 'atlas.issueDraft.';
export const isIssueDraftKey = (key: string) => unscopedHomeKey(key).startsWith(PREFIX);
/** As long as a page's unsaved typing is kept. */
export const DRAFT_MAX_AGE = 30 * 24 * 60 * 60 * 1000;
/** Drafts kept per person, workspace and home: the newest ones. */
export const DRAFTS_KEPT = 10;
/** What a moved draft's entry holds until it is cleared away: the dialog it was open in reads it as "let it go". */
export const MOVED = '{"moved":true}';

/** What the dialog says when a draft is in another tab already, was taken from it by another, or cannot be kept. */
export const OPEN_ELSEWHERE = 'This draft is open in another tab. Finish it there.';
export const CHANGED_ELSEWHERE = 'This draft changed in another tab. Open it there.';
export const MOVED_AWAY = 'This draft moved to another tab. Finish it there.';
export const NOT_RESTORED = 'This draft could not be restored. Try again, or start a new one.';
export const PERHAPS_MADE = 'perhaps already created. Check the list first';
export const SIGNED_OUT = 'You signed out in another tab, so this draft is no longer saved.';
/** Said when this browser refuses to store the draft, its storage full or blocked: a reload would lose what is typed. */
export const NOT_KEPT = 'This browser is not saving this draft. Create the issue before you leave or reload.';

/** What every draft key for this person in this workspace, in this home, starts with. */
export const draftPrefix = (homeId: string | null | undefined, workspaceId: string, memberId: string) =>
  homeScopedKey(`${PREFIX}${workspaceId}.${memberId}.`, homeId);

/** The lock a dialog holds on its entry while it is open. */
export const lockName = (key: string) => `krnl.lock.${key}`;

/** Nothing worth keeping: no title and no description. Picks alone are not offered back, so the labels that "Create
 *  more" carries to the next issue are not kept as a draft of their own. */
export const isBlank = (d: Pick<IssueDraft, 'title' | 'description'>) => !d.title.trim() && !d.description.trim();

function store(): Store | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function browserLocks(): Locks | null {
  try {
    return (navigator as Navigator & { locks?: Locks }).locks ?? null;
  } catch {
    return null;
  }
}

/** Both are cut to the description's limit, past which an issue keeps nothing, so a longer copy only fills the storage.
 *  A title is kept past its own 300, so the dialog can still say how far over it is. */
const fitted = ({ sending: _sending, ...d }: IssueDraft): IssueDraft => ({
  ...d,
  title: d.title.slice(0, DESCRIPTION_MAX),
  description: d.description.slice(0, DESCRIPTION_MAX),
});

/**
 * Keeps the draft, or forgets it when there is nothing left in it. False when storage refused it: then the older copy
 * at the key is removed too, so it is never offered later as if it were the whole draft.
 */
export function saveDraft(prefix: string, id: string, draft: IssueDraft, storage = store()) {
  // Storage blocked outright (a browser set to keep no site data): nothing is kept, which is a refusal too.
  if (!storage) return isBlank(draft);
  try {
    if (isBlank(draft)) storage.removeItem(prefix + id);
    else return saveHomeItem(storage, prefix + id, JSON.stringify(fitted(draft)));
    return true;
  } catch {
    removeDraft(prefix, id, storage);
    return false;
  }
}

export function removeDraft(prefix: string, id: string, storage = store()) {
  try {
    storage?.removeItem(prefix + id);
  } catch {
    // Nothing to remove.
  }
}

/** Whether another tab has restored this entry, so the dialog writing it must let it go and not write over the mark. */
export function movedAway(prefix: string, id: string, storage = store()) {
  try {
    return storage?.getItem(prefix + id) === MOVED;
  } catch {
    return false;
  }
}

/** The entries this tab is making into issues now. Without Web Locks nothing else tells this tab's next dialog. */
const sendingHere = new Set<string>();

/** Whether the entry is still marked as being sent: nothing has moved, discarded or forgotten it meanwhile. */
export function stillSending(prefix: string, id: string, storage = store()) {
  try {
    return parseDraft(storage?.getItem(prefix + id) ?? null)?.sending === true;
  } catch {
    return false;
  }
}

/**
 * Marks an entry as being made into an issue, with the draft still in it, and holds its lock until the returned
 * function is called when the create ends. Meanwhile no dialog offers or restores it; if this tab goes away first, the
 * draft is offered again with a note that it may have been made.
 */
export function markSending(prefix: string, id: string, draft: IssueDraft, locks = browserLocks(), storage = store()) {
  sendingHere.add(prefix + id);
  const release = holdDraft(prefix, id, locks);
  try {
    saveHomeItem(storage, prefix + id, JSON.stringify({ ...fitted(draft), sending: true }));
  } catch {
    // Storage full: the older copy goes, as a refused save does, so nothing stale is offered.
    removeDraft(prefix, id, storage);
  }
  return () => {
    sendingHere.delete(prefix + id);
    release();
  };
}

const text = (x: unknown) => (typeof x === 'string' ? x : '');

/** A stored value as a draft, or null when it is not one (moved, an older shape, or something else at the key). */
export function parseDraft(raw: string | null): IssueDraft | null {
  try {
    const d = JSON.parse(raw ?? 'null') as Partial<IssueDraft> | null;
    if (!d || typeof d !== 'object' || typeof d.savedAt !== 'number' || typeof d.projectId !== 'string') return null;
    const parent = d.parent && typeof d.parent._id === 'string' && typeof d.parent.key === 'string' ? d.parent : null;
    return {
      savedAt: d.savedAt,
      projectId: d.projectId,
      ...((d as { sending?: unknown }).sending === true ? { sending: true as const } : {}),
      title: text(d.title),
      description: text(d.description),
      status: text(d.status) || 'todo',
      priority: typeof d.priority === 'number' ? d.priority : 0,
      assigneeId: typeof d.assigneeId === 'string' ? d.assigneeId : null,
      due: text(d.due),
      folderId: typeof d.folderId === 'string' ? d.folderId : null,
      labels: Array.isArray(d.labels) ? d.labels.filter((l): l is string => typeof l === 'string') : [],
      label: text(d.label),
      parent: parent ? { _id: parent._id, key: parent.key } : null,
    };
  } catch {
    return null;
  }
}

export function keptIssueDraft(raw: string | null, now: number) {
  const draft = parseDraft(raw);
  return draft && !isBlank(draft) && now - draft.savedAt <= DRAFT_MAX_AGE ? draft : null;
}

/**
 * The drafts kept for this person in this workspace, newest first. `skip` names entries not to offer: this dialog's
 * own, and those another open dialog holds. With `prune`, a draft past its age, unreadable, blank or moved is
 * forgotten as it is found, and so are all but the newest DRAFTS_KEPT (never one in `skip`). Without it nothing is
 * written, so it may be read while the dialog is drawn.
 */
export function listDrafts(
  prefix: string,
  {
    skip = new Set<string>(),
    now = Date.now(),
    storage = store(),
    prune = true,
  }: {
    skip?: ReadonlySet<string>;
    now?: number;
    storage?: Store | null;
    prune?: boolean;
  } = {},
) {
  const found: (KeptDraft & { skipped: boolean })[] = [];
  if (!storage) return [];
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k?.startsWith(prefix)) keys.push(k);
    }
    for (const key of keys) {
      const id = key.slice(prefix.length);
      const draft = keptIssueDraft(storage.getItem(key), now);
      if (draft)
        found.push({ id, draft, skipped: skip.has(id) || sendingHere.has(key) });
      else if (prune && !skip.has(id)) storage.removeItem(key);
    }
    found.sort((a, b) => b.draft.savedAt - a.draft.savedAt);
    if (prune) for (const old of found.slice(DRAFTS_KEPT)) if (!old.skipped) storage.removeItem(prefix + old.id);
  } catch {
    // Storage blocked: nothing to offer.
    return [];
  }
  return found
    .slice(0, prune ? DRAFTS_KEPT : undefined)
    .filter((d) => !d.skipped)
    .map(({ id, draft }) => ({ id, draft }));
}

/** The entries under `prefix` that an open dialog, in this tab or another, holds now. */
export async function heldDrafts(prefix: string, locks: Locks | null = browserLocks()): Promise<Set<string>> {
  const held = new Set<string>();
  if (!locks) return held;
  try {
    const mark = lockName(prefix);
    for (const lock of (await locks.query()).held ?? [])
      if (lock.name?.startsWith(mark)) held.add(lock.name.slice(mark.length));
  } catch {
    // No locks to read: every draft is offered.
  }
  return held;
}

/** Holds the lock on one entry until the returned function is called. Without Web Locks it holds nothing. */
export function holdDraft(prefix: string, id: string, locks: Locks | null = browserLocks()): () => void {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  try {
    void locks?.request(lockName(prefix + id), { mode: 'exclusive' }, () => held).catch(() => {});
  } catch {
    // No locks: the draft is still kept, only not marked as open.
  }
  return release;
}

/**
 * Runs `work` under the lock on one entry, taken only if nobody holds it; `refused` when somebody does. Without Web
 * Locks, or when the lock cannot be asked for at all, `work` runs as it is. It never runs twice.
 */
async function claim<T>(name: string, locks: Locks | null, work: () => T, refused: T): Promise<T> {
  if (!locks) return work();
  let ran = false;
  let done: { result: T } | null = null;
  try {
    return await locks.request(name, { mode: 'exclusive', ifAvailable: true }, (lock) => {
      if (!lock) return refused;
      ran = true;
      done = { result: work() };
      return done.result;
    });
  } catch (e) {
    // The work was done and only letting go of the lock failed: what it did stands.
    if (done) return (done as { result: T }).result;
    if (ran) throw e;
    return work();
  }
}

/** What restoring a draft came to. `kept` is false when its copy could not be stored here (storage full). */
export type Taken = { draft: IssueDraft; kept: boolean } | 'elsewhere';

/**
 * Moves the draft at `from` into this dialog's entry `to`, as `fit` makes it fit here. Under the lock on `from`, taken
 * only if nobody holds it, and only while `from` is still a draft: otherwise another dialog has it, and it is
 * 'elsewhere'. `from` is then marked as moved, so a dialog it was still open in, in a tab without Web Locks, lets it go.
 * A crash between the two writes would leave both copies; marking it moved first would risk losing it instead.
 */
export async function takeDraft(
  prefix: string,
  from: string,
  to: string,
  fit: (draft: IssueDraft) => IssueDraft,
  locks: Locks | null = browserLocks(),
  storage = store(),
): Promise<Taken> {
  const move = (): Taken => {
    const found = parseDraft(storage?.getItem(prefix + from) ?? null);
    if (!found || isBlank(found)) return 'elsewhere';
    const draft = fit(found);
    const kept = saveDraft(prefix, to, { ...draft, savedAt: Date.now() }, storage);
    try {
      saveHomeItem(storage, prefix + from, MOVED);
    } catch {
      removeDraft(prefix, from, storage);
    }
    return { draft, kept };
  };
  return claim(lockName(prefix + from), locks, move, 'elsewhere' as const);
}

/**
 * Forgets the draft at `id`, as Discard does, under the same rule as restoring: not while another dialog holds it, and
 * not once it has moved. Gives what was removed, as it was stored, for Undo to put back.
 */
export async function discardDraft(
  prefix: string,
  id: string,
  locks: Locks | null = browserLocks(),
  storage = store(),
): Promise<IssueDraft | 'elsewhere'> {
  const drop = (): IssueDraft | 'elsewhere' => {
    const found = parseDraft(storage?.getItem(prefix + id) ?? null);
    if (!found || isBlank(found)) return 'elsewhere';
    removeDraft(prefix, id, storage);
    return found;
  };
  return claim(lockName(prefix + id), locks, drop, 'elsewhere' as const);
}

/** Puts back a discarded draft, as Undo does, unless something has been written at its key since: then it is not
 *  overwritten, and false is given. */
export function putBack(prefix: string, id: string, draft: IssueDraft, storage = store()) {
  try {
    if (storage?.getItem(prefix + id) !== null) return false;
  } catch {
    return false;
  }
  return saveDraft(prefix, id, draft, storage);
}

/** When drafts were last forgotten by a deliberate sign-out, in any tab. It holds a time and nothing typed. */
export const FORGOTTEN = 'atlas.issueDraftsForgotten';

/**
 * Every issue draft kept in this browser, for every home, workspace and person: what signing out forgets. It leaves
 * the time it did so at FORGOTTEN, so a tab loaded before it, with New issue still open, keeps nothing more.
 */
export function forgetIssueDrafts(storage = store(), at = Date.now()) {
  if (!storage) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      // A remote home's keys carry its prefix (homes/scope.ts): `krnl.home.<id>:atlas.issueDraft.…`.
      if (k && isIssueDraftKey(k)) keys.push(k);
    }
    for (const k of keys) storage.removeItem(k);
    storage.setItem(FORGOTTEN, String(at));
  } catch {
    // Storage blocked: nothing kept.
  }
}

/** Every issue draft kept here for one home, whoever wrote it: what signing out of that home forgets. */
export function forgetHomeIssueDrafts(homeId: string, storage = store()) {
  if (!storage) return;
  const prefix = homeScopedKey(PREFIX, homeId);
  try {
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? '').filter((k) => k.startsWith(prefix));
    for (const k of keys) storage.removeItem(k);
  } catch {
    // Storage blocked: nothing kept.
  }
}

/** Whether someone signed out on purpose, in this browser, after this page was loaded: then it keeps no draft. */
export function signedOutSinceLoad(storage = store(), loaded = performance.timeOrigin) {
  try {
    return Number(storage?.getItem(FORGOTTEN) ?? 0) > loaded;
  } catch {
    return false;
  }
}

/** A new entry's name: fresh for each opening of the dialog. */
export function newDraftId() {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}
