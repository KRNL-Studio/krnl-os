import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useMutation } from 'convex/react';
import { Link, useNavigate } from 'react-router';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { errorText } from '@/lib/errors';
import { takePendingCode } from '@/lib/pending';
import { AuthFrame, AuthHeading, authLinkClass } from '@/shell/AuthFrame';
import { useLocality } from '@/shell/locality';
import { ImportCard, ReportNotes } from '@/export/ImportCard';
import { summary, useCanImport, welcomeHold, type ImportReport } from '@/export/importer';
import { AddHomeDialog } from '@/homes/AddHomeDialog';
import { homesEnabled, type HomeEnv } from '@/homes/connection';
import { switchHome, useHomesContext } from '@/homes/context';
import type { HomeRegistry } from '@/homes/registry';
import { cn } from '@/lib/utils';

/**
 * First run: the window's one question, the workspace's name (docs/design/kernel-ui-spec.md 7, Welcome and first run).
 * A hosted home also takes an invite code, as a quiet link under the form. A local workspace has one person, so it
 * never offers one. In the desktop app the other first choice sits under Create, as a quiet link: a workspace on a
 * server, by its address and an invite or token, or on KRNL Cloud. Nothing here asks KRNL Cloud anything: the add
 * dialog does, once KRNL Cloud is the host chosen there. Where the server can take one, a workspace export comes in
 * through a dialog, and once it has, the screen says so and opens it in place of the question.
 */
export function Welcome() {
  const create = useMutation(api.workspaces.create);
  const navigate = useNavigate();
  const local = useLocality() === 'local';
  const canImport = useCanImport();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const imported = useSyncExternalStore(welcomeHold.subscribe, welcomeHold.report);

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

  if (imported) return <Imported report={imported} />;

  return (
    <AuthFrame className="text-center">
      <AuthHeading title={<span id="ws-name-label">Name your workspace</span>} />
      <form onSubmit={submit} className="mt-8 grid gap-3">
        <Input
          id="ws-name"
          aria-labelledby="ws-name-label"
          placeholder="Northwind Studio"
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
      {/* The other answers to the one question, as quiet links. Outside the form: a dialog's own form would otherwise
          submit this one through React's tree. .auth-links: on a phone each link keeps a 44 px target (mobile.css). */}
      <p className="auth-links mt-6 flex flex-wrap items-center justify-center gap-x-4 gap-y-1">
        <WelcomeHomes />
        {canImport && <ImportLink onImported={welcomeHold.land} />}
        {!local && (
          <Link to="/join" className={authLinkClass}>
            Have an invite code?
          </Link>
        )}
      </p>
    </AuthFrame>
  );
}

/** After an import on first run: what came in, and the way into it. It takes the question's place, so the screen
 *  never asks for a name once the workspace exists. */
function Imported({ report }: { report: ImportReport }) {
  // The import's dialog closed and its link is gone, so focus would fall to the page: it goes to the way in.
  const open = useRef<HTMLAnchorElement>(null);
  useEffect(() => open.current?.focus(), []);
  return (
    <AuthFrame className="text-center">
      <AuthHeading title={`${report.name} is ready`}>{summary(report)}</AuthHeading>
      <div className="mt-8 grid gap-3">
        <Button
          size="lg"
          className="w-full"
          render={<Link ref={open} to={`/w/${report.workspaceId}/inbox`} onClick={() => welcomeHold.release()} />}
        >
          Open {report.name}
        </Button>
      </div>
      <div className="mt-6 space-y-2 text-left">
        <ReportNotes report={report} />
      </div>
    </AuthFrame>
  );
}

/** "Import a workspace export": a quiet link that opens the import in a dialog. The dialog stays open while the
 *  import runs, and hands the report to the screen once the workspace is made. A long import offers Stop waiting,
 *  which closes the dialog: the person is never held by a server that does not answer. */
function ImportLink({ onImported }: { onImported: (ticket: number, report: ImportReport) => void }) {
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  return (
    <>
      <Button type="button" variant="link" size="sm" className={cn(authLinkClass, 'h-auto px-0')} onClick={() => setOpen(true)}>
        Import a workspace export
      </Button>
      <Dialog open={open} onOpenChange={(next) => (next || !running) && setOpen(next)}>
        <DialogContent size="lg" showCloseButton={!running}>
          <DialogHeader>
            <DialogTitle>Import a workspace export</DialogTitle>
            <DialogDescription>Choose the ZIP that Export workspace made in Settings.</DialogDescription>
          </DialogHeader>
          <ImportCard
            onWelcome
            onBusyChange={setRunning}
            onStopWaiting={() => setOpen(false)}
            onImported={(report, ticket) => {
              setOpen(false);
              onImported(ticket, report);
            }}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

/** On this computer's first run in the desktop app: a workspace already on a server, or on KRNL Cloud, can be
 *  opened instead, as a home of its own in place of this one. It is the other answer to the one question, so it is a
 *  quiet link, as "Have an invite code?" is on a hosted home. */
function WelcomeHomes() {
  const ctx = useHomesContext();
  if (!ctx || !homesEnabled() || ctx.home.hostType !== 'local') return null;
  return <HomeLinks registry={ctx.registry} env={ctx.env} />;
}

function HomeLinks({ registry, env }: { registry: HomeRegistry; env: HomeEnv }) {
  const [adding, setAdding] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant="link"
        size="sm"
        className={cn(authLinkClass, 'h-auto px-0')}
        data-testid="welcome-homes"
        onClick={() => setAdding(true)}
      >
        Connect to a server
      </Button>
      <AddHomeDialog
        open={adding}
        onOpenChange={setAdding}
        registry={registry}
        env={env}
        onAdded={(home) => switchHome(registry, home.id)}
      />
    </>
  );
}
