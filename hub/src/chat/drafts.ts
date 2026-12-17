import { homeScopedKey, saveHomeItem } from '@/homes/scope';
import type { Mention } from './mentionText';

/*
 * A half-written chat message, kept on this device so a reload, a crash or a deploy does not cost it (QH-08). It is
 * kept the way a page keeps its unsaved typing (src/docs/saveState.ts): under `atlas.unsaved.`, in the home it was
 * typed in (src/homes/scope.ts), with the time it was saved, for 30 days. One per channel, or per thread, and per
 * member: a member is one person in one workspace, so a draft never shows in another channel, another workspace, or
 * to another person signed in on the same browser. Files waiting in the box are not kept: they go when the page does.
 * Signing out on purpose forgets every chat draft on the device (`forgetChatDrafts`); a session that runs out keeps
 * them, so signing back in finds the typing.
 *
 * Two tabs open on one channel share its one draft. Each box writes only when the person changes it (opening a channel
 * writes nothing, so it does not restart the 30 days), and takes the other tab's draft from the `storage` event while
 * it holds nothing of its own that is not kept yet. A message being sent stays in the draft, set aside and marked as
 * on its way, until it lands or fails; the tab that sent it then takes out that one message by its id, and leaves
 * whatever else is kept there now. How each order of events comes out:
 *
 * - A types, B is open on the same channel: B shows A's typing. The person types in one tab at a time, and the tab
 *   they type in writes; the other follows.
 * - B opens while A's draft is kept: B shows it. A sends it: A keeps an empty box with the message on its way, and B
 *   takes that, so B's box empties too and the message cannot be sent a second time from B.
 * - A sends "bar" and the person types "foo" in B before it lands: B writes "foo" with A's message still on its way.
 *   A's send lands and takes out only "bar": "foo" stays.
 * - A's send fails: A puts it back in its box (or sets it aside as "Not sent" when more has been typed), and B
 *   follows. When A's box has closed first, A still marks it as not on its way, and B shows it as "Not sent".
 * - A message on its way when its page goes (a reload, a crash, a tab closed): the next box to open shows it as
 *   "Not sent", since nothing can tell whether it reached the server. Once the feed has loaded, a message of mine with
 *   the same text, newer than the newest message the feed held when it was sent, is that message landed after all: it
 *   is dropped for old messages (`after`, `alreadySent`). New messages carry their send id. A retry uses it again,
 *   even after a reload. Both backends keep receipts for a day, but the message keeps the id for its whole life.
 * - B opens while A's message is still on its way (a slow connection): A holds a Web Lock named after the send for as
 *   long as it runs (`holdSend`), so B shows it as still sending and waits on that lock (`sendOver`). The browser lets
 *   the lock go when A's send ends or A's tab goes. B then reads the draft again: the message gone means it landed;
 *   still there means it failed or A went first, and B shows it as "Not sent". The same holds for a box that opens
 *   again in the tab still sending. Without Web Locks, B shows it as "Not sent" at once. Restoring and sending it
 *   from B while A's send is still running uses the same id.
 * - A's tab goes while B follows its send: the lock is let go, and B shows the message as "Not sent".
 * - Storage is full: the old draft is removed rather than left behind, so a sent message never comes back as a draft.
 *   The box still holds what is typed while the page is open.
 */

/** A message's text, whether it asks a question, and whom it mentions. */
export type Unsent = { text: string; question: boolean; mentions: Mention[] };

/** A message kept aside, not merged into the box: one whose send failed after more was typed, or one on its way. */
export type Aside = Unsent & {
  /** Names this one send in every tab and after a reload. */
  id: string;
  /** The server's time of the newest message the feed held when it was sent. A message of mine with this text and a
   *  later time is this one, landed. Missing when the feed had not loaded. */
  after?: number;
  /** Set while a page is sending it. */
  sending?: true;
};

export type ChatDraft = Unsent & { retryId?: string; unsent: Aside[]; savedAt: number };

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

const PREFIX = 'atlas.unsaved.chat.';
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;

function store(): Store | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Where one box's draft is kept: a channel's box, or the reply box of one of its threads. */
export function chatDraftKey(homeId: string, memberId: string, channelId: string, threadId?: string | null) {
  return homeScopedKey(`${PREFIX}${memberId}.${channelId}${threadId ? `.${threadId}` : ''}`, homeId);
}

/** Whether a stored key is a chat draft, in any home. */
export const isChatDraftKey = (key: string) => key.startsWith(PREFIX) || key.includes(`:${PREFIX}`);

const isUnsent = (x: unknown): x is Unsent =>
  !!x &&
  typeof (x as Unsent).text === 'string' &&
  typeof (x as Unsent).question === 'boolean' &&
  Array.isArray((x as Unsent).mentions);

const isAside = (x: unknown): x is Aside =>
  isUnsent(x) && typeof (x as Aside).id === 'string' && ['number', 'undefined'].includes(typeof (x as Aside).after);

/** A retry keeps its operation id. Older drafts can have short local ids the server would refuse. */
export const sendIdFor = (id?: string) => typeof id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(id) ? id : crypto.randomUUID();

function parse(raw: string | null | undefined): ChatDraft | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as ChatDraft;
    return isUnsent(d) && Array.isArray(d.unsent) && d.unsent.every(isAside) && typeof d.savedAt === 'number' ? d : null;
  } catch {
    return null;
  }
}

const expired = (d: ChatDraft, now: number) => now - d.savedAt > MAX_AGE;

/** A stored draft as text, or null when it is missing, older than 30 days, or cannot be read. */
export function parseChatDraft(raw: string | null | undefined, now = Date.now()): ChatDraft | null {
  const d = parse(raw);
  return d && !expired(d, now) ? d : null;
}

