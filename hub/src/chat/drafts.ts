import { homeScopedKey } from '@/homes/scope';
import type { Mention } from './mentionText';

/*
 * A half-written chat message, kept on this device so a reload, a crash or a deploy does not cost it (QH-08). It is
 * kept the way a page keeps its unsaved typing (src/docs/saveState.ts): under `atlas.unsaved.`, in the home it was
 * typed in (src/homes/scope.ts), with the time it was saved, for 30 days. One per channel, or per thread, and per
 * member: a member is one person in one workspace, so a draft never shows in another channel, another workspace, or
 * to another person signed in on the same browser. Files waiting in the box are not kept: they go when the page does.
 */

/** A message kept aside, not merged into the box: one whose send failed after more was typed, or one still on its
 *  way (kept until it lands, so a reload mid-send does not lose it). */
export type Unsent = { text: string; question: boolean; mentions: Mention[] };

export type ChatDraft = Unsent & { unsent: Unsent[]; savedAt: number };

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

const isUnsent = (x: unknown): x is Unsent =>
  !!x &&
  typeof (x as Unsent).text === 'string' &&
  typeof (x as Unsent).question === 'boolean' &&
  Array.isArray((x as Unsent).mentions);

/** The draft kept under `key`, or null when there is none, it is older than 30 days, or it cannot be read. */
export function readChatDraft(key: string, now = Date.now(), storage = store()): ChatDraft | null {
  try {
    const raw = storage?.getItem(key);
    if (!raw) return null;
    const d = JSON.parse(raw) as ChatDraft;
    if (!isUnsent(d) || !Array.isArray(d.unsent) || !d.unsent.every(isUnsent) || typeof d.savedAt !== 'number') return null;
    if (now - d.savedAt > MAX_AGE) {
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
    else storage?.setItem(key, JSON.stringify({ ...draft, savedAt: now } satisfies ChatDraft));
  } catch {
    // Full or blocked storage: the box still holds the text while the page is open.
  }
}

/** A message that was on its way has landed: the draft no longer keeps it aside. */
export function landedChatDraft(key: string, sent: Unsent, now = Date.now(), storage = store()) {
  const d = readChatDraft(key, now, storage);
  const i = d ? d.unsent.findIndex((u) => u.text === sent.text && u.question === sent.question) : -1;
  if (!d || i < 0) return;
  writeChatDraft(key, { text: d.text, question: d.question, mentions: d.mentions, unsent: d.unsent.filter((_, j) => j !== i) }, now, storage);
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
