import { matchPath, Outlet, useLocation, useParams } from 'react-router';
import type { Id } from '../../shared/api';
import { Library } from '@/knowledge/Library';
import { LibraryIndex } from '@/knowledge/LibraryIndex';
import { useWorkspace } from '@/shell/workspace';

/** A project's library. What it holds opens on the whole sheet. */
export function ProjectDocs() {
  const { projectId } = useParams();
  return <Library key={projectId} title="Docs" projectId={projectId as Id<'projects'>} />;
}

/** A project's apps. */
export function ProjectApps() {
  const { projectId } = useParams();
  return <Library key={projectId} title="Apps" projectId={projectId as Id<'projects'>} apps />;
}

/** The workspace's library, and beside whatever is open from it. The list stays where it is from one thing to the next. An app has all of
 *  the room, under a cover of its own. */
export function WorkspaceDocs() {
  const w = useWorkspace();
  const { kind = '', id } = matchPath('/w/:workspaceId/:kind/:id?', useLocation().pathname)?.params ?? {};
  // These two lead the list, so they are known by their kind, and someone else's About is under About too.
  const lead = kind === 'about' || kind === 'decided';
  const apps = kind === 'apps';
  if (!lead && !id) return <Library key={`${w.workspace._id} ${apps}`} title={apps ? 'Apps' : 'Docs'} apps={apps} />;
  if (apps) return <Outlet />;
  return (
    <LibraryIndex selected={lead ? kind : id!} page={lead || kind === 'docs'}>
      <Outlet />
    </LibraryIndex>
  );
}
