import { Fragment, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { ChevronDown } from 'lucide-react';
import { useAuth } from '@/auth';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { useSidebar } from '@/components/ui/sidebar';
import { useDropInto } from '@/folders/model';
import { keysText } from '@/lib/shortcuts';
import { cn } from '@/lib/utils';
import { SpaceLink } from '@/spaces/SpaceLink';
import { ProjectPrint } from '@/world/ProjectPrint';
import { AccountMenu } from './AccountMenu';
import { Avatar } from './Avatar';
import { useTitleBar } from './desktopWindow';
import { keptProjects } from './firstFrame';
import { FindGlyph, PlusGlyph, ProjectsGlyph, SettingsGlyph } from './glyphs';
import type { Perms } from './access';
import type { inboxBadge } from './inboxBadge';
import { Mark } from './Logo';
import { navActive } from './navActive';
import { RestartToUpdate, useInstalledUpdate } from './restartToUpdate';
import { useSections } from './ProjectTabs';
import { useSidebarSections } from './useLayoutChoice';
import { roomFor, useRail, type RailProject } from './useRail';
import { useShellActions, type WorkspaceData } from './workspace';
import { WorkspaceMenu } from './WorkspaceMenu';

/** How long a pointer rests on the sidebar before it opens to words. */
export const REST_MS = 260;
/** A row and the space under it. */
const ROW = 47;
/** All projects, New project, Find, Settings and the account. */
const ALWAYS = 5;
/** Everything in the sidebar that is neither a link nor a project: the mark, the lines, All projects, New project and the foot. */
const REST_OF_RAIL = 14 + 60 + 21 + 2 * ROW + 14 + 15 + 3 * ROW + 14;

/** The lowest a row gets, with the space under it, and what is left out of the rows then (workspace-rail.css). */
const LOW_ROW = 39;
const ROUND_ROWS = 141;
/** What the Mac's window buttons take over the mark. */
const LIGHTS = 24;
/** The line between the projects of two spaces, with the space round it. */
const LINE = 19;

/** The room a project's pages take in the Tree layout, in rows. */
const SECTIONS = 5;

/** How many projects fit between the links and the foot. The rest are one step away, on the Projects page. A short window makes its rows
 *  lower to have three, and has fewer when they still do not fit. */
export const projectRoom = (height: number, links: number, spaces = 1) => {
  const fit = (left: number) => {
    const tall = Math.floor((left - REST_OF_RAIL - links * ROW) / ROW);
    const low = Math.floor((left - ROUND_ROWS) / LOW_ROW) - links - ALWAYS;
    return Math.max(1, Math.min(9, Math.max(tall, Math.min(3, low))));
  };
  return fit(height - LINE * Math.max(0, Math.min(spaces, fit(height)) - 1));
};

/** The spaces whose kept rows fit in this room. */
const fitting = (kept: Element[][], room: number) => kept.filter((links) => (room -= links.length) >= 0);

function onResize(change: () => void) {
  window.addEventListener('resize', change);
  return () => window.removeEventListener('resize', change);
}

/**
 * The sidebar: one narrow rail of icons on the frame. It opens to words over the page when a pointer rests on it or the keyboard
 * reaches it, and ⌘\ keeps the words (then the page moves over). It holds the workspace menu, the links and projects in the order the person
 * chose, All projects, Find, Settings and the account, with the restart above them while an update waits for one. A line stands over
 * the projects and another over Find, so the three parts are told apart. Make it yours is in the account menu: it stood here in place
 * of Settings, and people who wanted Settings pressed it.
 */
export function Rail({ data, inbox = { waiting: false } }: { data: WorkspaceData; inbox?: ReturnType<typeof inboxBadge> }) {
  const { pathname } = useLocation();
  const { user } = useAuth();
  const { open: words } = useSidebar();
  const { openPalette, newProject } = useShellActions();
  const { platform, lights } = useTitleBar();
  const update = useInstalledUpdate();
  const { visible, groups, coming } = useRail(data);
  const workspace = data.workspace._id;
  const last = useMemo(() => keptProjects(workspace), [workspace]);

  const [opened, setOpened] = useState(false);
  // A menu opened from the rail keeps it open, or its words would fold away under the menu.
  const [menu, setMenu] = useState(false);
  const rest = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pointed = useRef(false);
  const close = () => {
    clearTimeout(rest.current);
    setOpened(false);
  };
  const base = `/w/${workspace}`;
  const here = /\/p\/([^/]+)/.exec(pathname)?.[1];
  const inside = data.projects.find(({ project }) => project._id === here);
  const nested = useSidebarSections() && inside;
  const links = visible.length + (nested ? SECTIONS : 0);
  // A space that has yet to answer keeps the rows it last had, so nothing jumps as it does.
  const silent = coming ? last.filter(([a]) => !groups.some((g) => a.getAttribute('href')!.startsWith(g.base))) : [];
  const spaces = groups.filter((g) => g.projects.length).length + silent.length;
  const room = useSyncExternalStore(onResize, () => projectRoom(window.innerHeight - (platform === 'macos' ? LIGHTS : 0), links + (update ? 1 : 0), spaces));
  const count = (all: typeof groups) => all.reduce((n, g) => n + g.projects.length, 0);
  const kept = fitting(silent, room);
  const shown = roomFor(groups, room - kept.flat().length, here);

  return (
    <nav
      data-slot="rail"
      data-surface="frame"
      data-open={opened || menu || words || undefined}
      data-over={((opened || menu) && !words) || undefined}
      data-lights={lights > 0 || undefined}
      aria-label="Workspace navigation"
      className="rail"
      // How many rows share the height, so that a short window makes each a little lower and cuts none off (workspace-rail.css).
      style={
        {
          '--rail-rows': links + count(shown) + kept.flat().length + ALWAYS + (update ? 1 : 0),
          '--rail-lines': `${Math.max(0, shown.length + kept.length - 1) * LINE}px`,
        } as CSSProperties
      }
      // Not onPointerEnter: a sidebar drawn under a resting pointer never gets it, and must not open until the pointer moves.
      onPointerMove={(e: PointerEvent) => {
        if (e.pointerType !== 'mouse' || pointed.current) return;
        pointed.current = true;
        rest.current = setTimeout(() => setOpened(true), REST_MS);
      }}
      onPointerLeave={() => {
        pointed.current = false;
        close();
      }}
      // The key, and not the focus: a window that closes gives the focus back to the row it came from, and nobody asked for the words.
      onKeyUp={(e: KeyboardEvent) => {
        if (e.key === 'Tab') setOpened(true);
      }}
      onBlur={(e: FocusEvent<HTMLElement>) => {
        if (!e.currentTarget.contains(e.relatedTarget)) close();
      }}
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key === 'Escape' && opened) close();
      }}
      onClick={(e) => {
        if (e.target instanceof Element && e.target.closest('a')) close();
      }}
    >
      <div className="rail-panel">
        {platform === 'macos' && <div className="rail-lights" data-tauri-drag-region />}
        <WorkspaceMenu data={data} onOpenChange={setMenu} trigger={<Button variant="ghost" className="rail-row rail-home" data-slot="workspace-switcher" />}>
          <Mark />
          <span className="rail-word">{data.workspace.name}</span>
          <ChevronDown aria-hidden className="rail-word" />
        </WorkspaceMenu>
        <div className="rail-list">
          {visible.map(({ id, icon: Icon, label }) => {
            const to = `${base}/${id}`;
            const badge = id === 'inbox' ? inbox : undefined;
            return (
              <Row key={id} to={to} current={navActive(pathname, to)} label={badge?.label ? `${label}, ${badge.label}` : label}>
                <Icon />
                <span className="rail-word">{label}</span>
                {badge?.waiting && <i className="rail-pip" data-slot="waiting-dot" aria-hidden />}
                {badge?.count ? (
                  <span className="rail-count" aria-hidden>
                    {badge.count}
                  </span>
                ) : null}
              </Row>
            );
          })}
          <hr />
          {shown.map((group, i) => (
            <div key={group.id} role="group" aria-label={group.name} data-divided={i > 0 || undefined}>
              {group.projects.map((project) => (
                <Fragment key={project._id}>
                  {group.space ? <ThereRow to={`${group.base}/p/${project._id}`} project={project} /> : <ProjectRow base={base} project={project} />}
                  {nested && project._id === here && <Sections root={`${base}/p/${here}`} perms={nested.perms} name={project.name} />}
                </Fragment>
              ))}
            </div>
          ))}
          {kept.map((links, i) => (
            <div key={links[0].getAttribute('href')} inert role="group" data-divided={shown.length + i > 0 || undefined} ref={(el) => el?.replaceChildren(...links)} />
          ))}
          <Row to={`${base}/projects`} current={navActive(pathname, `${base}/projects`)} label="All projects">
            <ProjectsGlyph />
            <span className="rail-word">All projects</span>
            <span className="rail-count" aria-hidden>
              {count(groups)}
            </span>
          </Row>
          {data.me.role !== 'guest' && (
            <Button variant="ghost" className="rail-row" onClick={newProject}>
              <PlusGlyph />
              <span className="rail-word">New project</span>
            </Button>
          )}
        </div>
        <div className="rail-foot">
          <hr />
          {update && <RestartToUpdate version={update} />}
          <Button variant="ghost" className="rail-row" aria-label="Find" aria-haspopup="dialog" onClick={openPalette}>
            <FindGlyph />
            <span className="rail-word">Find</span>
            <Kbd className="rail-word">{keysText('palette.open')}</Kbd>
          </Button>
          <Row to={`${base}/settings`} current={navActive(pathname, `${base}/settings`)}>
            <SettingsGlyph />
            <span className="rail-word">Settings</span>
          </Row>
          <AccountMenu data={data} onOpenChange={setMenu} trigger={<Button variant="ghost" className="rail-row" />}>
            <Avatar name={data.me.name} url={user?.profilePictureUrl ?? undefined} size="md" />
            <span className="rail-word">{data.me.name}</span>
          </AccountMenu>
        </div>
      </div>
    </nav>
  );
}

