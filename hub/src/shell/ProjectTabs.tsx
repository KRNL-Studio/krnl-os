import { useContext } from 'react';
import { Link, matchPath, useLocation } from 'react-router';
import { cn } from '@/lib/utils';
import { useHasAppPages } from '@/appPages/available';
import { prefetchFor, prefetchRoute } from '@/lib/prefetch';
import { projectNav, projectPages } from './projectPages';
import { WorkspaceContext, type WorkspaceData } from './workspace';

export type ProjectTab = { key: string; label: string; to: string };

/** The paths that are one of a project's tab pages: its Overview, Issues, Chat (any channel), Knowledge, Boards and Apps. */
const TAB_PATHS = [
  ['overview', '/w/:workspaceId/p/:projectId'],
  ['issues', '/w/:workspaceId/p/:projectId/issues'],
  ['chat', '/w/:workspaceId/p/:projectId/chat/:channelId?'],
  ['docs', '/w/:workspaceId/p/:projectId/docs'],
  ['boards', '/w/:workspaceId/p/:projectId/boards'],
  ['apps', '/w/:workspaceId/p/:projectId/apps'],
] as const;

/** Which tab page of which project a path is, or null for any other page (an issue, a doc, settings). */
export function projectTabAt(pathname: string): { projectId: string; key: string } | null {
  for (const [key, pattern] of TAB_PATHS) {
    const m = matchPath(pattern, pathname);
    if (m?.params.projectId) return { projectId: m.params.projectId, key };
  }
  return null;
}

/**
 * A project's tabs (spec 4.2): Overview, then Issues, Chat, Knowledge, Boards and Apps as far as the person may see
 * them, Apps only where the backend has App Pages. Set-up tools are never tabs. Null when the page is not a project's
 * tab page or the project is not in the workspace.
 */
export function projectTabs(
  w: WorkspaceData | null,
  pathname: string,
  appPages = false,
): { tabs: ProjectTab[]; current: string } | null {
  const at = projectTabAt(pathname);
  if (!w || !at) return null;
  const entry = w.projects.find((p) => p.project._id === at.projectId);
  if (!entry) return null;
  const root = `/w/${w.workspace._id}/p/${entry.project._id}`;
  const tabs = projectPages(root, entry.perms)
    .filter((p) => p.place === 'home')
    .concat(projectNav(root, entry.perms, appPages))
    .map(({ key, label, to }) => ({ key, label, to }));
  return { tabs, current: at.key };
}

/** The tabs for the page on screen, read from the route and the workspace. */
export function useProjectTabs() {
  const { pathname } = useLocation();
  return projectTabs(useContext(WorkspaceContext), pathname, useHasAppPages());
}

/**
 * The tabs in a project page's header, after the project's name: 13 px text-3, the current one text-1 with a 2 px
 * ink line on the header's foot. Orange stays for what waits on you. A phone keeps its back arrow and title, so the
 * tabs are not drawn below 768 px; the command menu still offers every page.
 */
export function ProjectTabs({ tabs, current }: { tabs: ProjectTab[]; current: string }) {
  return (
    <nav
      aria-label="Project pages"
      data-slot="project-tabs"
      className="ml-2 flex shrink-0 items-stretch self-stretch max-md:hidden"
    >
      {tabs.map((t) => {
        const on = t.key === current;
        const warm = () => (prefetchFor[t.key] ?? prefetchRoute)(t.to);
        return (
          // A plain link: the tab is current by the route's kind (any channel is Chat), not by its exact address.
          <Link
            key={t.key}
            to={t.to}
            aria-current={on ? 'page' : undefined}
            data-active={on ? '' : undefined}
            onPointerEnter={warm}
            onFocus={warm}
            className={cn(
              'relative flex items-center px-2.5 text-sm text-subtle-foreground transition-colors duration-(--dur-fast) hover:text-foreground hover:duration-0',
              // The ring sits inside the tab: the header is only as tall as the tabs.
              'focus-visible:rounded-md focus-visible:-outline-offset-2',
              on &&
                'font-medium text-foreground after:absolute after:inset-x-2.5 after:bottom-0 after:h-0.5 after:bg-foreground',
            )}
          >
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