/** The draft kept under `key`, or null when there is none, it is older than 30 days, or it cannot be read. */
export function readChatDraft(key: string, now = Date.now(), storage = store()): ChatDraft | null {
  try {
    const d = parse(storage?.getItem(key));
    if (d && expired(d, now)) {
      storage?.removeItem(key);
      return null;
    }
    return d;
  } catch {
    return null;
  }
}

/** Keep the box as it is now; an empty box with nothing set aside keeps nothing. */
export function writeChatDraft(key: string, draft: Omit<ChatDraft, 'savedAt'>, now = Date.now(), storage = store()) {
  try {
    if (!draft.text.trim() && !draft.unsent.length) storage?.removeItem(key);
    else saveHomeItem(storage, key, JSON.stringify({ ...draft, savedAt: now } satisfies ChatDraft));
  } catch {
    // Full or blocked storage. An older draft left here would come back after a reload, even once it was sent, so it
    // goes (removing needs no room). The box still holds the text while the page is open.
    try {
      storage?.removeItem(key);
    } catch {
      // Blocked: nothing was kept either.
    }
  }
}

/** Change one message set aside, wherever the draft now stands: other tabs may have written since. */
function changeAside(key: string, id: string, change: (a: Aside) => Aside | null, now: number, storage: Store | null) {
  const d = readChatDraft(key, now, storage);
  if (!d || !d.unsent.some((u) => u.id === id)) return;
  const unsent = d.unsent.flatMap((u) => (u.id === id ? (change(u) ?? []) : [u]));
  writeChatDraft(key, { text: d.text, question: d.question, mentions: d.mentions, retryId: d.retryId, unsent }, now, storage);
}

/** A message that was on its way has landed: the draft no longer keeps it. */
export function landedChatDraft(key: string, id: string, now = Date.now(), storage = store()) {
  changeAside(key, id, () => null, now, storage);
}

/** A message that was on its way did not land: it stays, as not sent. */
export function failedChatDraft(key: string, id: string, now = Date.now(), storage = store()) {
  changeAside(key, id, settled, now, storage);
}

/** A message set aside, as no longer on its way. */
export function settled({ id, text, question, mentions, after }: Aside): Aside {
  return { id, text, question, mentions, ...(after !== undefined ? { after } : {}) };
}

/** What a sent message's body would be: the text with its mentions written in, trimmed as the server trims it. */
export type Mine = { body: string; at: number; sendId?: string };

/** Match the send itself, even after an edit. Only older messages need the body and time check. */
export function alreadySent(a: Aside, mine: Mine[], body: (a: Aside) => string): boolean {
  if (mine.some((m) => m.sendId === a.id)) return true;
  if (a.after === undefined) return false;
  const b = body(a);
  return mine.some((m) => !m.sendId && m.at > a.after! && m.body === b);
}

/** Every draft kept for one channel by one member: its own box's and its threads'. */
export function channelDrafts(homeId: string, memberId: string, channelId: string, now = Date.now(), storage = store()) {
  const own = chatDraftKey(homeId, memberId, channelId);
  const out: { key: string; draft: ChatDraft }[] = [];
  try {
    if (!storage) return out;
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? '');
    for (const key of keys) {
      if (key !== own && !key.startsWith(`${own}.`)) continue;
      const draft = readChatDraft(key, now, storage);
      if (draft) out.push({ key, draft });
    }
  } catch {
    // Storage blocked: nothing was kept.
  }
  return out;
}

/** Forget a draft (a channel that was deleted on purpose, or one the person let go). */
export function clearChatDraft(key: string, storage = store()) {
  try {
    storage?.removeItem(key);
  } catch {
    // Nothing to clear.
  }
}

/** The Web Lock a tab holds while it sends one message. The browser lets it go when the send ends or the tab goes. */
const sendLock = (id: string) => `krnl-chat-send:${id}`;

function lockManager(): LockManager | null {
  return (typeof navigator !== 'undefined' && navigator.locks) || null;
}

/** Whether a box can tell a message another tab is still sending from one whose tab went (Web Locks). */
export const canFollowSends = () => lockManager() !== null;

const noop = () => {};

/** Hold the send's lock until `over` settles. Without Web Locks it does nothing. */
export function holdSend(id: string, over: Promise<unknown>) {
  void lockManager()
    ?.request(sendLock(id), () => over.then(noop, noop))
    .catch(noop);
}

/**
 * Wait for a send, in whichever tab runs it, to be over: it landed, it failed, or its tab went. True then; false when
 * `signal` stops the wait or there are no Web Locks. A send no tab holds any more is over at once.
 */
export function sendOver(id: string, signal: AbortSignal): Promise<boolean> {
  const locks = lockManager();
  if (!locks) return Promise.resolve(false);
  return locks.request(sendLock(id), { signal }, noop).then(
    () => !signal.aborted,
    () => false,
  );
}

/** Forget the chat drafts kept for one home on this device: that home was signed out of on purpose. */
export function forgetHomeChatDrafts(homeId: string, storage = store()) {
  const prefix = homeScopedKey(PREFIX, homeId);
  try {
    if (!storage) return;
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? '').filter((k) => k.startsWith(prefix));
    for (const key of keys) storage.removeItem(key);
  } catch {
    // Storage blocked: nothing was kept.
  }
}

/** Forget every chat draft on this device, in every home: the person signed out on purpose. */
export function forgetChatDrafts(storage = store()) {
  try {
    if (!storage) return;
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? '').filter(isChatDraftKey);
    for (const key of keys) storage.removeItem(key);
  } catch {
    // Storage blocked: nothing was kept.
  }
}
