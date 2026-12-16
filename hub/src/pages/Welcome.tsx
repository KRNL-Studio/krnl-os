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
import { ImportCard } from '@/export/ImportCard';
import { useCanImport } from '@/export/importer';
import { AddHomeDialog } from '@/homes/AddHomeDialog';
import { CloudSignInMessages, useCloudSignIn } from '@/homes/CloudSignIn';
import { cloudHomeOf, openable } from '@/homes/cloud';
import { homesEnabled, type HomeEnv } from '@/homes/connection';
import { switchHome, useHomesContext } from '@/homes/context';
import type { HomeRegistry } from '@/homes/registry';
import { cn } from '@/lib/utils';

/**
 * First run: the window's one question, the workspace's name (docs/design/kernel-ui-spec.md 7, Welcome and first run).
 * A hosted home also takes an invite code, as a quiet link under the form. A local workspace has one person, so it
 * never offers one. In the desktop app the other first choices sit under Create, as quiet links: a workspace on a
 * server, by its address and an invite or token, and KRNL Cloud, only while its dashboard answers.
 */
export function Welcome() {
  const create = useMutation(api.workspaces.create);
  const navigate = useNavigate();
  const local = useLocality() === 'local';
  const canImport = useCanImport();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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
      {/* Outside the form: the add dialog's own form would otherwise submit this one through React's tree. */}
      <WelcomeHomes />
      {canImport && (
        <details className="mt-6 text-left">
          <summary className="cursor-default text-sm text-subtle-foreground select-none">Import a workspace export</summary>
          <p className="mt-2 mb-3 text-sm text-subtle-foreground">Bring in a workspace from the ZIP that Settings › Export workspace made.</p>
          <ImportCard onWelcome />
        </details>
      )}
      {/* .auth-links: on a phone each link keeps a 44 px target (mobile.css). */}
      <p className="auth-links mt-8 flex items-center justify-center gap-4">
        {!local && (
          <Link to="/join" className={authLinkClass}>
            Have an invite code?
          </Link>
        )}
        <Link to="/connections" className={authLinkClass}>
          MCP connections
        </Link>
      </p>
    </AuthFrame>
  );
}

/** On this computer's first run in the desktop app: a workspace already on a server, or on KRNL Cloud, can be
 *  opened instead, each as a home of its own in place of this one. They are the other answers to the one question,
 *  so they are quiet links, as "Have an invite code?" is on a hosted home. */
function WelcomeHomes() {
  const ctx = useHomesContext();
  if (!ctx || !homesEnabled() || ctx.home.hostType !== 'local') return null;
  return <HomeLinks registry={ctx.registry} env={ctx.env} />;
}

function HomeLinks({ registry, env }: { registry: HomeRegistry; env: HomeEnv }) {
  const [adding, setAdding] = useState(false);
  const cloud = useCloudSignIn({
    registry,
    env,
    onSignedIn: (account, added) => {
      const first =
        added[0] ??
        account.workspaces
          .filter(openable)
          .map((w) => cloudHomeOf(registry, w.id))
          .find((h) => !!h);
      if (first) switchHome(registry, first.id);
    },
  });
  const link = cn(authLinkClass, 'h-auto px-0');
  return (
    <div className="mt-4" data-testid="welcome-homes">
      {/* .auth-links: on a phone each link keeps a 44 px target (mobile.css). */}
      <p className="auth-links flex items-center justify-center gap-4">
        <Button type="button" variant="link" size="sm" className={link} onClick={() => setAdding(true)}>
          Connect to a server
        </Button>
        {cloud.available && !cloud.waiting && (
          <Button type="button" variant="link" size="sm" className={link} onClick={cloud.start}>
            Sign in to KRNL Cloud
          </Button>
        )}
      </p>
      {cloud.waiting && (
        <p className="mt-2 text-sm text-muted-foreground" role="status">
          Finish signing in in your browser.{' '}
          <Button type="button" variant="link" size="sm" className={cn(link, 'text-sm')} onClick={cloud.cancel}>
            Cancel
          </Button>
        </p>
      )}
      <CloudSignInMessages sign={cloud} className="mt-2" />
      <AddHomeDialog
        open={adding}
        onOpenChange={setAdding}
        registry={registry}
        env={env}
        cloud={false}
        onAdded={(home) => switchHome(registry, home.id)}
      />
    </div>
  );
}
