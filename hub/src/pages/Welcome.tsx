import { useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useNavigate } from 'react-router';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { errorText } from '@/lib/errors';
import { takePendingCode } from '@/lib/pending';
import { AuthFrame, AuthHeading } from '@/shell/AuthFrame';
import { CloudSignIn } from '@/homes/CloudSignIn';
import { cloudHomeOf, openable } from '@/homes/cloud';
import { homesEnabled } from '@/homes/connection';
import { switchHome, useHomesContext } from '@/homes/context';

export function Welcome() {
  const me = useQuery(api.users.me);
  const create = useMutation(api.workspaces.create);
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const pending = takePendingCode();
    if (pending) navigate(`/join/${pending}`, { replace: true });
  }, [navigate]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const id = await create({ name });
      navigate(`/w/${id}/inbox`, { replace: true });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <AuthFrame className="max-w-md text-center">
      <div>
        <AuthHeading title={`Welcome${me ? `, ${me.name.split(' ')[0]}` : ''}`}>
          A workspace is your team's room. Projects are rooms inside it. You can invite people and agents to either.
        </AuthHeading>
        <form onSubmit={submit} className="mt-7 space-y-2.5 text-left">
          <Label htmlFor="ws-name">Name your workspace</Label>
          <Input
            id="ws-name"
            placeholder="e.g. KRNL Studio"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
            aria-invalid={!!error}
          />
          {error && (
            <p role="alert" className="text-base text-destructive">
              {error}
            </p>
          )}
          <Button type="submit" className="!mt-4 h-9 w-full" disabled={!name.trim() || busy}>
            {busy ? 'Creating…' : 'Create workspace'}
          </Button>
        </form>
        <div className="my-6 flex items-center gap-3 text-xs text-muted-foreground">
          <span className="h-px flex-1 bg-border" /> or <span className="h-px flex-1 bg-border" />
        </div>
        <Button variant="outline" className="h-9 w-full" render={<Link to="/join" />}>
          I have a room code
        </Button>
        <WelcomeCloud />
        {/* In a paragraph, so the phone's tap-target rule for links (mobile.css) keeps it centred. */}
        <p className="mt-6 text-center">
          <Link to="/connections" className="text-base text-muted-foreground underline underline-offset-4">
            MCP connections
          </Link>
        </p>
      </div>
    </AuthFrame>
  );
}

/** On this computer's first run in the desktop app: a workspace already on KRNL Cloud can be opened instead. */
function WelcomeCloud() {
  const ctx = useHomesContext();
  if (!ctx || !homesEnabled() || ctx.home.hostType !== 'local') return null;
  const { registry, env } = ctx;
  return (
    <CloudSignIn
      registry={registry}
      env={env}
      label="Sign in to KRNL Cloud"
      className="mt-2.5 grid gap-1 text-left [&_button]:h-9"
      onSignedIn={(account, added) => {
        const first =
          added[0] ??
          account.workspaces
            .filter(openable)
            .map((w) => cloudHomeOf(registry, w.id))
            .find((h) => !!h);
        if (first) switchHome(registry, first.id);
      }}
    />
  );
}
