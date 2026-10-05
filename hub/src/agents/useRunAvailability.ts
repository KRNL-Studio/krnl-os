import { useEffect, useState } from 'react';
import { useQuery } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { useWorkspace } from '@/shell/workspace';

/** Quotas recover with time even if nobody writes another run. */
export function useQuotaClock() {
  const [refreshAt, setRefreshAt] = useState(() => Math.floor(Date.now() / 60_000));
  useEffect(() => {
    const timer = window.setInterval(() => setRefreshAt(Math.floor(Date.now() / 60_000)), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return refreshAt;
}

export function useRunAvailability() {
  const w = useWorkspace();
  const refreshAt = useQuotaClock();
  return useQuery(api.runLimits.availability, { workspaceId: w.workspace._id, refreshAt });
}
