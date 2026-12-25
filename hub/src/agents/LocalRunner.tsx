import { WorkingIcon } from '@/components/WorkingIcon';
import { useEffect, useState, type ReactNode } from 'react';
import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { PageBody } from '@/shell/PageBody';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import { useHomesContext } from '@/homes/context';
import { LOCAL_HOME_ID, type WorkspaceHome } from '@/homes/types';
import {
  describeStatus,
  localRunnerBridge,
  remoteRunnerBridge,
  pairedElsewhere,
  thisComputer,
  type LocalRunnerBridge,
  type LocalRunnerStatus,
} from './localRunnerBridge';

// How often the card asks the app what krnld is doing.
const POLL_MS = 3000;

type Props = {
  bridge?: LocalRunnerBridge | null;
  fallback?: ReactNode;
  connect?: () => void;
};

export function LocalRunner(props: Props) {
  const home = useHomesContext()?.home;
  const remote = home && home.id !== LOCAL_HOME_ID ? home : undefined;
  return <LocalRunnerCard key={home?.id} {...props} remote={remote} />;
}

function LocalRunnerCard({ bridge: given, remote, fallback = null, connect }: Props & { remote?: WorkspaceHome }) {
  const [bridge] = useState(() => {
    if (remote && !remote.authRef) return null;
    if (given !== undefined) return given;
    return remote ? remoteRunnerBridge(remote.authRef, remote.endpointUrl) : localRunnerBridge();
  });
  const w = useWorkspace();
  const startPairing = useMutation(api.keys.startPairing);
  const [status, setStatus] = useState<LocalRunnerStatus | null>(null);
  const [keepRunning, setKeepRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const admin = isAdmin(w);

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    const ask = () =>
      bridge.status().then((s) => {
        if (!live) return;
        setStatus(s);
        if (s) setKeepRunning((k) => (s.state === 'not_installed' || s.state === 'stopped' ? k : s.keepRunning));
      });
    let timer: number | undefined;
    const visibility = () => {
      window.clearInterval(timer);
      if (document.hidden) return;
      void ask();
      timer = window.setInterval(() => void ask(), POLL_MS);
    };
    document.addEventListener('visibilitychange', visibility);
    visibility();
    return () => {
      live = false;
      document.removeEventListener('visibilitychange', visibility);
      window.clearInterval(timer);
    };
  }, [bridge]);

  // A build without krnld looks as it did before there was a card: Connect a device is the way.
  if (!bridge || !status || status.state === 'unavailable') return fallback;
  const here = thisComputer();
  if (pairedElsewhere(status, w.workspace)) {
    if (fallback) return fallback;
    const where = status.workspace || 'another workspace';
    return (
      <Card variant="padded" className="text-base" aria-label={`Agents on ${here}`}>
        <div className="flex flex-wrap items-center gap-2">
          <p className="font-medium">Agents on {here}</p>
          <Badge tone="neutral" data-testid="local-runner-state">
            Paired with {where}
          </Badge>
        </div>
        <p className="mt-1 text-muted-foreground" role="status">
          krnld on {here} runs agents for {where}. Open {where} to see what it is doing, or connect a device here.
        </p>
      </Card>
    );
  }
  const said = describeStatus(status);
  const going = status.state === 'starting' || status.state === 'idle' || status.state === 'running';
  const needsCode = status.state === 'not_installed' || status.state === 'revoked';
  const canStart = admin && (needsCode || status.state === 'stopped' || status.state === 'error');
  // macOS shows a notice of its own when krnld is first started at login. Said here, it is no surprise.
  const macNotice = canStart && !remote && keepRunning && here === 'this Mac';

  const start = async () => {
    setBusy(true);
    try {
      // Only pairing and reconnecting after revocation need a fresh code.
      let code: string | undefined;
      if (needsCode) {
        const label = status.device || here.replace(/^this /, '');
        code = (await startPairing({ workspaceId: w.workspace._id, label })).code;
      }
      const s = await bridge.start(code, keepRunning, w.workspace._id);
      setStatus(s);
    } catch {
      toast.error('Could not start the runner. Check that Claude Code or Codex is installed and try again.');
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      const s = await bridge.stop();
      if (s) setStatus(s);
    } catch {
      toast.error('Could not stop the runner. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const card = (
    <Card data-guard variant="padded" className="text-base" aria-label={`Agents on ${here}`}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-medium">Agents on {here}</p>
        <Badge tone={said.tone} data-testid="local-runner-state">
          {said.label}
        </Badge>
        {status.device && <span className="text-xs text-muted-foreground">as {status.device}</span>}
      </div>
      <p className={status.state === 'error' ? 'mt-1 text-destructive' : 'mt-1 text-muted-foreground'} role="status">
        {said.detail}
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        {canStart && (
          <Button size="sm" onClick={() => void start()} disabled={busy}>
            {busy && <WorkingIcon label="Starting" />}
            {needsCode ? `Run agents on ${here}` : 'Start'}
          </Button>
        )}
        {admin && (going || status.state === 'error') && (
          <Button size="sm" variant={going ? 'secondary' : 'ghost'} onClick={() => void stop()} disabled={busy}>
            Stop
          </Button>
        )}
        {connect && (
          <Button size="sm" variant="ghost" onClick={connect}>
            Connect a device
          </Button>
        )}
        {canStart && !remote && (
          <div className="flex items-center gap-2">
            <Checkbox
              id="local-runner-keep"
              aria-describedby={macNotice ? 'local-runner-notice' : undefined}
              checked={keepRunning}
              onCheckedChange={(c) => setKeepRunning(c === true)}
            />
            <Label htmlFor="local-runner-keep" className="text-sm font-normal">
              Start at login, and keep running when KRNL OS is closed
            </Label>
          </div>
        )}
      </div>
      {macNotice && (
        <p id="local-runner-notice" className="mt-2 text-sm text-muted-foreground">
          Your Mac will tell you once that KRNL OS can run in the background.
        </p>
      )}
    </Card>
  );
  return connect ? <PageBody width="narrow">{card}</PageBody> : card;
}
