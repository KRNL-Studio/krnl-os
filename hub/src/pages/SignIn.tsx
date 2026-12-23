import { Suspense } from 'react';
import { Navigate, useParams, useSearchParams } from 'react-router';
import { useAuth } from '@/auth';
import { Button } from '@/components/ui/button';
import { lazyPage as lazy } from '@/lib/lazyPages';
import { savePendingCode, savePendingPlace } from '@/lib/pending';
import { isOwnDoor, useWayIn, type WayIn } from '@/lib/wayIn';
import { Front, FrontTitle } from '@/shell/Front';
import { Loading } from '@/shell/Loading';
import { LivingPrint } from '@/world/LivingPrint';
import { returnPath } from './returnPath';

const Landing = lazy(() => import('@/pages/Landing').then((m) => ({ default: m.Landing })));

/** /signin for someone who is already signed in. */
export const AlreadySignedIn = () => <Navigate to="/" replace />;

/** The first page of a server for someone signed out: the way into its one workspace, or, where there are several, what KRNL OS is. */
export function Entrance() {
  const { way } = useWayIn();
  if (way === undefined) return <Loading />;
  if (isOwnDoor(way))
    return (
      <>
        <LivingPrint />
        <SignIn />
      </>
    );
  return (
    <Suspense fallback={<Loading />}>
      <Landing />
    </Suspense>
  );
}

const BUTTONS = {
  account: 'Sign in',
  cloud: 'Sign in with KRNL Cloud',
  token: 'Sign in with an access token',
} as const;

function lineOf(way: WayIn | null, joining: boolean): string {
  if (!way) return 'The server did not answer. Check your connection and try again.';
  if (way.signIn === 'app') return 'This workspace is on this computer. Open the KRNL OS app to use it.';
  if (joining) return `Sign in and you go straight in${way.workspace ? ` to ${way.workspace}` : ''}.`;
  return way.workspace ? 'Sign in to open this workspace.' : 'One place for your AIs, your team and your work.';
}

/** Sign in: one page and one button for new and returning people. The server has the way in, so this only leads there. */
export function SignIn({ joining = false }: { joining?: boolean }) {
  const { signIn } = useAuth();
  const { code } = useParams();
  const [params] = useSearchParams();
  const { way, ask } = useWayIn();
  if (way === undefined) return <Loading />;
  const title = joining ? 'You’re invited' : (way?.workspace ?? 'KRNL OS');
  const go = () => {
    // Both survive the trip to the sign-in page, and the app opens them afterwards.
    if (joining && code) savePendingCode(code);
    else if (!joining) savePendingPlace(returnPath(params));
    signIn();
  };
  return (
    <Front>
      <FrontTitle data-long={title.length > 14 || undefined}>{title}</FrontTitle>
      <p role={way ? undefined : 'alert'}>{lineOf(way, joining)}</p>
      {way?.signIn !== 'app' && (
        <div className="front-acts">
          {way ? (
            <Button onClick={go}>{BUTTONS[way.signIn]}</Button>
          ) : (
            <Button onClick={ask}>Try again</Button>
          )}
        </div>
      )}
      {way && way.signIn !== 'app' && way.signIn !== 'token' && <small>New here? It is the same button.</small>}
    </Front>
  );
}
