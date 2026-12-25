import { lazy, Suspense, useDeferredValue, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ComponentType, type Ref } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { Outlet, useLocation, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import type { AppPagePlace } from '@/appPages/places';
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar';
import { useDockSwitcher, useHomesContext } from '@/homes/context';
import { useIsMobile } from '@/hooks/use-mobile';
import { listenForDesktopMenu, rememberDesktopPlace } from '@/lib/desktopNavigation';
import { isIdOf } from '@/lib/ids';
import { modalOpen, modifierShortcut, pageKey } from '@/lib/keys';
import { AppCover, CustomiseRail, NewAppPageDialog, ShortcutSheet, Tune } from '@/lib/lazyPages';
import { useMovedLinks } from '@/lib/movedLinks';
import { warmPlaces } from '@/lib/prefetch';
import { reportClientError } from '@/lib/reportError';
import { AccountTheme } from '@/theme/AccountTheme';
import { rememberWorlds, setLook } from '@/theme/resolver';
import { SpacesContext } from '@/spaces/context';
import { useJoinedSpaces } from '@/spaces/useJoinedSpaces';
import { usePrintLevel, useRailWords } from '@/theme/useLook';
import { coverAt, spotOf } from '@/world/places';
import { useScene } from '@/world/useScene';
import { ClosingBanner } from './ClosingBanner';
import { CommandMenu } from './CommandMenu';
import { Cover, UnderPoster } from './Cover';
import { useInboxBadge } from './inboxBadge';
import { keepFrame, keepSheet } from './firstFrame';
import { useWindowGround } from './desktopWindow';
import { Loading, PageLoading, RouteHeader } from './Loading';
import { useLocality } from './locality';
import { NotAnsweringBar } from './NotAnsweringBar';
import { leaving } from './leaving';
import { LostPage, notFoundLine } from './NotFound';
import { OfflineBar, useOnline } from './OfflineBar';
import { PanelBarsEnd } from './PanelBars';
import { PanelBoundary } from './PanelBoundary';
import { PathBar } from './PathBar';
import { PhoneBar } from './PhoneBar';
import { PresenceProvider } from './presence';
import { Rail } from './Rail';
import { ShellBody } from './Regions';
import { routeTrail } from './routeTrail';
import { SkipLink } from './SkipLink';
import { MAIN_ID } from './skipTarget';
import { useTabPlace } from './tabName';
import { useLayoutChoice } from './useLayoutChoice';
import { useRail } from './useRail';
import { ShellActions, WorkspaceContext, type WorkspaceData } from './workspace';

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
  // A workspace's sidebar holds the homes (in its workspace menu), so no second switcher floats over the page
  // (src/homes/HomesRoot.tsx).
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
  const [opened, setOpened] = useState<{ id: string; name: string } | null>(null);
  const name = data?.workspace.name;
  if (activeWorkspace && name !== undefined && (activeWorkspace !== opened?.id || name !== opened.name)) setOpened({ id: activeWorkspace, name });
  const went = data === null && opened?.id === workspaceId && opened;
  useEffect(() => {
    if (!went) return;
    if (!leaving.has(went.id)) toast(`You no longer have access to ${went.name}`);
    navigate('/', { replace: true });
  }, [went, navigate]);

  // The whole app is drawn a little at a time behind the wait, and the page keeps answering meanwhile.
  const ready = useDeferredValue(!!data, false);
  if (!wellFormed || (data === null && !went)) return <LostPage line={notFoundLine('record', 'workspace')} />;
  if (!data || !ready) return <Loading />;
  return (
    <WorkspaceContext.Provider value={data}>
      <AccountTheme workspaceId={data.workspace._id} />
      <ShellFrame data={data} />
    </WorkspaceContext.Provider>
  );
}

/** How many projects have their large print ready before anyone goes there. */
const PRINTS_AHEAD = 8;

