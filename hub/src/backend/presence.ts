// Who is online in a room (a workspace), with the shape of @convex-dev/presence's hook.
// vite.config.ts aliases '@convex-dev/presence/react' here.
//
// Each open tab says "here" on the room's Realtime channel every 15 seconds and
// "bye" when it closes; a member counts as online if heard from in the last 40.
// Nothing is stored, so presence costs no database writes at all.
import { useEffect, useState } from 'react';
import { REALTIME_SUBSCRIBE_STATES } from '@supabase/realtime-js';
import { api } from '../../convex/_generated/api';
import { useConvex, useQuery } from './react';

const BEAT_MS = 15_000;
const ONLINE_MS = 40_000;

export type PresenceState = { userId: string; online: boolean; lastDisconnected: number };

export default function usePresence(_api: unknown, roomId: string, userId: string): PresenceState[] | undefined {
  const client = useConvex();
  const room = useQuery(api.presence.room, { roomId });
  const [seen, setSeen] = useState<Map<string, number>>(() => new Map());
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const rt = client.realtime;
    if (!rt || !room?.topic) return;
    const channel = rt.channel(room.topic, { config: { broadcast: { self: false }, private: false } });
    const mark = (id: string, at: number) =>
      setSeen((m) => {
        const next = new Map(m);
        if (at) next.set(id, at);
        else next.delete(id);
        return next;
      });
    channel.on('broadcast', { event: 'here' }, (msg) => {
      if (typeof msg.payload?.userId !== 'string') return;
      const at = Date.now();
      mark(msg.payload.userId, at);
      setNow(at);
    });
    channel.on('broadcast', { event: 'bye' }, (msg) => typeof msg.payload?.userId === 'string' && mark(msg.payload.userId, 0));
    const here = () => void channel.send({ type: 'broadcast', event: 'here', payload: { userId } });
    channel.subscribe((status) => status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED && here());
    const beat = setInterval(() => !document.hidden && here(), BEAT_MS);
    const repaint = setInterval(() => setNow(Date.now()), 10_000);
    const bye = () => void channel.send({ type: 'broadcast', event: 'bye', payload: { userId } });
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
  const out: PresenceState[] = [{ userId, online: true, lastDisconnected: 0 }];
  for (const [id, at] of seen) if (id !== userId) out.push({ userId: id, online: now - at < ONLINE_MS, lastDisconnected: at });
  return out;
}
