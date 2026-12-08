import { useEffect, useState } from 'react';
import { useMutation } from 'convex/react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { useHomesContext } from '@/homes/context';
import { LOCAL_HOME_ID } from '@/homes/types';
import {
  describeStatus,
  localRunnerBridge,
  pairedElsewhere,
  thisComputer,
  type LocalRunnerBridge,
  type LocalRunnerStatus,
} from './localRunnerBridge';

// How often the card asks the app what krnld is doing.
const POLL_MS = 3000;

/**
 * "Run agents on this Mac": the desktop app pairs krnld with this workspace and runs it, with one click. Shows
 * what krnld says it is doing. Renders nothing outside the desktop app, in an app without the commands or without
 * krnld, and inside a remote home: the app's krnld belongs to its own core, the Local home.
 */
export function LocalRunner({ bridge }: { bridge?: LocalRunnerBridge | null }) {
  const homes = useHomesContext();
  if (homes && homes.home.id !== LOCAL_HOME_ID) return null;
  return <LocalRunnerCard bridge={bridge} />;
}

function LocalRunnerCard({ bridge: given }: { bridge?: LocalRunnerBridge | null }) {
  const [bridge] = useState(() => (given === undefined ? localRunnerBridge() : given));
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
    void ask();
    const timer = window.setInterval(() => void ask(), POLL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [bridge]);

  // A build without krnld looks as it did before there was a card: Connect a device is the way.
  if (!bridge || !status || status.state === 'unavailable') return null;
  const here = thisComputer();
  if (pairedElsewhere(status, w.workspace)) {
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
  const canStart =
    admin && (status.state === 'not_installed' || status.state === 'stopped' || status.state === 'error');

  const start = async () => {
    setBusy(true);
    try {
      // A code only the first time: once paired, krnld keeps its key.
      let code: string | undefined;
      if (status.state === 'not_installed') {
        const label = status.device || here.replace(/^this /, '');
        code = (await startPairing({ workspaceId: w.workspace._id, label })).code;
      }
      const s = await bridge.start(code, keepRunning, w.workspace._id);
      if (s) setStatus(s);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      const s = await bridge.stop();
      if (s) setStatus(s);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card variant="padded" className="text-base" aria-label={`Agents on ${here}`}>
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
            {busy && <Loader2 className="animate-spin" aria-hidden />}
            {status.state === 'not_installed' ? `Run agents on ${here}` : 'Start'}
          </Button>
        )}
        {admin && (going || status.state === 'error') && (
          <Button size="sm" variant={going ? 'secondary' : 'ghost'} onClick={() => void stop()} disabled={busy}>
            Stop
          </Button>
        )}
        {canStart && (
          <div className="flex items-center gap-2">
            <Checkbox
              id="local-runner-keep"
              checked={keepRunning}
              onCheckedChange={(c) => setKeepRunning(c === true)}
            />
            <Label htmlFor="local-runner-keep" className="text-sm font-normal">
              Start at login, and keep running when KRNL OS is closed
            </Label>
          </div>
        )}
      </div>
    </Card>
  );
}
