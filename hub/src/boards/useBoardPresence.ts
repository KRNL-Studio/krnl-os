/* Who else is on this board, and what they are pointing at (KOB-109). Each open board says "here" on the
   board's presence room (boardRoom in convex/presence.ts) when it opens, every 15 seconds, and to anyone who
   arrives; "at" with where its pointer is and which card it has selected; and "bye" when it closes. A message
   counts only with a pass the server signed for its sender and their name, so nobody can pose as someone else.
   Nothing is stored. A board that stops saying "here" (a closed laptop) is gone after 40 seconds. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useConvex, useQuery } from 'convex/react';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { boardPresenceId, verifyPresence } from '../../shared/presence';
import { postBye } from '../backend/farewell';
import { SUBSCRIBED } from '../backend/realtime';
import { aiName } from '@/lib/aiName';
import { HUES } from '../lib/identity';

const BEAT_MS = 15_000;
const GONE_MS = 40_000;
/** Pointer messages go out at most this often. */
const POINTER_MS = 80;

/** Tells this page apart from the same person's other tabs. */
const TAB = Math.random().toString(36).slice(2) + Date.now().toString(36);

// Pass only the identity hue. The board supplies its lightness and chroma.
const hashOf = (memberId: string) => {
  let h = 0;
  for (const ch of memberId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
};

/** A colour for each person here, the same one on everyone's screen: each starts from their own and steps on
 *  past colours already taken, in member id order, so two people on a board never share one. */
export function coloursOf(memberIds: Iterable<string>) {
  const out = new Map<string, number>();
  const taken = new Set<number>();
  for (const id of [...new Set(memberIds)].sort()) {
    let i = hashOf(id) % HUES.length;
    for (let n = 0; n < HUES.length && taken.has(HUES[i]); n++) i = (i + 1) % HUES.length;
    out.set(id, HUES[i]);
    taken.add(HUES[i]);
  }
  return out;
}

export type BoardPerson = { memberId: string; name: string; me: boolean };
/** Someone else's page on the board: where its pointer is on the board (null when off it) and its selected card. */
export type BoardActivity = {
  tab: string;
  name: string;
  hue: number;
  x: number | null;
  y: number | null;
  card: string | null;
};
type Activity = { x: number | null; y: number | null; card: string | null };
type Heard = Omit<BoardActivity, 'hue'> & { memberId: string; at: number };

const isPoint = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v));

