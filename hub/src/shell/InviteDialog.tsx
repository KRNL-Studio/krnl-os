import { useState } from 'react';
import { useMutation } from 'convex/react';
import { Check, Copy } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/NativeSelect';
import { errorText } from '@/lib/errors';
import { PRESETS, type Perms } from './access';
import { PermsEditor } from './PermsEditor';
import { useWorkspace } from './workspace';

export function InviteDialog({
  open,
  onOpenChange,
  projectId: initialProject,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  projectId?: string;
}) {
  const w = useWorkspace();
  const createCode = useMutation(api.rooms.createCode);
  const [room, setRoom] = useState<string>(initialProject ?? 'workspace');
  const [perms, setPerms] = useState<Perms>(PRESETS[1].perms);
  const [uses, setUses] = useState('0');
  const [days, setDays] = useState('7');
  const [made, setMade] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<'code' | 'link' | null>(null);

  const reset = () => {
    setMade(null);
    setCopied(null);
  };

  const generate = async () => {
    setBusy(true);
    try {
      const r = await createCode({
        workspaceId: w.workspace._id,
        projectId: room === 'workspace' ? undefined : (room as Id<'projects'>),
        role: room === 'workspace' ? 'member' : 'guest',
        perms,
        maxUses: Number(uses) || undefined,
        expiresInDays: Number(days) || undefined,
      });
      setMade(r.display);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const link = made ? `${window.location.origin}/join/${made}` : '';
  const copy = async (what: 'code' | 'link') => {
    await navigator.clipboard.writeText(what === 'code' ? made! : link);
    setCopied(what);
    setTimeout(() => setCopied(null), 1500);
  };
  const roomName = room === 'workspace' ? w.workspace.name : w.projects.find((p) => p.project._id === room)?.project.name;

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) reset();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{made ? 'Room code ready' : 'Invite to a room'}</DialogTitle>
          <DialogDescription>
            {made
              ? `Anyone who enters this code joins ${roomName}. Share it however you like.`
              : 'Make a code. Whoever enters it gets in with the access you choose.'}
          </DialogDescription>
        </DialogHeader>

        {made ? (
          <div className="space-y-4 py-2">
            <div className="rounded-xl border bg-muted/50 py-6 text-center font-mono text-4xl font-semibold tracking-[0.2em]" aria-label={`Room code ${made.split('').join(' ')}`}>
              {made}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Button variant="outline" onClick={() => void copy('code')}>
                {copied === 'code' ? <Check /> : <Copy />} Copy code
              </Button>
              <Button variant="outline" onClick={() => void copy('link')}>
                {copied === 'link' ? <Check /> : <Copy />} Copy link
              </Button>
            </div>
            <p className="text-center text-xs text-muted-foreground" aria-live="polite">
              {copied ? 'Copied' : 'Manage and revoke codes in Settings → Room codes.'}
            </p>
          </div>
        ) : (
          <div className="space-y-5 py-2">
            <div className="space-y-2">
              <Label htmlFor="invite-room">Room</Label>
              <NativeSelect
                id="invite-room"
                className="w-full"
                value={room}
                onChange={setRoom}
                options={[
                  { value: 'workspace', label: `${w.workspace.name} (whole workspace)` },
                  ...w.projects.map((p) => ({ value: p.project._id, label: `${p.project.name} (project only)` })),
                ]}
              />
            </div>
            <PermsEditor idPrefix="invite" value={perms} onChange={setPerms} />
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="invite-uses">Can be used</Label>
                <NativeSelect
                  id="invite-uses"
                  className="w-full"
                  value={uses}
                  onChange={setUses}
                  options={[
                    { value: '1', label: 'Once' },
                    { value: '5', label: '5 times' },
                    { value: '25', label: '25 times' },
                    { value: '0', label: 'Unlimited' },
                  ]}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="invite-days">Expires</Label>
                <NativeSelect
                  id="invite-days"
                  className="w-full"
                  value={days}
                  onChange={setDays}
                  options={[
                    { value: '1', label: 'In a day' },
                    { value: '7', label: 'In a week' },
                    { value: '30', label: 'In 30 days' },
                    { value: '0', label: 'Never' },
                  ]}
                />
              </div>
            </div>
          </div>
        )}

        <DialogFooter>
          {made ? (
            <>
              <Button variant="ghost" onClick={reset}>Make another</Button>
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button onClick={() => void generate()} disabled={busy}>{busy ? 'Making…' : 'Make code'}</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
