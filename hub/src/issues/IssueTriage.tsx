// An issue waiting in Triage (KOB-126): agents file findings here, and a person accepts each into Backlog or Todo,
// closes it as a duplicate of another issue, or declines it with a reason.
import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { formatDistanceToNowStrict } from 'date-fns';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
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
import { errorText } from '@/lib/errors';
import { StatusIcon } from './meta';

type Decision = Parameters<ReturnType<typeof useMutation<typeof api.issues.triage>>>[0];

export function IssueTriage({
  issue,
  issueKey,
  filedBy,
  canEdit,
}: {
  issue: Doc<'issues'>;
  issueKey: string;
  filedBy?: string;
  canEdit: boolean;
}) {
  const triage = useMutation(api.issues.triage);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<'duplicate' | 'decline' | null>(null);
  if (issue.status !== 'triage') return null;
  const findings = issue.children?.total ?? 0;

  const decide = async (d: Omit<Decision, 'issueId'>, done: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await triage({ issueId: issue._id, ...d });
      toast.success(done);
      setAsking(null);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-label="Triage"
      className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 border-y border-border py-2"
    >
      <StatusIcon status="triage" />
      <p className="min-w-0 flex-1 text-sm">
        Waiting for triage
        <span className="text-subtle-foreground">
          {' · '}
          {filedBy ?? 'An agent'},{' '}
          {formatDistanceToNowStrict(issue.createdAt ?? issue._creationTime, { addSuffix: true })}
          {findings > 0 && ` · ${findings} ${findings === 1 ? 'finding' : 'findings'} with it`}
        </span>
      </p>
      {canEdit && (
        <div className="flex flex-wrap gap-1">
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void decide({ decision: 'accept', status: 'todo' }, `${issueKey} accepted into Todo`)}
          >
            Accept
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void decide({ decision: 'accept', status: 'backlog' }, `${issueKey} accepted into Backlog`)}
          >
            To backlog
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || findings > 0}
            aria-haspopup="dialog"
            onClick={() => setAsking('duplicate')}
          >
            Duplicate…
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} aria-haspopup="dialog" onClick={() => setAsking('decline')}>
            Decline…
          </Button>
        </div>
      )}
      <DuplicateDialog
        issue={issue}
        issueKey={issueKey}
        open={asking === 'duplicate'}
        busy={busy}
        onCancel={() => setAsking(null)}
        onPick={(c) =>
          void decide({ decision: 'duplicate', duplicateOf: c._id }, `${issueKey} closed as a duplicate of ${c.key}`)
        }
      />
      <DeclineDialog
        issueKey={issueKey}
        findings={findings}
        open={asking === 'decline'}
        busy={busy}
        onCancel={() => setAsking(null)}
        onDecline={(reason) => void decide({ decision: 'decline', reason }, `${issueKey} declined`)}
      />
    </section>
  );
}

type Choice = NonNullable<ReturnType<typeof useQuery<typeof api.issues.duplicateChoices>>>[number];

function DuplicateDialog({
  issue,
  issueKey,
  open,
  busy,
  onCancel,
  onPick,
}: {
  issue: Doc<'issues'>;
  issueKey: string;
  open: boolean;
  busy: boolean;
  onCancel: () => void;
  onPick: (c: Choice) => void;
}) {
  const choices = useQuery(api.issues.duplicateChoices, open ? { issueId: issue._id } : 'skip');
  const likely = choices?.filter((c) => c.likely) ?? [];
  const rest = choices?.filter((c) => !c.likely) ?? [];
  const item = (c: Choice) => (
    <CommandItem key={c._id} value={`${c.key} ${c.title}`} disabled={busy} onSelect={() => onPick(c)}>
      <StatusIcon status={c.status} />
      <span className="shrink-0 font-mono text-xs whitespace-nowrap text-subtle-foreground">{c.key}</span>
      <span className="truncate">{c.title}</span>
    </CommandItem>
  );
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onCancel()}>
      <DialogContent size="md" className="gap-0 p-0">
        <DialogHeader className="px-5 pt-5 pb-3">
          <DialogTitle>{`Close ${issueKey} as a duplicate`}</DialogTitle>
          <DialogDescription>Pick the open issue it repeats. Both issues say so on their activity.</DialogDescription>
        </DialogHeader>
        <Command>
          <CommandInput placeholder="Find an issue…" aria-label="Find the issue it duplicates" />
          <CommandList>
            <CommandEmpty>{choices ? 'No open issue matches' : 'Finding issues'}</CommandEmpty>
            {likely.length > 0 && <CommandGroup heading="Likely">{likely.map(item)}</CommandGroup>}
            {rest.length > 0 && (
              <CommandGroup heading={likely.length ? 'Other open issues' : 'Open issues'}>
                {rest.map(item)}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}

function DeclineDialog({
  issueKey,
  findings,
  open,
  busy,
  onCancel,
  onDecline,
}: {
  issueKey: string;
  findings: number;
  open: boolean;
  busy: boolean;
  onCancel: () => void;
  onDecline: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onCancel()}>
      <DialogContent size="sm">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (reason.trim()) onDecline(reason);
          }}
        >
          <DialogHeader>
            <DialogTitle>{`Decline ${issueKey}`}</DialogTitle>
            <DialogDescription>
              It is canceled, with your reason on its activity
              {findings > 0 ? `, and so are its findings still waiting` : ''}.
            </DialogDescription>
          </DialogHeader>
          <div className="my-4 space-y-1.5">
            <Label htmlFor="decline-reason">Why</Label>
            <Textarea
              id="decline-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
              rows={3}
              placeholder="Not a bug: boards already snap to the grid."
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onCancel}>
              Keep it
            </Button>
            <Button type="submit" variant="danger" disabled={busy || !reason.trim()}>
              Decline
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
