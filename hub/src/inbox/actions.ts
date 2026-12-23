import type { OptimisticLocalStore } from 'convex/browser';
import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import { when } from '@/lib/dates';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import type { FunctionReturnType } from 'convex/server';
import { useWorkspace } from '@/shell/workspace';
import { useOtherSpace } from '@/spaces/context';
import { toastError } from '@/lib/errors';
import { BULK_LIMIT, snoozeUntil, type SnoozeChoice } from '../../shared/inbox';

export type Item = FunctionReturnType<typeof api.inbox.list>[number];
type Ids = Id<'notifications'>[];

/** Keep the server's order. Each question needs its own answer, even from the same source. */
export function groupBySource(items: Item[], waits: (item: Item) => boolean = isWaiting): Item[][] {
  const groups = new Map<string, Item[]>();
  for (const i of items) {
    const key = waits(i) ? i.n._id : i.source.key;
    const group = groups.get(key);
    if (group) group.push(i);
    else groups.set(key, [i]);
  }
  return [...groups.values()];
}

/** `ids` in the pieces the server takes at once. */
function pieces(ids: Ids): Ids[] {
  const out: Ids[] = [];
  for (let i = 0; i < ids.length; i += BULK_LIMIT) out.push(ids.slice(i, i + BULK_LIMIT));
  return out;
}

