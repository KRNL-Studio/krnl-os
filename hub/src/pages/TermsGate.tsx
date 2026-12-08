import { useState } from 'react';
import { useMutation } from 'convex/react';
import { Link } from 'react-router';
import { api } from '../../convex/_generated/api';
import { useAuth } from '@/auth';
import { Button } from '@/components/ui/button';
import { AuthFrame, AuthHeading, authLinkClass } from '@/shell/AuthFrame';
import { useLocality } from '@/shell/locality';
import { errorText } from '@/lib/errors';
import { TERMS_VERSION } from '../../shared/legal';

const inline = 'text-foreground underline underline-offset-4 hover:no-underline';

/**
 * Before the app opens: accepting the current Terms, recorded on the account (KOB-16). The two documents are inline
 * links in the one line, the only place they appear (docs/design/kernel-ui-spec.md 6.9). Sign out is for a hosted
 * account only: a local workspace has no sign-in to leave.
 */
export function TermsGate({ again }: { again: boolean }) {
  const { signOut } = useAuth();
  const local = useLocality() === 'local';
  const accept = useMutation(api.users.acceptTerms);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <AuthFrame className="text-center">
      <AuthHeading title={again ? 'Our Terms have changed' : 'Before you go on'}>
        Read and agree to the{' '}
        <Link to="/terms" target="_blank" className={inline}>
          Terms of Service
        </Link>{' '}
        and the{' '}
        <Link to="/privacy" target="_blank" className={inline}>
          Privacy Policy
        </Link>
        .
      </AuthHeading>
      <div className="mt-8 flex flex-col items-center gap-3">
        <Button
          size="lg"
          className="min-w-40"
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
        <p role="alert" className="min-h-5 text-sm text-danger-fg empty:min-h-0">
          {error}
        </p>
        {!local && (
          <Button variant="link" size="sm" className={authLinkClass} disabled={busy} onClick={() => void signOut()}>
            Sign out
          </Button>
        )}
      </div>
    </AuthFrame>
  );
}