/** The world of the address: the project it is in, and where its print stands. The ground is painted before the page is. */
function useWorldOf({ projects }: WorkspaceData, pathname: string) {
  const id = /\/p\/([^/]+)/.exec(pathname)?.[1];
  const entry = projects.find(({ project }) => project._id === id)?.project;
  const name = entry?.name;
  const colour = entry?.color;
  const project = useMemo(() => (name && colour ? { name, colour } : null), [name, colour]);
  useEffect(() => rememberWorlds(projects.map((p) => p.project)), [projects]);
  const { place, art } = spotOf(pathname);
  const names = projects.slice(0, PRINTS_AHEAD).map((p) => p.project.name).join('\n');
  const soon = useMemo(() => names.split('\n'), [names]);
  useScene({ project, place, art, soon }, true);
}

type OpenPalette = () => void;

/** ⌘K and the command menu. It knows by itself whether it is open, so opening it does not draw the whole shell again. */
function Palette({ ref, ...props }: { ref: Ref<OpenPalette> } & Omit<ComponentProps<typeof CommandMenu>, 'open' | 'onOpenChange'>) {
  const [open, setOpen] = useState(false);
  useImperativeHandle(ref, () => () => setOpen(true), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!modifierShortcut(e, 'k')) return;
      // ⌘K closes the palette, and opens it unless another dialog is open: it never stacks on one.
      const blocked = modalOpen();
      setOpen((o) => (o ? false : !blocked));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return <CommandMenu {...props} open={open} onOpenChange={setOpen} />;
}

