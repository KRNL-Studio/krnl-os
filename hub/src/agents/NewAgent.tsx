import { useMemo, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { NativeSelect } from '@/components/NativeSelect';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';

/** A named agent: standing instructions that run through a device's Claude
 *  Code or Codex, on that person's subscription. */
export function NewAgent({ onClose, onConnect }: { onClose: () => void; onConnect: () => void }) {
  const w = useWorkspace();
  const members = useQuery(api.members.list, { workspaceId: w.workspace._id });
  const create = useMutation(api.agents.createAgent);
  const hosts = useMemo(
    () => (members ?? []).filter((m) => m.member.kind === 'agent' && m.member.agent?.keyId && !m.member.agent.hostId),
    [members],
  );
  const [name, setName] = useState('');
  const [instructions, setInstructions] = useState('');
  const [hostId, setHostId] = useState('');
  const host = hostId || hosts.find((h) => h.status?.runner)?.member._id || hosts[0]?.member._id || '';

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await create({ workspaceId: w.workspace._id, name, instructions: instructions || undefined, hostId: host as Id<'members'> });
              toast.success(`${name} is ready. Mention it in chat or assign it an issue.`);
              onClose();
            } catch (err) {
              toast.error(errorText(err));
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>New agent</DialogTitle>
            <DialogDescription>
              Give it a name and standing instructions. When someone mentions it or assigns it an issue, it runs on a connected device through Claude Code or Codex, on that subscription.
            </DialogDescription>
          </DialogHeader>
          {members && !hosts.length ? (
            <div className="my-5 rounded-xl bg-muted/50 p-4 text-sm">
              <p className="font-medium">Connect a device first</p>
              <p className="mt-1 text-muted-foreground">An agent needs a machine with Claude Code or Codex to run on.</p>
              <Button type="button" size="sm" className="mt-3" onClick={onConnect}>Connect a device</Button>
            </div>
          ) : (
            <div className="my-5 space-y-4">
              <div className="space-y-2">
                <Label htmlFor="agent-name">Name</Label>
                <Input id="agent-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Scout, Editor, PM" autoFocus />
              </div>
              <div className="space-y-2">
                <Label htmlFor="agent-host">Runs on</Label>
                <NativeSelect
                  id="agent-host"
                  className="w-full"
                  value={host}
                  onChange={setHostId}
                  options={hosts.map((h) => ({ value: h.member._id, label: h.member.name + (h.status?.runner ? '' : ' (runner not on)') }))}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="agent-instructions">Standing instructions (optional)</Label>
                <Textarea id="agent-instructions" rows={4} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="e.g. You edit scripts for short explainer videos. Keep sentences short and concrete." />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!name.trim() || !host}>Create agent</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
