import { useContext, useEffect, useState } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { Tag, X } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Kbd } from '@/components/ui/kbd';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Hint } from '@/components/Hint';
import { useMentionables } from '@/chat/Composer';
import { RunConfirm } from '@/chat/RunConfirm';
import { asksBeforeAssigning, skipAgents, skippedAgents } from '@/chat/confirmAgents';
import { useNoRun } from '@/agents/useRunAvailability';
import { errorText } from '@/lib/errors';
import { FolderPicker } from '@/folders/FolderUI';
import { AssigneePicker, PriorityPicker, StatusPicker, chipTrigger } from './pickers';
import type { Status } from './meta';
import { LABEL_MAX, LABELS_MAX, STATUSES } from './meta';
import { withLabel } from './edit';
import { composing, isMac } from '@/lib/keys';
import { cn } from '@/lib/utils';
import { DateField } from '@/components/DateField';
import { WorkspaceContext, atLeast } from '@/shell/workspace';
import {
  type KeptDraft,
  draftPrefix,
  heldDrafts,
  holdDraft,
  listDrafts,
  newDraftId,
  removeDraft,
  saveDraft,
} from './newIssueDraft';

/** The fields drop their box: the dialog is the field (spec 7, New issue). They keep 8 px inside, pulled back by a
 *  negative margin, so their text lines up with the dialog's and the keyboard ring has room round the words. */
