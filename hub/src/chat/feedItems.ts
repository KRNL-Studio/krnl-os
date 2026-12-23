import { isSameDay } from 'date-fns';
import type { FunctionReturnType } from 'convex/server';
import type { AttachedFile } from '@/attachments/files';
import { filesLine } from '@/attachments/files';
import { aiName } from '@/lib/aiName';
import type { api } from '../../shared/api';
import { decodeMentions, firstLine, mentionedIds } from './mentionText';
import { isSending, rowKey } from './sending';

/* The feed's pure rules, kept apart from the components so they are tested on their own. */

/** One message, as the core gives it. */
export type Item = FunctionReturnType<typeof api.messages.list>['page'][number];

/** What these rules read of a message. */
type Msg = { authorId: string; mcpClient?: string; mcpVia?: string; kind?: string; needsReply?: boolean; createdAt?: number; _creationTime: number; replyCount?: number; lastReplyAt?: number };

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
    older.mcpClient === m.mcpClient &&
    older.mcpVia === m.mcpVia &&
    older.kind === m.kind &&
    at(m) - at(older) < 5 * 60_000 &&
    isSameDay(at(older), at(m))
  );
}

/** A question that reaches no one, in the box before it is sent and on it afterwards: the same words. */
export const NO_ONE_MENTIONED = 'No one mentioned';

/** What a question that reached no one says on it: it mentioned nobody, or nobody it mentioned can see the channel. */
export const unaskedLabel = (body: string) => (mentionedIds(body).length ? 'No one can answer' : NO_ONE_MENTIONED);

export { past as repliedAgo } from '@/lib/dates';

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

/** Who a message is from, as people read it. An app that posts as a person is an AI, and says who for. */
export function senderOf({ message: m, author }: { message: Pick<Msg, 'authorId' | 'mcpClient' | 'mcpVia'>; author: { name: string; kind: string } }, me: string) {
  const name = aiName(m.mcpClient ?? author.name);
  const via = m.mcpClient && (m.authorId === me ? 'for you' : `for ${m.mcpVia ?? author.name}`);
  return { ai: author.kind === 'agent' || !!m.mcpClient, name, via, whole: via ? `${name} ${via}` : name };
}

/** Whether this person typed it themselves. */
export const isMine = (m: Pick<Msg, 'authorId' | 'mcpClient'>, me: string) => m.authorId === me && !m.mcpClient;

export const filesOf = (m: Item['message']): AttachedFile[] => m.files ?? [];

/** How a message starts, in one line, or for one that is only files, what it carries. */
export const lineOf = ({ message: m, names }: Item) =>
  m.deletedAt ? 'Deleted message' : firstLine(decodeMentions(m.body, names).text) || filesLine(filesOf(m));

/** One row of a feed. */
export type FeedRow = { key: string; item: Item; /** It is the first of its day. */ day: boolean; /** It goes on from the one before. */ joins: boolean };

/** The rows of `items`, oldest first. */
export const rowsOf = (items: readonly Item[]): FeedRow[] =>
  items.map((item, i) => {
    const before = items[i - 1]?.message;
    const day = !before || !isSameDay(at(before), at(item.message));
    return { key: rowKey(item.message._id), item, day, joins: !day && continues(before, item.message) };
  });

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
