import { lazy, Suspense, useEffect, useMemo, useState, type ComponentType } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { NavLink, Outlet, useLocation, useNavigate, useParams } from 'react-router';
import { useAuth } from '@/auth';
import { useTheme } from '@/lib/theme';
import {
  ArrowRightLeft,
  Bot,
  Check,
  ChevronDown,
  CircleDot,
  FileText,
  Hash,
  Inbox as InboxIcon,
  Keyboard,
  KeyRound,
  Link2,
  LogOut,
  Monitor,
  Moon,
  Plus,
  Search,
  Settings as SettingsIcon,
  SquarePen,
  Sun,
  UserPlus,
  X,
} from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { PresenceProvider } from './presence';
import { NewAppPageDialog, type AppPagePlace } from '@/appPages/NewAppPageDialog';
import { AppPagesAvailableProvider } from '@/appPages/available';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  useSidebar,
} from '@/components/ui/sidebar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { MenuSheet, tidyMenu, useMenuAsSheet, type MenuItemSpec } from '@/components/ui/context-menu';
import { useIsMobile } from '@/hooks/use-mobile';
import { Hint, ShortcutKeys } from '@/components/Hint';
import { CrumbMark } from '@/components/ui/breadcrumb';
import { Loading, PageLoading, RouteHeader } from './Loading';
import { WorkspaceContext, atLeast, isAdmin, NEW_ISSUE_EVENT, type WorkspaceData, ShellActions, useShellActions } from './workspace';
import { CommandMenu } from './CommandMenu';
import { NewProjectDialog } from './NewProjectDialog';
import { InviteDialog } from './InviteDialog';
import { ClosingBanner } from './ClosingBanner';
import { Avatar } from './Avatar';
import { Logo } from './Logo';
import { prefetchRoute } from '@/lib/prefetch';
import { reportClientError } from '@/lib/reportError';
import { TextureField } from '@/components/texture/TextureField';
import { PanelBoundary } from './PanelBoundary';
import { SkipLink } from './SkipLink';
import { PanelBarsEnd } from './PanelBars';
import { MAIN_ID } from './skipTarget';
import { listedProjects, navActive, offersAgents, offersKnowledge } from './projectPages';
import { ProjectsEmpty } from './ProjectsEmpty';
import { useDropInto } from '@/folders/model';
import { cn } from '@/lib/utils';
import { modalOpen, modifierShortcut, pageKey } from '@/lib/keys';
import { isIdOf } from '@/lib/ids';
import { useTexture, type Texture } from '@/lib/texture';
import { ShortcutSheet } from './ShortcutSheet';
import { badgeCounts, badgeFromList, inboxBadge } from './inboxBadge';
import { useOptionalQuery } from '@/appPages/useOptionalQuery';
import { listenForDesktopMenu, rememberDesktopPlace } from '@/lib/desktopNavigation';
import { OtherHomesWorkspaces } from '@/homes/OtherHomesWorkspaces';
import { canMove } from '@/homes/move';
import { useDockSwitcher, useHomesContext } from '@/homes/context';
import { homeLabel, OtherHomeItems, useHomeChoices } from '@/homes/HomeSwitcher';
import { useLocality } from './locality';
import { useTitleBar, useWindowGround } from './desktopWindow';
import { LostPage, notFoundLine } from './NotFound';
import { OfflineBar, useOnline } from './OfflineBar';
import { NotAnsweringBar } from './NotAnsweringBar';
import { routeTrail } from './routeTrail';

// The background tools are optional. A missing file must leave the open editor in place.
const KnowledgeWebMcp = lazy<ComponentType>(() =>
  import('@/knowledge/KnowledgeWebMcp')
    .then((m) => {
      if (typeof m.KnowledgeWebMcp !== 'function') throw new Error('Missing KnowledgeWebMcp export');
      return { default: m.KnowledgeWebMcp };
    })
    .catch((error) => {
      void reportClientError(error, window.location.pathname, 'background');
      return { default: () => null };
    }),
);

