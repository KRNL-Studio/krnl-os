import { useState } from 'react';
import { useMutation } from 'convex/react';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Kbd } from '@/components/ui/kbd';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Hint } from '@/components/Hint';
import { useMentionables } from '@/chat/Composer';
import { RunConfirm } from '@/chat/RunConfirm';
import { asksBeforeAssigning, skipAgents, skippedAgents } from '@/chat/confirmAgents';
import { useNoRun } from '@/agents/useRunAvailability';
import { errorText } from '@/lib/errors';
import { FolderPicker } from '@/folders/FolderUI';
import { AssigneePicker, PriorityPicker, StatusPicker } from './pickers';
import type { Status } from './meta';
import { LABEL_MAX, LABELS_MAX } from './meta';
import { withLabel } from './edit';
import { composing, isMac } from '@/lib/keys';
import { DateField } from '@/components/DateField';

/** The fields drop their box: the dialog is the field (spec 7, New issue). */
const BARE =
  'rounded-none border-0 bg-transparent px-0 hover:border-0 outline-none focus-visible:ring-0 focus-visible:outline-none';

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
  defaults?: {
    status?: Status;
    description?: string;
    title?: string;
    folderId?: Id<'folders'>;
    parent?: { _id: Id<'issues'>; key: string };
  };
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
  const [labels, setLabels] = useState<string[]>([]);
  // A label being typed. It goes with the issue too, so one typed and not yet added is not lost.
  const [label, setLabel] = useState('');
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<{ open: boolean; n: number } | null>(null);

  // Each opening starts from the defaults. Set during render, so the first frame already shows them.
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setTitle(defaults?.title ?? '');
      setDescription(defaults?.description ?? '');
      setStatus(defaults?.status ?? 'todo');
      setPriority(0);
      setAssignee(null);
      setDue('');
      setFolderId(defaults?.folderId ?? null);
      setLabels([]);
      setLabel('');
    }
  }

  const who = people.find((p) => p.id === assignee);
  const noRun = useNoRun(projectId, open);

  /** Creating an issue assigned to an agent starts a run of it, so that asks first. */
  const submit = () => {
    // While it asks, the form is not submitted again: an Enter that lands on Create issue before the
    // question takes focus would otherwise open it afresh.
    if (!title.trim() || busy || asking?.open) return;
    if (asksBeforeAssigning(who, undefined, skippedAgents(), noRun))
      setAsking((a) => ({ open: true, n: (a?.n ?? 0) + 1 }));
    else void create();
  };

  const addLabel = () => {
    const next = withLabel(labels, label);
    if (next) setLabels(next);
    setLabel('');
  };

  const create = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    const withTyped = withLabel(labels, label) ?? labels;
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
        labels: withTyped.length ? withTyped : undefined,
        parentId: defaults?.parent?._id,
      });
      toast.success(`${r.key} created`);
      if (more) {
        setTitle('');
        setDescription('');
        setLabels(withTyped);
        setLabel('');
      } else onOpenChange(false);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md" className="gap-0 p-0">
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
          <DialogHeader className="px-5 pt-4">
            <DialogTitle className="text-xs font-normal text-subtle-foreground">
              {defaults?.parent ? `New sub-issue of ${defaults.parent.key}` : 'New issue'}
            </DialogTitle>
            <DialogDescription className="sr-only">Describe the work and who should do it</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col px-5 pt-2">
            <label htmlFor="issue-title" className="sr-only">
              Title
            </label>
            <Input
              id="issue-title"
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Issue title"
              className={`h-9 text-md font-medium ${BARE}`}
            />
            <label htmlFor="issue-desc" className="sr-only">
              Description
            </label>
            <Textarea
              id="issue-desc"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Add description…"
              rows={4}
              className={`min-h-24 resize-none py-1 text-sm ${BARE}`}
            />
          </div>
          <div className="flex flex-wrap items-center gap-1 px-4 pt-1 pb-3 [&_[data-slot=button]]:h-6">
            <StatusPicker value={status} onChange={setStatus} />
            <PriorityPicker value={priority} onChange={setPriority} />
            <AssigneePicker
              askBeforeRun={false}
              projectId={projectId}
              folderId={folderId ?? undefined}
              value={who ? { _id: who.id, name: who.name, kind: who.kind, avatarUrl: who.avatarUrl } : undefined}
              onChange={setAssignee}
            />
            <DateField look="picker" value={due} onChange={setDue} placeholder="Due date" aria-label="Due date" />
            <FolderPicker
              projectId={projectId}
              value={folderId ?? undefined}
              onChange={setFolderId}
              className="max-w-56"
            />
            {labels.map((l) => (
              <Hint key={l} label={`Remove label ${l}`}>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-label={`Remove label ${l}`}
                  className="border-border-strong text-muted-foreground"
                  onClick={() => setLabels(labels.filter((x) => x !== l))}
                >
                  {l}
                  <X />
                </Button>
              </Hint>
            ))}
            {labels.length >= LABELS_MAX ? (
              <span className="px-1 text-xs text-subtle-foreground">{LABELS_MAX} at most</span>
            ) : (
              <Input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                onKeyDown={(e) => {
                  // Enter adds the label and does not create the issue. ⌘↵ still creates it, with this label.
                  if (e.key !== 'Enter' || e.metaKey || e.ctrlKey || composing(e)) return;
                  e.preventDefault();
                  addLabel();
                }}
                maxLength={LABEL_MAX}
                placeholder="Add label"
                aria-label={`Add label, up to ${LABEL_MAX} characters`}
                className="h-6 w-28 border-transparent bg-transparent px-2 text-sm hover:border-border-strong"
              />
            )}
          </div>
          {who?.kind === 'agent' && (
            <p className="px-5 pb-3 text-xs text-subtle-foreground">Assigning {who.name} hands it the work</p>
          )}
          <div className="flex items-center justify-between gap-2 border-t border-border px-5 py-4">
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <Switch checked={more} onCheckedChange={(on) => setMore(on === true)} /> Create more
            </label>
            <Button type="submit" disabled={!title.trim() || busy}>
              Create issue
              <Kbd className="max-md:hidden">{isMac ? '⌘' : 'Ctrl'}↵</Kbd>
            </Button>
          </div>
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
