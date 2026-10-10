import { createElement } from 'react';
import type { Crumb } from '@/components/ui/breadcrumb';
import { ProjectMark } from './ProjectMark';
import type { WorkspaceData } from './workspace';

/** The first crumb of every trail: the project's home, or the workspace's inbox outside a project. */
export function homeCrumb(w: WorkspaceData, projectId?: string | null): Crumb {
  const entry = projectId ? w.projects.find((p) => p.project._id === projectId) : undefined;
  if (entry) {
    return {
      label: createElement(ProjectMark, { name: entry.project.name, color: entry.project.color }),
      to: `/w/${w.workspace._id}/p/${entry.project._id}`,
    };
  }
  return { label: w.workspace.name, to: `/w/${w.workspace._id}/inbox` };
}
