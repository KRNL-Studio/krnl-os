import { makeFunctionReference } from 'convex/server';
import type { Id } from '../../convex/_generated/dataModel';
import { groupBySource, isWaiting, type Item } from '@/inbox/actions';

export const badgeCounts = makeFunctionReference<
  'query',
  { workspaceId: Id<'workspaces'> },
  { unreadOther: number; waiting: number }
>('inbox:badgeCounts');

/** Count a question once whether read or unread. Only waiting questions turn the badge orange. */
export function inboxBadge(
  unreadOther: number,
  waiting = 0,
): { count?: number; waiting: boolean; label?: string } {
  const count = unreadOther + waiting;
  if (!count) return { waiting: false };
  const label = [
    unreadOther && `${unreadOther} unread`,
    waiting && `${waiting} waiting on you`,
  ].filter(Boolean).join(', ');
  return { count, waiting: waiting > 0, label };
}

/** Older homes give separate counts with an unknown overlap. Count their open rows directly. */
export function badgeFromList(items: Item[]) {
  let unreadOther = 0;
  let waiting = 0;
  for (const group of groupBySource(items.filter((i) => !i.older))) {
    if (isWaiting(group[0])) waiting++;
    else if (group.some((i) => !i.n.readAt)) unreadOther++;
  }
  return inboxBadge(unreadOther, waiting);
}
