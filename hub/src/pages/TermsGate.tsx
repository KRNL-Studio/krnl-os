import { useState } from 'react';
import { useMutation } from 'convex/react';
import { Link } from 'react-router';
import { api } from '../../convex/_generated/api';
import { useAuth } from '@/auth';
import { Button } from '@/components/ui/button';
import { AuthFrame } from '@/shell/AuthFrame';
import { Logo } from '@/shell/Logo';
import { errorText } from '@/lib/errors';
import { TERMS_VERSION } from '../../shared/legal';

/** Before the app opens: accepting the current Terms, recorded on the account (KOB-16). */
export function TermsGate({ again }: { again: boolean }) {
  const { signOut } = useAuth();
  const accept = useMutation(api.users.acceptTerms);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <AuthFrame className="text-center">
      <Logo className="mx-auto size-11 drop-shadow-[0_8px_24px_var(--glow)]" />
      <h1 className="mt-6 font-display text-[1.75rem] leading-tight font-bold tracking-[-0.03em]">
        {again ? 'Our Terms have changed' : 'Before you go on'}
      </h1>
      <p className="mt-2 text-base text-balance text-muted-foreground">
        The Terms of Service say what you agree to, and the Privacy Policy what we do with your data.
      </p>
      <div className="mt-4 flex justify-center gap-5 text-sm">
        <Link to="/terms" target="_blank" className="underline underline-offset-2">
          Terms of Service
        </Link>
        <Link to="/privacy" target="_blank" className="underline underline-offset-2">
          Privacy Policy
        </Link>
      </div>
      <div className="mt-7 grid gap-2">
        <Button
          size="lg"
          className="h-10 w-full"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await accept({ version: TERMS_VERSION });
            } catch (e) {
              setError(errorText(e));
              setBusy(false);
            }
          }}
        >
          {busy ? 'Saving…' : 'I agree'}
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
