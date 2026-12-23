import { useServerReason } from '@/components/serverAction';
import { useMoveIssues } from '@/issues/optimistic';
import { useId, useRef, useState } from 'react';
import { ArrowRightLeft, CalendarDays, CircleDashed, SignalHigh, Tag } from 'lucide-react';
import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import type { FunctionArgs, FunctionReturnType } from 'convex/server';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Calendar } from '@/components/DateField';
import { OptionSelect } from '@/components/OptionSelect';
import { SelectionBar } from '@/components/SelectionBar';
import { useIsMobile } from '@/hooks/use-mobile';
import { useWorkspace } from '@/shell/workspace';
import { useFolders } from '@/folders/model';
import { skippedText } from '@/lib/selection';
import { errorText } from '@/lib/errors';
import { BULK_JOB_MAX, BULK_MAX, MOVE_MAX } from '../../shared/bulk';
import { Dots } from './Dots';
import { PRIORITIES, PriorityIcon, STATUS, STATUSES } from './meta';
import { AssigneePicker } from './pickers';

type Change = Omit<FunctionArgs<typeof api.issueBulk.update>, 'workspaceId' | 'issueIds'>;
type Undo = FunctionReturnType<typeof api.issueBulk.update>['undo'];
type Skipped = FunctionReturnType<typeof api.issueBulk.update>['skipped'];
type Checked = { id: Id<'issues'>; key: string; folderId?: Id<'folders'>; assigneeId?: Id<'members'> };

const issues = (n: number) => `${n.toLocaleString('en-IN')} ${n === 1 ? 'issue' : 'issues'}`;

/** Which issues were skipped and why, by their keys: "LAU-3, LAU-9: you can’t edit it". */
const skippedIssues = (skipped: Skipped, keys: Map<string, string>) =>
  skippedText(skipped, (s) => keys.get(s.issueId) ?? 'one');

/** Acts on the checked issues of a list or board at once (KOB-52): status, priority, assignee, due date, labels, or a
 *  move to another project. Each change says what it did and what it skipped, and can be undone, except a move.
 *  One change is one call, so its notices and agent runs are grouped once. More than BULK_MAX issues go through a
 *  background job (useBulkJob), which groups them once too. */
