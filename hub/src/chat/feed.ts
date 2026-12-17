import { formatDistanceStrict, isSameDay } from 'date-fns';
import { mentionedIds } from './mentionText';
import { isSending } from './sending';

/* The feed's pure rules, kept apart from the components so they are tested on their own. */

/** What these rules read of a message. */
type Msg = { authorId: string; kind?: string; needsReply?: boolean; createdAt?: number; _creationTime: number; replyCount?: number; lastReplyAt?: number };

/** When it was said: imported history keeps its original time. */
export const at = (m: { createdAt?: number; _creationTime: number }) => m.createdAt ?? m._creationTime;

/** Whether a message continues the one before it: the same author, the same kind, within five minutes. A question
 *  starts its own group, so its "Needs a reply" sits on its own heading, not above it where it reads as the line
 *  before's. */
export function continues(older: Msg | undefined, m: Msg) {
  return (
    !!older &&
    !m.needsReply &&
    older.authorId === m.authorId &&
    older.kind === m.kind &&
    at(m) - at(older) < 5 * 60_000 &&
    isSameDay(at(older), at(m))
  );
}

/** A question that reaches no one, in the box before it is sent and on it afterwards: the same words. */
export const NO_ONE_MENTIONED = 'No one mentioned';

/** What a question that reached no one says on it: it mentioned nobody, or nobody it mentioned can see the channel. */
export const unaskedLabel = (body: string) => (mentionedIds(body).length ? 'No one can answer' : NO_ONE_MENTIONED);

/** "just now" for the first minute, then "3 minutes ago": never "0 seconds ago". A time a moment ahead of `now` (the
 *  shared minute clock) is now too. */
export function repliedAgo(t: number, now: number) {
  return now - t < 60_000 ? 'just now' : formatDistanceStrict(t, now, { addSuffix: true });
}

/** The threads among the loaded messages, most recently answered first. */
export function threadsOf<I extends { message: Msg }>(items: I[]) {
  return items
    .filter((r) => !!r.message.replyCount)
    .sort((a, b) => (b.message.lastReplyAt ?? at(b.message)) - (a.message.lastReplyAt ?? at(a.message)));
}

/** Channels grouped by folder: the ones in no folder first, then each folder by its path. */
export function groupByFolder<C extends { folderId?: string }>(channels: C[], path: (id: string) => string | undefined) {
  const groups = new Map<string, C[]>();
  for (const c of channels) {
    const where = (c.folderId && path(c.folderId)) || '';
    groups.set(where, [...(groups.get(where) ?? []), c]);
  }
  return [...groups.entries()].sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b))).map(([folder, rows]) => ({ folder, rows }));
}

/** The hover bar is 32 px tall and sits half above its message. `room` is how far the message's top is below the
 *  feed's top edge: with less than half the bar's height plus 4 px there, the bar would be cut off, so it moves
 *  inside, 4 px below the feed's edge (the offset it returns, from the message's top). Otherwise it stays (null). */
export function barInside(room: number): number | null {
  const half = 16;
  const gap = 4;
  return room >= half + gap ? null : gap - room;
}

/**
 * What a box needs to tell that a message it set aside was sent after all (drafts.ts `alreadySent`): the server's time
 * of the newest message loaded, and my messages, by send id or by body and time. Messages still on their way are left out: their
 * time is this device's clock, not the server's.
 */
export function sentIn(messages: { _id: string; authorId: string; body: string; _creationTime: number; sendId?: string }[], me: string) {
  const landed = messages.filter((m) => !isSending(m._id));
  return {
    newest: Math.max(0, ...landed.map((m) => m._creationTime)),
    mine: landed.filter((m) => m.authorId === me).map((m) => ({ body: m.body, at: m._creationTime, sendId: m.sendId })),
  };
}