/* The command menu and the dialogs live here, not in the sidebar: a phone has no sidebar, and ⌘K has to work regardless. */
function ShellFrame({ data }: { data: WorkspaceData }) {
  const online = useOnline();
  const spaces = useJoinedSpaces(data);
  const inbox = useInboxBadge(data.workspace._id, spaces.others);
  const navigate = useNavigate();
  const workspaceId = data.workspace._id;
  useMovedLinks(workspaceId);
  const local = useLocality() === 'local';
  const { pathname } = useLocation();
  const palette = useRef<OpenPalette>(null);
  // Each of these is undefined until someone first asks for it, and its code comes then.
  const [shortcuts, setShortcuts] = useState<boolean>();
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
  const client = useConvex();
  useEffect(() => warmPlaces(client, `/w/${workspaceId}`), [client, workspaceId]);
  const [arranging, setArranging] = useState<boolean>();
  const [appPage, setAppPage] = useState<AppPagePlace | null>();
  const [tuning, setTuning] = useState<boolean>();
  const rail = useRail(data);
  const words = useRailWords();
  const path = useLayoutChoice().navigation === 'path';
  const { sheet } = spotOf(pathname, usePrintLevel() === 'off');
  useWorldOf(data, pathname);
  const [section, within] = routeTrail(pathname, data).map(({ label }) => (typeof label === 'string' ? label : '')).reverse();
  useTabPlace(section, within);
  const shell = useRef<HTMLDivElement>(null);
  // The sidebar is kept as it stands for the next start: when the window is put away, and when another workspace opens. So is the place
  // of the sheet, but not in that last case: the address is another page's by then.
  useLayoutEffect(() => {
    const keep = () => shell.current && keepFrame(shell.current);
    const keepBoth = () => {
      keep();
      if (shell.current) keepSheet(shell.current);
    };
    const hide = () => document.hidden && keepBoth();
    const once = setTimeout(keepBoth, 5000);
    document.addEventListener('visibilitychange', hide);
    return () => {
      keep();
      clearTimeout(once);
      document.removeEventListener('visibilitychange', hide);
    };
  }, []);
  const cover = coverAt(pathname, useIsMobile());
  const covered = data.projects.find(({ project }) => project._id === cover?.projectId && !project.deletingAt);
  const over = !!cover?.appId || covered;
  // The palette makes a page in the project being looked at, as the Apps tab's own button does.
  const here = /\/p\/([^/]+)/.exec(pathname)?.[1];
  useEffect(
    () =>
      listenForDesktopMenu(
        () => {
          void navigate(`/w/${workspaceId}/settings`);
        },
        () => {
          if (!modalOpen()) palette.current?.();
        },
      ),
    [navigate, workspaceId],
  );
  const actions = useMemo(
    () => ({
      openPalette: () => palette.current?.(),
      newProject: () => void navigate(`/w/${workspaceId}/projects/new`),
      // A local workspace is one person's: there is no one to invite (spec 4.2, decision 2).
      invite: () => {
        if (!local) void navigate(`/w/${workspaceId}/settings/people?invite`);
      },
      openShortcuts: () => setShortcuts(true),
      arrange: () => setArranging(true),
      tune: () => setTuning((open) => !open),
      newAppPage: (place: AppPagePlace = {}) => setAppPage(place),
    }),
    [local],
  );
  return (
    <SpacesContext.Provider value={spaces}>
      <ShellActions.Provider value={actions}>
        <PresenceProvider>
          <SkipLink />
          <SidebarProvider
            ref={shell}
            className="workspace-shell"
            open={words}
            onOpenChange={(words) => setLook({ words })}
          >
            <ShellBody
              tall={cover?.tall}
              cover={
                over && (
                  <PanelBoundary label="cover">
                    {cover!.appId ? (
                      <Suspense fallback={<header className="cover" data-tall="" data-surface="frame" />}>
                        <AppCover key={cover!.appId} pageId={cover!.appId} projectId={cover!.projectId} />
                      </Suspense>
                    ) : (
                      <Cover key={cover!.projectId} entry={covered!} tall={cover!.tall} />
                    )}
                  </PanelBoundary>
                )
              }
              navigation={
                <PanelBoundary label="sidebar">
                  {path ? <PathBar data={data} inbox={inbox} /> : <Rail data={data} inbox={inbox} />}
                </PanelBoundary>
              }
            >
              <SidebarInset
                id={MAIN_ID}
                tabIndex={-1}
                data-surface={sheet ? 'page' : 'frame'}
                // On the page alone: the sidebar beside it keeps its sizes.
                data-ui-density={/\/settings(?:\/|$)/.test(pathname) ? 'window' : 'work'}
                className="min-w-0 outline-none"
              >
                {over && cover!.tall && <UnderPoster />}
                {online ? <NotAnsweringBar /> : <OfflineBar />}
                <ClosingBanner />
                <PanelBarsEnd />
                <PanelBoundary
                  label="page"
                  header={<RouteHeader />}
                  notFoundParent={routeTrail(pathname, data)}
                  notFoundBack={{ label: 'Go to Today', href: `/w/${workspaceId}/today` }}
                >
                  <Suspense fallback={<PageLoading />}>
                    <Outlet />
                  </Suspense>
                </PanelBoundary>
              </SidebarInset>
            </ShellBody>
            <PhoneBar data={data} inbox={inbox} />
            {/* Inside the sidebar's provider, so the menu's Toggle sidebar works. */}
            <Palette ref={palette} onNewProject={actions.newProject} onNewAppPage={() => setAppPage(here ? { projectId: here } : {})} />
          </SidebarProvider>
          <Suspense fallback={null}>{tuning !== undefined && <Tune open={tuning} onOpenChange={setTuning} />}</Suspense>
          <Suspense fallback={null}>
            {appPage !== undefined && <NewAppPageDialog open={!!appPage} onOpenChange={(o) => !o && setAppPage(null)} place={appPage ?? {}} />}
          </Suspense>
          <Suspense fallback={null}>{arranging !== undefined && <CustomiseRail rail={rail} open={arranging} onOpenChange={setArranging} />}</Suspense>
          <Suspense fallback={null}>{shortcuts !== undefined && <ShortcutSheet open={shortcuts} onOpenChange={setShortcuts} />}</Suspense>
          <Suspense fallback={null}>
            <KnowledgeWebMcp key={data.workspace._id} />
          </Suspense>
        </PresenceProvider>
      </ShellActions.Provider>
    </SpacesContext.Provider>
  );
}
