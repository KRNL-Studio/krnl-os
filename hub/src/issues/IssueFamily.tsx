// Sub-issues and the "Done when" checklist on an issue (KOB-127): long work split into issues one level deep, and each
// item of the description's "Done when" list ticked on its own, with who ticked it and what proves it.
import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link } from 'react-router';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Hint } from '@/components/Hint';
import { List, ListRow } from '@/components/ui/list-row';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Avatar } from '@/shell/Avatar';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { checklistOf, plainItem } from '../../shared/checklist';
import { NewIssueDialog } from './NewIssue';
import { IssueKey } from './IssueKey';
import { KEY_COLUMN, keyChars } from './keyColumn';
import { useIsMobile } from '@/hooks/use-mobile';
import { StatusIcon, type Status } from './meta';
import { Ago } from '@/lib/Ago';

const closed = (s: Status) => s === 'done' || s === 'canceled';

/** How far a "Done when" list is: ticked of all its items. Undefined when the description has none. */
export function checklistProgress(issue: Doc<'issues'>) {
  const items = checklistOf(issue.description);
  if (!items.length) return undefined;
  const ticked = new Set((issue.ticks ?? []).map((t) => t.text));
  return { done: items.filter((i) => ticked.has(i.text)).length, total: items.length };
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
                disabled={!canEdit || busy !== null}
                aria-label={`Done: ${words}`}
                onCheckedChange={(on) => void toggle(n, item.text, on === true)}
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
  adding,
  onAdding,
}: {
  issue: Doc<'issues'>;
  issueKey: string;
  issuesPath: string;
  adding: boolean;
  onAdding: (open: boolean) => void;
}) {
  const kids = useQuery(api.issues.children, issue.children ? { issueId: issue._id } : 'skip');
  const counts = issue.children;
  const mobile = useIsMobile();
  const chars = keyChars((kids ?? []).map((c) => c.key));
  return (
    <>
      {counts && counts.total > 0 && kids && kids.length > 0 && (
        <section className="mt-8" aria-label="Sub-issues">
          <div className="mb-2 flex h-7 items-center gap-2">
            <h2 className="type-section">Sub-issues</h2>
            <span className="text-sm text-subtle-foreground tabular-nums">
              {counts.done}/{counts.total}
            </span>
          </div>
          <List aria-label={`Sub-issues of ${issueKey}`} columns={['14px', KEY_COLUMN]} trailingColumns={['20px']}>
            {kids.map((c) => (
              <ListRow
                key={c._id}
                href={`${issuesPath}/${c._id}`}
                title={<span className={cn(closed(c.status) && 'text-subtle-foreground')}>{c.title}</span>}
                lead={[<StatusIcon key="s" status={c.status} />, <IssueKey key="k" k={c.key} chars={chars} />]}
                // On a phone a sub-issue with nobody on it keeps no empty place for an avatar: its title has the room,
                // as in the issues list (audit F52). On a computer the avatar column stays (spec 3.1, fixed trailing
                // columns), so every row's title stops at the same place, as the issues list's rows do.
                trailing={
                  c.assignee
                    ? [
                        <Avatar
                          key="a"
                          name={c.assignee.name}
                          url={c.assignee.avatarUrl}
                          agent={c.assignee.kind === 'agent'}
                          size="sm"
                        />,
                      ]
                    : mobile
                      ? undefined
                      : [null]
                }
              />
            ))}
          </List>
        </section>
      )}
      <NewIssueDialog
        projectId={issue.projectId}
        open={adding}
        onOpenChange={onAdding}
        defaults={{ folderId: issue.folderId, parent: { _id: issue._id, key: issueKey } }}
      />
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
          className="flex h-7 min-w-0 items-center gap-2 rounded-md px-2 text-sm transition-colors duration-(--dur-fast) hover:bg-fill-hover hover:duration-0"
        >
          <StatusIcon status={parent.status} />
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
                <StatusIcon status={c.status} />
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
