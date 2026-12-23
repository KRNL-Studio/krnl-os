import { aiNameOn } from '@/lib/aiName';
import { useMemo, useRef, useState } from 'react';
import { useAction, useQuery } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { OptionSelect } from '@/components/OptionSelect';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { agentState } from './model';
import { useQuotaClock, useRunAvailability } from './useRunAvailability';

/** Start a local agent on its device with a prompt. Cloud agents are mentioned instead. */
export function SummonDialog({
  agentId,
  issueId,
  projectId,
  defaultPrompt = '',
  target,
  onClose,
}: {
  agentId?: Id<'members'>;
  issueId?: Id<'issues'>;
  projectId?: Id<'projects'>;
  defaultPrompt?: string;
  target?: { context: string; agents: string[] };
  onClose: () => void;
}) {
  const w = useWorkspace();
  const members = useQuery(api.members.list, { workspaceId: w.workspace._id });
  const start = useAction(api.runs.start);
  // Locked from the first press until the request settles: a second press (or a retry) must not queue a second run.
  const sending = useRef(false);
  const [queuing, setQueuing] = useState(false);
  const availability = useRunAvailability();
  const now = useQuotaClock() * 60_000;
  const startable = useMemo(
    () =>
      (members ?? []).filter(
        (m) =>
          m.member.kind === 'agent' &&
          agentState(m, now).summonable &&
          (!target || target.agents.includes(m.member._id)),
      ),
    [members, now, target],
  );
  const [who, setWho] = useState<string>(agentId ?? '');
  const [project, setProject] = useState<string>(projectId ?? '');
  const [prompt, setPrompt] = useState(defaultPrompt);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const chosen =
    (startable.some((m) => m.member._id === who) && who) ||
    startable.find((m) => availability?.find((a) => a.agentId === m.member._id)?.access.allowed)?.member._id ||
    startable.find((m) => availability?.find((a) => a.agentId === m.member._id)?.access.canRequest)?.member._id ||
    startable[0]?.member._id ||
    '';
  const access = availability?.find((a) => a.agentId === chosen)?.access;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-guard size="md" initialFocus={promptInput}>
        <DialogHeader>
          <DialogTitle>{access?.canRequest ? 'Request a run' : 'Start a run'}</DialogTitle>
          <DialogDescription>
            {access?.canRequest
              ? 'You can withdraw your request on the Agents page.'
              : 'It starts on its device and reports back in chat.'}
          </DialogDescription>
        </DialogHeader>
        {members && !startable.length ? (
          <p className="py-2 text-base text-muted-foreground">
            No agent can be started now. Turn on a device's runner first.
          </p>
        ) : (
          <div className="grid gap-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="run-agent">Agent</Label>
                <OptionSelect
                  id="run-agent"
                  className="w-full"
                  value={chosen}
                  onChange={setWho}
                  options={startable.map((m) => ({
                    value: m.member._id,
                    label: `${aiNameOn(m.member.name)}${agentState(m, now).online ? '' : ' (offline, runs when back)'}`,
                  }))}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="run-project">Project</Label>
                <OptionSelect
                  id="run-project"
                  className="w-full"
                  value={project}
                  onChange={setProject}
                  disabled={!!issueId || !!target}
                  options={[
                    { value: '', label: 'None' },
                    ...w.projects.map((p) => ({ value: p.project._id, label: p.project.name })),
                  ]}
                />
              </div>
            </div>
            {access?.reason && (
              <p role="status" className="text-base text-muted-foreground">
                {access.reason}
              </p>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor="run-prompt">What should it do?</Label>
              {target && <p className="text-sm text-muted-foreground">{target.context}</p>}
              <Textarea
                ref={promptInput}
                id="run-prompt"
                rows={6}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Read the launch brief and draft the landing page copy as a doc."
              />
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            requiresServer
            variant="primary"
            disabled={!chosen || !prompt.trim() || (!access?.allowed && !access?.canRequest) || queuing}
            onClick={async () => {
              if (sending.current) return;
              sending.current = true;
              setQueuing(true);
              try {
                const result = await start({
                  agentId: chosen as Id<'members'>,
                  prompt: target ? target.context + '\n' + prompt : prompt,
                  issueId,
                  projectId: (project || undefined) as Id<'projects'> | undefined,
                });
                toast.success(
                  typeof result === 'string' ? 'Run queued' : 'Waiting for the device owner to send your request',
                );
                onClose();
              } catch (e) {
                toast.error(errorText(e));
              } finally {
                sending.current = false;
                setQueuing(false);
              }
            }}
          >
            {access?.canRequest ? 'Request' : 'Start'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
