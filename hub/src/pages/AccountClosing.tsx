import { useState } from 'react';
import { useConvex, useMutation } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { useAuth } from '@/auth';
import { Button } from '@/components/ui/button';
import { AuthFrame, AuthHeading, authLinkClass } from '@/shell/AuthFrame';
import { errorText } from '@/lib/errors';
import { deletionDay } from '@/lib/dates';
import { useDeletionGrace } from '../lib/useDeletionGrace';

/** What an account waiting to be deleted sees on signing in: when it goes, and the way back (KOB-17). */
export function AccountClosing({ at }: { at: number }) {
  const { signOut, reauthenticate } = useAuth();
  // The desktop app's own profile: no sign-in to leave, and the same person's accounts on other servers are separate.
  const native = !!reauthenticate;
  const client = useConvex();
  const cancel = useMutation(api.accountDeletion.cancel);
  const canCancel = useDeletionGrace(at);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <AuthFrame className="text-center">
      <AuthHeading title={native ? 'Your local profile is being deleted' : 'Your account is being deleted'}>
        It goes on {deletionDay(at)}.{' '}
        {canCancel
          ? 'Until then it is locked and your agents are stopped. Keep it and everything comes back.'
          : 'The cancellation period has ended.'}
        {native && ' Your accounts on servers stay as they are.'}
      </AuthHeading>
      <div className="mt-8 flex flex-col items-center gap-3">
        {canCancel && (
          <Button
            size="lg"
            className="min-w-40"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                // The lock can leave refused workspace queries in the cache. Clear them before
                // the cancellation brings the workspace back on screen.
                client.retryFailed();
                await cancel({});
              } catch (e) {
                setError(errorText(e));
                setBusy(false);
              }
            }}
          >
            {busy ? 'Keeping it…' : native ? 'Keep my local profile' : 'Keep my account'}
          </Button>
        )}
        <p role="alert" className="min-h-5 text-sm text-danger-fg empty:min-h-0">
          {error}
        </p>
        {!native && (
          <Button variant="link" size="sm" className={authLinkClass} disabled={busy} onClick={() => void signOut()}>
            Sign out
          </Button>
        )}
      </div>
    </AuthFrame>
  );
}
