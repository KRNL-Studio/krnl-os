import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { lazyPage as lazy, Shell, Today, Inbox, ProjectPage, ProjectsPage, NewProject, WorkspaceDocs, Settings, WorkspaceChat, MyIssues, AgentsPage, DatabasePage, BoardRoute, DocPage, AppPageRoute, AboutMe, AboutOf, Decided } from '@/lib/lazyPages';
import { useConvex, useConvexAuth, useMutation, useQuery } from 'convex/react';
import { profileHint } from '@/homes/localOnly';
import { LocalHomeOnly } from '@/homes/LocalHomeOnly';
import { matchPath, Navigate, Route, Routes, useLocation } from 'react-router';
import { useAuth } from '@/auth';
import { api } from '../../shared/api';
import { AlreadySignedIn, Entrance, SignIn } from '@/pages/SignIn';
import { dropFrame } from '@/shell/firstFrame';
import { Loading } from '@/shell/Loading';
import { welcomeHold } from '@/export/welcomeHold';
import { prefetchData, prefetchRoute, warmLinks } from '@/lib/prefetch';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { RouteNotFound } from '@/shell/NotFound';
import { hasSession, markSession } from '@/lib/session';
import { takePendingCode, takePendingPlace } from '@/lib/pending';
import { takePendingMcpRequest } from '@/agents/mcpRequest';
import { takePendingDevmode } from '@/devmode/connectRequest';
import { useVisualViewport } from '@/hooks/use-visual-viewport';
import { useInputModality } from '@/hooks/use-input-modality';
import { heldPages, visiblePages } from '@/lib/legal';
import { useLocality } from '@/shell/locality';
import { LivingPrint } from '@/world/LivingPrint';
import { keep, useKept } from '@/start/kept';
import { startOf, type Start } from '@/start/steps';
import { LEGAL_PAGES, REQUIRE_TERMS_ACCEPTANCE, needsTerms } from '../../shared/legal';

const FirstRun = lazy(() => import('@/start/FirstRun').then((m) => ({ default: m.FirstRun })));
const WorkspaceEntry = lazy(() => import('@/start/WorkspaceEntry').then((m) => ({ default: m.WorkspaceEntry })));
const NewWorkspace = lazy(() => import('@/start/NewWorkspace').then((m) => ({ default: m.NewWorkspace })));
const AccountClosing = lazy(() => import('@/pages/AccountClosing').then((m) => ({ default: m.AccountClosing })));
const LegalPage = lazy(() => import('@/pages/Legal').then((m) => ({ default: m.LegalPage })));
const NotPublished = lazy(() => import('@/pages/NotPublished').then((m) => ({ default: m.NotPublished })));
const TermsGate = lazy(() => import('@/pages/TermsGate').then((m) => ({ default: m.TermsGate })));
const Join = lazy(() => import('@/pages/Join').then((m) => ({ default: m.Join })));
const HistoryPage = lazy(() => import('@/history/HistoryPage').then((m) => ({ default: m.HistoryPage })));
const HistoryMap = lazy(() => import('@/history/MapPage').then((m) => ({ default: m.MapPage })));
const RowPage = lazy(() => import('@/databases/RowPage').then((m) => ({ default: m.RowPage })));
const ConnectMcp = lazy(() => import('@/agents/ConnectMcp').then((m) => ({ default: m.ConnectMcp })));
const McpSignIn = lazy(() => import('@/agents/ConnectMcp').then((m) => ({ default: m.McpSignIn })));
const ConnectDevmode = lazy(() => import('@/devmode/ConnectDevmode').then((m) => ({ default: m.ConnectDevmode })));
const DevmodeSignIn = lazy(() => import('@/devmode/ConnectDevmode').then((m) => ({ default: m.DevmodeSignIn })));

/** Public pages for signed-in and signed-out visitors. */
const legalRoutes = (
  <>
    {visiblePages.map((page) => (
      <Route
        key={page.slug}
        path={`/${page.slug}`}
        element={
          <Suspense fallback={<Loading />}>
            <LegalPage slug={page.slug} />
          </Suspense>
        }
      />
    ))}
    {heldPages.map((slug) => (
      <Route
        key={slug}
        path={`/${slug}`}
        element={
          <Suspense fallback={<Loading />}>
            <NotPublished slug={slug} />
          </Suspense>
        }
      />
    ))}
  </>
);

/** Whether the code of the first page is here. React keeps what it has waited for back until a third of a second after it showed the wait,
 *  and this code came a moment too late on every visit. So the app waits for it by itself, with the same screen. */
let drawable = false;
/** Start the shell and the page this URL opens while the user row is ensured. */
const warmRoutes = () =>
  Promise.all([Shell.warm(), prefetchRoute(window.location.pathname)]).then(() => {
    drawable = true;
  });
