import { Link } from 'react-router';
import { listedProjects } from './projectPages';
import { isAdmin, type WorkspaceData } from './workspace';

/** What the sidebar says under Projects when it lists none: none made yet, none shared, or every one archived. */
export function ProjectsEmpty({ w }: { w: WorkspaceData }) {
  if (listedProjects(w).length) return null;
  const note = 'px-2 py-1.5 text-base text-muted-foreground';
  // Archived projects are kept, and Settings, Archive (owners and admins) brings one back.
  if (w.projects.length)
    return (
      <p className={note}>
        No active projects.
        {isAdmin(w) && (
          <>
            {' '}
            Restore one in{' '}
            <Link
              className="font-medium text-foreground underline underline-offset-2"
              to={`/w/${w.workspace._id}/settings/archive`}
            >
              Settings, Archive
            </Link>
            .
          </>
        )}
      </p>
    );
  return (
    <p className={note}>
      {w.me.role === 'guest' ? 'No projects shared with you yet.' : 'No projects yet. Press + to add one.'}
    </p>
  );
}
