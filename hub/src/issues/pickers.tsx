import { useState } from 'react';
import { useQuery } from 'convex/react';
import { Check, UserRound } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Avatar } from '@/shell/Avatar';
import { useMentionables } from '@/chat/Composer';
import type { Candidate } from '@/chat/mentionPicker';
import { RunConfirm } from '@/chat/RunConfirm';
import { asksBeforeAssigning, skipAgents, skippedAgents } from '@/chat/confirmAgents';
import { useNoRun } from '@/agents/useRunAvailability';
import { cn } from '@/lib/utils';
import { PRIORITIES, PriorityIcon, STATUS, STATUSES, StatusIcon, priorityOf, type Status } from './meta';
import { rowAction } from '@/lib/labels';
import { Button } from '@/components/ui/button';

const trigger = 'inline-flex h-7 items-center gap-1.5 rounded-md px-1.5 text-base hover:bg-muted disabled:pointer-events-none aria-expanded:bg-muted';

/** `row` names the issue when the picker repeats down a list: "Status: Todo. Change status: LAU-1 Write the checklist". */
export function StatusPicker({ value, onChange, disabled, compact, row }: { value: Status; onChange: (s: Status) => void; disabled?: boolean; compact?: boolean; row?: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger disabled={disabled} className={trigger} aria-label={rowAction(`Status: ${STATUS[value].label}. Change status`, row)}>
        <StatusIcon status={value} />
        {!compact && <span>{STATUS[value].label}</span>}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-44">
        {STATUSES.map((s) => (
          <DropdownMenuItem key={s} onClick={() => onChange(s)}>
            <StatusIcon status={s} /> {STATUS[s].label}
            {s === value && <Check className="ml-auto" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function PriorityPicker({ value, onChange, disabled, compact, row }: { value: number; onChange: (p: number) => void; disabled?: boolean; compact?: boolean; row?: string }) {
  const level = priorityOf(value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger disabled={disabled} className={trigger} aria-label={rowAction(`Priority: ${PRIORITIES[level].label}. Change priority`, row)}>
        <PriorityIcon priority={level} />
        {!compact && <span>{PRIORITIES[level].label}</span>}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-44">
        {PRIORITIES.map((p) => (
          <DropdownMenuItem key={p.value} onClick={() => onChange(p.value)}>
            <PriorityIcon priority={p.value} /> {p.label}
            {p.value === level && <Check className="ml-auto" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Giving an issue to an agent starts a run of it, so picking one asks first (KOB-66), with the same
 *  "Don't ask again" as a mention. `onChange` is called only once that is confirmed. */
export function AssigneePicker({
  value,
  onChange,
  disabled,
  compact,
  projectId,
  folderId,
  row,
  askBeforeRun = true,
  label,
  runsFor,
}: {
  value: { _id: string; name: string; kind: 'human' | 'agent'; avatarUrl?: string } | undefined;
  /** The issue this picker is on, when it repeats down a list. */
  row?: string;
  onChange: (id: Id<'members'> | null) => void;
  disabled?: boolean;
  compact?: boolean;
  /** Where the issue is filed: only people and agents who can see it there are offered. */
  projectId?: Id<'projects'>;
  folderId?: Id<'folders'>;
  /** False when nothing starts on picking: a new issue asks when it is created. */
  askBeforeRun?: boolean;
  /** Shown on the trigger instead of the assignee, for many issues at once (KOB-52): nothing is ticked. */
  label?: string;
  /** How many runs picking this agent may start, for many issues at once: one per folder they are in, not counting
   *  ones it has already. None means nothing to ask. */
  runsFor?: (agentId: string) => number;
}) {
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState<{ agent: Candidate; open: boolean; n: number } | null>(null);
  const everyone = useMentionables();
  // Asked only while the menu is open, so a long issue list makes one query, not one per row.
  const allowed = useQuery(api.issues.assignable, open && projectId ? { projectId, folderId } : 'skip');
  const can = allowed ? new Set<string>(allowed) : null;
  const people = can ? everyone.filter((p) => can.has(p.id)) : projectId ? [] : everyone;
  // Also only while the menu is open; until it answers, picking an agent asks.
  const noRun = useNoRun(projectId, askBeforeRun && open);
  const pick = (p: Candidate) => {
    if (askBeforeRun && (runsFor?.(p.id) ?? 1) > 0 && asksBeforeAssigning(p, value?._id, skippedAgents(), noRun)) setAsking((a) => ({ agent: p, open: true, n: (a?.n ?? 0) + 1 }));
    else onChange(p.id as Id<'members'>);
  };
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        {label ? (
          <DropdownMenuTrigger disabled={disabled} render={<Button size="sm" variant="ghost" />}>
            {label}
          </DropdownMenuTrigger>
        ) : (
          <DropdownMenuTrigger disabled={disabled} className={cn(trigger, 'max-w-48')} aria-label={rowAction(value ? `Assigned to ${value.name}. Change assignee` : 'Unassigned. Assign someone', row)}>
            {value ? <Avatar name={value.name} url={value.avatarUrl} agent={value.kind === 'agent'} size={20} /> : <UserRound className="size-4 text-muted-foreground" />}
            {!compact && <span className={cn('truncate', !value && 'text-muted-foreground')}>{value?.name ?? 'Unassigned'}</span>}
          </DropdownMenuTrigger>
        )}
        <DropdownMenuContent align="start" className="max-h-80 w-56 overflow-y-auto">
          <DropdownMenuItem onClick={() => onChange(null)}>
            <UserRound className="text-muted-foreground" /> Unassigned
            {!value && !label && <Check className="ml-auto" />}
          </DropdownMenuItem>
          {projectId && open && allowed === undefined && <p className="px-2 py-1.5 text-xs text-muted-foreground">Checking who can see it…</p>}
          {people.map((p) => (
            <DropdownMenuItem key={p.id} onClick={() => pick(p)}>
              <Avatar name={p.name} url={p.avatarUrl} agent={p.kind === 'agent'} size={20} />
              <span className="truncate">{p.name}</span>
              {p.kind === 'agent' && <span className="text-xs text-muted-foreground">agent</span>}
              {value?._id === p.id && <Check className="ml-auto" />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {asking && (
        <RunConfirm
          key={asking.n}
          open={asking.open}
          agents={[asking.agent]}
          runsEach={runsFor?.(asking.agent.id)}
          confirmLabel="Assign"
          backLabel="Cancel"
          description={label ? 'Nothing changes until you confirm. Cancel leaves the issues as they are.' : `Nothing changes until you confirm. Cancel leaves the issue ${value ? `with ${value.name}` : 'unassigned'}.`}
          onBack={() => setAsking((a) => a && { ...a, open: false })}
          onConfirm={(dontAsk) => {
            skipAgents(dontAsk);
            setAsking((a) => a && { ...a, open: false });
            onChange(asking.agent.id as Id<'members'>);
          }}
        />
      )}
    </>
  );
}
