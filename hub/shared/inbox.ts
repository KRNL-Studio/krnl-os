// What the inbox rules say, in one place: the server (convex/inbox.ts) decides what is listed and
// counted with them, and the page (src/inbox) words the same rules for a person.
import type { Doc } from '../convex/_generated/dataModel';

type Notice = Pick<Doc<'notifications'>, 'kind' | 'title' | 'docId' | 'issueId' | 'messageId' | 'channelId' | 'runId'>;
type Timed = Pick<Doc<'notifications'>, '_creationTime' | 'snoozedUntil' | 'returnedAt'>;

/** The most open items one listing returns. Items past it are not lost: they show once these are dealt with. */
export const OPEN_LIMIT = 300;

/** How many ids one bulk call (done, read, snooze, bring back, undo) takes. The page sends longer lists in pieces. */
export const BULK_LIMIT = 200;

/** A question that nobody has touched for this long moves to Older and stops counting in the badge. */
export const STALE_AFTER_MS = 7 * 24 * 60 * 60_000;

/** The furthest ahead an item can be snoozed. */
export const SNOOZE_LIMIT_MS = 366 * 24 * 60 * 60_000;

const RESPONSE = 'New response to ';

/**
 * The name of the form a notice is a response to, or null if it is not one. Responses written before
 * the form_response kind existed are kind 'comment' on a page, with nothing else for it to point at
 * (an issue's comments always name the issue). Both are read here, so old rows keep working with no migration.
 */
export function formOf(n: Notice): string | null {
  if (n.kind === 'form_response') return n.title.startsWith(RESPONSE) ? n.title.slice(RESPONSE.length) : n.title;
  const old = n.kind === 'comment' && n.docId && !n.issueId && !n.messageId && !n.channelId && !n.runId && n.title.startsWith(RESPONSE);
  return old ? n.title.slice(RESPONSE.length) : null;
}

/** The kind an item shows as: an old comment that is really a form response shows as one. */
export function noticeKind(n: Notice): Doc<'notifications'>['kind'] {
  return formOf(n) === null ? n.kind : 'form_response';
}

/** Whether a snooze is still running at `now`. */
export const isSnoozed = (n: Pick<Doc<'notifications'>, 'snoozedUntil'>, now: number) => n.snoozedUntil !== undefined && n.snoozedUntil > now;

/** When an item last had life in it: it arrived, or it came back from a snooze. A snooze that has run
 *  out but has not been woken yet counts, so the answer is the same before and after the wake. */
export function lastActive(n: Timed, now: number): number {
  const back = n.snoozedUntil !== undefined && n.snoozedUntil <= now ? n.snoozedUntil : 0;
  return Math.max(n._creationTime, n.returnedAt ?? 0, back);
}

/** Whether a question has waited too long with nothing happening. Only questions go stale: a mention or an
 *  assignment is still true however old it is. */
export const isOlder = (n: Timed & Pick<Doc<'notifications'>, 'kind'>, now: number) => n.kind === 'question' && now - lastActive(n, now) > STALE_AFTER_MS;

export type SnoozeChoice = 'hour' | 'tomorrow' | 'week';

/** When a snooze ends: in an hour, at eight tomorrow morning where the person is, or in a week. */
export function snoozeUntil(choice: SnoozeChoice, from: Date = new Date()): number {
  if (choice === 'hour') return from.getTime() + 60 * 60_000;
  if (choice === 'week') return from.getTime() + 7 * 24 * 60 * 60_000;
  const morning = new Date(from);
  morning.setDate(morning.getDate() + 1);
  morning.setHours(8, 0, 0, 0);
  return morning.getTime();
}
