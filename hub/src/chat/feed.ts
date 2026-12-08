import { isSameDay } from 'date-fns';

/* The feed's pure rules, kept apart from the components so they are tested on their own. */

/** What these rules read of a message. */
type Msg = { authorId: string; kind?: string; createdAt?: number; _creationTime: number; replyCount?: number; lastReplyAt?: number };

/** When it was said: imported history keeps its original time. */
export const at = (m: { createdAt?: number; _creationTime: number }) => m.createdAt ?? m._creationTime;

/** Whether a message continues the one before it: the same author, the same kind, within five minutes. */
export function continues(older: Msg | undefined, m: Msg) {
  return !!older && older.authorId === m.authorId && older.kind === m.kind && at(m) - at(older) < 5 * 60_000 && isSameDay(at(older), at(m));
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
