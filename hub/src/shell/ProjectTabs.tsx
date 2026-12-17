import { useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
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
 * ink line on the header's foot. Orange stays for what waits on you. Below 768 px they leave the header row for a row
 * of their own under it (`PhoneProjectTabs`).
 */
export function ProjectTabs({ tabs, current }: { tabs: ProjectTab[]; current: string }) {
  return (
    <nav
      aria-label="Project pages"
      data-slot="project-tabs"
      className="ml-2 flex shrink-0 items-stretch self-stretch max-md:hidden"
    >
      {tabs.map((t) => (
        <TabLink key={t.key} tab={t} on={t.key === current} className="px-2.5 after:inset-x-2.5" />
      ))}
    </nav>
  );
}

/**
 * The same tabs on a phone (spec 3.7 Tabs, 2.7): a 44 px row of its own under the header, inside the sticky header
 * block, so every page of a project is one tap from every other. Each tab is a 44 px target, the current one is
 * marked as on a computer, and a hairline runs under the row. When the tabs are wider than the screen the row scrolls
 * sideways, shows the current tab, and fades at the edge that has more (as a database's view tabs do).
 */
export function PhoneProjectTabs({ tabs, current }: { tabs: ProjectTab[]; current: string }) {
  const strip = useRef<HTMLElement>(null);
  const [more, setMore] = useState({ start: false, end: false });
  const measure = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    const next = { start: el.scrollLeft > 1, end: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 };
    setMore((m) => (m.start === next.start && m.end === next.end ? m : next));
  }, []);
  // The current tab in view, centred where the row can scroll; never `scrollIntoView`, which would also move the
  // page and the place the next Tab starts from. Measured from the row's own box, whatever the row sits in.
  const centre = useCallback(() => {
    const el = strip.current;
    const on = el?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!el || !on || el.scrollWidth <= el.clientWidth) return;
    const left = on.getBoundingClientRect().left - el.getBoundingClientRect().left + el.scrollLeft;
    el.scrollLeft = left - (el.clientWidth - on.offsetWidth) / 2;
  }, []);
  useLayoutEffect(() => {
    centre();
    measure();
  }, [current, tabs.length, centre, measure]);
  // The row's width, and each tab's (its label's font can arrive after the first layout), decide the fades. A late
  // font can also push the current tab out of view after it was centred: then it is centred again. A tab already in
  // view stays where it is, so a row the person scrolled is left alone.
  useLayoutEffect(() => {
    const el = strip.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const on = el.querySelector<HTMLElement>('[aria-current="page"]');
      if (on) {
        const row = el.getBoundingClientRect();
        const tab = on.getBoundingClientRect();
        if (tab.left < row.left || tab.right > row.right) centre();
      }
      measure();
    });
    ro.observe(el);
    for (const tab of el.children) ro.observe(tab);
    return () => ro.disconnect();
  }, [centre, measure, tabs.length]);
  // The hairline is on the row's box and the fade on the scroller inside it, so the fade never thins the line. Tab
  // moves the row so the focused tab stops 24 px from its edge (scroll padding), clear of the fade and its ring.
  return (
    <div data-slot="project-tabs-phone" className="border-b border-border md:hidden">
      <nav
        ref={strip}
        aria-label="Project pages"
        data-slot="project-tabs-scroll"
        data-more-start={more.start ? '' : undefined}
        data-more-end={more.end ? '' : undefined}
        onScroll={measure}
        className="flex h-11 scroll-px-6 items-stretch overflow-x-auto px-2 no-scrollbar"
      >
        {tabs.map((t) => (
          <TabLink key={t.key} tab={t} on={t.key === current} steady className="shrink-0 px-2 after:inset-x-2" />
        ))}
      </nav>
    </div>
  );
}

/** One tab: a plain link, current by the route's kind (any channel is Chat), not by its exact address. */
function TabLink({ tab, on, className, steady }: { tab: ProjectTab; on: boolean; className: string; steady?: boolean }) {
  const warm = () => (prefetchFor[tab.key] ?? prefetchRoute)(tab.to);
  return (
    <Link
      to={tab.to}
      aria-current={on ? 'page' : undefined}
      data-active={on ? '' : undefined}
      onPointerEnter={warm}
      onFocus={warm}
      className={cn(
        'relative flex items-center text-sm whitespace-nowrap text-subtle-foreground transition-colors duration-(--dur-fast) hover:text-foreground hover:duration-0',
        // The ring sits inside the tab: the row is only as tall as the tabs.
        'focus-visible:rounded-md focus-visible:-outline-offset-2',
        on && 'font-medium text-foreground after:absolute after:bottom-0 after:h-0.5 after:bg-foreground',
        className,
      )}
    >
      {steady ? (
        // Each tab keeps the width of its bold face, so marking one never moves the tabs after it.
        <span className="grid">
          <span className="col-start-1 row-start-1">{tab.label}</span>
          <span aria-hidden className="invisible col-start-1 row-start-1 font-medium">
            {tab.label}
          </span>
        </span>
      ) : (
        tab.label
      )}
    </Link>
  );
}