const BARE = '-mx-2 w-auto rounded-md border-0 bg-transparent px-2 hover:border-0';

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
  const w = useContext(WorkspaceContext);
  const client = useConvex();
  // Drafts are kept per home, workspace and person (newIssueDraft.ts). Outside a workspace nothing is kept.
  const prefix = w ? draftPrefix(client.homeId, w.workspace._id, w.me._id) : null;
  // Where the issue goes: where the dialog was opened, or the project of a draft restored here.
  const [project, setProject] = useState(projectId);
  const [parent, setParent] = useState(defaults?.parent ?? null);
  // This opening's own draft, and whether anything was typed or picked in it yet.
  const [draftId, setDraftId] = useState(newDraftId);
  const [touched, setTouched] = useState(false);
  const [offer, setOffer] = useState<KeptDraft | null>(null);
  const [scan, setScan] = useState(0);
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
      setProject(projectId);
      setParent(defaults?.parent ?? null);
      setDraftId(newDraftId());
      setTouched(false);
      setOffer(null);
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
  const noRun = useNoRun(project, open);
  // A parent kept in a draft may since have been deleted, hidden or moved to another project. Then the issue is made
  // without it rather than refused, since nothing here can take a parent off.
  const parentNow = useQuery(api.issues.get, open && parent ? { issueId: parent._id } : 'skip');
  const under = parentNow === null || (parentNow && parentNow.issue.projectId !== project) ? null : parent;

  // While open, this opening's draft is held, so another tab does not offer it (newIssueDraft.ts).
  useEffect(() => {
    if (open && prefix) return holdDraft(prefix, draftId);
  }, [open, prefix, draftId]);

  // A draft left by a reload, a crash or a close is offered back: the newest one nobody is still writing.
  useEffect(() => {
    if (!open || !prefix) return;
    let live = true;
    void heldDrafts(prefix).then((held) => {
      if (live) setOffer(listDrafts(prefix, new Set([...held, draftId]))[0] ?? null);
    });
    return () => {
      live = false;
    };
  }, [open, prefix, draftId, scan]);

  // Everything typed or picked is kept as it changes, until the issue is made or the draft discarded.
  useEffect(() => {
    if (!open || !touched || !prefix) return;
    saveDraft(prefix, draftId, {
      savedAt: Date.now(),
      projectId: project,
      title,
      description,
      status,
      priority,
      assigneeId: assignee,
      due,
      folderId,
      labels,
      label,
      parent: under,
    });
  }, [
    open,
    touched,
    prefix,
    draftId,
    project,
    title,
    description,
    status,
    priority,
    assignee,
    due,
    folderId,
    labels,
    label,
    under,
  ]);

  /** Marks the form as written in, so it is kept from now on. */
  const edit =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      setTouched(true);
      set(value);
    };

  const restore = (found: KeptDraft) => {
    if (!prefix) return;
    const d = found.draft;
    // Back into its own project when it may still be filed there; otherwise here, without the folder and parent of a
    // project it can no longer reach.
    const there = w?.projects.find((p) => p.project._id === d.projectId && atLeast(p.perms.issues, 'edit'));
    // Someone who has since left, or a folder since deleted or hidden, is dropped too: the issue would be refused.
    const folderThere = w?.folders.some((f) => f._id === d.folderId && f.projectId === d.projectId);
    const folderId = there && folderThere ? d.folderId : null;
    const next = {
      ...d,
      projectId: there ? d.projectId : projectId,
      folderId,
      parent: there ? d.parent : null,
      assigneeId: people.some((p) => p.id === d.assigneeId) ? d.assigneeId : null,
      status: (STATUSES as readonly string[]).includes(d.status) ? d.status : 'todo',
    };
    setProject(next.projectId as Id<'projects'>);
    setTitle(next.title);
    setDescription(next.description);
    setStatus(next.status as Status);
    setPriority(next.priority);
    setAssignee(next.assigneeId as Id<'members'> | null);
    setDue(next.due);
    setFolderId(next.folderId as Id<'folders'> | null);
    setLabels(next.labels);
    setLabel(next.label);
    setParent(next.parent as typeof parent);
    setTouched(true);
    setOffer(null);
    // It becomes this opening's draft: written here first, and the old entry goes only once that copy is kept.
    if (saveDraft(prefix, draftId, { ...next, savedAt: Date.now() })) removeDraft(prefix, found.id);
  };

  const discard = (found: KeptDraft) => {
    if (!prefix) return;
    removeDraft(prefix, found.id);
    setOffer(null);
    // An older one, if any, is offered next.
    setScan((n) => n + 1);
    toast('Draft discarded', {
      action: {
        label: 'Undo',
        onClick: () => {
          saveDraft(prefix, found.id, found.draft);
          setScan((n) => n + 1);
        },
      },
    });
  };

  /** Creating an issue assigned to an agent starts a run of it, so that asks first. */
  const submit = () => {
    // While it asks, the form is not submitted again: an Enter that lands on Create issue before the
    // question takes focus would otherwise open it afresh.
    if (!title.trim() || busy || asking?.open) return;
    if (asksBeforeAssigning(who, undefined, skippedAgents(), noRun))
      setAsking((a) => ({ open: true, n: (a?.n ?? 0) + 1 }));
    else void create();
  };

  const create = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    const withTyped = withLabel(labels, label) ?? labels;
    try {
      const r = await createIssue({
        projectId: project,
        folderId: folderId ?? undefined,
        title,
        description: description || undefined,
        status,
        priority,
        assigneeId: assignee ?? undefined,
        dueDate: due || undefined,
        labels: withTyped.length ? withTyped : undefined,
        parentId: under?._id,
      });
      toast.success(`${r.key} created`);
      // Made: its draft is done with. Creating more starts the next one clean, kept from its first key.
      if (prefix) removeDraft(prefix, draftId);
      setTouched(false);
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

  const here = w?.projects.find((p) => p.project._id === project)?.project.name;
  const elsewhere = (found: KeptDraft) =>
    found.draft.projectId !== projectId
      ? w?.projects.find((p) => p.project._id === found.draft.projectId)?.project.name
      : undefined;
  const heading = under
    ? `New sub-issue of ${under.key}`
    : project !== projectId && here
      ? `New issue in ${here}`
      : 'New issue';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Held near the top on a desktop, so a chip row that wraps grows the dialog down and nothing above it moves. Its
          height stops above the window's foot, so Create issue stays in reach under a long description. */}
      <DialogContent size="md" className="gap-0 p-0 md:top-[12vh] md:max-h-[calc(88dvh-1rem)] md:translate-y-0">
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
          <DialogHeader data-new-issue-header="" className="px-5 pt-5 pr-12">
            <DialogTitle className="truncate">{heading}</DialogTitle>
            <DialogDescription className="sr-only">Describe the work and who should do it</DialogDescription>
          </DialogHeader>
          {/* The live region is there from the start, so a screen reader reads the offer when it fills it. */}
          <div role="status">
            {offer && !touched && (
            <div
              data-slot="issue-draft-offer"
              className="mx-5 mt-4 flex h-8 items-center gap-1 rounded-md bg-fill-hover pr-1 pl-3 text-sm"
            >
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                Unsaved issue{elsewhere(offer) ? ` in ${elsewhere(offer)}` : ''}:{' '}
                <span className="text-foreground">{offer.draft.title.trim() || 'No title'}</span>
              </span>
              <Button type="button" size="xs" variant="ghost" onClick={() => restore(offer)}>
                Restore
              </Button>
              <Button type="button" size="xs" variant="ghost" onClick={() => discard(offer)}>
                Discard
              </Button>
            </div>
            )}
          </div>
          <div className="flex flex-col px-5 pt-4">
            <label htmlFor="issue-title" className="sr-only">
              Title
            </label>
            <Input
              id="issue-title"
              autoFocus
              value={title}
              onChange={(e) => edit(setTitle)(e.target.value)}
              placeholder="Issue title"
              className={`h-8 text-md font-medium ${BARE}`}
            />
            <label htmlFor="issue-desc" className="sr-only">
              Description
            </label>
            <Textarea
              id="issue-desc"
              value={description}
              onChange={(e) => edit(setDescription)(e.target.value)}
              placeholder="Add description…"
              rows={4}
              // A long description scrolls in its own field, so the title above and the chips below stay in view.
              className={`mt-1 max-h-80 min-h-24 resize-none overflow-y-auto py-1 text-base ${BARE}`}
            />
          </div>
          <div data-slot="issue-chips" className="flex flex-wrap items-center gap-1.5 px-5 pt-3 pb-4">
            <StatusPicker chip value={status} onChange={edit(setStatus)} />
            <PriorityPicker chip value={priority} onChange={edit(setPriority)} />
            <AssigneePicker
              chip
              askBeforeRun={false}
              projectId={project}
              folderId={folderId ?? undefined}
              value={who ? { _id: who.id, name: who.name, kind: who.kind, avatarUrl: who.avatarUrl } : undefined}
              onChange={edit(setAssignee)}
            />
            <DateField
              look="picker"
              value={due}
              onChange={edit(setDue)}
              placeholder="Due date"
              aria-label="Due date"
              // An empty date reads in the same grey as the other empty chips.
              className={cn(chipTrigger, !due && '[&>span]:text-muted-foreground')}
            />
            <FolderPicker
              projectId={project}
              value={folderId ?? undefined}
              onChange={edit(setFolderId)}
              className={cn(chipTrigger, 'max-w-40 [&>svg]:size-3.5')}
            />
            <LabelsChip
              labels={labels}
              label={label}
              onLabel={edit(setLabel)}
              onLabels={edit(setLabels)}
            />
          </div>
          {who?.kind === 'agent' && (
            <p className="px-5 pb-3 text-xs text-subtle-foreground">Assigning {who.name} hands it the work</p>
          )}
          {/* Its own footer row, so it carries the mark toasts keep clear of, as the shared dialog footer does. */}
          <div data-toast-clear="" className="flex items-center justify-between gap-2 border-t border-border px-5 py-4">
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

/**
 * Labels as one chip, as the other properties are, so adding one never adds a chip and reflows the row. It opens a
 * field to type a label into (Enter adds it) above the ones already picked, each with its own button to take it off.
 * A label typed and not added still goes with the issue.
 */
function LabelsChip({
  labels,
  label,
  onLabel,
  onLabels,
}: {
  labels: string[];
  label: string;
  onLabel: (label: string) => void;
  onLabels: (labels: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const add = () => {
    const next = withLabel(labels, label);
    if (next) onLabels(next);
    onLabel('');
  };
  // Two names at most, then a count, as a filter chip shows them, so the chip stays near one width.
  const shown = labels.length > 2 ? `${labels.slice(0, 2).join(', ')} +${labels.length - 2}` : labels.join(', ');
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={cn(chipTrigger, 'max-w-40')}
        aria-label={labels.length ? `Labels: ${labels.join(', ')}. Change labels` : 'Labels: none. Add a label'}
      >
        <Tag aria-hidden className="size-3.5 text-faint-foreground" />
        <span className={cn('truncate', !shown && 'text-muted-foreground')}>{shown || 'Labels'}</span>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-60 gap-1 p-1"
        onKeyDown={(e) => {
          // Escape closes this, not the dialog under it.
          if (e.key === 'Escape') {
            e.stopPropagation();
            setOpen(false);
          }
        }}
      >
        {labels.length >= LABELS_MAX ? (
          <p className="flex h-7 items-center px-2 text-xs text-subtle-foreground">{LABELS_MAX} at most</p>
        ) : (
          <Input
            autoFocus
            value={label}
            onChange={(e) => onLabel(e.target.value)}
            onKeyDown={(e) => {
              // Enter adds the label and does not create the issue. ⌘↵ still creates it, with this label.
              if (e.key !== 'Enter' || e.metaKey || e.ctrlKey || composing(e)) return;
              e.preventDefault();
              add();
            }}
            maxLength={LABEL_MAX}
            placeholder="Add a label"
            aria-label={`Add label, up to ${LABEL_MAX} characters`}
          />
        )}
        {labels.map((l) => (
          <div key={l} className="flex h-7 items-center gap-2 rounded-md pr-0.5 pl-2 text-sm">
            <span className="min-w-0 flex-1 truncate">{l}</span>
            <Hint label={`Remove label ${l}`}>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove label ${l}`}
                onClick={() => onLabels(labels.filter((x) => x !== l))}
              >
                <X />
              </Button>
            </Hint>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}
