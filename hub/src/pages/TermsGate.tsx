import { useState } from 'react';
import { useMutation } from 'convex/react';
import { Link } from 'react-router';
import { api } from '../../shared/api';
import { useAuth } from '@/auth';
import { Button } from '@/components/ui/button';
import { Front, FrontTitle } from '@/shell/Front';
import { errorText } from '@/lib/errors';
import { TERMS_VERSION } from '../../shared/legal';

const inline = 'underline underline-offset-4 hover:no-underline';

/**
 * Before the app opens: accepting the current Terms, recorded on the account (KOB-16). The two documents are inline
 * links in the one line, the only place they appear (docs/design/kernel-ui-spec.md 6.9). Only a hosted or remote
 * home asks (App.tsx): the desktop app's own core is no service, so it has no Terms to accept and no sign-in to leave.
 */
export function TermsGate({ again }: { again: boolean }) {
  const { signOut } = useAuth();
  const accept = useMutation(api.users.acceptTerms);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Front>
      <FrontTitle>{again ? 'Our Terms have changed' : 'Before you go on'}</FrontTitle>
      <p>
        Read and agree to the{' '}
        <Link to="/terms" target="_blank" className={inline}>
          Terms of Service
        </Link>{' '}
        and the{' '}
        <Link to="/privacy" target="_blank" className={inline}>
          Privacy Policy
        </Link>
        .
      </p>
      <div className="front-acts">
        <Button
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
      </div>
      <p role="alert" className="front-error">
        {error}
      </p>
      <div className="front-more">
        <Button variant="link" disabled={busy} onClick={() => void signOut()}>
          Sign out
        </Button>
      </div>
    </Front>
  );
}