// A returning browser will sign in: load that code while WorkOS refreshes the session
// (0.5–1.5 s from India) instead of after it.
if (typeof window !== 'undefined' && hasSession()) void warmRoutes();

function SignedOut() {
  const { isLoading } = useConvexAuth();
  useEffect(() => {
    if (isLoading) return;
    markSession(false);
  }, [isLoading]);
  return (
    <Routes>
      <Route path="/" element={<Entrance />} />
      {legalRoutes}
      <Route path="/join/:code?" element={<SignIn joining />} />
      <Route
        path="/connect/mcp"
        element={
          <LocalHomeOnly>
            <Suspense fallback={<Loading />}>
              <McpSignIn />
            </Suspense>
          </LocalHomeOnly>
        }
      />
      <Route
        path="/connect/devmode"
        element={
          <Suspense fallback={<Loading />}>
            <DevmodeSignIn />
          </Suspense>
        }
      />
      <Route path="*" element={<SignIn />} />
    </Routes>
  );
}

export function App() {
  useVisualViewport();
  useInputModality();
  const { pathname } = useLocation();
  const { isLoading, isAuthenticated } = useConvexAuth();
  useLayoutEffect(dropFrame, []);
  // One print from the first page to the last. The public documents have none, and the first page brings its own.
  const printed = !visiblePages.some((page) => matchPath(`/${page.slug}`, pathname)) && (isAuthenticated || pathname !== '/');
  const wait = isLoading && !(pathname === '/' && !hasSession());
  return (
    <>
      {printed && <LivingPrint />}
      {isAuthenticated ? <SignedIn /> : wait ? <Loading /> : <SignedOut />}
    </>
  );
}

