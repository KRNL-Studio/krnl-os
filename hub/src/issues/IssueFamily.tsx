// Sub-issues and the "Done when" checklist on an issue (KOB-127): long work split into issues one level deep, and each
// item of the description's "Done when" list ticked on its own, with who ticked it and what proves it.
import { Suspense, useState } from 'react';
import { useQuery } from 'convex/react';
import { Link } from 'react-router';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Doc, Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Hint } from '@/components/Hint';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { aiName } from '@/lib/aiName';
import { errorText } from '@/lib/errors';
import { NewIssueDialog } from '@/lib/lazyPages';
import { cn } from '@/lib/utils';
import { checklistOf, plainItem } from '../../shared/checklist';
import { Dots } from './Dots';
import { isClosed, type Status } from './meta';
import { useTickItem } from './optimistic';
import { Ago } from '@/lib/Ago';

export function IssueChecklist({
  issue,
  tickers,
  canEdit,
}: {
  issue: Doc<'issues'>;
  tickers: Record<string, string>;
  canEdit: boolean;
}) {
  const tickItem = useTickItem();
  const items = checklistOf(issue.description);
  if (!items.length) return null;
  const ticks = new Map((issue.ticks ?? []).map((t) => [t.text, t]));
  const done = items.filter((i) => ticks.has(i.text)).length;

  return (
    <section className="mt-8" aria-label="Done when">
      <div className="mb-2 flex h-7 items-center gap-2">
        <h2 className="type-section">Done when</h2>
        <span className="text-sm text-subtle-foreground tabular-nums">
          {done}/{items.length}
        </span>
      </div>
      <ul className="flex flex-col gap-1">
        {items.map((item, n) => {
          const tick = ticks.get(item.text);
          const words = plainItem(item.text);
          return (
            <li
              key={n}
              className="flex min-h-7 items-start gap-3 py-1"
              style={{ paddingLeft: `${item.depth * 1.25}rem` }}
            >
              <Checkbox
                className="mt-0.5"
                checked={!!tick}
                disabled={!canEdit}
                aria-label={`Done: ${words}`}
                onCheckedChange={(on) =>
                  void tickItem({ issueId: issue._id, index: n, text: item.text, done: on === true }).catch((e) => toast.error(errorText(e)))
                }
              />
              <div className="min-w-0 text-sm">
                <span className={cn(tick && 'text-subtle-foreground line-through decoration-subtle-foreground/50')}>
                  {words}
                </span>
                {tick && (
                  <span className="block text-xs text-subtle-foreground">
                    {tickers[tick.by] ?? 'Someone'} · <Ago at={tick.at} />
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

/**
 * The issue's sub-issues as rows (spec 7: rendered only with items). Adding one is in the header's "⋯", which opens
 * the dialog held here through `adding`.
 */
export function SubIssues({
  issue,
  issueKey,
  issuesPath,
  canAdd,
  adding,
  onAdding,
}: {
  issue: Doc<'issues'>;
  issueKey: string;
  issuesPath: string;
  canAdd?: boolean;
  adding: boolean;
  onAdding: (open: boolean) => void;
}) {
  const kids = useQuery(api.issues.children, issue.children ? { issueId: issue._id } : 'skip');
  const counts = issue.children;
  return (
    <>
      {counts && counts.total > 0 && kids && kids.length > 0 && (
        <section className="mt-8" aria-label="Sub-issues">
          <div className="mb-2 flex h-7 items-center gap-2">
            <h2 className="type-section">Sub-issues</h2>
            <span className="text-sm text-subtle-foreground tabular-nums">
              {counts.done} of {counts.total}
            </span>
            {canAdd && (
              <Button className="ml-auto" size="sm" variant="ghost" onClick={() => onAdding(true)}>Add</Button>
            )}
          </div>
          <ul className="issue-subs" aria-label={`Sub-issues of ${issueKey}`}>
            {kids.map((c) => (
              <li key={c._id} data-closed={isClosed(c.status) || undefined}>
                <Dots status={c.status} />
                <span className="issue-key">{c.key}</span>
                <Link to={`${issuesPath}/${c._id}`}>{c.title}</Link>
                {c.assignee && <span>{aiName(c.assignee.name)}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {adding && (
        <Suspense fallback={null}>
          <NewIssueDialog
            projectId={issue.projectId}
            open
            onOpenChange={onAdding}
            defaults={{ folderId: issue.folderId, parent: { _id: issue._id, key: issueKey } }}
          />
        </Suspense>
      )}
    </>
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
          aria-label={`Parent: ${parent.key} ${parent.title}`}
          className="flex h-7 min-w-0 items-center gap-2 rounded-md px-2 text-sm transition-colors [--issue-state:16px] duration-(--dur-fast) hover:bg-fill-hover hover:duration-0"
        >
          <Dots status={parent.status} />
          <span className="shrink-0 font-mono text-xs whitespace-nowrap text-subtle-foreground">{parent.key}</span>
          <span className="truncate">{parent.title}</span>
        </Link>
        {canEdit && (
          <Hint label={`Take it out of ${parent.key}`}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Take it out of ${parent.key}`}
              onClick={() => onChange(null)}
            >
              <X />
            </Button>
          </Hint>
        )}
      </span>
    );
  if (!canEdit) return <span className="px-2 text-sm text-subtle-foreground">None</span>;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="font-normal text-subtle-foreground"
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
            <CommandEmpty>{choices ? 'No open issue matches' : 'Finding issues'}</CommandEmpty>
            {choices?.map((c) => (
              <CommandItem
                key={c._id}
                value={`${c.key} ${c.title}`}
                onSelect={() => {
                  setOpen(false);
                  onChange(c._id);
                }}
              >
                <Dots status={c.status} />
                <span className="shrink-0 font-mono text-xs whitespace-nowrap text-subtle-foreground">{c.key}</span>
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
    <ConfirmDialog
      open={closing !== null}
      onOpenChange={(o) => !o && onCancel()}
      title={`${closing === 'canceled' ? 'Cancel' : 'Close'} ${issueKey} with sub-issues open?`}
      description={`${openCount === 1 ? '1 of its sub-issues is still open.' : `${openCount} of its sub-issues are still open.`} They stay open, and stay its sub-issues.`}
      cancelLabel="Keep it open"
      confirmLabel={closing === 'canceled' ? 'Cancel it anyway' : 'Mark it done anyway'}
      onConfirm={() => closing && onConfirm(closing)}
    />
  );
}
