import type { Id } from '../../convex/_generated/dataModel';
import { isAdmin, useCan, useWorkspace } from '@/shell/workspace';

/** Whether this member may open a channel's settings: rename it and set its topic, or archive and delete it. */
export function useCanManageChannel(projectId?: Id<'projects'>) {
  const w = useWorkspace();
  return useCan('chat', 'edit', projectId) || isAdmin(w);
}

/** Whether this member may add a channel: a project's for whoever may edit its chat, the workspace's for members. */
export function useCanAddChannel(projectId?: Id<'projects'>) {
  const w = useWorkspace();
  return useCan('chat', 'edit', projectId) && !!(projectId || w.me.role !== 'guest');
}
