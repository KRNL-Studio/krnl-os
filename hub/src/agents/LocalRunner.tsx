import { useEffect, useState } from 'react';
import { useMutation } from 'convex/react';
import { Laptop, LoaderCircle } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { List, ListRow } from '@/components/ui/list-row';
import { PageSection } from '@/shell/PageHeader';
import { SettingsGroup, SettingsRow } from '@/pages/SettingsSection';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { useHomesContext } from '@/homes/context';
import { LOCAL_HOME_ID } from '@/homes/types';
import { describeStatus, localRunnerBridge, pairedElsewhere, thisComputer, type LocalRunnerBridge, type LocalRunnerStatus } from './localRunnerBridge';

// How often the app is asked what krnld is doing.
const POLL_MS = 3000;

/*
 * "Agents on this Mac": the desktop app pairs krnld with this workspace and runs it, with one click, and shows what
 * krnld says it is doing. In Settings > Devices it is a settings group (docs/design/kernel-ui-spec.md 7, Settings):
 * one row with the state as a word and Start or Stop on the right, and a Start at login switch. On the Agents page it
 * is one two-line row in its own section, with Start at login in the row's menu. It renders nothing outside the
 * desktop app, in an app without the commands or without krnld, and inside a remote home: the app's krnld belongs to
 * its own core, the Local home.
 */
export function LocalRunner({ bridge, layout = 'settings' }: { bridge?: LocalRunnerBridge | null; layout?: 'settings' | 'page' }) {
  const homes = useHomesContext();
  if (homes && homes.home.id !== LOCAL_HOME_ID) return null;
  return <LocalRunnerView bridge={bridge} layout={layout} />;
}

function LocalRunnerView({ bridge: given, layout }: { bridge?: LocalRunnerBridge | null; layout: 'settings' | 'page' }) {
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
  const title = `Agents on ${here}`;
  const elsewhere = pairedElsewhere(status, w.workspace);
  const where = status.workspace || 'another workspace';
  const said = describeStatus(status);
  const going = status.state === 'starting' || status.state === 'idle' || status.state === 'running';
  const canStart = !elsewhere && admin && (status.state === 'not_installed' || status.state === 'stopped' || status.state === 'error');
  const canStop = !elsewhere && admin && (going || status.state === 'error');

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

  const word = (
    <span data-testid="local-runner-state" className={cn('text-xs whitespace-nowrap', status.state === 'error' && !elsewhere ? 'text-danger-fg' : 'text-subtle-foreground')}>
      {elsewhere ? `Paired with ${where}` : said.label}
    </span>
  );
  const detail = (
    <span role="status" className={cn(status.state === 'error' && !elsewhere && 'text-danger-fg')}>
      {elsewhere ? `krnld on ${here} runs agents for ${where}. Open ${where} to see what it is doing, or connect a device here.` : said.detail}
      {!elsewhere && status.device && layout === 'settings' ? ` As ${status.device}.` : ''}
    </span>
  );
  const buttons = (
    <>
      {canStart && (
        <Button size="sm" variant="secondary" onClick={() => void start()} disabled={busy}>
          {busy && <LoaderCircle className="animate-spin" aria-hidden />}
          {status.state === 'not_installed' ? `Run agents on ${here}` : 'Start'}
        </Button>
      )}
      {canStop && (
        <Button size="sm" variant="ghost" onClick={() => void stop()} disabled={busy}>
          Stop
        </Button>
      )}
    </>
  );

  if (layout === 'page') {
    return (
      <PageSection title={`On ${here}`}>
        <List aria-label={title} density="two-line" columns={['24px']}>
          <ListRow
            title={title}
            titleWeight={500}
            secondary={detail}
            lead={[<Laptop key="i" className="size-4 text-faint-foreground" aria-hidden />]}
            persistentActions={
              <span className="flex items-center gap-2">
                {word}
                {buttons}
              </span>
            }
            menuLabel={`Actions for agents on ${here}`}
            menu={
              canStart
                ? [{ id: 'keep', label: 'Start at login', checked: keepRunning, onSelect: () => setKeepRunning((k) => !k) }]
                : undefined
            }
          />
        </List>
      </PageSection>
    );
  }

  return (
    <SettingsGroup title={`On ${here}`}>
      <SettingsRow title={title} description={detail} wide>
        {word}
        {buttons}
      </SettingsRow>
      {canStart && (
        <SettingsRow title="Start at login" description="And keep running when KRNL OS is closed" htmlFor="local-runner-keep">
          <Switch id="local-runner-keep" checked={keepRunning} onCheckedChange={(c) => setKeepRunning(c === true)} />
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}
