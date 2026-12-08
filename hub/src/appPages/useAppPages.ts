import { useMemo } from 'react';
import { knowledgePages, listAppPages, listTemplates, type AppPageSummary } from './core';
import { useOptionalQuery } from './useOptionalQuery';

const NONE: AppPageSummary[] = [];

/**
 * The App Pages a Knowledge list shows, live: a project's, or the whole workspace's. Empty while loading,
 * on a backend that has no App Pages (the legacy hosted one) and when the listing fails, so Knowledge
 * never waits on them or breaks over them.
 */
export function useAppPages(
  workspaceId: string,
  projectId?: string,
  where: { folderId?: string | null } = {},
): AppPageSummary[] {
  const result = useOptionalQuery(listAppPages, projectId ? { workspaceId, projectId } : { workspaceId });
  const folderId = where.folderId;
  const listed = result.status === 'ok' ? result.value : undefined;
  return useMemo(() => (listed ? knowledgePages(listed, { folderId }) : NONE), [listed, folderId]);
}

/**
 * Whether this backend has App Pages: the core does, the legacy hosted backend does not. False while it is
 * being asked, so nothing that makes an App Page shows before it can work.
 */
export function useAppPagesAvailable(workspaceId: string | undefined): boolean {
  return useOptionalQuery(listTemplates, workspaceId ? { workspaceId } : 'skip').status === 'ok';
}