/** Makes sure the user row exists before anything asks for it. */
function SignedIn() {
  const { isAuthenticated } = useConvexAuth();
  const { pathname } = useLocation();
  // A key, Find or Back comes with no pointer before it. All the next page needs is asked for before it is drawn, not one part after another.
  useMemo(() => void prefetchRoute(pathname), [pathname]);
  const { user } = useAuth();
  const ensure = useMutation(api.users.ensure);
  // A returning browser already has its user row, and so has anyone the core already knows: show the app while ensure runs.
  const [ready, setReady] = useState(hasSession);
  const [here, setHere] = useState(drawable);
  // Kept out of the state: its answer comes while the first page is being drawn, and would start that again.
  const ensured = useRef<Promise<unknown>>(null);
  const [refused, setRefused] = useState<Error>();
  const backend = useConvex();
  const me = useQuery(api.users.me);
  // The Terms are the hosted service's. The desktop app's own core is no service and has no account to bind.
  const local = useLocality() === 'local';
  useEffect(() => {
    prefetchData(backend, window.location.pathname);
    markSession(true);
    try {
      sessionStorage.removeItem('atlas.authRetry');
    } catch {
      /* ignore */
    }
    void warmRoutes().then(() => setHere(true));
    return warmLinks(backend);
  }, [backend]);
  useEffect(() => {
    if (!isAuthenticated) return;
    // The profile is this device's Local sign-in: a remote home is told nothing of it (src/homes/localOnly.ts).
    ensured.current = ensure(profileHint(backend.homeId, user));
    ensured.current.catch(() => {}).finally(() => setReady(true));
  }, [isAuthenticated, ensure, user?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // A first sign-in looks like a return, by the server's cookie, so all of it was asked as nobody. No notice reaches nobody: ask again.
  const nobody = me === null;
  useEffect(() => {
    if (nobody) ensured.current?.then(() => backend.refreshAll(), setRefused);
  }, [nobody, backend, user?.id]);
  if (nobody && refused) throw refused;
  if ((!ready && !me) || nobody || (!here && pathname.startsWith('/w/'))) return <Loading />;
  // An account waiting to be deleted reaches nothing, so it sees only when it goes and how to keep it (KOB-17).
  if (me?.deletion)
    return (
      <Suspense fallback={<Loading />}>
        <AccountClosing at={me.deletion.at} cloud={me.deletion.cloud} />
      </Suspense>
    );
  // The Terms come first on a hosted or remote home, but the pages they link to stay readable (KOB-16).
  if (me && !local && needsTerms(REQUIRE_TERMS_ACCEPTANCE, me.terms) && !LEGAL_PAGES.some((p) => matchPath(`/${p.slug}`, pathname)))
    return (
      <Suspense fallback={<Loading />}>
        <TermsGate again={!!me.terms} />
      </Suspense>
    );
  return (
    <PanelBoundary label="page" home>
      <Suspense fallback={<Loading />}>
        <Routes>
          <Route path="/" element={<Home />} />
          {legalRoutes}
          <Route path="/signin" element={<AlreadySignedIn />} />
          <Route element={<WorkspaceEntry />}>
            <Route path="/welcome" element={<NewWorkspace />} />
          </Route>
          <Route element={<WorkspaceEntry joining />}>
            <Route path="/join/:code?" element={<Join />} />
          </Route>
          {/* The review of a request waiting on this device's core: never a remote home's (src/homes/localOnly.ts). */}
          <Route
            path="/connect/mcp"
            element={
              <LocalHomeOnly>
                <ConnectMcp />
              </LocalHomeOnly>
            }
          />
          <Route path="/connect/devmode" element={<ConnectDevmode />} />
          <Route path="/connections" element={<Home agents />} />
          <Route path="/w/:workspaceId" element={<Shell />}>
            <Route index element={<Navigate to="today" replace />} />
            <Route path="today" element={<Today />} />
            <Route path="projects" element={<ProjectsPage />} />
            <Route path="projects/new" element={<NewProject />} />
            <Route path="inbox" element={<Inbox />} />
            <Route path="chat/:channelId?" element={<WorkspaceChat />} />
            <Route path="my-issues" element={<MyIssues />} />
            <Route path="my-issues/:projectId/:issueId" element={<MyIssues />} />
            {/* Everything the library holds, with the library beside it. */}
            <Route element={<WorkspaceDocs />}>
              <Route path="docs" element={null} />
              <Route path="docs/:docId" element={<DocPage />} />
              <Route path="about" element={<AboutMe />} />
              <Route path="about/:memberId" element={<AboutOf />} />
              <Route path="decided" element={<Decided />} />
              <Route path="databases/:databaseId" element={<DatabasePage />} />
              <Route path="apps" element={null} />
              <Route path="apps/:pageId" element={<AppPageRoute />} />
              <Route path="boards/:boardId" element={<BoardRoute />} />
            </Route>
            <Route path="databases/:databaseId/rows/:rowId" element={<RowPage />} />
            <Route path="boards" element={<Navigate to="../docs?kind=canvas" relative="path" replace />} />
            <Route path="agents" element={<AgentsPage />} />
            <Route path="connections" element={<Navigate to="../agents" replace />} />
            <Route path="history/map" element={<HistoryMap />} />
            <Route path="history/:sessionId?" element={<HistoryPage />} />
            <Route path="p/:projectId/*" element={<ProjectPage />} />
            <Route path="settings/:tab?" element={<Settings />} />
            {/* A path inside a workspace that names nothing: Not found, never the Inbox (spec 3.18). */}
            <Route path="*" element={<RouteNotFound />} />
          </Route>
          <Route path="*" element={<RouteNotFound />} />
        </Routes>
      </Suspense>
    </PanelBoundary>
  );
}

/** The last workspace, or first run for someone who has not been in one. */
function Home({ agents }: { agents?: boolean }) {
  const me = useQuery(api.users.me);
  const mine = useQuery(api.workspaces.mine);
  const [pendingMcp] = useState(takePendingMcpRequest);
  const [pendingDevmode] = useState(() => (pendingMcp ? null : takePendingDevmode()));
  const [pending] = useState(() => (pendingMcp || pendingDevmode ? null : takePendingCode()));
  const [place] = useState(() => (pendingMcp || pendingDevmode || pending ? null : takePendingPlace()));
  const kept = useKept(me?._id);
  // An import from first run makes the first workspace, and first run stays until its report is read.
  const importing = useSyncExternalStore(welcomeHold.subscribe, welcomeHold.get);
  if (pendingMcp) return <Navigate to={pendingMcp} replace />;
  if (pendingDevmode) return <Navigate to={pendingDevmode} replace />;
  if (pending) return <Navigate to={`/join/${pending}`} replace />;
  if (place) return <Navigate to={place} replace />;
  if (!me || !mine) return <Loading />;
  if (kept?.over) return <Leave userId={me._id} to={kept.over} />;
  // Both stay live while first run is open, so a first workspace made in another window opens here too.
  const start = startOf(mine, me.lastWorkspaceId, kept);
  if (start || importing) return <FirstRun me={me} start={start ?? IMPORTING} kept={kept} />;
  const last = mine.find((w) => w._id === me.lastWorkspaceId) ?? mine[0];
  return <Leave userId={me._id} to={`/w/${last._id}${agents ? '/agents' : ''}`} />;
}

/** The question an import is started from. */
const IMPORTING: Start = { steps: ['name', 'work', 'ais'], at: 'work' };

/** Opens the app. What first run kept goes once that page is open, and not before, as Home would then choose another. */
function Leave({ userId, to }: { userId: string; to: string }) {
  useEffect(() => () => keep(userId, null), [userId]);
  return <Navigate to={to} replace />;
}