export function useBoardPresence(boardId: Id<'boards'>, onActivity: (others: BoardActivity[]) => void) {
  const client = useConvex();
  const room = useQuery(api.presence.boardRoom, { boardId });
  // Everyone heard here, you first, one entry a person however many pages they have open.
  const [heardPeople, setHeardPeople] = useState<BoardPerson[]>([]);
  const report = useRef(onActivity);
  useEffect(() => {
    report.current = onActivity;
  }, [onActivity]);
  const tell = useRef<(a: Partial<Activity>) => void>(() => {});
  // A fresh pass and key come with every read of the room; the channel stays as it is.
  const pass = useRef(room?.pass);
  const roomKey = useRef(room?.key);
  useEffect(() => {
    pass.current = room?.pass;
    roomKey.current = room?.key;
  }, [room?.pass, room?.key]);

  const topic = room?.topic;
  const memberId = room?.memberId;
  const name = room?.name;
  useEffect(() => {
    const key = roomKey.current;
    if (!topic || !memberId || !name || !key) return;
    return client.whenLive((rt) => {
      const heard = new Map<string, Heard>();
      const mine: Activity = { x: null, y: null, card: null };
      const channel = rt.channel(topic, { config: { broadcast: { self: false }, private: true } });
      let live = true;

      let colours = coloursOf([memberId]);
      const others = () =>
        [...heard.values()].map(({ tab, memberId: id, name, x, y, card }) => ({
          tab,
          name: aiName(name),
          hue: colours.get(id) ?? HUES[0],
          x,
          y,
          card,
        }));
      const publish = () => {
        if (!live) return;
        colours = coloursOf([memberId, ...[...heard.values()].map((h) => h.memberId)]);
        const list: BoardPerson[] = [{ memberId, name, me: true }];
        const seen = new Set<string>([memberId]);
        for (const h of [...heard.values()].sort((a, b) => a.name.localeCompare(b.name))) {
          if (seen.has(h.memberId)) continue;
          seen.add(h.memberId);
          list.push({ memberId: h.memberId, name: aiName(h.name), me: false });
        }
        setHeardPeople(list);
        report.current(others());
      };

      // Passes already checked, by sender, so a page's messages are verified once.
      const checked = new Map<string, string>();
      const genuine = async (p: any) => {
        if (
          typeof p?.memberId !== 'string' ||
          typeof p.name !== 'string' ||
          typeof p.pass !== 'string' ||
          typeof p.tab !== 'string'
        )
          return false;
        const id = boardPresenceId(p.memberId, p.name);
        if (checked.get(id) === p.pass) return true;
        if (!(await verifyPresence(key, topic, { userId: id, pass: p.pass }))) return false;
        checked.set(id, p.pass);
        return true;
      };
      const say = (event: 'here' | 'at' | 'bye') => {
        // The library posts what it cannot send on the channel. A home that is away would be asked again and again.
        if (event !== 'bye' && channel.state !== 'joined') return;
        if (pass.current)
          void channel.send({
            type: 'broadcast',
            event,
            payload: { memberId, name, tab: TAB, pass: pass.current, ...mine },
          });
      };
      const note = (p: any) => {
        const fresh = !heard.has(p.tab);
        heard.set(p.tab, {
          tab: p.tab,
          memberId: p.memberId,
          name: p.name,
          x: isPoint(p.x) ? p.x : null,
          y: isPoint(p.y) ? p.y : null,
          card: typeof p.card === 'string' ? p.card.slice(0, 64) : null,
          at: Date.now(),
        });
        return fresh;
      };

      channel.on('broadcast', { event: 'here' }, (msg) => {
        void genuine(msg.payload).then((ok) => {
          if (!ok || !live) return;
          // Someone new: say we are here too, rather than leave them waiting for the next beat.
          if (note(msg.payload)) say('here');
          publish();
        });
      });
      channel.on('broadcast', { event: 'at' }, (msg) => {
        void genuine(msg.payload).then((ok) => {
          if (!ok || !live) return;
          if (note(msg.payload)) publish();
          else report.current(others());
        });
      });
      channel.on('broadcast', { event: 'bye' }, (msg) => {
        void genuine(msg.payload).then((ok) => {
          if (ok && live && heard.delete(msg.payload.tab)) publish();
        });
      });
      channel.subscribe((status) => status === SUBSCRIBED && say('here'));

      const beat = setInterval(() => {
        if (!document.hidden) say('here');
        const before = heard.size;
        for (const [tab, h] of heard) if (Date.now() - h.at > GONE_MS) heard.delete(tab);
        if (heard.size !== before) publish();
      }, BEAT_MS);

      let last = 0;
      let queued: ReturnType<typeof setTimeout> | null = null;
      tell.current = (a) => {
        Object.assign(mine, a);
        const wait = POINTER_MS - (Date.now() - last);
        if (queued) return;
        const send = () => {
          queued = null;
          last = Date.now();
          say('at');
        };
        if (wait <= 0) send();
        else queued = setTimeout(send, wait);
      };

      const bye = () => say('bye');
      const leaving = () => {
        bye();
        if (pass.current) postBye(rt, channel, { memberId, name, tab: TAB, pass: pass.current }, client.transport);
      };
      window.addEventListener('pagehide', leaving);
      return () => {
        bye();
        live = false;
        clearInterval(beat);
        if (queued) clearTimeout(queued);
        tell.current = () => {};
        window.removeEventListener('pagehide', leaving);
        void rt.removeChannel(channel);
        setHeardPeople([]);
        report.current([]);
      };
    });
  }, [client, topic, memberId, name]);

  // You first, then everyone else by name.
  const people = useMemo(
    () => (heardPeople.length ? heardPeople : memberId && name ? [{ memberId, name, me: true }] : []),
    [memberId, name, heardPeople],
  );
  const send = useCallback((a: Partial<Activity>) => tell.current(a), []);
  return { people, send };
}
