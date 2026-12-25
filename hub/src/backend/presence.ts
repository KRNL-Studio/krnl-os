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
import { api } from '../../shared/api';
import { verifyPresence, type PresenceKey } from '../../shared/presence';
import { postBye } from './farewell';
import { useConvex, useQuery } from './react';
import { SUBSCRIBED } from './realtime';

const BEAT_MS = 15_000;
const ONLINE_MS = 40_000;

/** Tells this page apart from the same member's other tabs, so closing one does not sign the member out. */
const TAB = Math.random().toString(36).slice(2) + Date.now().toString(36);

export type PresenceState = { userId: string; online: boolean; lastDisconnected: number };

export default function usePresence(_api: unknown, roomId: string, userId: string): PresenceState[] | undefined {
  const client = useConvex();
  const room = useQuery(api.presence.room, { roomId });
  const [heard, setHeard] = useState<{ room: string; people: PresenceState[] }>();
  // A fresh pass comes with every read of the room; the channel stays as it is.
  const pass = useRef<{ pass: string; key: PresenceKey } | null>(null);
  useEffect(() => {
    pass.current = room ? { pass: room.pass, key: room.key } : null;
  }, [room]);
  const memberId = room?.memberId;

  useEffect(() => {
    if (!room?.topic || !memberId) return;
    const topic = room.topic;
    return client.whenLive((rt) => {
      const channel = rt.channel(topic, { config: { broadcast: { self: false }, private: true } });
      // Heartbeats only change the expiry time. Publish a snapshot when the visible list changes.
      const members = new Map<string, Map<string, number>>();
      let live = true;
      let expiry: ReturnType<typeof setTimeout> | undefined;
      let beat: ReturnType<typeof setInterval> | undefined;
      let shown: PresenceState[] = [];
      const refresh = () => {
        clearTimeout(expiry);
        if (!live || document.hidden) return;
        const now = Date.now();
        const people: PresenceState[] = [];
        let next = Infinity;
        for (const [userId, tabs] of members) {
          const at = Math.max(...tabs.values());
          const online = now - at < ONLINE_MS;
          if (online) next = Math.min(next, at + ONLINE_MS);
          people.push({ userId, online, lastDisconnected: at });
        }
        if (next !== Infinity) expiry = setTimeout(refresh, next - now);
        if (
          people.length === shown.length &&
          people.every((p, i) => p.userId === shown[i].userId && p.online === shown[i].online)
        )
          return;
        shown = people;
        setHeard({ room: topic, people });
      };
      const mark = (id: string, tab: string, at: number) => {
        if (!live || id === memberId) return;
        const tabs = members.get(id) ?? new Map<string, number>();
        if (at) {
          const previous = tabs.get(tab);
          tabs.set(tab, at);
          // The existing timer will see the extended deadline. A repeat beat needs no new snapshot.
          if (previous !== undefined && at - previous < ONLINE_MS) return;
        } else if (!tabs.delete(tab)) return;
        if (tabs.size) members.set(id, tabs);
        else members.delete(id);
        refresh();
      };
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
          mark(id, tabOf(msg.payload), Date.now());
        });
      });
      channel.on(
        'broadcast',
        { event: 'bye' },
        (msg) => void genuine(msg.payload).then((id) => id && mark(id, tabOf(msg.payload), 0)),
      );
      const say = (event: 'here' | 'bye') => {
        const p = pass.current?.pass;
        if (p) void channel.send({ type: 'broadcast', event, payload: { userId: memberId, tab: TAB, pass: p } });
      };
      // The library posts what it cannot send on the channel. A home that is away would be asked again and again.
      const here = () => {
        if (channel.state === 'joined') say('here');
      };
      const visibility = () => {
        clearInterval(beat);
        refresh();
        if (live && !document.hidden) {
          here();
          beat = setInterval(here, BEAT_MS);
        }
      };
      channel.subscribe((status) => status === SUBSCRIBED && visibility());
      document.addEventListener('visibilitychange', visibility);
      const bye = () => say('bye');
      const leaving = () => {
        bye();
        const p = pass.current?.pass;
        if (p) postBye(rt, channel, { userId: memberId, tab: TAB, pass: p }, client.transport);
      };
      window.addEventListener('pagehide', leaving);
      return () => {
        live = false;
        bye();
        clearInterval(beat);
        clearTimeout(expiry);
        document.removeEventListener('visibilitychange', visibility);
        window.removeEventListener('pagehide', leaving);
        void rt.removeChannel(channel);
      };
    });
  }, [client, room?.topic, memberId]);

  if (!room) return undefined;
  // Only what was heard in this room counts: another workspace's members are never shown here.
  const people = heard?.room === room.topic ? heard.people : [];
  return [{ userId, online: true, lastDisconnected: 0 }, ...people];
}
