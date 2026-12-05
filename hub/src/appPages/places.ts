import { listedProjects } from '@/shell/projectPages';
import { atLeast, type WorkspaceData } from '@/shell/workspace';

/** Where a new App Page goes: a project (and a folder of it), or the workspace's own Knowledge. */
export type AppPagePlace = { projectId?: string; folderId?: string };

/** The places this member may make App Pages in: where they can edit docs. `''` is the workspace. */
export function appPagePlaces(w: WorkspaceData): { value: string; label: string }[] {
  const places = atLeast(w.perms.docs, 'edit') ? [{ value: '', label: 'All knowledge' }] : [];
  for (const { project, perms } of listedProjects(w))
    if (atLeast(perms.docs, 'edit')) places.push({ value: project._id, label: project.name });
  return places;
}
