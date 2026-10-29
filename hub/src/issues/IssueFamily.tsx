// Sub-issues and the "Done when" checklist on an issue (KOB-127): long work split into issues one level deep, and each
// item of the description's "Done when" list ticked on its own, with who ticked it and what proves it.
import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { Check, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Avatar } from '@/shell/Avatar';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { checklistOf, plainItem } from '../../shared/checklist';
import { NewIssueDialog } from './NewIssue';
import { StatusIcon, type Status } from './meta';

const closed = (s: Status) => s === 'done' || s === 'canceled';

/** How far a "Done when" list is: ticked of all its items. Undefined when the description has none. */
export function checklistProgress(issue: Doc<'issues'>) {
  const items = checklistOf(issue.description);
  if (!items.length) return undefined;
  const ticked = new Set((issue.ticks ?? []).map((t) => t.text));
  return { done: items.filter((i) => ticked.has(i.text)).length, total: items.length };
}

/** "3 of 7 done" for a parent and "2/5" for a checklist, on a list row or a card. */
export function ProgressChip({ issue, className }: { issue: Doc<'issues'>; className?: string }) {
  const list = checklistProgress(issue);
  const kids = issue.children;
  return (
    <>
      {kids && kids.total > 0 && (
        <Badge
          tone={kids.done === kids.total ? 'done' : 'neutral'}
          className={cn('font-normal tabular-nums', className)}
          aria-label={`Sub-issues: ${kids.done} of ${kids.total} done`}
        >
          {kids.done} of {kids.total} done
        </Badge>
      )}
      {list && (
        <Badge
          variant="outline"
          className={cn('gap-1 font-normal tabular-nums text-muted-foreground', className)}
          aria-label={`Done when: ${list.done} of ${list.total} ticked`}
        >
          <Check aria-hidden className="size-3" />
          {list.done}/{list.total}
        </Badge>
      )}
    </>
  );
}

