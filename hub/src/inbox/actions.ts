import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { FunctionReturnType } from 'convex/server';
import { useWorkspace } from '@/shell/workspace';
import { toastError } from '@/lib/errors';
import { BULK_LIMIT, snoozeUntil, type SnoozeChoice } from '../../shared/inbox';

export type Item = FunctionReturnType<typeof api.inbox.list>[number];
type Ids = Id<'notifications'>[];

/** Items in the order the server sent them, a source's items together. The server decides which items
 *  share a source (convex/inbox.ts), so the rows here and the badge count the same things. */
export function groupBySource(items: Item[]): Item[][] {
  const groups = new Map<string, Item[]>();
  for (const i of items) {
    const group = groups.get(i.source.key);
    if (group) group.push(i);
    else groups.set(i.source.key, [i]);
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

/** A time a person can read: just the time today, else the day too. */
export function when(at: number, now = Date.now()): string {
  const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(at);
  if (new Date(at).toDateString() === new Date(now).toDateString()) return time;
  const day = new Intl.DateTimeFormat(
    undefined,
    at - now < 6 * 24 * 3_600_000 ? { weekday: 'short' } : { weekday: 'short', day: 'numeric', month: 'short' },
  ).format(at);
  return `${day}, ${time}`;
}

/** Move items back to open after a bulk move to Done. Each stamp is one call's worth of items. */
function useUndoDone() {
  const w = useWorkspace();
  const restore = useMutation(api.inbox.restoreDone);
  return (stamps: number[], count: number) => {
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
    toast(`Moved ${plural(count)} to Done`, { duration: 6000, action: { label: 'Undo', onClick: () => void undo() } });
  };
}

/* Each action below says what went wrong in a toast and resolves to whether every item moved, so a selection
   is kept for another try when some did not. */

/** Move exactly these items to Done, with an Undo. A group, or the list as the page showed it: never
 *  anything the page did not show. */
export function useMarkDone() {
  const w = useWorkspace();
  const markDone = useMutation(api.inbox.markManyDone);
  const offerUndo = useUndoDone();
  return async (ids: Ids) => {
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
    if (moved) offerUndo(stamps, moved);
    return true;
  };
}

/** Move ticked items from Done back to open (KOB-52). */
export function useReopen() {
  const w = useWorkspace();
  const reopen = useMutation(api.inbox.reopenMany);
  return async (ids: Ids) => {
    let moved = 0;
    try {
      for (const piece of pieces(ids)) moved += await reopen({ workspaceId: w.workspace._id, ids: piece });
    } catch (e) {
      toastError(e);
      if (moved) toast(`Moved ${plural(moved)} back to open`);
      return false;
    }
    if (moved) toast(`Moved ${plural(moved)} back to open`);
    return true;
  };
}

export function useMarkRead() {
  const w = useWorkspace();
  const markRead = useMutation(api.inbox.markManyRead);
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
  const snooze = useMutation(api.inbox.snooze);
  const unsnooze = useMutation(api.inbox.unsnooze);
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
    toast(`Snoozed ${plural(ids.length)} until ${when(until)}`, {
      duration: 6000,
      action: { label: 'Undo', onClick: () => void undo() },
    });
    return true;
  };
}

/** Bring snoozed items back now. */
export function useUnsnooze() {
  const w = useWorkspace();
  const unsnooze = useMutation(api.inbox.unsnooze);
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
