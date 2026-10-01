import { lazy, Suspense, useEffect, useState } from 'react';
import { useConvexAuth, useMutation, useQuery } from 'convex/react';
import { Navigate, Route, Routes, useLocation } from 'react-router';
import { useAuth } from '@workos-inc/authkit-react';
import { api } from '../../convex/_generated/api';
import { SignIn } from '@/pages/SignIn';
import { Loading } from '@/shell/Loading';
import { prefetchRoute } from '@/lib/prefetch';
import { takePendingCode } from '@/lib/pending';
import { Landing } from '@/pages/Landing';

const Welcome = lazy(() => import('@/pages/Welcome').then((m) => ({ default: m.Welcome })));
const Join = lazy(() => import('@/pages/Join').then((m) => ({ default: m.Join })));
const Shell = lazy(() => import('@/shell/Shell').then((m) => ({ default: m.Shell })));
const Inbox = lazy(() => import('@/pages/Inbox').then((m) => ({ default: m.Inbox })));
const ProjectPage = lazy(() => import('@/pages/Project').then((m) => ({ default: m.ProjectPage })));
const Settings = lazy(() => import('@/pages/Settings').then((m) => ({ default: m.Settings })));
const WorkspaceChat = lazy(() => import('@/chat/ChatPage').then((m) => ({ default: m.WorkspaceChat })));
const MyIssues = lazy(() => import('@/issues/MyIssues').then((m) => ({ default: m.MyIssues })));
const HistoryPage = lazy(() => import('@/history/HistoryPage').then((m) => ({ default: m.HistoryPage })));
const HistoryMap = lazy(() => import('@/history/MapPage').then((m) => ({ default: m.MapPage })));
const AgentsPage = lazy(() => import('@/agents/AgentsPage').then((m) => ({ default: m.AgentsPage })));

/** Remembers whether this browser had a session, so a first-time visitor sees
 *  the landing page straight away instead of a spinner while auth settles. */
const HINT = 'atlas.session';
const hasSession = () => {
  try {
    return localStorage.getItem(HINT) === '1';
  } catch {
    return false;
  }
};
const markSession = (on: boolean) => {
  try {
    if (on) localStorage.setItem(HINT, '1');
    else localStorage.removeItem(HINT);
  } catch {
    /* private mode: the spinner is the fallback */
  }
};

/** Start the shell and the page this URL opens while the user row is ensured. */
function warmRoutes() {
  void import('@/shell/Shell');
  prefetchRoute(window.location.pathname);
}

/** A refresh token is still stored but sign-in failed: usually a dropped connection. Try once more. */
function retryDroppedSession() {
  try {
    const stored = Object.keys(localStorage).some((k) => k.startsWith('workos:refresh-token'));
    if (!stored || sessionStorage.getItem('atlas.authRetry')) return;
    sessionStorage.setItem('atlas.authRetry', '1');
    setTimeout(() => window.location.reload(), 1200);
  } catch {
    /* storage blocked: show sign-in */
  }
}

function SignedOut() {
  const { isLoading } = useConvexAuth();
  useEffect(() => {
    if (isLoading) return;
    markSession(false);
    retryDroppedSession();
  }, [isLoading]);
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/join/:code?" element={<SignIn joining />} />
      <Route path="*" element={<SignIn />} />
    </Routes>
  );
}

export function App() {
  const { pathname } = useLocation();
  const { isLoading, isAuthenticated } = useConvexAuth();
  if (isAuthenticated) return <SignedIn />;
  if (isLoading && !(pathname === '/' && !hasSession())) return <Loading />;
  return <SignedOut />;
}

/** Makes sure the user row exists before anything asks for it. */
function SignedIn() {
  const { isAuthenticated } = useConvexAuth();
  const { user } = useAuth();
  const ensure = useMutation(api.users.ensure);
  // A returning browser already has its user row: show the app while ensure runs.
  const [ready, setReady] = useState(hasSession);
  useEffect(() => {
    markSession(true);
    try {
      sessionStorage.removeItem('atlas.authRetry');
    } catch {
      /* ignore */
    }
    warmRoutes();
  }, []);
  useEffect(() => {
    if (!isAuthenticated) return;
    const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || undefined;
    ensure({ name, email: user?.email ?? undefined, avatarUrl: user?.profilePictureUrl ?? undefined }).then(
      () => setReady(true),
      () => setReady(true),
    );
  }, [isAuthenticated, ensure, user?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!ready) return <Loading />;
  return (
    <Suspense fallback={<Loading />}><Routes>
      <Route path="/" element={<Home />} />
      <Route path="/signin" element={<Navigate to="/" replace />} />
      <Route path="/welcome" element={<Welcome />} />
      <Route path="/join/:code?" element={<Join />} />
      <Route path="/w/:workspaceId" element={<Shell />}>
        <Route index element={<Navigate to="inbox" replace />} />
        <Route path="inbox" element={<Inbox />} />
        <Route path="chat/:channelId" element={<WorkspaceChat />} />
        <Route path="my-issues" element={<MyIssues />} />
        <Route path="agents" element={<AgentsPage />} />
        <Route path="history/map" element={<HistoryMap />} />
        <Route path="history/:sessionId?" element={<HistoryPage />} />
        <Route path="p/:projectId/*" element={<ProjectPage />} />
        <Route path="settings/:tab?" element={<Settings />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes></Suspense>
  );
}

/** Open where you left off, or on the welcome screen with no workspace yet. */
function Home() {
  const me = useQuery(api.users.me);
  const mine = useQuery(api.workspaces.mine);
  const [pending] = useState(takePendingCode);
  if (pending) return <Navigate to={`/join/${pending}`} replace />;
  if (me === undefined || mine === undefined) return <Loading />;
  if (!mine.length) return <Navigate to="/welcome" replace />;
  const last = mine.find((w) => w._id === me?.lastWorkspaceId) ?? mine[0];
  return <Navigate to={`/w/${last._id}/inbox`} replace />;
}
