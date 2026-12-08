import type { Crumb } from '@/components/ui/breadcrumb';
import type { WorkspaceData } from './workspace';

/** The first crumb of every trail: the project's home with its 8 px mark, or the workspace's inbox outside a project. */
export function homeCrumb(w: WorkspaceData, projectId?: string | null): Crumb {
  const entry = projectId ? w.projects.find((p) => p.project._id === projectId) : undefined;
  if (entry) {
    return {
      label: entry.project.name,
      markColour: entry.project.color,
      to: `/w/${w.workspace._id}/p/${entry.project._id}`,
    };
  }
  return { label: w.workspace.name, to: `/w/${w.workspace._id}/inbox` };
}
