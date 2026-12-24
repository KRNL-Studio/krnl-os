import type { ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { ChevronDown } from 'lucide-react';
import { useAuth } from '@/auth';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { prefetchRoute } from '@/lib/prefetch';
import { useGoTo } from '@/spaces/go';
import { ProjectPrint } from '@/world/ProjectPrint';
import { AccountMenu } from './AccountMenu';
import { Avatar } from './Avatar';
import { useTitleBar } from './desktopWindow';
import { FindGlyph, InboxGlyph, PlusGlyph, ProjectsGlyph, SettingsGlyph } from './glyphs';
import type { inboxBadge } from './inboxBadge';
import { Mark } from './Logo';
import { navActive } from './navActive';
import { routeTrail } from './routeTrail';
import { useRail } from './useRail';
import { useShellActions, type WorkspaceData } from './workspace';
import { WorkspaceMenu } from './WorkspaceMenu';

/** The Path layout: one line over the page in place of a sidebar. It says where you are, and each step opens the places beside it. */
export function PathBar({ data, inbox = { waiting: false } }: { data: WorkspaceData; inbox?: ReturnType<typeof inboxBadge> }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { openPalette, newProject } = useShellActions();
  const { platform, lights } = useTitleBar();
  const { items, visible, groups } = useRail(data);
  const base = `/w/${data.workspace._id}`;
  const addressOf = ({ id }: { id: string }) => `${base}/${id}`;
  const project = data.projects.find((p) => pathname.startsWith(`${base}/p/${p.project._id}`))?.project;
  const place = items.find((item) => navActive(pathname, addressOf(item)));
  const section = routeTrail(pathname, data)[0].label;
  const here = project?.name ?? place?.label ?? (typeof section === 'string' ? section : data.workspace.name);
  const goTo = useGoTo();
  const step = (to: string, icon: ReactNode, label: string) => (
    <DropdownMenuItem key={to} onPointerEnter={() => prefetchRoute(to)} onClick={() => goTo(to)}>
      {icon}
      <span className="truncate">{label}</span>
    </DropdownMenuItem>
  );
  return (
    <nav
      data-slot="path-bar"
      data-surface="frame"
      data-lights={lights > 0 || undefined}
      data-tauri-drag-region={platform === 'macos' ? 'deep' : undefined}
      aria-label="Workspace navigation"
      className="path-bar"
    >
      <div>
        <Link to={`${base}/today`} className="path-home" aria-label={`${data.workspace.name}, Today`}>
          <Mark />
        </Link>
        <WorkspaceMenu data={data} trigger={<Button variant="ghost" className="path-step" data-slot="workspace-switcher" />}>
          <span className="truncate">{data.workspace.name}</span>
          <ChevronDown aria-hidden />
        </WorkspaceMenu>
        <span aria-hidden className="path-slash">
          /
        </span>
        <DropdownMenu>
          <DropdownMenuTrigger
          render={<Button variant="ghost" className="path-step" />}
          data-here={project ? `${base}/p/${project._id}` : place ? addressOf(place) : pathname}
          aria-label={`${here}. Go somewhere else`}
        >
            {project && <ProjectPrint name={project.name} color={project.color} />}
            <span className="truncate">{here}</span>
            <ChevronDown aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" width="md" className="path-menu">
            {visible.map((item) => step(addressOf(item), <item.icon />, item.label))}
            {groups.map((group) => (
              <DropdownMenuGroup key={group.id} aria-label={group.space ? undefined : group.name}>
                <DropdownMenuSeparator />
                {group.space && <DropdownMenuLabel>{group.name}</DropdownMenuLabel>}
                {group.projects.map(({ _id, name, color }) => step(`${group.base}/p/${_id}`, <ProjectPrint name={name} color={color} />, name))}
              </DropdownMenuGroup>
            ))}
            <DropdownMenuSeparator />
            {step(`${base}/projects`, <ProjectsGlyph />, 'All projects')}
            {data.me.role !== 'guest' && (
              <DropdownMenuItem onClick={newProject}>
                <PlusGlyph />
                New project
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div>
        <Hint label="Inbox" shortcut="go.inbox">
          <Button
            variant="ghost"
            size="icon"
            aria-label={inbox.label ? `Inbox, ${inbox.label}` : 'Inbox'}
            onPointerEnter={() => prefetchRoute(`${base}/inbox`)}
            onClick={() => void navigate(`${base}/inbox`)}
          >
            <InboxGlyph />
            {inbox.waiting && <i className="rail-pip" data-slot="waiting-dot" aria-hidden />}
          </Button>
        </Hint>
        <Hint label="Find" shortcut="palette.open">
          <Button variant="ghost" size="icon" aria-label="Find" aria-haspopup="dialog" onClick={openPalette}>
            <FindGlyph />
          </Button>
        </Hint>
        <Hint label="Settings" shortcut="go.settings">
          <Button variant="ghost" size="icon" aria-label="Settings" render={<Link to={`${base}/settings`} />}>
            <SettingsGlyph />
          </Button>
        </Hint>
        <AccountMenu data={data} trigger={<Button variant="ghost" size="icon" aria-label={`Account, ${data.me.name}`} />}>
          <Avatar name={data.me.name} url={user?.profilePictureUrl ?? undefined} size="md" />
        </AccountMenu>
      </div>
    </nav>
  );
}
