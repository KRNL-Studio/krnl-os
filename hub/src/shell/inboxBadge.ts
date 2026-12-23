import { useQuery } from 'convex/react';
import { api, type Id } from '../../shared/api';
import { useOptionalQuery } from '@/appPages/useOptionalQuery';
import { groupBySource, isWaiting, type Item } from '@/inbox/actions';
import { badgeCounts } from '@/lib/opens';
import type { OtherSpace } from '@/spaces/context';

/** Count a question once whether read or unread. Only waiting questions turn the badge orange. */
export function inboxBadge(unreadOther: number, waiting = 0): { count?: number; waiting: boolean; label?: string } {
  const count = unreadOther + waiting;
  if (!count) return { waiting: false };
  const label = [unreadOther && `${unreadOther} unread`, waiting && `${waiting} waiting on you`]
    .filter(Boolean)
    .join(', ');
  return { count, waiting: waiting > 0, label };
}

type Counts = { unreadOther: number; waiting: number };

/** One badge for several spaces. */
export function allCounts(each: readonly (Counts | null | undefined)[]) {
  const sum = (of: keyof Counts) => each.reduce((n, c) => n + (c?.[of] ?? 0), 0);
  return inboxBadge(sum('unreadOther'), sum('waiting'));
}

/** Older homes give separate counts with an unknown overlap. Count their open rows directly. */
export function countsFromList(items: Item[]) {
  let unreadOther = 0;
  let waiting = 0;
  for (const group of groupBySource(items.filter((i) => !i.older))) {
    if (isWaiting(group[0])) waiting++;
    else if (group.some((i) => !i.n.readAt)) unreadOther++;
  }
  return { unreadOther, waiting };
}

export function badgeFromList(items: Item[]) {
  const { unreadOther, waiting } = countsFromList(items);
  return inboxBadge(unreadOther, waiting);
}

/** What needs the person in all their spaces. One that sleeps counts what it had then. */
export function useInboxBadge(workspaceId: Id<'workspaces'>, others: readonly OtherSpace[]) {
  const counts = useOptionalQuery(badgeCounts, { workspaceId });
  const listed = useQuery(api.inbox.list, counts.status === 'missing' ? { workspaceId, done: false } : 'skip');
  const here = counts.status === 'ok' ? counts.value : countsFromList(listed ?? []);
  return allCounts([here, ...others.map(({ counts, count }) => counts ?? (count && { unreadOther: count.unread, waiting: count.waiting }))]);
}
