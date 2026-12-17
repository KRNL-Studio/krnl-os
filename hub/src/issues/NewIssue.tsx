import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Kbd } from '@/components/ui/kbd';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useMentionables } from '@/chat/Composer';
import { RunConfirm } from '@/chat/RunConfirm';
import { asksBeforeAssigning, skipAgents, skippedAgents } from '@/chat/confirmAgents';
import { useNoRun } from '@/agents/useRunAvailability';
import { errorText } from '@/lib/errors';
import { FolderPicker } from '@/folders/FolderUI';
import { AssigneePicker, PriorityPicker, StatusPicker, chipTrigger } from './pickers';
import type { Status } from './meta';
import { STATUSES } from './meta';
import { DESCRIPTION_MAX, TITLE_MAX } from './limits';
import { withLabel } from './edit';
import { LabelsChip } from './LabelsChip';
import { composing, isMac } from '@/lib/keys';
import { cn } from '@/lib/utils';
import { useIsMobile } from '@/hooks/use-mobile';
import { OptionSelect } from '@/components/OptionSelect';
import { DateField } from '@/components/DateField';
import { WorkspaceContext, atLeast } from '@/shell/workspace';
import {
  type IssueDraft,
  type KeptDraft,
  type Taken,
  CHANGED_ELSEWHERE,
  FORGOTTEN,
  MOVED,
  MOVED_AWAY,
  NOT_RESTORED,
  OPEN_ELSEWHERE,
  PERHAPS_MADE,
  SIGNED_OUT,
  NOT_KEPT,
  discardDraft,
  draftPrefix,
  heldDrafts,
  holdDraft,
  listDrafts,
  markSending,
  movedAway,
  newDraftId,
  putBack,
  removeDraft,
  saveDraft,
  signedOutSinceLoad,
  stillSending,
  takeDraft,
} from './newIssueDraft';

/** The fields drop their box: the dialog is the field (spec 7, New issue). They keep 8 px inside, pulled back by a
 *  negative margin, so their text lines up with the dialog's and the keyboard ring has room round the words. */
const BARE = '-mx-2 w-auto rounded-md border-0 bg-transparent px-2 hover:border-0';

/** The property chips on a phone (spec 7, 2.7): a 32 px face, as a FilterChip's, each reaching 44 px to the touch
 *  above and below it, with room between rows so two never share a hit. */
const PHONE_CHIPS =
  "gap-x-2 gap-y-3 [&>button]:relative [&>button]:h-8 [&>button]:min-h-0 [&>button]:px-2.5 [&>button]:after:absolute [&>button]:after:inset-x-0 [&>button]:after:-inset-y-1.5 [&>button]:after:content-['']";

/** What the band under the heading holds: a draft offered back, the Undo of one just discarded, or a word about one. */
type Band = { kind: 'offer'; found: KeptDraft } | { kind: 'undo'; found: KeptDraft } | { kind: 'note'; text: string };

