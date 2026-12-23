/* The AIs that a person connected for all their spaces on KRNL Cloud. The control plane keeps them, not the open
   space, so they are asked for on its address and come with no live updates (docs/spaces.md). */
import { useEffect, useSyncExternalStore } from 'react';
import { useConvex } from 'convex/react';
import { ConvexError } from 'convex/values';
import type { CloudAiChange, CloudAis } from '../../shared/spaces';
import type { ConvexReactClient } from '../backend/client';

/** How often the list is asked for while an AI is being connected. */
const WAITING_MS = 3000;

const after = (now: CloudAis, change: CloudAiChange): CloudAis => ({
  ...now,
  ais: now.ais.map((ai) => {
    if (ai.id !== change.ai) return ai;
    if (change.action === 'end') return { ...ai, ended: true };
    const off = ai.off.filter((space) => space !== change.space);
    return { ...ai, off: change.on ? off : [...off, change.space] };
  }),
});

/** Null where there are none to ask for, and undefined until that is known. */
type Known = CloudAis | null | undefined;

function makeCloudAis(open: ConvexReactClient) {
  let known: Known;
  /** Goes up with each change, so an answer from before it is not shown over it. */
  let turn = 0;
  const listeners = new Set<() => void>();
  const show = (next: Known) => {
    known = next;
    for (const fn of [...listeners]) fn();
  };
  const ask = async (change?: CloudAiChange) => {
    const at = change ? ++turn : turn;
    const res = await open.fetch(
      '/api/spaces/ais',
      change && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change) },
    );
    if (!res.ok) throw new ConvexError(res.status === 404 ? 'This connection has ended.' : 'That did not get through. Try again.');
    const next = (await res.json()) as CloudAis;
    if (at === turn) show(next);
  };
  // The open space's own bar says that the connection is down. What is shown stays.
  const load = () => ask().catch(() => known === undefined && show(null));
  const look = () => {
    if (!document.hidden) void load();
  };
  return {
    now: () => known,
    load,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      if (listeners.size === 1) {
        void load();
        document.addEventListener('visibilitychange', look);
      }
      return () => {
        listeners.delete(fn);
        if (!listeners.size) document.removeEventListener('visibilitychange', look);
      };
    },
    async change(change: CloudAiChange) {
      const sent = ask(change);
      if (known) show(after(known, change));
      await sent.catch(async (error) => {
        await load();
        throw error;
      });
    },
  };
}

type Store = ReturnType<typeof makeCloudAis>;
const made = new WeakMap<ConvexReactClient, Store>();
const NONE: Pick<Store, 'now' | 'subscribe' | 'change'> = {
  now: () => null,
  subscribe: () => () => {},
  change: () => Promise.reject(new ConvexError('This connection has ended.')),
};

/** The person's AIs on KRNL Cloud, when `cloud` says that the open space is there. `waiting` asks again and again for a new one. */
export function useCloudAis(cloud: boolean, waiting = false) {
  const open = useConvex();
  let store = cloud ? made.get(open) : NONE;
  if (!store) made.set(open, (store = makeCloudAis(open)));
  const ais = useSyncExternalStore(store.subscribe, store.now);
  useEffect(() => {
    if (!cloud || !waiting) return;
    const timer = setInterval(() => !document.hidden && void made.get(open)?.load(), WAITING_MS);
    return () => clearInterval(timer);
  }, [cloud, waiting, open]);
  return { ais, change: store.change };
}
