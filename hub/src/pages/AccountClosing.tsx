import { useState } from 'react';
import { changeCloudAccount } from './cloudAccount';
import { useConvex, useMutation } from 'convex/react';
import { api } from '../../shared/api';
import { useAuth } from '@/auth';
import { Button } from '@/components/ui/button';
import { Front, FrontTitle } from '@/shell/Front';
import { errorText } from '@/lib/errors';
import { deletionDay } from '@/lib/dates';
import { useDeletionGrace } from '../lib/useDeletionGrace';

/** What an account waiting to be deleted sees on signing in: when it goes, and the way back (KOB-17). */
export function AccountClosing({ at, cloud }: { at: number; cloud?: boolean }) {
  const client = useConvex();
  const { signOut, reauthenticate } = useAuth();
  // The desktop app's own profile: no sign-in to leave, and the same person's accounts on other servers are separate.
  const native = !cloud && !!reauthenticate;
  const cancel = useMutation(api.accountDeletion.cancel);
  const canCancel = useDeletionGrace(at);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Front>
      <FrontTitle>{native ? 'Your local profile is being deleted' : 'Your account is being deleted'}</FrontTitle>
      <p>
        It goes on {deletionDay(at)}.{' '}
        {canCancel
          ? cloud
            ? 'Only this workspace account is locked. Your KRNL Cloud sign-in stays. If you cancel, reconnect your devices.'
            : 'Until then it is locked and your agents are stopped. Keep it and everything comes back.'
          : 'The cancellation period has ended.'}
        {native && ' Your accounts on servers stay as they are.'}
      </p>
      {canCancel && (
        <div className="front-acts">
          <Button
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                // The lock can leave refused workspace queries in the cache. Clear them before
                // the cancellation brings the workspace back on screen.
                client.retryFailed();
                if (cloud) await changeCloudAccount(client, { action: 'cancel' });
                else await cancel({});
              } catch (e) {
                setError(errorText(e));
                setBusy(false);
              }
            }}
          >
            {busy ? 'Keeping it…' : native ? 'Keep my local profile' : 'Keep my account'}
          </Button>
        </div>
      )}
      <p role="alert" className="front-error">
        {error}
      </p>
      {!native && (
        <div className="front-more">
          <Button variant="link" disabled={busy} onClick={() => void signOut()}>
            Sign out
          </Button>
        </div>
      )}
    </Front>
  );
}
