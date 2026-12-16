import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from 'react';
import { useConvex, useConvexAuth, useMutation, useQuery } from 'convex/react';
import { profileHint } from '@/homes/localOnly';
import { LocalHomeOnly } from '@/homes/LocalHomeOnly';
import { matchPath, Navigate, Route, Routes, useLocation } from 'react-router';
import { useAuth } from '@/auth';
import { api } from '../../convex/_generated/api';
import { AlreadySignedIn, SignIn } from '@/pages/SignIn';
import { Loading } from '@/shell/Loading';
import { welcomeHold } from '@/export/importer';
import { prefetchData, prefetchRoute } from '@/lib/prefetch';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { RouteNotFound } from '@/shell/NotFound';
import { hasSession, markSession } from '@/lib/session';
import { takePendingCode } from '@/lib/pending';
import { takePendingMcpRequest } from '@/agents/mcpRequest';
import { takePendingDevmode } from '@/devmode/connectRequest';
import { Landing } from '@/pages/Landing';
import { useVisualViewport } from '@/hooks/use-visual-viewport';
import { useInputModality } from '@/hooks/use-input-modality';
import { legalShown } from '@/lib/legal';
import { useLocality } from '@/shell/locality';
import { HELD_PAGES, LEGAL_LIVE, LEGAL_PAGES, needsTerms } from '../../shared/legal';

const Welcome = lazy(() => import('@/pages/Welcome').then((m) => ({ default: m.Welcome })));
const AccountClosing = lazy(() => import('@/pages/AccountClosing').then((m) => ({ default: m.AccountClosing })));
const LegalPage = lazy(() => import('@/pages/Legal').then((m) => ({ default: m.LegalPage })));
const NotPublished = lazy(() => import('@/pages/NotPublished').then((m) => ({ default: m.NotPublished })));
const TermsGate = lazy(() => import('@/pages/TermsGate').then((m) => ({ default: m.TermsGate })));
const Join = lazy(() => import('@/pages/Join').then((m) => ({ default: m.Join })));
const Shell = lazy(() => import('@/shell/Shell').then((m) => ({ default: m.Shell })));
const Inbox = lazy(() => import('@/inbox/Inbox').then((m) => ({ default: m.Inbox })));
const ProjectPage = lazy(() => import('@/pages/Project').then((m) => ({ default: m.ProjectPage })));
const Settings = lazy(() => import('@/pages/Settings').then((m) => ({ default: m.Settings })));
const WorkspaceChat = lazy(() => import('@/chat/ChatPage').then((m) => ({ default: m.WorkspaceChat })));
const MyIssues = lazy(() => import('@/issues/MyIssues').then((m) => ({ default: m.MyIssues })));
const HistoryPage = lazy(() => import('@/history/HistoryPage').then((m) => ({ default: m.HistoryPage })));
const HistoryMap = lazy(() => import('@/history/MapPage').then((m) => ({ default: m.MapPage })));
const AgentsPage = lazy(() => import('@/agents/AgentsPage').then((m) => ({ default: m.AgentsPage })));
const RowPage = lazy(() => import('@/databases/RowPage').then((m) => ({ default: m.RowPage })));
const DatabasePage = lazy(() => import('@/databases/DatabasePage').then((m) => ({ default: m.DatabasePage })));
const DocsPage = lazy(() => import('@/docs/DocsPage').then((m) => ({ default: m.DocsPage })));
const BoardsPage = lazy(() => import('@/boards/BoardsPage').then((m) => ({ default: m.BoardsPage })));
const BoardRoute = lazy(() => import('@/boards/BoardPage').then((m) => ({ default: m.BoardRoute })));
const DocPage = lazy(() => import('@/docs/DocPage').then((m) => ({ default: m.DocPage })));
const AppPageRoute = lazy(() => import('@/appPages/AppPageRoute').then((m) => ({ default: m.AppPageRoute })));
const ConnectMcp = lazy(() => import('@/agents/ConnectMcp').then((m) => ({ default: m.ConnectMcp })));
const McpConnectionsPage = lazy(() => import('@/agents/ConnectMcp').then((m) => ({ default: m.McpConnectionsPage })));
const McpSignIn = lazy(() => import('@/agents/ConnectMcp').then((m) => ({ default: m.McpSignIn })));
const ConnectDevmode = lazy(() => import('@/devmode/ConnectDevmode').then((m) => ({ default: m.ConnectDevmode })));
const DevmodeSignIn = lazy(() => import('@/devmode/ConnectDevmode').then((m) => ({ default: m.DevmodeSignIn })));

