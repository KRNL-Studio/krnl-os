import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { NavLink, Outlet, useLocation, useNavigate, useParams } from 'react-router';
import { useAuth } from '@/auth';
import { useTheme } from '@/lib/theme';
import {
  Bot,
  ChevronDown,
  CircleDot,
  FileText,
  Hash,
  History,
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
  Sun,
  UserPlus,
  X,
} from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { PresenceProvider } from './presence';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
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
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Kbd } from '@/components/ui/kbd';
import { Loading, PageLoading } from './Loading';
import { WorkspaceContext, isAdmin, type WorkspaceData, ShellActions, useShellActions } from './workspace';
import { CommandMenu } from './CommandMenu';
import { NewProjectDialog } from './NewProjectDialog';
import { InviteDialog } from './InviteDialog';
import { ClosingBanner } from './ClosingBanner';
import { Avatar } from './Avatar';
import { prefetchFor, prefetchRoute } from '@/lib/prefetch';
import { SidebarFolders } from '@/folders/SidebarFolders';
import { PageHeader } from './PageHeader';
import { PanelBoundary } from './PanelBoundary';
import { SkipLink } from './SkipLink';
import { MAIN_ID } from './skipTarget';
import { listedProjects, offersAgents, offersKnowledge, projectPages } from './projectPages';
import { ProjectsEmpty } from './ProjectsEmpty';
import { useDropInto } from '@/folders/model';
import { cn } from '@/lib/utils';
import { modalOpen, modifierShortcut, pageKey } from '@/lib/keys';
import { useTexture, type Texture } from '@/lib/texture';
import { ShortcutSheet } from './ShortcutSheet';
import { listenForDesktopMenu, rememberDesktopPlace, useSidebarBranch } from '@/lib/desktopNavigation';
import { HomeSwitcher } from '@/homes/HomeSwitcher';
import { useDockSwitcher, useHomesContext } from '@/homes/context';

const KnowledgeWebMcp = lazy(() => import('@/knowledge/KnowledgeWebMcp').then((m) => ({ default: m.KnowledgeWebMcp })));

export function Shell() {
  const { workspaceId } = useParams();
  const data = useQuery(api.workspaces.get, { workspaceId: workspaceId as Id<'workspaces'> });
  const visit = useMutation(api.workspaces.visit);
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();
  const activeWorkspace = data?.workspace._id;
  const homeId = useHomesContext()?.home.id;
  // A workspace's sidebar holds the switcher, even while a narrow window has the sidebar closed: no second one
  // floats over the page (src/homes/HomesRoot.tsx).
  useDockSwitcher(!!homeId);

  useEffect(() => {
    if (activeWorkspace) rememberDesktopPlace(pathname + search + hash, homeId);
  }, [activeWorkspace, pathname, search, hash, homeId]);

  useEffect(() => {
    if (data) void visit({ workspaceId: data.workspace._id }).catch(() => {});
  }, [data?.workspace._id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (data === null) navigate('/', { replace: true });
  }, [data, navigate]);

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
  const navigate = useNavigate();
  const workspaceId = data.workspace._id;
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
      invite: () => setInvite(true),
      openShortcuts: () => setShortcuts(true),
    }),
    [],
  );
  return (
    <ShellActions.Provider value={actions}>
      <PresenceProvider>
        <SkipLink />
        <TooltipProvider>
          <SidebarProvider>
            <PanelBoundary label="sidebar">
              <AppSidebar data={data} />
            </PanelBoundary>
            {/* The skip link's target. It takes focus from the link only, so it draws no ring of its own. */}
            <SidebarInset id={MAIN_ID} tabIndex={-1} className="min-w-0 outline-none">
              <ClosingBanner />
              <PanelBoundary label="page" header={<PageHeader title="Page unavailable" />}>
                <Suspense fallback={<PageLoading />}>
                  <Outlet />
                </Suspense>
              </PanelBoundary>
            </SidebarInset>
          </SidebarProvider>
        </TooltipProvider>
        <CommandMenu
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          onNewProject={() => setNewProject(true)}
          onInvite={() => setInvite(true)}
        />
        <NewProjectDialog open={newProject} onOpenChange={setNewProject} />
        <InviteDialog open={invite} onOpenChange={setInvite} />
        <ShortcutSheet open={shortcuts} onOpenChange={setShortcuts} />
        <Suspense fallback={null}>
          <KnowledgeWebMcp key={data.workspace._id} />
        </Suspense>
      </PresenceProvider>
    </ShellActions.Provider>
  );
}