export function Shell() {
  const { workspaceId } = useParams();
  // A link whose id is not a workspace's is Not found at once, with no call (spec 3.18): the backends answer an id of
  // another table, or no id at all, with a plain error, which showed "This page could not load".
  const wellFormed = isIdOf(workspaceId, 'workspaces');
  const data = useQuery(api.workspaces.get, wellFormed ? { workspaceId: workspaceId as Id<'workspaces'> } : 'skip');
  const visit = useMutation(api.workspaces.visit);
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();
  const activeWorkspace = data?.workspace._id;
  const homeId = useHomesContext()?.home.id;
  // A workspace's sidebar holds the homes (in its workspace menu), even while a narrow window has the sidebar
  // closed: no second switcher floats over the page (src/homes/HomesRoot.tsx).
  useDockSwitcher(!!homeId);
  useWindowGround();

  useEffect(() => {
    if (activeWorkspace) rememberDesktopPlace(pathname + search + hash, homeId);
  }, [activeWorkspace, pathname, search, hash, homeId]);

  useEffect(() => {
    if (data) void visit({ workspaceId: data.workspace._id }).catch(() => {});
  }, [data?.workspace._id]); // eslint-disable-line react-hooks/exhaustive-deps

  // The workspace this shell has shown. A link to one that is not there (unknown, or never yours) is Not found
  // (spec 3.18); only one that went (left, deleted) while open goes back to the start, which opens another.
  const [opened, setOpened] = useState<string | null>(null);
  if (activeWorkspace && activeWorkspace !== opened) setOpened(activeWorkspace);
  const went = data === null && opened === workspaceId;
  useEffect(() => {
    if (went) navigate('/', { replace: true });
  }, [went, navigate]);

  if (!wellFormed || (data === null && !went)) return <LostPage line={notFoundLine('record', 'workspace')} />;
  if (!data) return <Loading />;
  return (
    <WorkspaceContext.Provider value={data}>
      <ShellFrame data={data} />
    </WorkspaceContext.Provider>
  );
}

/* The palette and the dialogs live here, not in the sidebar: on a phone the
   sidebar is not mounted until it is opened, and ⌘K has to work regardless. */
