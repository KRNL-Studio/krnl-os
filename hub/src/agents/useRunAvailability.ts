import { useCallback, useEffect, useState } from 'react';
import { useConvex, useQuery } from 'convex/react';
import type { FunctionReference } from 'convex/server';
import { api } from '../../shared/api';
import { atLeast, useProject, useWorkspace } from '@/shell/workspace';

export function useRunRequests() {
  const w = useWorkspace();
  return useQuery(api.runRequests.list, { workspaceId: w.workspace._id }) ?? [];
}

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

/**
 * A query whose answer changes with time alone (quotas recover), asked again every minute with the same
 * arguments. A minute in its arguments would make a new, empty query each minute, so the answer would vanish
 * until the new one came back: access badges blinked and the summon dialog's pick could change.
 */
export function useQuotaQuery<Q extends FunctionReference<'query'>>(
  query: Q,
  args: Q['_args'] | 'skip',
): Q['_returnType'] | undefined {
  const client = useConvex();
  const key = args === 'skip' ? 'skip' : JSON.stringify(args);
  useEffect(() => {
    if (key === 'skip') return;
    const asked = JSON.parse(key);
    const timer = window.setInterval(() => {
      if (!document.hidden) client.refresh(query, asked);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [client, query, key]);
  return useQuery(query, args);
}

/** `active` false asks nothing, for a control that repeats down a list and needs it only while open. */
export function useRunAvailability(active = true) {
  const w = useWorkspace();
  return useQuotaQuery(api.runLimits.availability, active ? { workspaceId: w.workspace._id } : 'skip');
}
/** Whether mentioning an agent or giving it an issue would start no run now, so there is nothing to ask
 *  (lib/agentHooks.ts): no runner where it runs, its owner has to send the request or a quota applies, or they may not use agents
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
