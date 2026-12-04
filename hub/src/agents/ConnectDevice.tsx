import { useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Check, CircleAlert, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Copyable } from '@/components/Copyable';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PermsEditor } from '@/shell/PermsEditor';
import { PRESETS, type Perms } from '@/shell/access';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { fetchKitKey, krnldPairCommand, setupCommand, setupCommandState } from './setupCommand';

// The agent API is served from this origin.
const SITE = import.meta.env.VITE_ATLAS_API_URL || window.location.origin;

/** Connect a machine in one command. Its agents run on the Claude Code and
 *  Codex installed there, signed in with that person's own subscription. */
export function ConnectDevice({ onClose }: { onClose: () => void }) {
  const w = useWorkspace();
  const start = useMutation(api.keys.startPairing);
  const [label, setLabel] = useState('');
  const [perms, setPerms] = useState<Perms>(PRESETS[0].perms);
  const [pairing, setPairing] = useState<{ id: Id<'pairings'>; code: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [os, setOs] = useState<'unix' | 'windows'>(/Windows/i.test(navigator.userAgent) ? 'windows' : 'unix');
  const status = useQuery(api.keys.pairing, pairing ? { pairingId: pairing.id } : 'skip');
  // KRNL OS on this computer vouches for the kit it ships with a key of its own; the command carries it.
  // Undefined while it is being asked for; the command waits for it on this computer.
  const [kitKey, setKitKey] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void fetchKitKey(window.location.origin).then((k) => live && setKitKey(k));
    return () => {
      live = false;
    };
  }, []);
  const commandState = setupCommandState(window.location.origin, kitKey);
  const command = pairing ? setupCommand({ origin: window.location.origin, api: SITE, code: pairing.code, os, kitKey }) : '';
  const connected = status?.state === 'connected';
  // krnld, the runner, first; the device kit for machines krnld has no build for.
  const krnld = pairing ? krnldPairCommand({ api: SITE, code: pairing.code, os }) : null;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{connected ? `${status.device} is connected` : pairing ? 'Run this on the device' : 'Connect a device'}</DialogTitle>
          <DialogDescription>
            {pairing
              ? 'Run it in a terminal on the machine. It finds Claude Code and Codex, links this workspace, and keeps the runner on so an @mention starts a fresh agent run. Only orchestrator sessions need a board watcher.'
              : 'Agents run on your own machines through Claude Code and Codex, signed in with your own subscription. KRNL OS never needs an API key.'}
          </DialogDescription>
        </DialogHeader>
        {!pairing ? (
          <div className="space-y-5 py-2">
            <div className="space-y-2">
              <Label htmlFor="device-name">Device name</Label>
              <Input id="device-name" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. MacBook, rog, office-linux" />
            </div>
            <PermsEditor idPrefix="key" value={perms} onChange={setPerms} />
            <p className="text-xs text-muted-foreground">Agents on this device get this access across the workspace. Narrow it per agent later in Settings.</p>
          </div>
        ) : (
          <div className="space-y-4 py-2">
            <div className="flex gap-1" role="group" aria-label="Device's system">
              {(
                [
                  ['unix', 'macOS or Linux'],
                  ['windows', 'Windows (PowerShell)'],
                ] as const
              ).map(([k, label]) => (
                <Button key={k} size="xs" variant={os === k ? 'secondary' : 'ghost'} aria-pressed={os === k} onClick={() => setOs(k)}>
                  {label}
                </Button>
              ))}
            </div>
            {krnld && (
              <div className="space-y-2">
                <p className="text-sm font-medium">With krnld, the KRNL OS runner</p>
                <Copyable text={krnld} label="krnld command" />
                <p className="text-xs text-muted-foreground">
                  For a Mac or Linux machine with krnld on it. To put krnld on another machine, run{' '}
                  <code className="font-mono">krnld install --ssh &lt;machine&gt;</code> from one that has it. On the
                  computer running the KRNL OS app, use Agents on this computer on the Agents page instead.
                </p>
                <p className="pt-2 text-sm font-medium">No krnld for this machine? Use the device kit</p>
              </div>
            )}
            {!krnld && (
              <p className="text-xs text-muted-foreground">krnld has no Windows build yet, so Windows uses the device kit.</p>
            )}
            {commandState === 'ready' ? (
              <Copyable text={command} label="setup command" />
            ) : commandState === 'loading' ? (
              <p className="flex items-center gap-2 text-base text-muted-foreground" role="status">
                <Loader2 className="size-4 animate-spin" aria-hidden /> Getting the setup command…
              </p>
            ) : (
              <p className="text-base text-destructive" role="status">
                This copy of KRNL OS cannot vouch for its device kit, so a device cannot check what it installs. Update
                KRNL OS, then connect again.
              </p>
            )}
            {!status || status.state === 'waiting' ? (
              <p className="flex items-center gap-2 text-base text-muted-foreground" role="status">
                <Loader2 className="size-4 animate-spin" aria-hidden /> Waiting for the device… the code works once, for 15 minutes.
              </p>
            ) : status.state === 'expired' ? (
              <p className="text-base text-destructive" role="status">This code expired. Close this and connect again.</p>
            ) : (
              <ul className="space-y-1.5 text-base" role="status" aria-label="What the device found">
                {status.found.map((f) => (
                  <li key={f.name} className="flex items-center gap-2">
                    {f.ready ? <Check className="size-4 text-success-fg" aria-hidden /> : <CircleAlert className="size-4 text-warning-fg" aria-hidden />}
                    <span className="font-medium">{f.name}@{status.device}</span>
                    <span className="text-muted-foreground">
                      {f.note}
                      {!f.ready && f.note?.startsWith('run:') && ' on the device, then it is ready'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className="text-xs text-muted-foreground">
              Both need at least one of{' '}
              <a className="underline" href="https://claude.com/product/claude-code" target="_blank" rel="noreferrer">Claude Code</a> or{' '}
              <a className="underline" href="https://developers.openai.com/codex/cli" target="_blank" rel="noreferrer">Codex</a>, signed in. The device kit also needs Node 18+.
            </p>
          </div>
        )}
        <DialogFooter>
          {pairing ? (
            <Button onClick={onClose} variant={connected ? 'default' : 'ghost'}>{connected ? 'Done' : 'Close'}</Button>
          ) : (
            <>
              <Button variant="ghost" onClick={onClose}>Cancel</Button>
              <Button
                disabled={!label.trim() || busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const r = await start({ workspaceId: w.workspace._id, label, perms });
                    setPairing({ id: r.pairingId, code: r.code });
                  } catch (e) {
                    toast.error(errorText(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Get setup command
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