function ShellFrame({ data }: { data: WorkspaceData }) {
  const online = useOnline();
  const navigate = useNavigate();
  const workspaceId = data.workspace._id;
  const local = useLocality() === 'local';
  const { pathname } = useLocation();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [newProject, setNewProject] = useState(false);
  const [invite, setInvite] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  useEffect(() => {
    // `?` outside a field opens the shortcut sheet (spec 4.5). It never stacks on an open dialog.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '?' || !pageKey(e) || modalOpen()) return;
      e.preventDefault();
      setShortcuts(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const [appPage, setAppPage] = useState<AppPagePlace | null>(null);
  // The palette makes a page in the project being looked at, as the Apps tab's own button does.
  const here = /\/p\/([^/]+)/.exec(pathname)?.[1];
  useEffect(() => listenForDesktopMenu(
    () => { void navigate(`/w/${workspaceId}/settings`); },
    () => { if (!modalOpen()) setPaletteOpen(true); },
  ), [navigate, workspaceId]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!modifierShortcut(e, 'k')) return;
      // ⌘K closes the palette, and opens it unless another dialog is open: it never stacks on one.
      const blocked = modalOpen();
      setPaletteOpen((o) => (o ? false : !blocked));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const actions = useMemo(
    () => ({
      openPalette: () => setPaletteOpen(true),
      newProject: () => setNewProject(true),
      // A local workspace is one person's: there is no one to invite (spec 4.2, decision 2).
      invite: () => {
        if (!local) setInvite(true);
      },
      openShortcuts: () => setShortcuts(true),
      newAppPage: (place: AppPagePlace = {}) => setAppPage(place),
    }),
    [local],
  );
  return (
    <ShellActions.Provider value={actions}>
      <PresenceProvider>
        <SkipLink />
        <SidebarProvider>
          <PanelBoundary label="sidebar">
            <AppSidebar data={data} />
          </PanelBoundary>
          {/* The skip link's target. It takes focus from the link only, so it draws no ring of its own. */}
          <SidebarInset id={MAIN_ID} tabIndex={-1} className="min-w-0 outline-none">
            <PhoneDragStrip />
            {online ? <NotAnsweringBar /> : <OfflineBar />}
            <ClosingBanner />
            <PanelBarsEnd />
            <AppPagesAvailableProvider workspaceId={data.workspace._id}>
              <PanelBoundary
                label="page"
                header={<RouteHeader />}
                notFoundParent={routeTrail(pathname, data)}
                notFoundBack={{ label: 'Go to Inbox', href: `/w/${workspaceId}/inbox` }}
              >
                <Suspense fallback={<PageLoading />}>
                  <Outlet />
                </Suspense>
              </PanelBoundary>
            </AppPagesAvailableProvider>
          </SidebarInset>
          {/* Inside the sidebar's provider, so the menu's Toggle sidebar works. */}
          <CommandMenu
            open={paletteOpen}
            onOpenChange={setPaletteOpen}
            onNewProject={() => setNewProject(true)}
            onInvite={actions.invite}
            onNewAppPage={() => setAppPage(here ? { projectId: here } : {})}
          />
        </SidebarProvider>
        <NewProjectDialog open={newProject} onOpenChange={setNewProject} />
        <NewAppPageDialog open={!!appPage} onOpenChange={(o) => !o && setAppPage(null)} place={appPage ?? {}} />
        {!local && <InviteDialog open={invite} onOpenChange={setInvite} />}
        <ShortcutSheet open={shortcuts} onOpenChange={setShortcuts} />
        <Suspense fallback={null}>
          <KnowledgeWebMcp key={data.workspace._id} />
        </Suspense>
      </PresenceProvider>
    </ShellActions.Provider>
  );
}

/** On a Mac below 768 px the sidebar is a sheet, so the lights sit over the panel: a 28 px strip of chrome above the
 *  header keeps them clear and moves the window (spec 4.1). */
function PhoneDragStrip() {
  const { isMobile } = useSidebar();
  const { lights } = useTitleBar();
  if (!isMobile || !lights) return null;
  return <div data-tauri-drag-region="deep" data-slot="phone-drag-strip" aria-hidden className="h-7 shrink-0 bg-sidebar" />;
}

export function AppSidebar({ data }: { data: WorkspaceData }) {
  const { pathname } = useLocation();
  const { setOpenMobile } = useSidebar();
  useEffect(() => {
    setOpenMobile(false);
  }, [pathname, setOpenMobile]);
  const base = `/w/${data.workspace._id}`;
  const { newProject: openNewProject } = useShellActions();
  const workspaceId = data.workspace._id;
  const counts = useOptionalQuery(badgeCounts, { workspaceId });
  const listed = useQuery(api.inbox.list, counts.status === 'missing' ? { workspaceId, done: false } : 'skip');
  const inbox = counts.status === 'ok'
    ? inboxBadge(counts.value.unreadOther, counts.value.waiting)
    : badgeFromList(listed ?? []);
  const general = data.channels.find((c) => !c.projectId);
  const canCreateProject = data.me.role !== 'guest';
  const projects = listedProjects(data);

  return (
    <Sidebar variant="inset" collapsible="offcanvas" aria-label="Workspace navigation">
      <TitleRow data={data} />
      <div className="px-2 pb-3">
        <WorkspaceSwitcher data={data} />
      </div>

      <SidebarContent>
        <SidebarGroup className="px-2 pt-0 pb-3">
          <SidebarGroupContent>
            <SidebarMenu>
              {/* Unread updates give a grey count; orange is kept for what waits on you (spec 2.4, 3.15). */}
              <NavItem to={`${base}/inbox`} icon={InboxIcon} label="Inbox" badge={inbox.count} waiting={inbox.waiting} badgeLabel={inbox.label} />
              <NavItem to={`${base}/my-issues`} icon={CircleDot} label="My issues" />
              {general && <NavItem to={`${base}/chat/${general._id}`} icon={Hash} label="Chat" />}
              {offersKnowledge(data) && <NavItem to={`${base}/docs`} icon={FileText} label="Knowledge" />}
              {offersAgents(data) && <NavItem to={`${base}/agents`} icon={Bot} label="Agents" />}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        <SidebarGroup className="group/projects px-2 py-0">
          <div className="flex h-7 items-center justify-between pr-0.5 max-md:h-11">
            <SidebarGroupLabel className="px-2">Projects</SidebarGroupLabel>
            {canCreateProject && (
              <Hint label="New project">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="New project"
                  onClick={openNewProject}
                  className="opacity-0 group-hover/projects:opacity-100 focus-visible:opacity-100 max-md:opacity-100 [@media(pointer:coarse)]:opacity-100"
                >
                  <Plus />
                </Button>
              </Hint>
            )}
          </div>
          <SidebarGroupContent>
            <SidebarMenu>
              {projects.map(({ project }) => (
                <ProjectItem key={project._id} base={base} project={project} />
              ))}
              <ProjectsEmpty w={data} />
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>

      {/* The print at the sidebar's foot (spec 5.2): under everything, rising from the account row's corner. */}
      <TextureField surface="foot" className="absolute inset-x-0 bottom-0 h-56" style={{ zIndex: -1 }} />
      <SidebarFooter className="px-2 pt-2 pb-2">
        <UserRow data={data} />
      </SidebarFooter>
    </Sidebar>
  );
}

/**
 * The sidebar's title row (spec 4.1). In the desktop window on a Mac it is 52 px and keeps 80 px clear for the
 * traffic lights; it is a drag region (empty space and plain text move the window, a double-click zooms) and its
 * two icons line up with the panel header at y = 30. In full screen, on Linux and in a browser it is 44 px with the
 * mark at the left. On a phone it heads the sheet, with a close button.
 */
function TitleRow({ data }: { data: WorkspaceData }) {
  const { isMobile, setOpenMobile } = useSidebar();
  const { openPalette } = useShellActions();
  const { platform, lights } = useTitleBar();
  const mac = platform === 'macos';
  const roomForLights = lights > 0 && !isMobile;
  const canIssue = data.projects.some((p) => p.project.status !== 'archived' && atLeast(p.perms.issues, 'edit'));
  return (
    <div
      data-slot="sidebar-title-row"
      data-tauri-drag-region={mac ? 'deep' : undefined}
      className={cn('flex shrink-0 items-center gap-0.5 px-2 select-none', roomForLights ? 'h-13 pt-2' : 'h-11', isMobile && 'h-13')}
    >
      {roomForLights ? <div className="w-18 shrink-0 self-stretch" /> : <Logo className="ml-2 size-4" />}
      <div className="flex-1 self-stretch" />
      <Hint label="Search" shortcut="palette.open">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Search"
          aria-haspopup="dialog"
          onClick={(e) => {
            e.currentTarget.focus({ preventScroll: true });
            openPalette();
          }}
        >
          <Search />
        </Button>
      </Hint>
      {canIssue && (
        <Hint label="New issue" shortcut="issue.new">
          <Button variant="ghost" size="icon-sm" aria-label="New issue" onClick={() => window.dispatchEvent(new Event(NEW_ISSUE_EVENT))}>
            <SquarePen />
          </Button>
        </Hint>
      )}
      {isMobile && (
        <Button variant="ghost" size="icon-sm" aria-label="Close navigation" onClick={() => setOpenMobile(false)}>
          <X />
        </Button>
      )}
    </div>
  );
}

function NavItem({
  to,
  icon: Icon,
  label,
  badge,
  waiting = false,
  badgeLabel,
}: {
  to: string;
  icon: typeof InboxIcon;
  label: string;
  badge?: number;
  waiting?: boolean;
  badgeLabel?: string;
}) {
  const { pathname } = useLocation();
  const active = navActive(pathname, to);
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        className={badge ? 'pr-8' : undefined}
        render={<NavLink to={to} onPointerEnter={() => prefetchRoute(to)} onFocus={() => prefetchRoute(to)} />}
      >
        <Icon aria-hidden />
        <span>{label}</span>
      </SidebarMenuButton>
      {badge ? (
        <SidebarMenuBadge waiting={waiting} aria-label={badgeLabel ?? `${badge} unread`}>
          {badge}
        </SidebarMenuBadge>
      ) : null}
    </SidebarMenuItem>
  );
}

/**
 * One project (spec 4.2): a 28 px row with its 8 px mark and name, which opens the Overview and stays lit on every
 * page of the project. The project's own pages (Overview, Issues, Chat, Knowledge, Boards) are tabs in its page
 * header (ProjectTabs), on a phone in a row under it, so the sidebar keeps one row per project. Set-up tools, folders, rules and the archive live
 * in project settings, the project's "⋯" menu and the command menu. A doc dropped on the row leaves its folder.
 */
function ProjectItem({ base, project }: { base: string; project: WorkspaceData['projects'][number]['project'] }) {
  const { pathname } = useLocation();
  const root = `${base}/p/${project._id}`;
  const here = pathname === root || pathname.startsWith(root + '/');
  const drop = useDropInto(project._id, null);
  return (
    <SidebarMenuItem>
      <div {...drop.props} data-slot="sidebar-project" className="relative flex items-center">
        <SidebarMenuButton
          isActive={here}
          className={cn(drop.over && 'bg-fill-selected ring-1 ring-border-strong')}
          // The row is lit on every page of the project, but it is the page only on the Overview it opens: elsewhere it
          // says which project the page is in.
          render={
            <NavLink
              to={root}
              aria-current={pathname === root ? 'page' : 'true'}
              onPointerEnter={() => prefetchRoute(root)}
              onFocus={() => prefetchRoute(root)}
            />
          }
        >
          <span className="grid size-4 shrink-0 place-items-center max-md:size-5" aria-hidden>
            <CrumbMark colour={project.color} />
          </span>
          <span className="truncate">{project.name}</span>
        </SidebarMenuButton>
      </div>
    </SidebarMenuItem>
  );
}

/** The workspace tile (spec 2.5): 20 px, its initial in text-1 on the selected fill. The workspace colour stays out
 *  of the chrome. */
function WorkspaceTile({ name, className }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn('flex size-5 shrink-0 items-center justify-center rounded-xs bg-fill-selected text-2xs font-semibold text-foreground', className)}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}

/**
 * The workspace menu (spec 4.2): the workspaces, with a check on this one; in the desktop window, the homes (this
 * machine's, then each remote home with its host icon), in place of a separate home switcher; "Create a
 * workspace"; and, hosted only, "Join with a code" and "Invite people".
 *
 * On a phone it opens as a bottom sheet of 52 px rows, as the account menu does: it opens from the navigation sheet,
 * where a popup's 28 px rows were too small to touch. The desktop window keeps the popup at any width, for the homes
 * and their workspaces it lists.
 */
export function WorkspaceSwitcher({ data }: { data: WorkspaceData }) {
  const mine = useQuery(api.workspaces.mine) ?? [];
  const navigate = useNavigate();
  const local = useLocality() === 'local';
  const homes = useHomeChoices();
  const { invite } = useShellActions();
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState(false);
  const asSheet = useIsMobile() && !homes;
  const move = isAdmin(data) && canMove();
  const items: MenuItemSpec[] = tidyMenu([
    { group: 'Workspaces' },
    ...mine.map((w) => ({
      id: `workspace:${w._id}`,
      label: w.name,
      checked: w._id === data.workspace._id,
      onSelect: () => void navigate(`/w/${w._id}/inbox`),
    })),
    { id: 'create', label: 'Create a workspace', icon: Plus, onSelect: () => void navigate('/welcome') },
    ...(move
      ? [{ id: 'move', label: 'Move this workspace to…', icon: ArrowRightLeft, onSelect: () => void navigate(`/w/${data.workspace._id}/settings#move`) }]
      : []),
    ...(local
      ? []
      : [
          { separator: true } as const,
          { id: 'join', label: 'Join with a code', icon: KeyRound, onSelect: () => void navigate('/join') },
          ...(isAdmin(data) ? [{ id: 'invite', label: 'Invite people', icon: UserPlus, onSelect: invite }] : []),
        ]),
  ]);
  return (
    <>
      <DropdownMenu
        open={open}
        onOpenChange={(v) => {
          if (v && asSheet) return setSheet(true);
          setOpen(v);
        }}
      >
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              data-slot="workspace-switcher"
              className="h-7 w-full min-w-0 justify-start gap-2 border-0 px-1.5 text-left font-normal data-popup-open:bg-fill-selected max-md:h-11"
              aria-label={`Workspace: ${data.workspace.name}. Switch workspace`}
            />
          }
        >
          <WorkspaceTile name={data.workspace.name} />
          <span className="min-w-0 truncate text-sm font-medium text-foreground">{data.workspace.name}</span>
          <ChevronDown className="size-3.5 shrink-0 text-faint-foreground" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" width="md">
          <DropdownMenuGroup>
            <DropdownMenuLabel>{homes ? homeLabel(homes.current) : 'Workspaces'}</DropdownMenuLabel>
            {mine.map((w) => (
              <DropdownMenuItem key={w._id} onClick={() => navigate(`/w/${w._id}/inbox`)}>
                <WorkspaceTile name={w.name} className="size-4 text-3xs" />
                <span className="min-w-0 flex-1 truncate">{w.name}</span>
                {w._id === data.workspace._id && <Check className="ml-auto" aria-label="Open now" />}
              </DropdownMenuItem>
            ))}
            <DropdownMenuItem onClick={() => navigate('/welcome')}>
              <Plus aria-hidden /> Create a workspace
            </DropdownMenuItem>
            {move && (
              <DropdownMenuItem onClick={() => navigate(`/w/${data.workspace._id}/settings#move`)}>
                <ArrowRightLeft aria-hidden /> Move this workspace to…
              </DropdownMenuItem>
            )}
          </DropdownMenuGroup>
          {/* Every other connected home's workspaces, each opening its home at that workspace. */}
          <OtherHomesWorkspaces open={open} />
          {homes && (
            <>
              <DropdownMenuSeparator />
              <OtherHomeItems choices={homes} />
            </>
          )}
          {!local && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => navigate('/join')}>
                <KeyRound aria-hidden /> Join with a code
              </DropdownMenuItem>
              {isAdmin(data) && (
                <DropdownMenuItem onClick={invite}>
                  <UserPlus aria-hidden /> Invite people
                </DropdownMenuItem>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {asSheet && <MenuSheet title="Workspaces" items={items} open={sheet} onOpenChange={setSheet} />}
      {homes?.dialogs}
    </>
  );
}

/**
 * The footer (spec 4.2): one 32 px row, your avatar and name opening the account menu, and Settings beside it. The
 * menu holds Settings, Connections, Keyboard shortcuts, Theme and Texture, and Sign out only when hosted: a local
 * workspace has no one to sign out to.
 */
export function UserRow({ data }: { data: WorkspaceData }) {
  const { signOut, user } = useAuth();
  const { theme, setTheme } = useTheme();
  const [texture, setTexture] = useTexture();
  const { openShortcuts } = useShellActions();
  const local = useLocality() === 'local';
  const navigate = useNavigate();
  const base = `/w/${data.workspace._id}`;
  // The same menu as data, for a phone, where its ten rows open as a bottom sheet of 52 px rows (spec 3.10).
  const current = theme ?? 'system';
  const items: MenuItemSpec[] = tidyMenu([
    { id: 'settings', label: 'Settings', icon: SettingsIcon, onSelect: () => void navigate(`${base}/settings`) },
    { id: 'connections', label: 'Connections', icon: Link2, onSelect: () => void navigate(`${base}/connections`) },
    { id: 'shortcuts', label: 'Keyboard shortcuts', icon: Keyboard, onSelect: openShortcuts },
    { separator: true },
    { group: 'Theme' },
    ...(
      [
        ['system', 'System', Monitor],
        ['light', 'Light', Sun],
        ['dark', 'Dark', Moon],
      ] as const
    ).map(([value, label, icon]) => ({ id: `theme:${value}`, label, icon, checked: current === value, onSelect: () => setTheme(value) })),
    { separator: true },
    { group: 'Texture' },
    ...(
      [
        ['none', 'None'],
        ['dither', 'Dither'],
        ['grain', 'Grain'],
      ] as const
    ).map(([value, label]) => ({ id: `texture:${value}`, label, checked: texture === value, onSelect: () => setTexture(value) })),
    ...(local ? [] : [{ separator: true } as const, { id: 'sign-out', label: 'Sign out', icon: LogOut, onSelect: () => void signOut() }]),
  ]);
  const asSheet = useMenuAsSheet(items);
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState(false);
  return (
    <div data-slot="sidebar-user-row" className="flex h-8 items-center gap-0.5 max-md:h-11">
      <DropdownMenu
        open={open}
        onOpenChange={(v) => {
          if (v && asSheet) return setSheet(true);
          setOpen(v);
        }}
      >
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              // The visible name leads the spoken one, so "click Rohit" works by voice (WCAG 2.5.3).
              aria-label={`${data.me.name}: account and settings`}
              className="h-8 min-w-0 flex-1 justify-start gap-2 border-0 px-1.5 text-left font-normal data-popup-open:bg-fill-selected max-md:h-11"
            />
          }
        >
          <Avatar name={data.me.name} url={user?.profilePictureUrl ?? undefined} size="sm" />
          <span className="min-w-0 truncate text-sm font-medium text-muted-foreground">{data.me.name}</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" width="md">
          <DropdownMenuItem onClick={() => navigate(`${base}/settings`)}>
            <SettingsIcon aria-hidden /> Settings
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => navigate(`${base}/connections`)}>
            <Link2 aria-hidden /> Connections
          </DropdownMenuItem>
          <DropdownMenuItem onClick={openShortcuts}>
            <Keyboard aria-hidden /> Keyboard shortcuts
            <DropdownMenuShortcut>
              <ShortcutKeys id="shortcuts.open" />
            </DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel>Theme</DropdownMenuLabel>
            {/* Inset, so each choice starts where the rows with an icon start: one left edge for the menu. */}
            <DropdownMenuRadioGroup value={theme ?? 'system'} onValueChange={(v) => setTheme(String(v))}>
              <DropdownMenuRadioItem inset value="system">
                System
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem inset value="light">
                Light
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem inset value="dark">
                Dark
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel>Texture</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={texture} onValueChange={(v) => setTexture(v as Texture)}>
              <DropdownMenuRadioItem inset value="none">None</DropdownMenuRadioItem>
              <DropdownMenuRadioItem inset value="dither">Dither</DropdownMenuRadioItem>
              <DropdownMenuRadioItem inset value="grain">Grain</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
          {!local && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => signOut()}>
                <LogOut aria-hidden /> Sign out
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {asSheet && <MenuSheet title="Account" items={items} open={sheet} onOpenChange={setSheet} />}
      <Hint label="Settings" shortcut="go.settings">
        <Button variant="ghost" size="icon-sm" aria-label="Settings" render={<NavLink to={`${base}/settings`} />}>
          <SettingsIcon />
        </Button>
      </Hint>
    </div>
  );
}
