import { useState } from 'react';
import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import type { FunctionArgs, FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { NativeSelect } from '@/components/NativeSelect';
import { SelectionBar } from '@/components/SelectionBar';
import { useWorkspace } from '@/shell/workspace';
import { useFolders } from '@/folders/model';
import { errorText } from '@/lib/errors';
import { BULK_MAX } from '../../shared/bulk';
import { PRIORITIES, PriorityIcon, STATUS, STATUSES, StatusIcon } from './meta';
import { AssigneePicker } from './pickers';

type Change = Omit<FunctionArgs<typeof api.issueBulk.update>, 'workspaceId' | 'issueIds'>;
type Undo = FunctionReturnType<typeof api.issueBulk.update>['undo'];
type Skipped = FunctionReturnType<typeof api.issueBulk.update>['skipped'];
type Checked = { id: Id<'issues'>; key: string };

const issues = (n: number) => `${n.toLocaleString('en-IN')} ${n === 1 ? 'issue' : 'issues'}`;

/** Which issues were skipped and why, by their keys: "LAU-3, LAU-9: you can’t edit it". */
function skippedText(skipped: Skipped, keys: Map<string, string>) {
  const why = new Map<string, string[]>();
  for (const s of skipped) why.set(s.reason, [...(why.get(s.reason) ?? []), keys.get(s.issueId) ?? 'one']);
  return [...why]
    .map(
      ([reason, which]) =>
        `${which.slice(0, 5).join(', ')}${which.length > 5 ? ` and ${which.length - 5} more` : ''}: ${reason}`,
    )
    .join('. ');
}

/** Acts on the checked issues of a list or board at once (KOB-52): status, priority, assignee, due date, labels, or a
 *  move to another project. Each change says what it did and what it skipped, and can be undone, except a move. */
export function IssueBulkBar({
  projectId,
  checked,
  labels,
  onClear,
}: {
  projectId: Id<'projects'>;
  checked: Checked[];
  /** The labels issues in this project use, to offer as you type. */
  labels: string[];
  onClear: () => void;
}) {
  const w = useWorkspace();
  const update = useMutation(api.issueBulk.update);
  const undo = useMutation(api.issueBulk.undo);
  const move = useMutation(api.issueBulk.move);
  const [busy, setBusy] = useState(false);
  const keys = new Map<string, string>(checked.map((c) => [c.id, c.key]));
  const ids = checked.map((c) => c.id);
  const pieces = <T,>(all: T[]) =>
    Array.from({ length: Math.ceil(all.length / BULK_MAX) }, (_, i) => all.slice(i * BULK_MAX, (i + 1) * BULK_MAX));

  const putBack = async (items: Undo) => {
    let kept = 0;
    let skipped: Skipped = [];
    for (const part of pieces(items)) {
      const r = await undo({ workspaceId: w.workspace._id, items: part });
      kept += r.kept;
      skipped = [...skipped, ...r.skipped];
    }
    const later = kept ? ` ${kept} later ${kept === 1 ? 'change' : 'changes'} kept.` : '';
    toast.success(`Undone.${later}`, skipped.length ? { description: skippedText(skipped, keys) } : undefined);
  };

  const run = async (change: Change) => {
    setBusy(true);
    let updated = 0;
    let skipped: Skipped = [];
    let items: Undo = [];
    try {
      for (const part of pieces(ids)) {
        const r = await update({ workspaceId: w.workspace._id, issueIds: part, ...change });
        updated += r.updated;
        skipped = [...skipped, ...r.skipped];
        items = [...items, ...r.undo];
      }
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
    if (!updated && !skipped.length) return;
    const title = skipped.length
      ? `Updated ${issues(updated)}, skipped ${skipped.length}`
      : `Updated ${issues(updated)}`;
    toast.success(title, {
      description: skipped.length ? skippedText(skipped, keys) : undefined,
      action: items.length
        ? { label: 'Undo', onClick: () => void putBack(items).catch((e) => toast.error(errorText(e))) }
        : undefined,
    });
  };

  const moveTo = async (target: Id<'projects'>, folderId: Id<'folders'> | undefined) => {
    setBusy(true);
    const name = w.projects.find((p) => p.project._id === target)?.project.name ?? 'the project';
    let moved = 0;
    let skipped: Skipped = [];
    try {
      for (const part of pieces(ids)) {
        const r = await move({ issueIds: part, projectId: target, folderId });
        moved += r.moved.length;
        skipped = [...skipped, ...r.skipped];
      }
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
    if (moved) onClear();
    if (!moved && !skipped.length) return;
    const title = `Moved ${issues(moved)} to ${name}${skipped.length ? `, skipped ${skipped.length}` : ''}`;
    toast.success(title, skipped.length ? { description: skippedText(skipped, keys) } : undefined);
  };

  return (
    <SelectionBar count={checked.length} label="Selected issues" onClear={onClear}>
      <DropdownMenu>
        <DropdownMenuTrigger disabled={busy} render={<Button size="sm" variant="ghost" />}>
          Status
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-44">
          {STATUSES.map((s) => (
            <DropdownMenuItem key={s} onClick={() => void run({ status: s })}>
              <StatusIcon status={s} /> {STATUS[s].label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger disabled={busy} render={<Button size="sm" variant="ghost" />}>
          Priority
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-44">
          {PRIORITIES.map((p) => (
            <DropdownMenuItem key={p.value} onClick={() => void run({ priority: p.value })}>
              <PriorityIcon priority={p.value} /> {p.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <AssigneePicker
        label="Assignee"
        value={undefined}
        projectId={projectId}
        disabled={busy}
        onChange={(assigneeId) => void run({ assigneeId })}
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
  const set = async (due: string | null) => {
    await onSet(due);
    setOpen(false);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button size="sm" variant="ghost" disabled={disabled} />}>Due date</PopoverTrigger>
      <PopoverContent align="start" className="grid w-64 gap-2 p-2">
        <Input type="date" aria-label="Due date" value={date} onChange={(e) => setDate(e.target.value)} />
        <div className="flex gap-1">
          <Button size="sm" disabled={!date} onClick={() => void set(date)}>
            Set due date
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void set(null)}>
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
      <PopoverTrigger render={<Button size="sm" variant="ghost" disabled={disabled} />}>Labels</PopoverTrigger>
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
          <Button size="sm" disabled={!name} onClick={() => void set({ addLabels: [name] })}>
            Add label
          </Button>
          <Button size="sm" variant="ghost" disabled={!name} onClick={() => void set({ removeLabels: [name] })}>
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
        Move
      </PopoverTrigger>
      <PopoverContent align="start" className="grid w-72 max-w-[calc(100vw-2rem)] gap-2 p-2">
        <NativeSelect
          aria-label="Project to move them to"
          value={target}
          onChange={(v) => {
            setTarget(v);
            setFolder('');
          }}
          options={others.map((p) => ({ value: p.project._id, label: p.project.name }))}
        />
        {tree.flat.length > 0 && (
          <NativeSelect
            aria-label="Folder"
            value={folder}
            onChange={setFolder}
            options={[
              { value: '', label: 'No folder' },
              ...tree.flat.map(({ folder: f, depth }) => ({ value: f._id, label: `${'  '.repeat(depth)}${f.name}` })),
            ]}
          />
        )}
        <p className="text-xs text-muted-foreground">Each one gets a new key there. Its old key still finds it.</p>
        <Button size="sm" disabled={!target} onClick={() => void go()}>
          Move them
        </Button>
      </PopoverContent>
    </Popover>
  );
}
