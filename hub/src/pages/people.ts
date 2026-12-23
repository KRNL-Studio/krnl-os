import { useEffect, useState } from 'react';
import { useQuery } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { api, type Id } from '../../shared/api';
import { useOnline } from '@/shell/presence';
import { useWorkspace } from '@/shell/workspace';

// An agent counts as live while its device has checked in recently (as on the Agents page).
const AGENT_LIVE_MS = 3 * 60_000;
export type Person = FunctionReturnType<typeof api.members.ofProject>[number] & { live: boolean };

/**
 * Who can reach a project, each marked live or not: you always are, other people while they have KRNL OS open,
 * agents while their device keeps checking in. Live first, people before agents, then the most recently seen.
 */
export function usePeople(projectId: Id<'projects'>, skip = false): Person[] | undefined {
  const w = useWorkspace();
  const rows = useQuery(api.members.ofProject, skip ? 'skip' : { projectId });
  const online = useOnline();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return rows
    ?.map((r) => ({
      ...r,
      live: r.kind === 'agent' ? !!r.lastSeen && now - r.lastSeen < AGENT_LIVE_MS : r.id === w.me._id || !!online?.has(r.id),
    }))
    .sort(
      (a, b) =>
        Number(b.live) - Number(a.live) ||
        (a.kind === b.kind ? 0 : a.kind === 'human' ? -1 : 1) ||
        (b.lastSeen ?? 0) - (a.lastSeen ?? 0) ||
        a.name.localeCompare(b.name),
    );
}
