import { useEffect, useState } from 'react';
import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { useMentionables } from '@/chat/Composer';
import { RunConfirm } from '@/chat/RunConfirm';
import { asksBeforeAssigning, skipAgents, skippedAgents } from '@/chat/confirmAgents';
import { useNoRun } from '@/agents/useRunAvailability';
import { errorText } from '@/lib/errors';
import { FolderPicker } from '@/folders/FolderUI';
import { AssigneePicker, PriorityPicker, StatusPicker } from './pickers';
import type { Status } from './meta';
import { composing } from '@/lib/keys';

export function NewIssueDialog({
  projectId,
  open,
  onOpenChange,
  defaults,
}: {
  projectId: Id<'projects'>;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** `parent` files it as a sub-issue of that issue (KOB-127). */
  defaults?: { status?: Status; description?: string; title?: string; folderId?: Id<'folders'>; parent?: { _id: Id<'issues'>; key: string } };
}) {
  const createIssue = useMutation(api.issues.create);
  const people = useMentionables();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [status, setStatus] = useState<Status>('todo');
  const [priority, setPriority] = useState(0);
  const [assignee, setAssignee] = useState<Id<'members'> | null>(null);
  const [due, setDue] = useState('');
  const [folderId, setFolderId] = useState<Id<'folders'> | null>(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<{ open: boolean; n: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(defaults?.title ?? '');
    setDescription(defaults?.description ?? '');
    setStatus(defaults?.status ?? 'todo');
    setPriority(0);
    setAssignee(null);
    setDue('');
    setFolderId(defaults?.folderId ?? null);
  }, [open, defaults?.status, defaults?.description, defaults?.title, defaults?.folderId]);

  const who = people.find((p) => p.id === assignee);
  const noRun = useNoRun(projectId, open);

  /** Creating an issue assigned to an agent starts a run of it, so that asks first. */
  const submit = () => {
    // While it asks, the form is not submitted again: an Enter that lands on Create issue before the
    // question takes focus would otherwise open it afresh.
    if (!title.trim() || busy || asking?.open) return;
    if (asksBeforeAssigning(who, undefined, skippedAgents(), noRun)) setAsking((a) => ({ open: true, n: (a?.n ?? 0) + 1 }));
    else void create();
  };

  const create = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      const r = await createIssue({
        projectId,
        folderId: folderId ?? undefined,
        title,
        description: description || undefined,
        status,
        priority,
        assigneeId: assignee ?? undefined,
        dueDate: due || undefined,
        parentId: defaults?.parent?._id,
      });
      toast.success(`${r.key} created`);
      if (more) {
        setTitle('');
        setDescription('');
      } else onOpenChange(false);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !composing(e)) {
              e.preventDefault();
              submit();
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{defaults?.parent ? `New sub-issue of ${defaults.parent.key}` : 'New issue'}</DialogTitle>
            <DialogDescription className="sr-only">Describe the work and who should do it</DialogDescription>
          </DialogHeader>
          <div className="my-4 space-y-3">
            <Label htmlFor="issue-title" className="sr-only">Title</Label>
            <Input id="issue-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Issue title" className="h-10 text-md" />
            <Label htmlFor="issue-desc" className="sr-only">Description</Label>
            <Textarea id="issue-desc" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Add a description… (Markdown works)" rows={5} />
            <div className="flex flex-wrap items-center gap-1 rounded-md border p-1">
              <StatusPicker value={status} onChange={setStatus} />
              <PriorityPicker value={priority} onChange={setPriority} />
              <AssigneePicker askBeforeRun={false} projectId={projectId} folderId={folderId ?? undefined} value={who ? { _id: who.id, name: who.name, kind: who.kind, avatarUrl: who.avatarUrl } : undefined} onChange={setAssignee} />
              <label className="inline-flex h-7 items-center gap-1.5 rounded-md px-1.5 text-base hover:bg-muted">
                <span className="text-muted-foreground">Due</span>
                <input type="date" value={due} onChange={(e) => setDue(e.target.value)} className="rounded-sm bg-transparent text-base" aria-label="Due date" />
              </label>
              <FolderPicker projectId={projectId} value={folderId ?? undefined} onChange={setFolderId} className="max-w-56" />
            </div>
            {who?.kind === 'agent' && (
              <p className="text-xs text-muted-foreground">{who.name} is an agent: assigning it hands it the work.</p>
            )}
          </div>
          {/* On a phone, as on every sheet: Create more, then Create across the width, then Cancel under it. */}
          <DialogFooter className="max-sm:flex-col sm:items-center sm:justify-between">
            <label className="flex items-center gap-2 text-base text-muted-foreground">
              <Checkbox className="max-md:size-6" checked={more} onCheckedChange={(on) => setMore(on === true)} /> Create more
            </label>
            <div className="flex gap-2 max-sm:flex-col-reverse">
              <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button type="submit" disabled={!title.trim() || busy}>
                Create issue <kbd className="ml-1 hidden text-xs opacity-70 sm:inline">⌘↩</kbd>
              </Button>
            </div>
          </DialogFooter>
        </form>
        {/* Inside this dialog, so it opens as a nested one, and outside the form, so its keys are its own. */}
        {asking && who && (
          <RunConfirm
            key={asking.n}
            open={asking.open}
            agents={[who]}
            confirmLabel="Create"
            backLabel="Back to issue"
            description="Nothing is created until you confirm. Back keeps the issue as you wrote it."
            onBack={() => setAsking((a) => a && { ...a, open: false })}
            onConfirm={(dontAsk) => {
              skipAgents(dontAsk);
              setAsking((a) => a && { ...a, open: false });
              void create();
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
