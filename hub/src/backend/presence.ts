// Who is online in a room (a workspace), with the shape of @convex-dev/presence's hook.
// vite.config.ts aliases '@convex-dev/presence/react' here.
//
// Each open tab says "here" on the room's Realtime channel every 15 seconds and
// "bye" when it closes; a member counts as online if any of their tabs was heard from in the
// last 40 seconds. Nothing is stored, so presence costs no database writes at all.
import { useEffect, useRef, useState } from 'react';
import { REALTIME_SUBSCRIBE_STATES } from '@supabase/realtime-js';
import { api } from '../../convex/_generated/api';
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

  useEffect(() => {
    const rt = client.realtime;
    if (!rt || !room?.topic) return;
    const topic = room.topic;
    const mine = ++generation.current;
    const channel = rt.channel(topic, { config: { broadcast: { self: false }, private: false } });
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
    channel.on('broadcast', { event: 'here' }, (msg) => {
      if (typeof msg.payload?.userId !== 'string') return;
      const at = Date.now();
      mark(msg.payload.userId, tabOf(msg.payload), at);
      setNow(at);
    });
    channel.on('broadcast', { event: 'bye' }, (msg) => typeof msg.payload?.userId === 'string' && mark(msg.payload.userId, tabOf(msg.payload), 0));
    const here = () => void channel.send({ type: 'broadcast', event: 'here', payload: { userId, tab: TAB } });
    channel.subscribe((status) => status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED && here());
    const beat = setInterval(() => !document.hidden && here(), BEAT_MS);
    const repaint = setInterval(() => setNow(Date.now()), 10_000);
    const bye = () => void channel.send({ type: 'broadcast', event: 'bye', payload: { userId, tab: TAB } });
    window.addEventListener('pagehide', bye);
    return () => {
      bye();
      clearInterval(beat);
      clearInterval(repaint);
      window.removeEventListener('pagehide', bye);
      void rt.removeChannel(channel);
    };
  }, [client, room?.topic, userId]);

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