export function IssueChecklist({
  issue,
  tickers,
  canEdit,
}: {
  issue: Doc<'issues'>;
  tickers: Record<string, string>;
  canEdit: boolean;
}) {
  const check = useMutation(api.issues.check);
  const [busy, setBusy] = useState<number | null>(null);
  const items = checklistOf(issue.description);
  if (!items.length) return null;
  const ticks = new Map((issue.ticks ?? []).map((t) => [t.text, t]));
  const done = items.filter((i) => ticks.has(i.text)).length;

  const toggle = async (index: number, text: string, on: boolean) => {
    setBusy(index);
    try {
      await check({ issueId: issue._id, index, text, done: on });
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="mt-8" aria-label="Done when">
      <div className="mb-3 flex items-center gap-3">
        <h2 className="text-base font-semibold">Done when</h2>
        <p className="text-sm text-muted-foreground tabular-nums">
          {done} of {items.length} ticked
        </p>
      </div>
      <ul className="space-y-1.5">
        {items.map((item, n) => {
          const tick = ticks.get(item.text);
          const words = plainItem(item.text);
          return (
            <li key={n} className="flex items-start gap-2.5" style={{ paddingLeft: `${item.depth * 1.25}rem` }}>
              <Checkbox
                className="mt-0.5"
                checked={!!tick}
                disabled={!canEdit || busy !== null}
                aria-label={`Done: ${words}`}
                onCheckedChange={(on) => void toggle(n, item.text, on === true)}
              />
              <div className="min-w-0 text-base">
                <span className={cn(tick && 'text-muted-foreground line-through decoration-muted-foreground/50')}>
                  {words}
                </span>
                {tick && (
                  <span className="block text-xs text-muted-foreground">
                    {tickers[tick.by] ?? 'Someone'} · {formatDistanceToNowStrict(tick.at, { addSuffix: true })}
                    {tick.ref && <> · {tick.ref}</>}
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function SubIssues({
  issue,
  issueKey,
  canEdit,
  issuesPath,
}: {
  issue: Doc<'issues'>;
  issueKey: string;
  canEdit: boolean;
  issuesPath: string;
}) {
  const kids = useQuery(api.issues.children, issue.children ? { issueId: issue._id } : 'skip');
  const [adding, setAdding] = useState(false);
  // A sub-issue has no sub-issues of its own.
  if (issue.parentId || (!issue.children && !canEdit)) return null;
  const counts = issue.children;
  return (
    <section className="mt-8" aria-label="Sub-issues">
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="text-base font-semibold">Sub-issues</h2>
        <p className="text-sm text-muted-foreground tabular-nums">
          {counts ? `${counts.done} of ${counts.total} done` : 'None yet. Split long work into issues of its own here.'}
        </p>
        {canEdit && (
          <Button variant="ghost" size="xs" className="ml-auto" aria-haspopup="dialog" onClick={() => setAdding(true)}>
            <Plus /> Add sub-issue
          </Button>
        )}
      </div>
      {kids && kids.length > 0 && (
        <ul className="divide-y rounded-lg border">
          {kids.map((c) => (
            <li key={c._id}>
              <Link
                to={`${issuesPath}/${c._id}`}
                className="flex min-w-0 items-center gap-2.5 px-3 py-2 hover:bg-muted"
              >
                <StatusIcon status={c.status} />
                <span className="shrink-0 font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                  {c.key}
                </span>
                <span className={cn('min-w-0 flex-1 truncate text-base', closed(c.status) && 'text-muted-foreground')}>
                  {c.title}
                </span>
                {c.assignee && (
                  <Avatar
                    name={c.assignee.name}
                    url={c.assignee.avatarUrl}
                    agent={c.assignee.kind === 'agent'}
                    size={18}
                  />
                )}
              </Link>
            </li>
          ))}
        </ul>
      )}
      <NewIssueDialog
        projectId={issue.projectId}
        open={adding}
        onOpenChange={setAdding}
        defaults={{ folderId: issue.folderId, parent: { _id: issue._id, key: issueKey } }}
      />
    </section>
  );
}

/** The Parent row of an issue's properties: a link to it, or a picker of the project's open issues. */
export function ParentField({
  issue,
  parent,
  canEdit,
  issuesPath,
  onChange,
}: {
  issue: Doc<'issues'>;
  parent?: { _id: Id<'issues'>; key: string; title: string; status: Status };
  canEdit: boolean;
  issuesPath: string;
  onChange: (parentId: Id<'issues'> | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const choices = useQuery(api.issues.parentChoices, open ? { issueId: issue._id } : 'skip');
  if (parent)
    return (
      <span className="flex min-w-0 items-center gap-1">
        <Link
          to={`${issuesPath}/${parent._id}`}
          className="flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-base hover:bg-muted"
          title={`${parent.key} ${parent.title}`}
        >
          <StatusIcon status={parent.status} />
          <span className="shrink-0 font-mono text-xs whitespace-nowrap text-muted-foreground">{parent.key}</span>
          <span className="truncate">{parent.title}</span>
        </Link>
        {canEdit && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`Take it out of ${parent.key}`}
            title={`Take it out of ${parent.key}`}
            onClick={() => onChange(null)}
          >
            <X />
          </Button>
        )}
      </span>
    );
  if (!canEdit) return <span className="px-1.5 text-base text-muted-foreground">None</span>;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-1.5 font-normal text-muted-foreground"
            aria-label="Set parent issue"
          />
        }
      >
        Set parent
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-0">
        <Command>
          <CommandInput placeholder="Find an issue…" aria-label="Find a parent issue" />
          <CommandList>
            <CommandEmpty>{choices ? 'No open issue matches' : 'Loading…'}</CommandEmpty>
            {choices?.map((c) => (
              <CommandItem
                key={c._id}
                value={`${c.key} ${c.title}`}
                onSelect={() => {
                  setOpen(false);
                  onChange(c._id);
                }}
              >
                <StatusIcon status={c.status} />
                <span className="shrink-0 font-mono text-xs whitespace-nowrap text-muted-foreground">{c.key}</span>
                <span className="truncate">{c.title}</span>
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/** Asks before closing a parent whose sub-issues are still open. They stay open either way. */
export function CloseParentDialog({
  issueKey,
  closing,
  open: openCount,
  onConfirm,
  onCancel,
}: {
  issueKey: string;
  closing: Status | null;
  open: number;
  onConfirm: (status: Status) => void;
  onCancel: () => void;
}) {
  return (
    <Dialog open={closing !== null} onOpenChange={(o) => !o && onCancel()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{`${closing === 'canceled' ? 'Cancel' : 'Close'} ${issueKey} with sub-issues open?`}</DialogTitle>
          <DialogDescription>
            {openCount === 1 ? '1 of its sub-issues is still open.' : `${openCount} of its sub-issues are still open.`}{' '}
            They stay open, and stay its sub-issues.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>
            Keep it open
          </Button>
          <Button onClick={() => closing && onConfirm(closing)}>
            {closing === 'canceled' ? 'Cancel it anyway' : 'Mark it done anyway'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
