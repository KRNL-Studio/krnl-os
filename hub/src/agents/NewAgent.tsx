import { aiNameOn } from '@/lib/aiName';
import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { OptionSelect } from '@/components/OptionSelect';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';

/** A named agent: standing instructions that run through a device's Claude
 *  Code or Codex, on that person's subscription. */
export function NewAgent({ onClose, onConnect }: { onClose: () => void; onConnect: () => void }) {
  const w = useWorkspace();
  const members = useQuery(api.members.list, { workspaceId: w.workspace._id });
  const create = useMutation(api.agents.createAgent);
  const admin = isAdmin(w);
  const hosts = useMemo(
    () =>
      (members ?? []).filter(
        ({ member }) =>
          member.kind === 'agent' &&
          member.agent?.keyId &&
          !member.agent.hostId &&
          (admin || member.agent.createdBy === w.me._id),
      ),
    [members, admin, w.me._id],
  );
  const [name, setName] = useState('');
  const [instructions, setInstructions] = useState('');
  const [hostId, setHostId] = useState('');
  const noDevice =
    members && !hosts.length ? (admin ? 'Connect a device first' : 'Ask an admin to add the agent') : undefined;
  const host = hostId
    ? (hosts.find((h) => h.member._id === hostId)?.member._id ?? '')
    : hosts.find((h) => h.status?.runner)?.member._id || hosts[0]?.member._id || '';
  // One create at a time: a double click or a second Enter would ask again, and the second ask fails on the name
  // the first just took, with an error for an agent that was made.
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-guard size="md">
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (sending.current || !name.trim() || !host) return;
            sending.current = true;
            setBusy(true);
            try {
              await create({
                workspaceId: w.workspace._id,
                name,
                instructions: instructions || undefined,
                hostId: host,
              });
              toast.success(`${aiNameOn(name)} is ready`);
              onClose();
            } catch (err) {
              toast.error(errorText(err));
            } finally {
              sending.current = false;
              setBusy(false);
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>New agent</DialogTitle>
            <DialogDescription>
              It runs on a connected device when someone mentions it or assigns it an issue.
            </DialogDescription>
          </DialogHeader>
          {noDevice ? (
            <div className="flex items-center justify-between gap-3 py-2">
              <p className="text-base text-muted-foreground">{noDevice}</p>
              <Button
                why={admin ? undefined : 'Only admins can connect devices'}
                type="button"
                variant="ghost"
                size="sm"
                onClick={onConnect}
              >
                Connect a device
              </Button>
            </div>
          ) : (
            <div className="grid gap-4">
              <div className="grid gap-1.5">
                <Label htmlFor="agent-name">Name</Label>
                <Input
                  id="agent-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Scout, Editor, PM"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="agent-host">Runs on</Label>
                <OptionSelect
                  id="agent-host"
                  className="w-full"
                  value={host}
                  onChange={setHostId}
                  options={hosts.map((h) => ({
                    value: h.member._id,
                    label: aiNameOn(h.member.name) + (h.status?.runner ? '' : ' (runner not on)'),
                  }))}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="agent-instructions">Standing instructions (optional)</Label>
                <Textarea
                  id="agent-instructions"
                  rows={4}
                  value={instructions}
                  onChange={(e) => setInstructions(e.target.value)}
                  placeholder="You edit scripts for short explainer videos. Keep sentences short."
                />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" why={noDevice} disabled={!name.trim() || !host || busy}>
              Create agent
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
