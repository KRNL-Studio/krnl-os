import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Check, CircleAlert, Copy, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PermsEditor } from '@/shell/PermsEditor';
import { PRESETS, type Perms } from '@/shell/access';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';

// The agent API is served from this origin.
const SITE = import.meta.env.VITE_ATLAS_API_URL || window.location.origin;

function Copyable({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="relative">
      <pre className="overflow-x-auto rounded-md border bg-muted/50 p-3 pr-12 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all" aria-label={label}>
        {text}
      </pre>
      <Button
        variant="ghost"
        size="icon-sm"
        className="absolute top-1.5 right-1.5"
        aria-label={`Copy ${label}`}
        onClick={() => {
          void navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        }}
      >
        {done ? <Check /> : <Copy />}
      </Button>
    </div>
  );
}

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
  const origin = window.location.origin;
  const command = !pairing
    ? ''
    : os === 'windows'
      ? `& ([scriptblock]::Create((irm ${origin}/agent/setup.ps1))) ${origin} ${SITE} ${pairing.code}`
      : `curl -fsSL ${origin}/agent/setup.sh | sh -s -- ${origin} ${SITE} ${pairing.code}`;
  const connected = status?.state === 'connected';

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{connected ? `${status.device} is connected` : pairing ? 'Run this on the device' : 'Connect a device'}</DialogTitle>
          <DialogDescription>
            {pairing
              ? 'Paste it into a terminal on the machine. It finds Claude Code and Codex, links this workspace, and keeps a small runner on so an @mention starts a fresh agent run. Only orchestrator sessions need a board watcher.'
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
            <Copyable text={command} label="setup command" />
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
                    {f.ready ? <Check className="size-4 text-emerald-600" aria-hidden /> : <CircleAlert className="size-4 text-amber-600" aria-hidden />}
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
              Needs Node 18+ and at least one of{' '}
              <a className="underline" href="https://claude.com/product/claude-code" target="_blank" rel="noreferrer">Claude Code</a> or{' '}
              <a className="underline" href="https://developers.openai.com/codex/cli" target="_blank" rel="noreferrer">Codex</a>, signed in.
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
