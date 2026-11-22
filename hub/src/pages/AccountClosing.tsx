import { useState } from 'react';
import { useMutation } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { useAuth } from '@/auth';
import { Button } from '@/components/ui/button';
import { AuthFrame } from '@/shell/AuthFrame';
import { Logo } from '@/shell/Logo';
import { errorText } from '@/lib/errors';
import { deletionDay } from '../../shared/deletion';
import { useDeletionGrace } from '../lib/useDeletionGrace';

/** What an account waiting to be deleted sees on signing in: when it goes, and the way back (KOB-17). */
export function AccountClosing({ at }: { at: number }) {
  const { signOut, reauthenticate } = useAuth();
  const native = !!reauthenticate;
  const cancel = useMutation(api.accountDeletion.cancel);
  const canCancel = useDeletionGrace(at);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <AuthFrame className="text-center">
      <Logo className="mx-auto size-11 drop-shadow-[0_8px_24px_var(--glow)]" />
      <h1 className="mt-6 font-display text-2xl leading-tight font-bold tracking-[-0.03em]">
        {native ? 'Your local profile is being deleted' : 'Your account is being deleted'}
      </h1>
      <p className="mt-2 text-base text-balance text-muted-foreground">
        It goes on {deletionDay(at)}. {canCancel
          ? 'Until then it is locked, and your devices’ agents are stopped. Keep it and everything comes back as it was.'
          : 'The cancellation period has ended.'}
        {native && ' Your hosted account and sign-in remain separate.'}
      </p>
      <div className="mt-7 grid gap-2">
        {canCancel && <Button
          size="lg"
          className="h-10 w-full"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await cancel({});
            } catch (e) {
              setError(errorText(e));
              setBusy(false);
            }
          }}
        >
          {busy ? 'Keeping it…' : native ? 'Keep my local profile' : 'Keep my account'}
        </Button>}
        {!native && (
          <Button variant="ghost" size="lg" className="h-10 w-full" disabled={busy} onClick={() => void signOut()}>
            Sign out
          </Button>
        )}
      </div>
      <p role="alert" className="mt-3 min-h-5 text-sm text-destructive">
        {error}
      </p>
    </AuthFrame>
  );
}