export function IssueBulkBar({
  projectId,
  checked,
  labels,
  matching,
  onSelectAll,
  onJob,
  onClear,
}: {
  projectId: Id<'projects'>;
  checked: Checked[];
  /** The labels issues in this project use, to offer as you type. */
  labels: string[];
  /** How many issues the list shows, and how to select them all. */
  matching: number;
  onSelectAll: () => void;
  /** A change too big for one call has started in the background. */
  onJob: (jobId: Id<'issueBulkJobs'>) => void;
  onClear: () => void;
}) {
  const reason = useServerReason();
  const w = useWorkspace();
  const phone = useIsMobile();
  const update = useMutation(api.issueBulk.update);
  const start = useMutation(api.issueBulk.start);
  const undo = useMutation(api.issueBulk.undo);
  const move = useMoveIssues();
  const [working, setWorking] = useState(false);
  // One change at a time: a second click before the first answers would send it twice, with two Undos.
  const inFlight = useRef(false);
  const tooMany = checked.length > BULK_JOB_MAX;
  const busy = working || tooMany;
  const keys = new Map<string, string>(checked.map((c) => [c.id, c.key]));
  const issueIds = checked.map((c) => c.id);
  // An agent given issues in several folders starts a run in each (lib/agentHooks.ts, onAgentGivenIssues). One it
  // has already starts none.
  const runsFor = (agentId: string) =>
    new Set(checked.filter((c) => c.assigneeId !== agentId).map((c) => c.folderId ?? '')).size;

  const putBack = async (items: Undo) => {
    const { kept, skipped } = await undo({ workspaceId: w.workspace._id, items });
    const later = kept ? ` ${kept} later ${kept === 1 ? 'change' : 'changes'} kept.` : '';
    toast.success(`Undone.${later}`, skipped.length ? { description: skippedIssues(skipped, keys) } : undefined);
  };

  const run = async (change: Change) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setWorking(true);
    try {
      if (issueIds.length > BULK_MAX) return onJob(await start({ workspaceId: w.workspace._id, issueIds, ...change }));
      const { updated, skipped, undo: items } = await update({ workspaceId: w.workspace._id, issueIds, ...change });
      if (!updated && !skipped.length) return;
      const title = skipped.length
        ? `Updated ${issues(updated)}, skipped ${skipped.length}`
        : `Updated ${issues(updated)}`;
      toast.success(title, {
        description: skipped.length ? skippedIssues(skipped, keys) : undefined,
        action: items.length
          ? { label: 'Undo', onClick: () => void putBack(items).catch((e) => toast.error(errorText(e))) }
          : undefined,
      });
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      inFlight.current = false;
      setWorking(false);
    }
  };

  const moveTo = async (target: Id<'projects'>, folderId: Id<'folders'> | undefined) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setWorking(true);
    const name = w.projects.find((p) => p.project._id === target)?.project.name ?? 'the project';
    // A hundred a call (MOVE_MAX). A move sends no notices, so splitting it changes nothing anyone is told.
    const moved: { issueId: Id<'issues'>; key: string }[] = [];
    const skipped: Awaited<ReturnType<typeof move>>['skipped'] = [];
    try {
      for (let i = 0; i < issueIds.length; i += MOVE_MAX) {
        const part = await move({ issueIds: issueIds.slice(i, i + MOVE_MAX), projectId: target, folderId });
        moved.push(...part.moved);
        skipped.push(...part.skipped);
      }
      if (moved.length) onClear();
      if (!moved.length && !skipped.length) return;
      const title = `Moved ${issues(moved.length)} to ${name}${skipped.length ? `, skipped ${skipped.length}` : ''}`;
      toast.success(title, skipped.length ? { description: skippedIssues(skipped, keys) } : undefined);
    } catch (e) {
      // Those moved before a call failed stay moved, and the person is told so, with what was skipped. The rest stay
      // selected (moved ones leave this list), to try again.
      if (!moved.length && !skipped.length) toast.error(errorText(e));
      else
        toast.error(
          `Moved ${issues(moved.length)} to ${name}${skipped.length ? `, skipped ${skipped.length}` : ''}, then stopped`,
          {
            description: [errorText(e), skipped.length ? skippedIssues(skipped, keys) : ''].filter(Boolean).join(' '),
          },
        );
    } finally {
      inFlight.current = false;
      setWorking(false);
    }
  };

  return (
    <SelectionBar count={checked.length} label="Selected issues" onClear={onClear}>
      {tooMany && (
        <span className="text-xs text-muted-foreground">
          Select at most {BULK_JOB_MAX.toLocaleString('en-IN')} to change them at once
        </span>
      )}
      {matching > checked.length && (
        <Button size="sm" variant="ghost" aria-label={phone ? `Select all (${matching.toLocaleString('en-IN')})` : undefined} onClick={onSelectAll}>
          {phone ? 'All' : 'Select all'} ({matching.toLocaleString('en-IN')})
        </Button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger disabled={busy} render={<Button size="sm" variant="ghost" />}>
          <CircleDashed /> Status
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" width="sm">
          {STATUSES.map((s) => (
            <DropdownMenuItem why={reason} key={s} onClick={() => void run({ status: s })}>
              <Dots status={s} decorative /> {STATUS[s].label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger disabled={busy} render={<Button size="sm" variant="ghost" />}>
          <SignalHigh /> Priority
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" width="sm">
          {PRIORITIES.map((p) => (
            <DropdownMenuItem why={reason} key={p.value} onClick={() => void run({ priority: p.value })}>
              <PriorityIcon priority={p.value} /> {p.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <AssigneePicker
        label="Assignee"
        value={undefined}
        projectId={projectId}
        runsFor={runsFor}
        disabled={busy}
        onChange={(assigneeId) => void run({ assigneeId, runs: assigneeId ? runsFor(assigneeId) : undefined })}
      />
      <DueDate disabled={busy} onSet={(dueDate) => run({ dueDate })} />
      <Labels disabled={busy} labels={labels} onSet={(change) => run(change)} />
      <MoveTo disabled={busy} projectId={projectId} onMove={moveTo} />
    </SelectionBar>
  );
}

function DueDate({ disabled, onSet }: { disabled: boolean; onSet: (due: string | null) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState('');
  const gridId = useId();
  const set = async (due: string | null) => {
    await onSet(due);
    setOpen(false);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button size="sm" variant="ghost" disabled={disabled} />}>
        <CalendarDays /> Due date
      </PopoverTrigger>
      {/* Focus starts on the day, as in every date field, so the arrow keys move it at once. */}
      <PopoverContent
        align="start"
        className="grid w-auto gap-2 p-2"
        initialFocus={() => document.getElementById(gridId)?.querySelector<HTMLElement>('[tabindex="0"]') ?? true}
      >
        <Calendar id={gridId} value={date} onSelect={setDate} />
        <div className="flex gap-1 border-t border-border pt-2">
          <Button requiresServer size="sm" disabled={disabled || !date} onClick={() => void set(date)}>
            Set due date
          </Button>
          <Button requiresServer size="sm" variant="ghost" disabled={disabled} onClick={() => void set(null)}>
            Remove it
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function Labels({
  disabled,
  labels,
  onSet,
}: {
  disabled: boolean;
  labels: string[];
  onSet: (change: Change) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState('');
  const name = label.trim();
  const set = async (change: Change) => {
    await onSet(change);
    setOpen(false);
    setLabel('');
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button size="sm" variant="ghost" disabled={disabled} />}>
        <Tag /> Labels
      </PopoverTrigger>
      <PopoverContent align="start" className="grid w-64 gap-2 p-2">
        <Input
          aria-label="Label"
          placeholder="Label"
          list="bulk-labels"
          value={label}
          maxLength={30}
          onChange={(e) => setLabel(e.target.value)}
        />
        <datalist id="bulk-labels">
          {labels.map((l) => (
            <option key={l} value={l} />
          ))}
        </datalist>
        <div className="flex gap-1">
          <Button requiresServer size="sm" disabled={disabled || !name} onClick={() => void set({ addLabels: [name] })}>
            Add label
          </Button>
          <Button
            requiresServer
            size="sm"
            variant="ghost"
            disabled={disabled || !name}
            onClick={() => void set({ removeLabels: [name] })}
          >
            Take it off
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function MoveTo({
  disabled,
  projectId,
  onMove,
}: {
  disabled: boolean;
  projectId: Id<'projects'>;
  onMove: (projectId: Id<'projects'>, folderId: Id<'folders'> | undefined) => Promise<void>;
}) {
  const w = useWorkspace();
  const [open, setOpen] = useState(false);
  const others = w.projects.filter((p) => p.project._id !== projectId && p.project.status !== 'archived');
  const [target, setTarget] = useState('');
  const [folder, setFolder] = useState('');
  const tree = useFolders(target || undefined);
  const go = async () => {
    await onMove(target as Id<'projects'>, (folder || undefined) as Id<'folders'> | undefined);
    setOpen(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setTarget(others[0]?.project._id ?? '');
          setFolder('');
        }
      }}
    >
      <PopoverTrigger render={<Button size="sm" variant="ghost" disabled={disabled || !others.length} />}>
        <ArrowRightLeft /> Move
      </PopoverTrigger>
      <PopoverContent align="start" className="grid w-72 max-w-[calc(100vw-2rem)] gap-2 p-2">
        <OptionSelect
          aria-label="Project to move them to"
          value={target}
          onChange={(v) => {
            setTarget(v);
            setFolder('');
          }}
          options={others.map((p) => ({ value: p.project._id, label: p.project.name }))}
        />
        {tree.flat.length > 0 && (
          <OptionSelect
            aria-label="Folder"
            value={folder}
            onChange={setFolder}
            options={[
              { value: '', label: 'No folder' },
              ...tree.flat.map(({ folder: f, depth }) => ({ value: f._id, label: `${'  '.repeat(depth)}${f.name}` })),
            ]}
          />
        )}
        <p className="text-xs text-subtle-foreground">Each one gets a new key there. Its old key still finds it.</p>
        <Button size="sm" disabled={disabled || !target} onClick={() => void go()}>
          Move them
        </Button>
      </PopoverContent>
    </Popover>
  );
}
