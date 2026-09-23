import { useState } from 'react';
import { useMutation } from 'convex/react';
import { Check, Copy } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PermsEditor } from '@/shell/PermsEditor';
import { PRESETS, type Perms } from '@/shell/access';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';

const SITE = import.meta.env.VITE_CONVEX_SITE_URL as string;

function Copyable({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="relative">
      <pre className="max-h-56 overflow-auto rounded-md border bg-muted/50 p-3 pr-12 font-mono text-xs leading-relaxed whitespace-pre-wrap" aria-label={label}>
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

/** Make a key for a device and show exactly how to wire it up. */
export function ConnectDevice({ onClose }: { onClose: () => void }) {
  const w = useWorkspace();
  const create = useMutation(api.keys.create);
  const [label, setLabel] = useState('');
  const [perms, setPerms] = useState<Perms>(PRESETS[0].perms);
  const [key, setKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const device = label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'device';
  const origin = window.location.origin;

  const config = key
    ? JSON.stringify(
        {
          url: SITE,
          key,
          device,
          agent: `claude-code@${device}`,
          agents: { 'claude-code': { cmd: ['claude', '-p', '{prompt}', '--permission-mode', 'acceptEdits'] }, codex: { cmd: ['codex', 'exec', '--full-auto', '{prompt}'] } },
          dirs: { default: '~/code' },
          maxConcurrent: 1,
          timeoutMinutes: 60,
        },
        null,
        2,
      )
    : '';

  const setup = [
    'mkdir -p ~/.atlas && cd ~/.atlas',
    `curl -fsSLO ${origin}/agent/atlas-mcp.mjs -O ${origin}/agent/atlas-runner.mjs -O ${origin}/agent/install.sh`,
    '# paste the config below into ~/.atlas/agent.json, then:',
    'chmod 600 ~/.atlas/agent.json',
    'claude mcp add --scope user atlas -- node ~/.atlas/atlas-mcp.mjs',
    'codex mcp add atlas -- node ~/.atlas/atlas-mcp.mjs',
    'sh ~/.atlas/install.sh   # keeps the runner on, so agents here can be started from Atlas',
  ].join('\n');

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{key ? 'Set up this device' : 'Connect a device'}</DialogTitle>
          <DialogDescription>
            {key
              ? 'Copy the key now: it is shown once. Agents on this device check in with it under their own names, like claude-code@' + device + '.'
              : 'A key lets Claude Code, Codex or any MCP client on one machine work in this workspace, and lets its runner start them when someone asks.'}
          </DialogDescription>
        </DialogHeader>
        {!key ? (
          <div className="space-y-5 py-2">
            <div className="space-y-2">
              <Label htmlFor="device-name">Device name</Label>
              <Input id="device-name" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. MacBook, rog, office-linux" autoFocus />
            </div>
            <PermsEditor idPrefix="key" value={perms} onChange={setPerms} />
            <p className="text-xs text-muted-foreground">Agents using this key get this access across the workspace. Narrow it per agent later in Settings.</p>
          </div>
        ) : (
          <div className="space-y-4 py-2">
            <div className="space-y-1.5">
              <p className="text-sm font-medium">1. In a terminal on {label || 'the device'}</p>
              <Copyable text={setup} label="setup commands" />
            </div>
            <div className="space-y-1.5">
              <p className="text-sm font-medium">2. ~/.atlas/agent.json</p>
              <Copyable text={config} label="config file" />
              <p className="text-xs text-muted-foreground">
                <b>agents</b> are the command lines the runner may start; <b>dirs</b> are the only folders runs may work in. The permission flags are yours to choose.
              </p>
            </div>
          </div>
        )}
        <DialogFooter>
          {key ? (
            <Button onClick={onClose}>Done</Button>
          ) : (
            <>
              <Button variant="ghost" onClick={onClose}>Cancel</Button>
              <Button
                disabled={!label.trim() || busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const r = await create({ workspaceId: w.workspace._id, label, perms });
                    setKey(r.key);
                  } catch (e) {
                    toast.error(errorText(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Make key
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