function Row({ to, current, label, className, children }: { to: string; current: boolean; label?: string; className?: string; children: ReactNode }) {
  return (
    <Link
      to={to}
      className={cn('rail-row', className)}
      aria-label={label}
      aria-current={current ? 'page' : undefined}
    >
      {children}
    </Link>
  );
}

/** The open project's pages in the Tree layout, under its name. The name itself is the way to the first of them. */
function Sections({ root, perms, name }: { root: string; perms: Perms; name: string }) {
  const { tabs, open } = useSections(root, perms);
  return (
    <div role="group" aria-label={`${name} pages`} data-here={root}>
      {tabs.slice(1).map(({ key, label, to }) => (
        <Row key={key} to={to} current={open?.key === key} className="rail-section">
          {label}
        </Row>
      ))}
    </div>
  );
}

/** A project of another space. */
const ThereRow = ({ to, project }: { to: string; project: RailProject }) => (
  <SpaceLink to={to} className="rail-row rail-project">
    <ProjectPrint name={project.name} color={project.color} />
    <span className="rail-word">{project.name}</span>
  </SpaceLink>
);

/** A project's print. It is lit on every page of the project, and takes issues and docs dropped on it. */
function ProjectRow({ base, project }: { base: string; project: RailProject }) {
  const { pathname } = useLocation();
  const root = `${base}/p/${project._id}`;
  const drop = useDropInto(project._id, null);
  return (
    <Link
      {...drop.props}
      to={root}
      className="rail-row rail-project"
      data-over={drop.over || undefined}
      // It is the page only on the project's first page. Elsewhere it says which project the page is in.
      aria-current={pathname === root ? 'page' : pathname.startsWith(root + '/') ? 'true' : undefined}
    >
      <ProjectPrint name={project.name} color={project.color} />
      <span className="rail-word">{project.name}</span>
    </Link>
  );
}
