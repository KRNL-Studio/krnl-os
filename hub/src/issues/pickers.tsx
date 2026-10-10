import { Check, UserRound } from 'lucide-react';
import type { Id } from '../../convex/_generated/dataModel';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Avatar } from '@/shell/Avatar';
import { useMentionables } from '@/chat/Composer';
import { cn } from '@/lib/utils';
import { PRIORITIES, PriorityIcon, STATUS, STATUSES, StatusIcon, priorityOf, type Status } from './meta';

const trigger = 'inline-flex h-7 items-center gap-1.5 rounded-md px-1.5 text-base hover:bg-muted disabled:pointer-events-none aria-expanded:bg-muted';

export function StatusPicker({ value, onChange, disabled, compact }: { value: Status; onChange: (s: Status) => void; disabled?: boolean; compact?: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger disabled={disabled} className={trigger} aria-label={`Status: ${STATUS[value].label}. Change status`}>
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

export function PriorityPicker({ value, onChange, disabled, compact }: { value: number; onChange: (p: number) => void; disabled?: boolean; compact?: boolean }) {
  const level = priorityOf(value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger disabled={disabled} className={trigger} aria-label={`Priority: ${PRIORITIES[level].label}. Change priority`}>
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

export function AssigneePicker({
  value,
  onChange,
  disabled,
  compact,
}: {
  value: { _id: string; name: string; kind: 'human' | 'agent'; avatarUrl?: string } | undefined;
  onChange: (id: Id<'members'> | null) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const people = useMentionables();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger disabled={disabled} className={cn(trigger, 'max-w-48')} aria-label={value ? `Assigned to ${value.name}. Change assignee` : 'Unassigned. Assign someone'}>
        {value ? <Avatar name={value.name} url={value.avatarUrl} agent={value.kind === 'agent'} size={20} /> : <UserRound className="size-4 text-muted-foreground" />}
        {!compact && <span className={cn('truncate', !value && 'text-muted-foreground')}>{value?.name ?? 'Unassigned'}</span>}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-80 w-56 overflow-y-auto">
        <DropdownMenuItem onClick={() => onChange(null)}>
          <UserRound className="text-muted-foreground" /> Unassigned
          {!value && <Check className="ml-auto" />}
        </DropdownMenuItem>
        {people.map((p) => (
          <DropdownMenuItem key={p.id} onClick={() => onChange(p.id as Id<'members'>)}>
            <Avatar name={p.name} url={p.avatarUrl} agent={p.kind === 'agent'} size={20} />
            <span className="truncate">{p.name}</span>
            {p.kind === 'agent' && <span className="text-xs text-muted-foreground">agent</span>}
            {value?._id === p.id && <Check className="ml-auto" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
