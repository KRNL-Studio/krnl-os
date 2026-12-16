/**
 * The sidebar's Inbox count (docs/design/kernel-ui-spec.md 2.4 and 3.15). The number is the inbox rows with
 * something unread. It is orange while a question waits on the viewer and grey when only FYI items are unread.
 * A question that is read but not answered still waits, so with nothing unread the count shows the waiting
 * questions instead. `waiting` is undefined while it loads or on a backend that has no `inbox:waitingCount`:
 * the count is then grey, as before.
 */
export function inboxBadge(
  unread: number,
  waiting: number | undefined,
): { count?: number; waiting: boolean; label?: string } {
  const waits = (waiting ?? 0) > 0;
  const count = unread || (waits ? waiting : 0);
  if (!count) return { waiting: false };
  return {
    count,
    waiting: waits,
    label: unread ? `${count} unread${waits ? ', waiting on you' : ''}` : `${count} waiting on you`,
  };
}
