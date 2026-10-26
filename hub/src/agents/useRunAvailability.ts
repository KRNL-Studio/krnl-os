import { useCallback, useEffect, useState } from 'react';
import { useQuery } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { atLeast, useProject, useWorkspace } from '@/shell/workspace';

/** Quotas recover with time even if nobody writes another run. */
export function useQuotaClock(active = true) {
  const [refreshAt, setRefreshAt] = useState(() => Math.floor(Date.now() / 60_000));
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setRefreshAt(Math.floor(Date.now() / 60_000)), 60_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return refreshAt;
}

/** `active` false asks nothing, for a control that repeats down a list and needs it only while open. */
export function useRunAvailability(active = true) {
  const w = useWorkspace();
  const refreshAt = useQuotaClock(active);
  return useQuery(api.runLimits.availability, active ? { workspaceId: w.workspace._id, refreshAt } : 'skip');
}

/** Whether mentioning an agent or giving it an issue would start no run now, so there is nothing to ask
 *  (lib/agentHooks.ts): no runner where it runs, its device refuses this person, or they may not use agents
 *  in the project. Until that is known it counts as starting one, so the question is asked. */
export function useNoRun(projectId?: string, active = true) {
  const availability = useRunAvailability(active);
  const w = useWorkspace();
  const project = useProject(projectId);
  // As the server checks it: the project's agents access, or the workspace's for chat outside a project.
  const perms = projectId ? project?.perms : w.perms;
  const mayStart = !perms || atLeast(perms.agents, 'edit');
  return useCallback(
    (id: string) => {
      if (!mayStart) return true;
      const a = availability?.find((x) => x.agentId === id);
      return !!a && (!a.runner || !!a.access.reason);
    },
    [availability, mayStart],
  );
}
