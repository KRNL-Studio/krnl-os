import { useRef, useState } from 'react';
import { useServerReason } from '@/components/serverAction';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { composing } from '@/lib/keys';
import { aiName } from '@/lib/aiName';
import { agentDevice, type Candidate } from './mentionPicker';
import { useRunAvailability } from '@/agents/useRunAvailability';

/** A message that mentions an agent, or an issue assigned to one, starts a run of it on that agent's
 *  device. This says so before anything is sent or saved, naming each agent and where it runs.
 *
 *  Focus starts on the confirm button, so Enter confirms (the Enter that sent the message is already
 *  spent, and a held key repeating is ignored). Escape and the back button close it with nothing
 *  changed. Ticking "Don't ask again for this agent" counts only if it is then confirmed. */
export function RunConfirm({
  open,
  agents,
  confirmLabel,
  backLabel = 'Back to message',
  description = 'Nothing is sent until you confirm. Back keeps your message as it is.',
  runsEach,
  onConfirm,
  onBack,
}: {
  open: boolean;
  agents: Candidate[];
  /** Runs each agent may start, for issues given at once (KOB-52): one per folder. An issue that cannot be changed,
   *  or that the agent cannot see, starts none, so this is said as "at most". */
  runsEach?: number;
  /** What confirming does: "Send", "Save", "Assign" or "Create". */
  confirmLabel: string;
  backLabel?: string;
  description?: string;
  onConfirm: (dontAskAgain: string[]) => void;
  onBack: () => void;
}) {
  const [quiet, setQuiet] = useState<Set<string>>(new Set());
  const confirmButton = useRef<HTMLButtonElement>(null);
  // Where each agent runs: a named agent's device is its host's, which its name does not say.
  const availability = useRunAvailability();
  const reason = useServerReason();
  const confirm = () => !reason && onConfirm(agents.filter((a) => quiet.has(a.id)).map((a) => a.id));
  const each = runsEach ?? 1;
  const runs = agents.length * each;
  const upTo = each > 1 ? 'up to ' : '';

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onBack()}>
      <DialogContent
        data-guard
        initialFocus={confirmButton}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || composing(e)) return;
          // Enter on Back or Close does what those buttons say; anywhere else it confirms.
          if ((e.target as HTMLElement).closest('[data-run-back], [data-slot="dialog-close"]')) return;
          e.preventDefault();
          if (!e.repeat) confirm();
        }}
      >
        <DialogHeader>
          <DialogTitle>{runs > 1 ? `Start ${upTo}${runs} runs?` : 'Start a run?'}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <ul className="space-y-3">
          {agents.map((a) => {
            const device = availability?.find((x) => x.agentId === a.id)?.device ?? agentDevice(a.name);
            const own = aiName(a.name);
            return (
              <li key={a.id} className="space-y-1.5">
                <p>
                  This starts{' '}
                  {runsEach === undefined ? 'a run' : each > 1 ? `up to ${each} runs` : 'at most one run'} of{' '}
                  <b className="font-medium text-foreground">{own}</b>
                  {device && (
                    <>
                      {' '}on <b className="font-medium text-foreground">{device}</b>
                    </>
                  )}
                  {each > 1 && ', one for each folder the issues are in'}.
                </p>
                <label className="flex cursor-default items-center gap-2 text-sm text-muted-foreground">
                  <Checkbox
                    checked={quiet.has(a.id)}
                    onCheckedChange={(on) =>
                      setQuiet((set) => {
                        const next = new Set(set);
                        if (on) next.add(a.id);
                        else next.delete(a.id);
                        return next;
                      })
                    }
                  />
                  <span>
                    Don’t ask again for this agent<span className="sr-only"> ({own})</span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
        <DialogFooter>
          <Button type="button" variant="ghost" data-run-back onClick={onBack}>
            {backLabel}
          </Button>
          <Button requiresServer ref={confirmButton} type="button" variant="primary" onClick={confirm}>
            {confirmLabel} and start {runs > 1 ? `${upTo}${runs} runs` : 'run'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
