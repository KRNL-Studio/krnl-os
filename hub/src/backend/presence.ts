// Who is online in a room (a workspace), with the shape of @convex-dev/presence's hook.
// vite.config.ts aliases '@convex-dev/presence/react' here.
//
// Each open tab says "here" on the room's Realtime channel every 15 seconds and
// "bye" when it closes; a member counts as online if any of their tabs was heard from in the
// last 40 seconds. Nothing is stored, so presence costs no database writes at all. Each message
// carries the sender's pass, and one whose pass does not name its sender is ignored
// (shared/presence.ts), so nobody can say someone else is here.
//
// Presence belongs to the open home: its channel is on that home's client, and switching homes opens a new
// client and remounts the app (src/homes/HomesRoot.tsx), so nobody heard in one home is shown in another.
import { useEffect, useRef, useState } from 'react';
import { REALTIME_SUBSCRIBE_STATES } from '@supabase/realtime-js';
import { api } from '../../convex/_generated/api';
import { verifyPresence, type PresenceKey } from '../../shared/presence';
import { postBye } from './farewell';
import { useConvex, useQuery } from './react';

const BEAT_MS = 15_000;
const ONLINE_MS = 40_000;

/** Tells this page apart from the same member's other tabs, so closing one does not sign the member out. */
const TAB = Math.random().toString(36).slice(2) + Date.now().toString(36);

export type PresenceState = { userId: string; online: boolean; lastDisconnected: number };

/** Member -> tab -> when that tab was last heard from (0 once it said bye), for one room. */
type Heard = { room: string; members: Map<string, Map<string, number>> };

export default function usePresence(_api: unknown, roomId: string, userId: string): PresenceState[] | undefined {
  const client = useConvex();
  const room = useQuery(api.presence.room, { roomId });
  const [heard, setHeard] = useState<Heard>({ room: '', members: new Map() });
  const [now, setNow] = useState(() => Date.now());
  // Each subscription to a room gets its own number; a callback from an earlier room is ignored.
  const generation = useRef(0);
  // A fresh pass comes with every read of the room; the channel stays as it is.
  const pass = useRef<{ pass: string; key: PresenceKey } | null>(null);
  useEffect(() => {
    pass.current = room ? { pass: room.pass, key: room.key } : null;
  }, [room]);
  const memberId = room?.memberId;

  useEffect(() => {
    const rt = client.realtime;
    if (!rt || !room?.topic || !memberId) return;
    const topic = room.topic;
    const mine = ++generation.current;
    const channel = rt.channel(topic, { config: { broadcast: { self: false }, private: true } });
    const mark = (id: string, tab: string, at: number) =>
      setHeard((h) => {
        if (mine !== generation.current) return h;
        const members = new Map(h.room === topic ? h.members : []);
        const tabs = new Map(members.get(id) ?? []);
        if (at) tabs.set(tab, at);
        else tabs.delete(tab);
        if (tabs.size) members.set(id, tabs);
        else members.delete(id);
        return { room: topic, members };
      });
    const tabOf = (payload: any) => (typeof payload?.tab === 'string' ? payload.tab : '');
    // Passes already checked, by member, so a tab's beats are verified once.
    const checked = new Map<string, string>();
    const genuine = async (payload: any): Promise<string | null> => {
      const key = pass.current?.key;
      if (!key || typeof payload?.userId !== 'string' || typeof payload.pass !== 'string') return null;
      if (checked.get(payload.userId) !== payload.pass) {
        if (!(await verifyPresence(key, topic, payload))) return null;
        checked.set(payload.userId, payload.pass);
      }
      return payload.userId;
    };
    channel.on('broadcast', { event: 'here' }, (msg) => {
      void genuine(msg.payload).then((id) => {
        if (!id) return;
        const at = Date.now();
        mark(id, tabOf(msg.payload), at);
        setNow(at);
      });
    });
    channel.on('broadcast', { event: 'bye' }, (msg) => void genuine(msg.payload).then((id) => id && mark(id, tabOf(msg.payload), 0)));
    const say = (event: 'here' | 'bye') => {
      const p = pass.current?.pass;
      if (p) void channel.send({ type: 'broadcast', event, payload: { userId: memberId, tab: TAB, pass: p } });
    };
    const here = () => say('here');
    channel.subscribe((status) => status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED && here());
    const beat = setInterval(() => !document.hidden && here(), BEAT_MS);
    const repaint = setInterval(() => setNow(Date.now()), 10_000);
    const bye = () => say('bye');
    const leaving = () => {
      bye();
      const p = pass.current?.pass;
      if (p) postBye(rt, channel, { userId: memberId, tab: TAB, pass: p }, (url, init) => client.fetch(url, init));
    };
    window.addEventListener('pagehide', leaving);
    return () => {
      bye();
      clearInterval(beat);
      clearInterval(repaint);
      window.removeEventListener('pagehide', leaving);
      void rt.removeChannel(channel);
    };
  }, [client, room?.topic, memberId]);

  if (!room) return undefined;
  // Only what was heard in this room counts: another workspace's members are never shown here.
  const members = heard.room === room.topic ? heard.members : new Map<string, Map<string, number>>();
  const out: PresenceState[] = [{ userId, online: true, lastDisconnected: 0 }];
  for (const [id, tabs] of members) {
    if (id === userId) continue;
    const at = Math.max(...tabs.values());
    out.push({ userId: id, online: now - at < ONLINE_MS, lastDisconnected: at });
  }
  return out;
}
