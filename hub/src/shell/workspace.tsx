import { createContext, useContext } from 'react';
import type { FunctionReturnType } from 'convex/server';
import type { api } from '../../shared/api';
import type { Id } from '../../shared/api';

export type WorkspaceData = NonNullable<FunctionReturnType<typeof api.workspaces.get>> & { cloudPlan?: 'solo' | 'team' };
export type Level = 'none' | 'view' | 'comment' | 'edit';
export type Feature = 'chat' | 'issues' | 'docs' | 'boards' | 'agents';

const RANK: Record<Level, number> = { none: 0, view: 1, comment: 2, edit: 3 };
export const atLeast = (have: Level, need: Level) => RANK[have] >= RANK[need];

export const WorkspaceContext = createContext<WorkspaceData | null>(null);

export function useWorkspace() {
  const w = useContext(WorkspaceContext);
  if (!w) throw new Error('useWorkspace outside a workspace');
  return w;
}

export function useProject(projectId: string | undefined) {
  const w = useWorkspace();
  return w.projects.find((p) => p.project._id === (projectId as Id<'projects'>)) ?? null;
}

/** Can I do this, here? Project perms when given a project, else workspace-wide. */
export function useCan(feature: Feature, need: Level, projectId?: string) {
  const w = useWorkspace();
  const p = projectId ? w.projects.find((x) => x.project._id === projectId)?.perms : w.perms;
  return !!p && atLeast(p[feature], need);
}

/** A guest of a KRNL Cloud workspace, on Solo or Team: they hear of no one's presence and have no page about all of it. */
export const isCloudGuest = (w: WorkspaceData) => !!w.cloudPlan && w.me.role === 'guest';

export const isAdmin = (w: WorkspaceData) => w.me.role === 'owner' || w.me.role === 'admin';

/** Things any page can ask the shell for: the palette and its dialogs. A new App Page goes where it is asked to. */
export const ShellActions = createContext<{
  openPalette: () => void;
  newProject: () => void;
  invite: () => void;
  openShortcuts: () => void;
  /** Choose and order what the sidebar lists. */
  arrange: () => void;
  /** Open Make it yours. */
  tune: () => void;
  newAppPage: (place?: { projectId?: string; folderId?: string }) => void;
}>({
  openPalette: () => {},
  newProject: () => {},
  invite: () => {},
  openShortcuts: () => {},
  arrange: () => {},
  tune: () => {},
  newAppPage: () => {},
});
export const useShellActions = () => useContext(ShellActions);