const over = (n: number) => n.toLocaleString('en-GB');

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
  const mobile = useIsMobile();
  // Whether the people who can be assigned are known yet: until then an assignee kept in a draft is not judged.
  const peopleLoaded = useQuery(api.members.mentionable, w ? { workspaceId: w.workspace._id } : 'skip') !== undefined;
  const client = useConvex();
  // Drafts are kept per home, workspace and person (newIssueDraft.ts). Outside a workspace nothing is kept.
  const prefix = w ? draftPrefix(client.homeId, w.workspace._id, w.me._id) : null;
  // A dialog opened with its subject already in it (a title or a description passed in) offers no draft over it. A
  // sub-issue dialog offers only drafts of a sub-issue of the same issue, so restoring never changes the parent.
  const offerable = (d: IssueDraft) =>
    !defaults?.title && !defaults?.description && (!defaults?.parent || d.parent?._id === defaults.parent._id);
  /** The newest draft that may be offered here, read without writing, so it can be drawn with the dialog. */
  const firstOffer = (own: string): Band | null => {
    if (!prefix) return null;
    // One being sent is offered only once the locks say no tab is sending it (below).
    const found = listDrafts(prefix, { skip: new Set([own]), prune: false }).find(
      (k) => offerable(k.draft) && !k.draft.sending,
    );
    return found ? { kind: 'offer', found } : null;
  };
  // Where the issue goes: where the dialog was opened, or the project of a draft restored here.
  const [project, setProject] = useState(projectId);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [parent, setParent] = useState(defaults?.parent ?? null);
  // This opening's own draft, and whether anything was typed or picked in it yet.
  const [draftId, setDraftId] = useState(newDraftId);
  const [touched, setTouched] = useState(false);
  const [band, setBand] = useState<Band | null>(null);
  // Typing or picking puts the offer away for this opening, Create more included.
  const [dismissed, setDismissed] = useState(false);
  // Storage refused the last save: what is typed here is not kept on this device.
  const [unkept, setUnkept] = useState(false);
  // Someone signed out on purpose in another tab: nothing more is kept, and the dialog says why.
  const [signedOut, setSignedOut] = useState(false);
  // A Restore or Discard waiting on its lock: a second tap meanwhile is ignored, or it would find the draft gone and
  // say it is open in another tab.
  const pending = useRef(false);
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
  // The opening whose issue is being sent. A dialog closed and opened afresh meanwhile is not busy: it keeps its own.
  const [sending, setSending] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ open: boolean; n: number } | null>(null);
  const undoButton = useRef<HTMLButtonElement>(null);

  /** The form as a fresh opening has it. */
  const reset = () => {
    const id = newDraftId();
    setProject(projectId);
    setRefusal(null);
    setParent(defaults?.parent ?? null);
    setDraftId(id);
    setTouched(false);
    setDismissed(false);
    setUnkept(false);
    setTitle(defaults?.title ?? '');
    setDescription(defaults?.description ?? '');
    setStatus(defaults?.status ?? 'todo');
    setPriority(0);
    setAssignee(null);
    setDue('');
    setFolderId(defaults?.folderId ?? null);
    setLabels([]);
    setLabel('');
    return id;
  };

  /** Another tab restored this opening's draft: the form is emptied and starts a draft of its own, and says why. */
  const letGo = () => {
    if (prefix) removeDraft(prefix, draftId);
    reset();
    setDismissed(true);
    setBand({ kind: 'note', text: MOVED_AWAY });
  };

  // Each opening starts from the defaults, with any draft to offer already in its band. Set during render, so the
  // first frame shows both and nothing moves down when the offer is found.
  const busy = sending === draftId;
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setBand(firstOffer(reset()));
  }

  // An assignee restored before the people were known is judged once they are: someone who has since left is dropped,
  // so the issue is not refused. Anyone picked here is in the list already.
  const assigned = peopleLoaded && assignee && !people.some((p) => p.id === assignee) ? null : assignee;
  const who = people.find((p) => p.id === assigned);
  const noRun = useNoRun(project, open);
  // A parent kept in a draft may since have been deleted, hidden or moved to another project. Then the issue is made
  // without it rather than refused, since nothing here can take a parent off.
  const parentNow = useQuery(api.issues.get, open && parent ? { issueId: parent._id } : 'skip');
  const under = parentNow === null || (parentNow && parentNow.issue.projectId !== project) ? null : parent;

  // While open, this opening's draft is held, so another tab does not offer it (newIssueDraft.ts).
  useEffect(() => {
    if (open && prefix) return holdDraft(prefix, draftId);
  }, [open, prefix, draftId]);

  // The offer drawn with the dialog is checked against the locks, and old entries are cleared away: one another tab
  // is still writing is not offered (newIssueDraft.ts).
  useEffect(() => {
    if (!open || !prefix) return;
    let live = true;
    void heldDrafts(prefix).then((held) => {
      if (!live) return;
      const found = listDrafts(prefix, { skip: new Set([...held, draftId]) }).find((k) => offerable(k.draft));
      setBand((b) => (!b || b.kind === 'offer' ? (found ? { kind: 'offer', found } : null) : b));
    });
    return () => {
      live = false;
    };
    // `offerable` reads `defaults`, which is fixed for an opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, prefix, draftId, scan]);

  // Another tab moving or clearing a draft is heard here. Ours moved (restored in a tab without Web Locks, where it
  // could be offered while open here): it is let go, so the one issue is not kept, or made, twice. The one offered
  // here moved or went: the offer is looked for again.
  useEffect(() => {
    if (!open || !prefix) return;
    const onStorage = (e: StorageEvent) => {
      if (e.storageArea && e.storageArea !== window.localStorage) return;
      if (e.key === FORGOTTEN) {
        setSignedOut(signedOutSinceLoad());
        return;
      }
      if (!e.key?.startsWith(prefix)) return;
      const id = e.key.slice(prefix.length);
      if (id === draftId) {
        if (e.newValue === MOVED) letGo();
      } else if (band?.kind === 'offer' && id === band.found.id) setScan((n) => n + 1);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
    // `letGo` reads only the props and setters of this opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, prefix, draftId, band]);

  /** The form as a draft. */
  const formDraft = useCallback(
    (): IssueDraft => ({
      savedAt: Date.now(),
      projectId: project,
      title,
      description,
      status,
      priority,
      assigneeId: assigned,
      due,
      folderId,
      labels,
      label,
      parent: under,
    }),
    [project, title, description, status, priority, assigned, due, folderId, labels, label, under],
  );

  // Everything typed or picked is kept as it changes, until the issue is made or the draft discarded. A save storage
  // refuses clears the older copy (newIssueDraft.ts), and the dialog says it is not kept. Nothing is written while
  // Create is sending, and the entry is read first: one another tab has restored meanwhile is let go, not written over,
  // even when the news of it has not come yet.
  useEffect(() => {
    if (!open || !touched || !prefix || busy) return;
    // Signed out on purpose in another tab, which forgot every draft: none is written back (the coordinator's ruling).
    if (signedOutSinceLoad()) {
      setSignedOut(true);
      return;
    }
    if (movedAway(prefix, draftId)) {
      letGo();
      return;
    }
    setUnkept(!saveDraft(prefix, draftId, formDraft()));
    // `letGo` reads only the props and setters of this opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, touched, prefix, draftId, busy, formDraft]);

  // Which opening is showing now, so a create that ends after the dialog was closed, or opened afresh, leaves it be.
  const showing = useRef<string | null>(null);
  useEffect(() => {
    showing.current = open ? draftId : null;
  }, [open, draftId]);

  // Undo takes the focus, even where pressing Discard gave it none (Safari leaves a clicked button unfocused).
  useEffect(() => {
    if (band?.kind === 'undo') undoButton.current?.focus();
  }, [band]);

  /** Marks the form as written in, so it is kept from now on, and puts the band away. */
  const edit =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      setTouched(true);
      setDismissed(true);
      setBand(null);
      set(value);
    };

  /** A draft as it can be filed from here. */
  const fit = (d: IssueDraft): IssueDraft => {
    // Back into its own project when it may still be filed there; otherwise here, without the folder and parent of a
    // project it can no longer reach.
    // An archived project is no place to file it: the issue would land out of sight.
    const there = w?.projects.find(
      (p) => p.project._id === d.projectId && p.project.status !== 'archived' && atLeast(p.perms.issues, 'edit'),
    );
    // A folder since deleted or hidden is dropped too: the issue would be refused. Someone who has since left is
    // dropped once the people are known (above).
    const folderThere = w?.folders.some((f) => f._id === d.folderId && f.projectId === d.projectId);
    return {
      ...d,
      projectId: there ? d.projectId : projectId,
      folderId: there && folderThere ? d.folderId : null,
      parent: defaults?.parent ?? (there ? d.parent : null),
      assigneeId: !peopleLoaded || people.some((p) => p.id === d.assigneeId) ? d.assigneeId : null,
      status: (STATUSES as readonly string[]).includes(d.status) ? d.status : 'todo',
    };
  };

  const restore = async (found: KeptDraft) => {
    if (!prefix || pending.current) return;
    // Moved into this opening's entry, unless another tab has it open or restored it first (newIssueDraft.ts).
    let taken: Taken;
    pending.current = true;
    try {
      taken = await takeDraft(prefix, found.id, draftId, fit);
    } catch {
      setBand({ kind: 'note', text: NOT_RESTORED });
      return;
    } finally {
      pending.current = false;
    }
    if (taken === 'elsewhere') {
      setBand({ kind: 'note', text: OPEN_ELSEWHERE });
      return;
    }
    const next = taken.draft;
    setRefusal(null);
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
    setDismissed(true);
    setBand(null);
    setUnkept(!taken.kept);
  };

  // Discarding offers its Undo in the band, inside the dialog, so a keyboard reaches it: a toast sits outside the
  // dialog, where its focus trap keeps the keys from going.
  // Discard follows Restore's rule: not while another tab has the draft open, and not once it has moved. Undo puts back
  // what was removed, as it was then.
  const discard = async (found: KeptDraft) => {
    if (!prefix || pending.current) return;
    let gone: IssueDraft | 'elsewhere';
    pending.current = true;
    try {
      gone = await discardDraft(prefix, found.id);
    } catch {
      gone = 'elsewhere';
    } finally {
      pending.current = false;
    }
    setBand(
      gone === 'elsewhere'
        ? { kind: 'note', text: OPEN_ELSEWHERE }
        : { kind: 'undo', found: { ...found, draft: gone } },
    );
  };
  // Put back only where nothing was written since (a tab without Web Locks still writing it): never over newer typing.
  const undo = (found: KeptDraft) => {
    if (!prefix) return;
    setBand(
      putBack(prefix, found.id, found.draft) ? { kind: 'offer', found } : { kind: 'note', text: CHANGED_ELSEWHERE },
    );
  };

  const titleOver = title.trim().length - TITLE_MAX;
  const descriptionOver = description.length - DESCRIPTION_MAX;
  // Longer than the server keeps: it would be cut without a word, so it is not sent until it fits.
  const tooLong = titleOver > 0 || descriptionOver > 0;

  const destination = w?.projects.find((p) => p.project._id === project)?.project;
  const archived = destination?.status === 'archived';
  const blocked = !title.trim() || tooLong || busy || archived;
  // The refusal can arrive before the workspace learns that the project was archived.
  const alternatives = (refusal || archived) && w
    ? w.projects.filter((p) => p.project._id !== project && p.project.status !== 'archived' && atLeast(p.perms.issues, 'edit'))
    : [];

  /** Creating an issue assigned to an agent starts a run of it, so that asks first. */
  const submit = () => {
    // While it asks, the form is not submitted again: an Enter that lands on Create issue before the
    // question takes focus would otherwise open it afresh.
    if (blocked || asking?.open) return;
    if (asksBeforeAssigning(who, undefined, skippedAgents(), noRun))
      setAsking((a) => ({ open: true, n: (a?.n ?? 0) + 1 }));
    else void create();
  };

  const create = async () => {
    if (blocked) return;
    // Restored in another tab and not heard of yet: that tab has it now.
    if (prefix && movedAway(prefix, draftId)) {
      letGo();
      return;
    }
    setRefusal(null);
    const sent = draftId;
    setSending(sent);
    const withTyped = withLabel(labels, label) ?? labels;
    // While it is sent the entry is marked and held, so a close, a reopen or another tab cannot restore it and make it
    // again; a tab that goes away mid-send leaves it offered with a note (newIssueDraft.ts).
    const copy = formDraft();
    const done = prefix && !signedOutSinceLoad() ? markSending(prefix, sent, copy) : () => {};
    try {
      const r = await createIssue({
        projectId: project,
        folderId: folderId ?? undefined,
        title,
        description: description || undefined,
        status,
        priority,
        assigneeId: assigned ?? undefined,
        dueDate: due || undefined,
        labels: withTyped.length ? withTyped : undefined,
        parentId: under?._id,
      });
      toast.success(`${r.key} created`);
      // Made: its draft is done with. Creating more starts the next one clean, kept from its first key, and the offer
      // stays put away. A dialog closed meanwhile, or opened afresh, is left as it is.
      if (prefix) removeDraft(prefix, sent);
      if (showing.current !== sent) return;
      setUnkept(false);
      if (more) {
        // Only what was sent is cleared: anything typed while it was sent stays, and is kept as the next draft. A form
        // left empty keeps nothing (an empty draft is not stored).
        setTitle((t) => (t === copy.title ? '' : t));
        setDescription((d) => (d === copy.description ? '' : d));
        setLabels(withTyped);
        setLabel('');
      } else {
        setTouched(false);
        onOpenChange(false);
      }
    } catch (e) {
      // Not made: the draft is kept as it was sent, whether the dialog is still open or not, unless it was taken or
      // forgotten meanwhile (restored next door, or signed out). A dialog opened afresh looks for it again.
      if (prefix && stillSending(prefix, sent)) saveDraft(prefix, sent, copy);
      setScan((n) => n + 1);
      if (showing.current === sent) setRefusal(errorText(e));
      else toast.error(errorText(e));
    } finally {
      done();
      setSending((s) => (s === sent ? null : s));
    }
  };

  const here = destination?.name;
  const elsewhere = (found: KeptDraft) =>
    found.draft.projectId !== projectId
      ? w?.projects.find((p) => p.project._id === found.draft.projectId)?.project.name
      : undefined;
  const heading = under
    ? `New sub-issue of ${under.key}`
    : project !== projectId && here
      ? `New issue in ${here}`
      : 'New issue';
  const shownBand = band && (band.kind === 'note' || !dismissed || band.kind === 'undo') ? band : null;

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
          {/* On a phone the title sits on the line of the sheet's 44 px close, 2 px down, and stops short of it: the
              close takes 4 to 48 px from the edge, and the sheet's own 36 px of room for it is too little here. */}
          <DialogHeader className={cn('px-5', mobile ? 'pt-3.25 pr-13!' : 'pt-5 pr-12')}>
            <DialogTitle className="truncate">{heading}</DialogTitle>
            <DialogDescription className="sr-only">Describe the work and who should do it</DialogDescription>
          </DialogHeader>
          {/* The live region is there from the start, so a screen reader reads the band when it fills. */}
          <div role="status">
            {shownBand && (
              <div
                data-slot="issue-draft-offer"
                // On a phone it holds its Restore and Discard at their 44 px height.
                className={cn(
                  'mx-5 mt-4 flex items-center gap-1 rounded-md bg-fill-hover pr-1 pl-3 text-sm',
                  mobile ? 'h-11' : 'h-8',
                )}
              >
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {shownBand.kind === 'offer' ? (
                    <>
                      Unsaved issue{elsewhere(shownBand.found) ? ` in ${elsewhere(shownBand.found)}` : ''}
                      {shownBand.found.draft.sending ? `, ${PERHAPS_MADE}` : ''}:{' '}
                      <span className="text-foreground">{shownBand.found.draft.title.trim() || 'No title'}</span>
                    </>
                  ) : shownBand.kind === 'undo' ? (
                    'Draft discarded'
                  ) : (
                    shownBand.text
                  )}
                </span>
                {shownBand.kind === 'offer' && (
                  <Button type="button" size="xs" variant="ghost" onClick={() => void restore(shownBand.found)}>
                    Restore
                  </Button>
                )}
                {/* Discard becomes Undo in place, the same button, so the focus stays on it: a button taken away
                    would hand the focus back to the dialog, and a keyboard would lose its place. */}
                {shownBand.kind !== 'note' && (
                  <Button
                    ref={undoButton}
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => (shownBand.kind === 'offer' ? void discard(shownBand.found) : undo(shownBand.found))}
                  >
                    {shownBand.kind === 'offer' ? 'Discard' : 'Undo'}
                  </Button>
                )}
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
              aria-invalid={titleOver > 0 || undefined}
              aria-describedby={titleOver > 0 ? 'issue-title-over' : undefined}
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
              aria-invalid={descriptionOver > 0 || undefined}
              aria-describedby={descriptionOver > 0 ? 'issue-desc-over' : undefined}
              // A long description scrolls in its own field, so the title above and the chips below stay in view.
              className={`mt-1 max-h-80 min-h-24 resize-none overflow-y-auto py-1 text-base ${BARE}`}
            />
          </div>
          <div
            data-slot="issue-chips"
            className={cn('flex flex-wrap items-center px-5 pt-3 pb-4', mobile ? PHONE_CHIPS : 'gap-1.5')}
          >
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
            <LabelsChip labels={labels} label={label} onLabel={edit(setLabel)} onLabels={edit(setLabels)} />
          </div>
          {/* What the person should know before creating: each a line of its own, under the chips. */}
          {(refusal || archived) && (
            <div className="flex flex-col gap-2 px-5 pb-3">
              <p role="alert" className="text-xs text-danger-fg">
                {refusal ?? `${here} is archived. Restore it to create issues in it.`}
              </p>
              {alternatives.length > 0 && (
                <OptionSelect
                  aria-label="Project"
                  size="sm"
                  value=""
                  options={[
                    { value: '', label: 'Choose another project', disabled: true },
                    ...alternatives.map(({ project: p }) => ({ value: p._id, label: p.name })),
                  ]}
                  onChange={edit((id: string) => {
                    setProject(id as Id<'projects'>);
                    setParent(null);
                    setFolderId(null);
                    setRefusal(null);
                  })}
                />
              )}
            </div>
          )}
          {titleOver > 0 && (
            <p id="issue-title-over" className="px-5 pb-3 text-xs text-danger-fg">
              The title is {over(titleOver)} {titleOver === 1 ? 'character' : 'characters'} too long. Shorten it to{' '}
              {over(TITLE_MAX)}.
            </p>
          )}
          {descriptionOver > 0 && (
            <p id="issue-desc-over" className="px-5 pb-3 text-xs text-danger-fg">
              The description is {over(descriptionOver)} {descriptionOver === 1 ? 'character' : 'characters'} too long.
              Shorten it to {over(DESCRIPTION_MAX)}.
            </p>
          )}
          {/* Said as it happens: the typing is still here, but a reload or a closed tab would lose it. */}
          {(unkept || signedOut) && (
            <p role="status" data-slot="issue-draft-unkept" className="px-5 pb-3 text-xs text-muted-foreground">
              {signedOut ? SIGNED_OUT : NOT_KEPT}
            </p>
          )}
          {who?.kind === 'agent' && (
            <p className="px-5 pb-3 text-xs text-subtle-foreground">Assigning {who.name} hands it the work</p>
          )}
          {/* Its own footer row, so it carries the mark toasts keep clear of, as the shared dialog footer does. It
              stays at the foot of a dialog too short for the form, so Create issue never scrolls out of reach. */}
          <div
            data-toast-clear=""
            data-slot="new-issue-footer"
            className="sticky bottom-0 z-10 flex items-center justify-between gap-2 border-t border-border bg-popover px-5 py-4"
          >
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <Switch checked={more} onCheckedChange={(on) => setMore(on === true)} /> Create more
            </label>
            <Button type="submit" disabled={blocked}>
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