function AppSidebar({ data }: { data: WorkspaceData }) {
  const { pathname } = useLocation();
  const { setOpenMobile, isMobile } = useSidebar();
  useEffect(() => {
    setOpenMobile(false);
  }, [pathname, setOpenMobile]);
  const base = `/w/${data.workspace._id}`;
  const { openPalette, newProject: openNewProject, invite: openInvite } = useShellActions();
  const inboxCount = useQuery(api.inbox.unreadCount, { workspaceId: data.workspace._id }) ?? 0;
  const general = data.channels.find((c) => !c.projectId);
  const canCreateProject = data.me.role !== 'guest';
  const projects = listedProjects(data);

  return (
    <Sidebar variant="inset" collapsible="offcanvas" aria-label="Workspace navigation">
      <SidebarHeader className="max-md:gap-1.5 max-md:px-2 max-md:pt-2 max-md:pb-1">
        <HomeSwitcher />
        <div className="flex items-center gap-1">
          <WorkspaceSwitcher data={data} />
          {isMobile && (
            <button
              type="button"
              aria-label="Close navigation"
              onClick={() => setOpenMobile(false)}
              className="-mr-1 ml-auto flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground active:bg-sidebar-accent"
            >
              <X className="size-5" aria-hidden />
            </button>
          )}
        </div>
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={(e) => {
            e.currentTarget.focus({ preventScroll: true });
            openPalette();
          }}
          className="mt-1 mb-1 flex h-7.5 w-full items-center gap-2 rounded-md border border-border bg-background px-2 text-sm text-muted-foreground transition-colors hover:border-input hover:text-foreground max-md:mt-0 max-md:h-11 max-md:gap-3 max-md:rounded-lg max-md:px-2.5 max-md:text-md"
        >
          <Search className="size-3.5 max-md:size-[18px]" aria-hidden />
          <span className="flex-1 text-left">Search or jump to…</span>
          <Kbd className="max-md:hidden">⌘K</Kbd>
        </button>
      </SidebarHeader>

      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              <NavItem to={`${base}/inbox`} icon={InboxIcon} label="Inbox" badge={inboxCount || undefined} />
              <NavItem to={`${base}/my-issues`} icon={CircleDot} label="My issues" />
              {general && <NavItem to={`${base}/chat/${general._id}`} icon={Hash} label="general" />}
              {offersKnowledge(data) && <NavItem to={`${base}/docs`} icon={FileText} label="Knowledge" />}
              {offersAgents(data) && <NavItem to={`${base}/agents`} icon={Bot} label="Agents" />}
              <NavItem to={`${base}/history`} icon={History} label="History" />
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        <SidebarGroup>
          <div className="flex items-center justify-between">
            <SidebarGroupLabel>Projects</SidebarGroupLabel>
            {canCreateProject && (
              <SidebarGroupAction
                className="static mr-1 after:hidden max-md:-my-1.5 max-md:-mr-1 max-md:size-11 max-md:rounded-full max-md:[&>svg]:size-5"
                title="New project"
                aria-label="New project"
                onClick={openNewProject}
              >
                <Plus />
              </SidebarGroupAction>
            )}
          </div>
          <SidebarGroupContent>
            <SidebarMenu>
              {projects.map(({ project, perms }) => (
                <ProjectItem key={project._id} base={base} project={project} perms={perms} />
              ))}
              <ProjectsEmpty w={data} />
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>

      <SidebarFooter className="max-md:gap-0 max-md:border-t max-md:border-sidebar-border max-md:px-2 max-md:py-1.5">
        <SidebarMenu>
          {isAdmin(data) && (
            <SidebarMenuItem>
              <SidebarMenuButton onClick={openInvite}>
                <UserPlus aria-hidden /> Invite people or agents
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
          <SidebarMenuItem>
            <UserMenu data={data} />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}

function NavItem({ to, icon: Icon, label, badge }: { to: string; icon: typeof InboxIcon; label: string; badge?: number }) {
  const { pathname } = useLocation();
  const active = pathname === to || pathname.startsWith(to + '/');
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        render={<NavLink to={to} onPointerEnter={() => prefetchRoute(to)} onFocus={() => prefetchRoute(to)} />}
      >
        <Icon aria-hidden />
        <span>{label}</span>
      </SidebarMenuButton>
      {badge ? <SidebarMenuBadge aria-label={`${badge} unread`}>{badge}</SidebarMenuBadge> : null}
    </SidebarMenuItem>
  );
}

function ProjectItem({
  base,
  project,
  perms,
}: {
  base: string;
  project: WorkspaceData['projects'][number]['project'];
  perms: WorkspaceData['projects'][number]['perms'];
}) {
  const { pathname } = useLocation();
  const root = `${base}/p/${project._id}`;
  const here = pathname.startsWith(root);
  const [open, setOpen] = useSidebarBranch('project', project._id, here);
  const tabs = projectPages(root, perms);
  // Dropping something on the project takes it out of its folder.
  const drop = useDropInto(project._id, null);
  return (
    <Collapsible open={open} onOpenChange={setOpen} render={<SidebarMenuItem />}>
      {/* The name opens the project's home; the chevron alone expands its pages. */}
      <div {...drop.props} className="group/project relative flex items-center">
        <SidebarMenuButton
          isActive={pathname === root}
          className={cn('pr-9', drop.over && 'bg-primary/10 ring-1 ring-primary/40')}
          render={<NavLink to={root} end onPointerEnter={() => prefetchRoute(root)} onFocus={() => prefetchRoute(root)} />}
        >
          <span
            className="size-2.5 shrink-0 rounded-[3px]"
            style={{ background: project.color }}
            aria-hidden
          />
          <span className="truncate">{project.name}</span>
        </SidebarMenuButton>
        <CollapsibleTrigger
          aria-label={`${open ? 'Hide' : 'Show'} ${project.name} pages`}
          className="absolute top-1/2 right-1 flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground max-md:size-11"
        >
          <ChevronDown className="size-3.5 transition-transform group-data-[panel-open]/collapsible:rotate-180" aria-hidden />
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent>
        <SidebarMenuSub>
          {tabs
            .filter((t) => t.show)
            .map((t) => (
              <SidebarMenuSubItem key={t.key}>
                <SidebarMenuSubButton
                  isActive={t.key === 'overview' ? pathname === root : pathname.startsWith(t.to)}
                  render={
                    <NavLink
                      to={t.to}
                      end={t.key === 'overview'}
                      onPointerEnter={() => (prefetchFor[t.key] ?? prefetchRoute)(t.to)}
                      onFocus={() => (prefetchFor[t.key] ?? prefetchRoute)(t.to)}
                    />
                  }
                >
                  <t.icon aria-hidden />
                  <span>{t.label}</span>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            ))}
          {open && <SidebarFolders projectId={project._id} root={root} />}
        </SidebarMenuSub>
      </CollapsibleContent>
    </Collapsible>
  );
}

function WorkspaceSwitcher({ data }: { data: WorkspaceData }) {
  const mine = useQuery(api.workspaces.mine) ?? [];
  const navigate = useNavigate();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="flex h-9 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left transition-colors hover:bg-sidebar-accent max-md:h-11 max-md:w-auto max-md:max-w-full max-md:gap-2.5"
            aria-label={`Workspace: ${data.workspace.name}. Switch workspace`}
          />
        }
      >
        <span
          className="flex size-5.5 shrink-0 items-center justify-center rounded-sm text-2xs font-semibold text-white max-md:size-7 max-md:text-xs"
          style={{ background: data.workspace.color }}
          aria-hidden
        >
          {data.workspace.name.slice(0, 1).toUpperCase()}
        </span>
        <span className="flex-1 truncate text-sm font-semibold tracking-[-0.01em] text-sidebar-accent-foreground max-md:flex-none max-md:text-md">
          {data.workspace.name}
        </span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Workspaces</DropdownMenuLabel>
          {mine.map((w) => (
            <DropdownMenuItem key={w._id} onClick={() => navigate(`/w/${w._id}/inbox`)}>
              <span className="size-4 rounded" style={{ background: w.color }} aria-hidden />
              <span className="flex-1 truncate">{w.name}</span>
              {w._id === data.workspace._id && <span className="text-xs text-muted-foreground">current</span>}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => navigate('/join')}>
          <KeyRound aria-hidden /> Enter a room code
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => navigate('/welcome')}>
          <Plus aria-hidden /> Create a workspace
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function UserMenu({ data }: { data: WorkspaceData }) {
  const { signOut, user } = useAuth();
  const { theme, setTheme } = useTheme();
  const [texture, setTexture] = useTexture();
  const { openShortcuts } = useShellActions();
  const navigate = useNavigate();
  const base = `/w/${data.workspace._id}`;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<SidebarMenuButton size="lg" aria-label="Your account and settings" />}>
        <Avatar name={data.me.name} url={user?.profilePictureUrl ?? undefined} size={28} />
        <span className="flex min-w-0 flex-1 flex-col text-left leading-tight">
          <span className="truncate text-base font-medium">{data.me.name}</span>
          <span className="truncate text-xs text-muted-foreground capitalize">{data.me.role}</span>
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-60">
        <DropdownMenuItem onClick={() => navigate(`${base}/settings`)}>
          <SettingsIcon aria-hidden /> Settings
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => navigate('/connections')}>
          <Link2 aria-hidden /> MCP connections
        </DropdownMenuItem>
        <DropdownMenuItem onClick={openShortcuts}>
          <Keyboard aria-hidden /> Keyboard shortcuts
          <Kbd className="ml-auto">?</Kbd>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Appearance</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={theme ?? 'system'} onValueChange={(v) => setTheme(String(v))}>
            <DropdownMenuRadioItem value="system">
              <Monitor aria-hidden /> System
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="light">
              <Sun aria-hidden /> Light
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="dark">
              <Moon aria-hidden /> Dark
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Texture</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={texture} onValueChange={(v) => setTexture(v as Texture)}>
            <DropdownMenuRadioItem value="none">None</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="dither">Dither</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="grain">Grain</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => signOut()}>
          <LogOut aria-hidden /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