/** Public pages for signed-in and signed-out visitors. */
const legalRoutes = legalShown
  ? LEGAL_PAGES.map((p) => (
      <Route
        key={p.slug}
        path={`/${p.slug}`}
        element={
          <Suspense fallback={<Loading />}>
            <LegalPage slug={p.slug} />
          </Suspense>
        }
      />
    ))
  : // While they are off, a link to the download page or a guide reaches a page that says so, not a dead end.
    HELD_PAGES.map((slug) => (
      <Route
        key={slug}
        path={`/${slug}`}
        element={
          <Suspense fallback={<Loading />}>
            <NotPublished slug={slug} />
          </Suspense>
        }
      />
    ));

/** Start the shell and the page this URL opens while the user row is ensured. */
function warmRoutes() {
  void import('@/shell/Shell');
  prefetchRoute(window.location.pathname);
}
// A returning browser will sign in: load that code while WorkOS refreshes the session
// (0.5–1.5 s from India) instead of after it.
if (typeof window !== 'undefined' && hasSession()) warmRoutes();

function SignedOut() {
  const { isLoading } = useConvexAuth();
  useEffect(() => {
    if (isLoading) return;
    markSession(false);
  }, [isLoading]);
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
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
  if (isAuthenticated) return <SignedIn />;
  if (isLoading && !(pathname === '/' && !hasSession())) return <Loading />;
  return <SignedOut />;
}

/** Makes sure the user row exists before anything asks for it. */
function SignedIn() {
  const { isAuthenticated } = useConvexAuth();
  const { pathname } = useLocation();
  const { user } = useAuth();
  const ensure = useMutation(api.users.ensure);
  // A returning browser already has its user row: show the app while ensure runs.
  const [ready, setReady] = useState(hasSession);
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
    warmRoutes();
  }, [backend]);
  useEffect(() => {
    if (!isAuthenticated) return;
    // The profile is this device's Local sign-in: a remote home is told nothing of it (src/homes/localOnly.ts).
    ensure(profileHint(backend.homeId, user)).then(
      () => setReady(true),
      () => setReady(true),
    );
  }, [isAuthenticated, ensure, user?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!ready) return <Loading />;
  // An account waiting to be deleted reaches nothing, so it sees only when it goes and how to keep it (KOB-17).
  if (me?.deletion)
    return (
      <Suspense fallback={<Loading />}>
        <AccountClosing at={me.deletion.at} />
      </Suspense>
    );
  // The Terms come first on a hosted or remote home, but the pages they link to stay readable (KOB-16).
  if (me && !local && needsTerms(LEGAL_LIVE, me.terms) && !LEGAL_PAGES.some((p) => matchPath(`/${p.slug}`, pathname)))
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
          <Route path="/welcome" element={<Welcome />} />
          <Route path="/join/:code?" element={<Join />} />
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
          <Route path="/connections" element={<McpConnectionsPage />} />
          <Route path="/w/:workspaceId" element={<Shell />}>
            <Route index element={<Navigate to="inbox" replace />} />
            <Route path="inbox" element={<Inbox />} />
            <Route path="chat/:channelId" element={<WorkspaceChat />} />
            <Route path="my-issues" element={<MyIssues />} />
            <Route path="docs" element={<DocsPage />} />
            <Route path="databases/:databaseId/rows/:rowId" element={<RowPage />} />
            <Route path="databases/:databaseId" element={<DatabasePage />} />
            <Route path="docs/:docId" element={<DocPage />} />
            <Route path="apps/:pageId" element={<AppPageRoute />} />
            <Route path="boards" element={<BoardsPage />} />
            <Route path="boards/:boardId" element={<BoardRoute />} />
            <Route path="agents" element={<AgentsPage />} />
            <Route path="connections" element={<McpConnectionsPage />} />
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

/** Open the last workspace, or the welcome screen with no workspace yet. */
function Home() {
  const me = useQuery(api.users.me);
  const mine = useQuery(api.workspaces.mine);
  const [pendingMcp] = useState(takePendingMcpRequest);
  const [pendingDevmode] = useState(() => (pendingMcp ? null : takePendingDevmode()));
  const [pending] = useState(() => (pendingMcp || pendingDevmode ? null : takePendingCode()));
  // An import from the welcome screen makes the first workspace; the screen stays until its report is read.
  const importing = useSyncExternalStore(welcomeHold.subscribe, welcomeHold.get);
  if (pendingMcp) return <Navigate to={pendingMcp} replace />;
  if (pendingDevmode) return <Navigate to={pendingDevmode} replace />;
  if (pending) return <Navigate to={`/join/${pending}`} replace />;
  if (me === undefined || mine === undefined) return <Loading />;
  // Stay subscribed while the welcome screen is open. Another window may create the first workspace.
  if (!mine.length || importing) return <Welcome />;
  const last = mine.find((w) => w._id === me?.lastWorkspaceId) ?? mine[0];
  return <Navigate to={`/w/${last._id}/inbox`} replace />;
}
