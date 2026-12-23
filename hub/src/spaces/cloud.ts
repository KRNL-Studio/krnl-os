/* The person's spaces on KRNL Cloud as the open one hears of them: the list, and a client for each of the others.
   There is one of these for each client of an open space, and it closes with it. Nothing here is kept on the
   device, so nothing of one space is ever left in another. */
import type { CloudSpace, SpaceState } from '../../shared/spaces';
import { ConvexReactClient } from '../backend/client';
import { BACKGROUND, somebodyHere } from '../lib/attention';
import { spaceTransport } from './transport';

/** How often what is shown of other spaces is asked for again, and how often while the Inbox is open. */
const EVERY_MS = 60_000;
const CLOSELY_MS = 15_000;
/** The list itself changes seldom. */
const LIST_MS = 60_000;

/** The spaces that are asked again. Any other is asked once the list says that it is ready. */
export const ASKED: ReadonlySet<SpaceState> = new Set<SpaceState>(['ready', 'slow', 'update']);

/** A space, with what it said of itself when it was last asked. */
export type HeardSpace = CloudSpace & {
  /** Why the person's own AIs stay out of it, if they do. */
  closed?: string | null;
};

export type CloudSpaces = ReturnType<typeof makeCloudSpaces>;
const made = new WeakMap<ConvexReactClient, CloudSpaces>();

export function cloudSpaces(open: ConvexReactClient): CloudSpaces {
  let spaces = made.get(open);
  if (!spaces) made.set(open, (spaces = makeCloudSpaces(open)));
  return spaces;
}

function makeCloudSpaces(open: ConvexReactClient) {
  let list: readonly HeardSpace[] = [];
  let askedAt = Number.NEGATIVE_INFINITY;
  let asking: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  /** What a space said of itself as it was asked. The list only knows whether its server runs. */
  const said = new Map<string, { state?: SpaceState; closed: string | null }>();
  /** By space. Under `about`, by space and AI. */
  const clients = new Map<string, ConvexReactClient>();
  const about = new Map<string, ConvexReactClient>();
  let closely = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const show = (next: readonly HeardSpace[]) => {
    if (JSON.stringify(next) === JSON.stringify(list)) return;
    list = next;
    for (const fn of [...listeners]) fn();
  };
  /** What one space's own answer says of it, before the list is asked for again. */
  const heard = (id: string, state: SpaceState, closed: string | null) => {
    said.set(id, { state: state === 'slow' || state === 'update' ? state : undefined, closed });
    show(state === 'gone' ? list.filter((s) => s.id !== id) : list.map((s) => (s.id === id ? { ...s, state, closed } : s)));
  };

  const load = () =>
    (asking ??= (async () => {
      askedAt = Date.now();
      try {
        const res = await open.fetch('/api/spaces', somebodyHere() ? {} : { headers: { [BACKGROUND]: '1' } });
        if (!res.ok) return;
        const { spaces } = (await res.json()) as { spaces: CloudSpace[] };
        show(
          spaces.map((s) => {
            const { state, closed } = said.get(s.id) ?? {};
            return { ...s, state: (s.state === 'ready' && state) || s.state, closed };
          }),
        );
        for (const known of [clients, about])
          for (const [key, client] of known) {
            if (spaces.some((s) => key.startsWith(s.id))) continue;
            known.delete(key);
            void client.close();
          }
      } catch {
        // The open space's own bar says that the connection is down. What is shown stays.
      } finally {
        asking = null;
      }
    })());

  /** Ask again for what is shown. A window nobody sees asks for nothing: it looks again as it is shown. */
  const look = () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (Date.now() - askedAt >= LIST_MS) void load();
    for (const s of list) if (ASKED.has(s.state)) clients.get(s.id)?.refreshAll();
  };
  const plan = () => {
    if (timer) clearTimeout(timer);
    timer = listeners.size
      ? setTimeout(
          () => {
            look();
            plan();
          },
          closely ? CLOSELY_MS : EVERY_MS,
        )
      : null;
  };

  open.onClose(() => {
    listeners.clear();
    plan();
    clients.clear();
    about.clear();
  });

  /** A client for one space, made the first time that it is wanted. */
  const clientIn = (known: Map<string, ConvexReactClient>, space: CloudSpace, ai?: string) => {
    const key = [space.id, ai].filter(Boolean).join(' ');
    let client = known.get(key);
    if (!client) {
      const transport = spaceTransport(open.transport, space, (state, closed) => heard(space.id, state, closed), ai);
      known.set(key, (client = new ConvexReactClient('', { transport })));
      const mine = client;
      open.onClose(() => void mine.close());
    }
    return client;
  };

  return {
    list: () => list,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      if (listeners.size === 1) {
        void load();
        plan();
      }
      return () => {
        listeners.delete(fn);
        if (!listeners.size) plan();
      };
    },
    /** The client for another space. */
    client: (space: CloudSpace) => clientIn(clients, space),
    /** The client for what one of the person's AIs may do in a space, the open one too. */
    about: (space: CloudSpace, ai: string) => clientIn(about, space, ai),
    /** Take a space to be there again, so that it is asked again. */
    again: (id: string) => {
      said.delete(id);
      show(list.map((s) => (s.id === id && ASKED.has(s.state) ? { ...s, state: 'ready' } : s)));
    },
    /** Ask more often until the function it returns is called. */
    closely: () => {
      closely++;
      look();
      plan();
      return () => {
        closely--;
        plan();
      };
    },
    reload: load,
  };
}
