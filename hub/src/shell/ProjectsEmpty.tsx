import { Link } from 'react-router';
import { listedProjects } from './projectPages';
import { isAdmin, type WorkspaceData } from './workspace';

/**
 * What the sidebar says under Projects when it lists none: one quiet line (spec 3.14, 6.3). None made yet, none
 * shared, or every one archived; an admin is pointed at the archive, where one comes back.
 */
export function ProjectsEmpty({ w }: { w: WorkspaceData }) {
  if (listedProjects(w).length) return null;
  const line = 'flex min-h-7 items-center px-2 text-sm text-subtle-foreground';
  if (w.projects.length)
    return (
      <li className={line}>
        {isAdmin(w) ? (
          <Link className="hover:text-foreground" to={`/w/${w.workspace._id}/settings/archive`}>
            All projects archived
          </Link>
        ) : (
          'No active projects'
        )}
      </li>
    );
  return <li className={line}>{w.me.role === 'guest' ? 'No projects shared with you' : 'No projects yet'}</li>;
}
