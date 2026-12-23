import { useEffect, useMemo, useRef } from 'react';
import { useQuery } from 'convex/react';
import { api, type Handoff } from '../../shared/api';
import type { Request } from '@/agents/RunRequests';
import { useWorkspace } from '@/shell/workspace';
import type { OtherSpace } from '@/spaces/context';
import { groupBySource, isWaiting, type Item } from './actions';
import type { Approval } from './Approvals';
import { rowsOf, useRowActions, type Actions, type Mode, type RowSpec } from './model';
import type { Thing } from './One';
import { useReviews, type Review } from './reviews';

/** What the list shows. The first three are parts of what is open. */
export type View = 'all' | 'waiting' | 'updates' | 'snoozed' | 'done';

/** What one space's Inbox holds, and what can be done there. Each part is undefined until it is here. */
export type Feed = {
  mode: Mode;
  /** All that this list has. */
  items?: Item[];
  /** Questions nobody has touched for a week are listed apart, and left out of what Mark all done moves. */
  current: Item[];
  asleep?: Item[];
  approvals?: Approval[];
  requests?: Request[];
  handed?: Handoff[];
  reviews?: Map<string, Review>;
  answered: boolean;
  act: Actions;
};

const NONE: Item[] = [];

/** The Inbox of the space that this part of the page is about. */
export function useFeed(mode: Mode): Feed {
  const w = useWorkspace();
  const workspaceId = w.workspace._id;
  const listed = useQuery(api.inbox.list, { workspaceId, done: mode === 'done' });
  const asleep = useQuery(api.inbox.snoozed, { workspaceId });
  const approvals = useQuery(api.approvals.list, { workspaceId });
  const requests = useQuery(api.runRequests.list, { workspaceId });
  const handed = useQuery(api.inbox.handoffs, { workspaceId });
  const current = useMemo(() => (mode === 'open' && listed ? listed.filter((i) => !i.older) : NONE), [listed, mode]);
  const reviews = useReviews(current, w.me._id);
  const act = useSteady(useRowActions(mode));
  const items = mode === 'snoozed' ? asleep : listed;
  return useMemo(
    () => ({
      mode,
      items,
      current,
      asleep,
      approvals,
      requests,
      handed,
      reviews,
      answered: !!items && (mode !== 'open' || !!(approvals && requests && handed && reviews)),
      act,
    }),
    [mode, items, current, asleep, approvals, requests, handed, reviews, act],
  );
}

/** The same object for as long as it is in use, always doing what the latest would, so handing it on is not news each time. */
function useSteady(act: Actions): Actions {
  const latest = useRef(act);
  useEffect(() => {
    latest.current = act;
  });
  return useMemo(
    () => ({
      open: (...a) => latest.current.open(...a),
      read: (...a) => latest.current.read(...a),
      done: (...a) => latest.current.done(...a),
      snooze: (...a) => latest.current.snooze(...a),
      wake: (...a) => latest.current.wake(...a),
      many: {
        done: (...a) => latest.current.many.done(...a),
        read: (...a) => latest.current.many.read(...a),
        reopen: (...a) => latest.current.many.reopen(...a),
        snooze: (...a) => latest.current.many.snooze(...a),
        wake: (...a) => latest.current.many.wake(...a),
      },
    }),
    [],
  );
}

/** The things of one Inbox, in the parts that the list shows. */
export type Parts = { waiting: Thing[]; notes: Thing[]; updates: Thing[]; older: Thing[] };

export function partsOf(feed: Feed, view: View, openGroups: ReadonlySet<string>, gone: ReadonlySet<string>, space?: OtherSpace): Parts {
  const { mode, items = NONE, current, approvals = [], requests = [], handed = [], reviews } = feed;
  const stays = (t: Thing) => !gone.has(t.key);
  const notice = (row: RowSpec): Thing => ({ is: 'notice', key: row.key, space, row, review: reviews?.get(row.items[0].n._id) });
  // Snoozed and done items are listed one by one, so each can be brought back on its own.
  if (mode !== 'open')
    return { waiting: [], notes: [], updates: items.map((i) => notice(rowsOf([[i]], new Set())[0])).filter(stays), older: [] };
  const asks = (i: Item) => isWaiting(i) || !!reviews?.has(i.n._id);
  const groups = groupBySource(current, asks);
  return {
    waiting:
      view === 'updates'
        ? []
        : [
            ...approvals.map((q): Thing => ({ is: 'approval', key: q._id, space, q })),
            ...requests.filter((q) => !q.mine).map((q): Thing => ({ is: 'request', key: q._id, space, q })),
            ...rowsOf(groups.filter((g) => asks(g[0])), openGroups).map(notice),
          ].filter(stays),
    notes: view === 'all' ? handed.map((note): Thing => ({ is: 'handoff', key: note.id, space, note })).filter(stays) : [],
    updates: view === 'waiting' ? [] : rowsOf(groups.filter((g) => !asks(g[0])), openGroups).map(notice).filter(stays),
    older:
      view === 'updates' ? [] : rowsOf(groupBySource(items.filter((i) => i.older)), openGroups).map(notice).filter(stays),
  };
}

const RANK = { approval: 0, request: 1, notice: 2, handoff: 2 };

/** When it comes in its list: the newest first, and what is snoozed by when it is back. */
function when(t: Thing, mode: Mode): number {
  if (t.is === 'handoff') return 0;
  if (t.is !== 'notice') return t.q._creationTime;
  const { n } = t.row.items[0];
  return mode === 'snoozed' ? -(n.snoozedUntil ?? 0) : mode === 'done' ? (n.doneAt ?? 0) : (n.returnedAt ?? n._creationTime);
}

/** One list from several spaces' lists. Each keeps its own order, and what an open group shows stays under it. */
export function joined(lists: Thing[][], mode: Mode): Thing[] {
  const left = lists.filter((l) => l.length).map((things) => ({ things, at: 0 }));
  if (left.length < 2) return left[0]?.things ?? [];
  const before = (a: Thing, b: Thing) => RANK[a.is] - RANK[b.is] || when(b, mode) - when(a, mode);
  const out: Thing[] = [];
  while (left.length) {
    const next = left.reduce((best, l) => (before(l.things[l.at], best.things[best.at]) < 0 ? l : best));
    do out.push(next.things[next.at++]);
    while (nested(next.things[next.at]));
    if (next.at === next.things.length) left.splice(left.indexOf(next), 1);
  }
  return out;
}

const nested = (t?: Thing) => t?.is === 'notice' && !!t.row.nested;
