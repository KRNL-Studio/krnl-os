import { useEffect, useState } from 'react';
import { useMutation } from 'convex/react';
import { Link, useNavigate } from 'react-router';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { errorText } from '@/lib/errors';
import { takePendingCode } from '@/lib/pending';
import { AuthFrame, AuthHeading, authLinkClass } from '@/shell/AuthFrame';
import { useLocality } from '@/shell/locality';
import { WelcomeImport } from '@/export/ImportCard';

/**
 * First run: the window's one question, the workspace's name (docs/design/kernel-ui-spec.md 7, Welcome and first run).
 * A hosted home also takes an invite code, as a quiet link under the form. A local workspace has one person, so it
 * never offers one. "Import an export" turns the screen into the other way in: a workspace made from an export ZIP,
 * with the report shown here until the person opens it.
 */
export function Welcome() {
  const create = useMutation(api.workspaces.create);
  const navigate = useNavigate();
  const local = useLocality() === 'local';
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    const pending = takePendingCode();
    if (pending) navigate(`/join/${pending}`, { replace: true });
  }, [navigate]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const id = await create({ name });
      navigate(`/w/${id}/inbox`, { replace: true });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  if (importing)
    return (
      <AuthFrame className="text-center">
        <AuthHeading title="Import a workspace">Choose the ZIP that Export workspace made</AuthHeading>
        <WelcomeImport className="mt-8" />
        <p className="auth-links mt-8 flex items-center justify-center gap-4">
          <Button variant="link" size="sm" className={authLinkClass} onClick={() => setImporting(false)}>
            Name a new workspace instead
          </Button>
        </p>
      </AuthFrame>
    );

  return (
    <AuthFrame className="text-center">
      <AuthHeading title={<span id="ws-name-label">Name your workspace</span>} />
      <form onSubmit={submit} className="mt-8 grid gap-3">
        <Input
          id="ws-name"
          aria-labelledby="ws-name-label"
          placeholder="KRNL Studio"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
          autoFocus
          autoComplete="organization"
          maxLength={60}
          aria-invalid={!!error}
          aria-describedby={error ? 'ws-name-error' : undefined}
          className="h-9"
        />
        <Button type="submit" size="lg" className="w-full" disabled={!name.trim() || busy}>
          {busy ? 'Creating…' : 'Create workspace'}
        </Button>
        {error && (
          <p id="ws-name-error" role="alert" className="text-sm text-danger-fg">
            {error}
          </p>
        )}
      </form>
      {/* .auth-links: on a phone each link keeps a 44 px target (mobile.css). */}
      <p className="auth-links mt-8 flex items-center justify-center gap-4">
        {!local && (
          <Link to="/join" className={authLinkClass}>
            Have an invite code?
          </Link>
        )}
        <Button variant="link" size="sm" className={authLinkClass} onClick={() => setImporting(true)}>
          Import an export
        </Button>
        <Link to="/connections" className={authLinkClass}>
          MCP connections
        </Link>
      </p>
    </AuthFrame>
  );
}
