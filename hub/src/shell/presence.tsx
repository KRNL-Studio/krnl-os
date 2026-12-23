import { useConvex } from 'convex/react';
import { createContext, useContext, useEffect, useMemo } from 'react';
import usePresence from '@/backend/presence';
import { isCloudGuest, useWorkspace } from './workspace';

/* Who is online in this workspace. The shell keeps one presence room open for
   as long as KRNL OS is, so a person counts as online on any page, not only in chat. */
const OnlineContext = createContext<ReadonlySet<string> | undefined>(undefined);

export function PresenceProvider({ children }: { children: React.ReactNode }) {
  const w = useWorkspace();
  const client = useConvex();
  const guest = isCloudGuest(w);
  useEffect(() => (guest ? client.watchGuestProjects() : undefined), [client, guest]);
  const state = usePresence(null, w.workspace._id, w.me._id);
  // Keyed on who is online, so pages do not re-render on every heartbeat.
  const key = state
    ? state
        .filter((s) => s.online)
        .map((s) => s.userId)
        .sort()
        .join(',')
    : undefined;
  const online = useMemo(() => (key === undefined ? undefined : new Set(key ? key.split(',') : [])), [key]);
  return <OnlineContext.Provider value={online}>{children}</OnlineContext.Provider>;
}

/** The member ids online right now, or undefined while the room is still opening. */
// eslint-disable-next-line react-refresh/only-export-components
export const useOnline = () => useContext(OnlineContext);