const plural = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`;

/** Whether an item waits on the viewer (spec, words: a question asked of them). Only these get the orange dot. */
export const isWaiting = (item: Item) => item.n.kind === 'question';

type Batch = { workspaceId: Id<'workspaces'>; ids: Ids; until?: number };
type Action = 'done' | 'read' | 'reopen' | 'snooze' | 'unsnooze';

/** Move the selected notices between the loaded lists. The server settles their order and the badge. */
function changeNotices(action: Action) {
  return (store: OptimisticLocalStore, { workspaceId, ids, until }: Batch) => {
    const selected = new Set(ids);
    const now = Date.now();
    const lists = store.getAllQueries(api.inbox.list).filter((q) => q.args.workspaceId === workspaceId);
    const asleep = store.getQuery(api.inbox.snoozed, { workspaceId });
    const moved = new Map<string, Item>();
    const take = (items: Item[]) => {
      const kept = [];
      for (const item of items) {
        const { n } = item;
        if (!selected.has(n._id)) {
          kept.push(item);
          continue;
        }
        if (action === 'read') {
          kept.push(n.readAt ? item : { ...item, n: { ...n, readAt: now } });
          continue;
        }
        const patch =
          action === 'done'
            ? { doneAt: now, readAt: n.readAt ?? now, snoozedUntil: undefined }
            : action === 'snooze'
              ? { snoozedUntil: until, readAt: undefined, returnedAt: undefined }
              : action === 'unsnooze'
                ? { snoozedUntil: undefined, returnedAt: now }
                : { doneAt: undefined };
        moved.set(n._id, { ...item, n: { ...n, ...patch } });
      }
      return kept;
    };
    for (const { args, value } of lists) {
      if (value?.some((i) => selected.has(i.n._id))) store.setQuery(api.inbox.list, args, take(value));
    }
    if (asleep?.some((i) => selected.has(i.n._id))) store.setQuery(api.inbox.snoozed, { workspaceId }, take(asleep));
    if (!moved.size) return;
    if (action === 'snooze') {
      if (asleep)
        store.setQuery(
          api.inbox.snoozed,
          { workspaceId },
          [...moved.values(), ...asleep].sort((a, b) => (a.n.snoozedUntil ?? 0) - (b.n.snoozedUntil ?? 0)),
        );
      return;
    }
    for (const { args, value } of lists) {
      if (value && !!args.done === (action === 'done')) {
        store.setQuery(api.inbox.list, args, [...moved.values(), ...value.filter((i) => !selected.has(i.n._id))]);
      }
    }
  };
}

const markDoneNow = changeNotices('done');
const reopenNow = changeNotices('reopen');
const readNow = changeNotices('read');
const snoozeNow = changeNotices('snooze');
const unsnoozeNow = changeNotices('unsnooze');

/** How many moved, and in which space when it is not the open one. */
function useCounted() {
  const space = useOtherSpace();
  return (n: number) => plural(n) + (space ? ` in ${space.name}` : '');
}

/** Move items back to open after a bulk move to Done. Each stamp is one call's worth of items. */
function useUndoDone() {
  const w = useWorkspace();
  const counted = useCounted();
  const restore = useMutation(api.inbox.restoreDone);
  return (stamps: number[], count: number, said = `Moved ${counted(count)} to Done`) => {
    const undo = async () => {
      try {
        for (const at of new Set(stamps)) {
          for (let more = true, rounds = 0; more && rounds < 100; rounds++)
            more = await restore({ workspaceId: w.workspace._id, at });
        }
      } catch (e) {
        toastError(e);
      }
    };
    toast(said, { duration: 6000, action: { label: 'Undo', onClick: () => void undo() } });
  };
}

/* Each action below says what went wrong in a toast and resolves to whether every item moved, so a selection
   is kept for another try when some did not. */

/** Move exactly these items to Done, with an Undo. A group, or the list as the page showed it: never
 *  anything the page did not show. `said` is what the notice says instead of how many moved. */
export function useMarkDone() {
  const w = useWorkspace();
  const markDone = useMutation(api.inbox.markManyDone).withOptimisticUpdate(markDoneNow);
  const offerUndo = useUndoDone();
  return async (ids: Ids, said?: string) => {
    const stamps: number[] = [];
    let moved = 0;
    try {
      for (const piece of pieces(ids)) {
        stamps.push(await markDone({ workspaceId: w.workspace._id, ids: piece }));
        moved += piece.length;
      }
    } catch (e) {
      toastError(e);
      if (moved) offerUndo(stamps, moved);
      return false;
    }
    if (moved) offerUndo(stamps, moved, said);
    return true;
  };
}

/** Move ticked items from Done back to open (KOB-52). */
export function useReopen() {
  const w = useWorkspace();
  const counted = useCounted();
  const reopen = useMutation(api.inbox.reopenMany).withOptimisticUpdate(reopenNow);
  return async (ids: Ids) => {
    let moved = 0;
    try {
      for (const piece of pieces(ids)) moved += await reopen({ workspaceId: w.workspace._id, ids: piece });
    } catch (e) {
      toastError(e);
      if (moved) toast(`Moved ${counted(moved)} back to open`);
      return false;
    }
    if (moved) toast(`Moved ${counted(moved)} back to open`);
    return true;
  };
}

export function useMarkRead() {
  const w = useWorkspace();
  const markRead = useMutation(api.inbox.markManyRead).withOptimisticUpdate(readNow);
  return async (ids: Ids) => {
    try {
      for (const piece of pieces(ids)) await markRead({ workspaceId: w.workspace._id, ids: piece });
    } catch (e) {
      toastError(e);
      return false;
    }
    return true;
  };
}

/** Put items away until a time the person chose, with an Undo. */
export function useSnooze() {
  const w = useWorkspace();
  const counted = useCounted();
  const snooze = useMutation(api.inbox.snooze).withOptimisticUpdate(snoozeNow);
  const unsnooze = useMutation(api.inbox.unsnooze).withOptimisticUpdate(unsnoozeNow);
  return async (ids: Ids, choice: SnoozeChoice) => {
    const until = snoozeUntil(choice);
    try {
      for (const piece of pieces(ids)) await snooze({ workspaceId: w.workspace._id, ids: piece, until });
    } catch (e) {
      toastError(e);
      return false;
    }
    const undo = async () => {
      try {
        for (const piece of pieces(ids)) await unsnooze({ workspaceId: w.workspace._id, ids: piece });
      } catch (e) {
        toastError(e);
      }
    };
    toast(`Snoozed ${counted(ids.length)} until ${when(until)}`, {
      duration: 6000,
      action: { label: 'Undo', onClick: () => void undo() },
    });
    return true;
  };
}

/** Bring snoozed items back now. */
export function useUnsnooze() {
  const w = useWorkspace();
  const unsnooze = useMutation(api.inbox.unsnooze).withOptimisticUpdate(unsnoozeNow);
  return async (ids: Ids) => {
    try {
      for (const piece of pieces(ids)) await unsnooze({ workspaceId: w.workspace._id, ids: piece });
    } catch (e) {
      toastError(e);
      return false;
    }
    return true;
  };
}
