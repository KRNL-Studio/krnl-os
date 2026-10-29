import { useState } from 'react';
import { useMutation } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { useAuth } from '@/auth';
import { Button } from '@/components/ui/button';
import { AuthFrame } from '@/shell/AuthFrame';
import { Logo } from '@/shell/Logo';
import { errorText } from '@/lib/errors';
import { deletionDay } from '../../shared/deletion';

/** What an account waiting to be deleted sees on signing in: when it goes, and the way back (KOB-17). */
export function AccountClosing({ at }: { at: number }) {
  const { signOut } = useAuth();
  const cancel = useMutation(api.accountDeletion.cancel);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <AuthFrame className="text-center">
      <Logo className="mx-auto size-11 drop-shadow-[0_8px_24px_var(--glow)]" />
      <h1 className="mt-6 font-display text-[1.75rem] leading-tight font-bold tracking-[-0.03em]">
        Your account is being deleted
      </h1>
      <p className="mt-2 text-base text-balance text-muted-foreground">
        It goes on {deletionDay(at)}. Until then it is locked, and your devices&apos; agents are stopped. Keep it and
        everything comes back as it was.
      </p>
      <div className="mt-7 grid gap-2">
        <Button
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
          {busy ? 'Keeping it…' : 'Keep my account'}
        </Button>
        <Button variant="ghost" size="lg" className="h-10 w-full" disabled={busy} onClick={() => void signOut()}>
          Sign out
        </Button>
      </div>
      <p role="alert" className="mt-3 min-h-5 text-sm text-destructive">
        {error}
      </p>
    </AuthFrame>
  );
}
