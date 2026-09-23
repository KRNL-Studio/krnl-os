import { useEffect, useState } from 'react';
import { Authenticated, AuthLoading, Unauthenticated, useConvexAuth, useMutation, useQuery } from 'convex/react';
import { Navigate, Route, Routes } from 'react-router';
import { useAuth } from '@workos-inc/authkit-react';
import { api } from '../../convex/_generated/api';
import { SignIn } from '@/pages/SignIn';
import { Welcome } from '@/pages/Welcome';
import { Join } from '@/pages/Join';
import { Shell } from '@/shell/Shell';
import { Inbox } from '@/pages/Inbox';
import { ProjectPage } from '@/pages/Project';
import { Settings } from '@/pages/Settings';
import { WorkspaceChat } from '@/chat/ChatPage';
import { MyIssues } from '@/issues/MyIssues';
import { AgentsPage } from '@/agents/AgentsPage';
import { Loading } from '@/shell/Loading';
import { takePendingCode } from '@/lib/pending';

export function App() {
  return (
    <>
      <AuthLoading>
        <Loading />
      </AuthLoading>
      <Unauthenticated>
        <Routes>
          <Route path="/join/:code?" element={<SignIn joining />} />
          <Route path="*" element={<SignIn />} />
        </Routes>
      </Unauthenticated>
      <Authenticated>
        <SignedIn />
      </Authenticated>
    </>
  );
}

/** Makes sure the user row exists before anything asks for it. */
function SignedIn() {
  const { isAuthenticated } = useConvexAuth();
  const { user } = useAuth();
  const ensure = useMutation(api.users.ensure);
  const [ready, setReady] = useState(false);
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
    <Routes>
      <Route path="/" element={<Home />} />
      <Route path="/welcome" element={<Welcome />} />
      <Route path="/join/:code?" element={<Join />} />
      <Route path="/w/:workspaceId" element={<Shell />}>
        <Route index element={<Navigate to="inbox" replace />} />
        <Route path="inbox" element={<Inbox />} />
        <Route path="chat/:channelId" element={<WorkspaceChat />} />
        <Route path="my-issues" element={<MyIssues />} />
        <Route path="agents" element={<AgentsPage />} />
        <Route path="p/:projectId/*" element={<ProjectPage />} />
        <Route path="settings/:tab?" element={<Settings />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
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
