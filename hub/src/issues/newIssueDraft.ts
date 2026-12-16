/* A New issue being written, kept in this browser so a reload, a crash or a stray Escape cannot lose it (audit F03).
   Pages keep their unsaved typing the same way (src/docs/saveState.ts): in localStorage, under a key for the home it
   was typed in (src/homes/scope.ts). Here the key also names the workspace and the person, so a draft is never
   offered in another workspace, or to someone else signed in on the same browser.

   Each opening of the dialog writes its own entry, so two tabs never write over each other. While a dialog is open it
   holds a Web Lock named after its entry; another tab offers only the drafts nobody holds, so it never offers the one
   still being written next door. A tab that closes or crashes lets go of its lock, and its draft is offered again. */
import { homeScopedKey } from '@/homes/scope';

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
};

export type KeptDraft = { id: string; draft: IssueDraft };

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;
/** The part of the Web Locks API used here. */
export type Locks = {
  request: (name: string, options: { mode: 'exclusive' }, hold: () => Promise<void>) => Promise<unknown>;
  query: () => Promise<{ held?: { name?: string }[] }>;
};

const PREFIX = 'atlas.issueDraft.';
/** As long as a page's unsaved typing is kept. */
export const DRAFT_MAX_AGE = 30 * 24 * 60 * 60 * 1000;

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

/** Keeps the draft, or forgets it when there is nothing left in it. False when storage refused it. */
export function saveDraft(prefix: string, id: string, draft: IssueDraft, storage = store()) {
  try {
    if (isBlank(draft)) storage?.removeItem(prefix + id);
    else storage?.setItem(prefix + id, JSON.stringify(draft));
    return true;
  } catch {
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

const text = (x: unknown) => (typeof x === 'string' ? x : '');

/** A stored value as a draft, or null when it is not one (an older shape, or something else at the key). */
function parse(raw: string | null): IssueDraft | null {
  try {
    const d = JSON.parse(raw ?? 'null') as Partial<IssueDraft> | null;
    if (!d || typeof d !== 'object' || typeof d.savedAt !== 'number' || typeof d.projectId !== 'string') return null;
    const parent = d.parent && typeof d.parent._id === 'string' && typeof d.parent.key === 'string' ? d.parent : null;
    return {
      savedAt: d.savedAt,
      projectId: d.projectId,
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

/**
 * The drafts kept for this person in this workspace, newest first. `skip` names entries not to offer: this dialog's
 * own, and those another open dialog holds. A draft past its age, unreadable or blank is forgotten as it is found.
 */
export function listDrafts(prefix: string, skip: ReadonlySet<string> = new Set(), now = Date.now(), storage = store()) {
  const out: KeptDraft[] = [];
  if (!storage) return out;
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k?.startsWith(prefix)) keys.push(k);
    }
    for (const key of keys) {
      const id = key.slice(prefix.length);
      if (skip.has(id)) continue;
      const draft = parse(storage.getItem(key));
      if (!draft || isBlank(draft) || now - draft.savedAt > DRAFT_MAX_AGE) storage.removeItem(key);
      else out.push({ id, draft });
    }
  } catch {
    // Storage blocked: nothing to offer.
  }
  return out.sort((a, b) => b.draft.savedAt - a.draft.savedAt);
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

/** A new entry's name: fresh for each opening of the dialog. */
export function newDraftId() {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}
