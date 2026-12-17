import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useMutation, usePaginatedQuery, useQuery } from 'convex/react';
import { useUpdateIssue } from './optimistic';
import { useNavigate, useParams } from 'react-router';
import { format, formatDistanceToNowStrict } from 'date-fns';
import {
  ArrowRightLeft,
  Bot,
  ChevronDown,
  ChevronUp,
  Ellipsis,
  GitBranch,
  GitPullRequest,
  History,
  Link2,
  ListPlus,
  Pencil,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Hint } from '@/components/Hint';
import { TitleField } from '@/components/TitleField';
import { DeleteForeverDialog } from '@/components/DeleteForeverDialog';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MenuPopup, MenuSheet, useMenuAsSheet, type MenuItemSpec } from '@/components/ui/context-menu';
import { PageSkeleton } from '@/components/ui/skeleton';
import { mayDeleteForever } from '@/lib/deleteForever';
import { copyText } from '@/lib/clipboard';
import { PageBody, PageHeader } from '@/shell/PageHeader';
import { NotFound } from '@/shell/NotFound';
import { homeCrumb } from '@/shell/crumbs';
import { Avatar } from '@/shell/Avatar';
import { atLeast, useProject, useWorkspace } from '@/shell/workspace';
import { useSkeletonDelay } from '@/shell/QueryState';
import { Markdown } from '@/chat/Markdown';
import { Composer } from '@/chat/Composer';
import { errorText } from '@/lib/errors';
import { isIdOf } from '@/lib/ids';
import { branchName } from '../../shared/branchName';
import { AssigneePicker, PriorityPicker, StatusPicker } from './pickers';
import { SummonDialog } from '@/agents/SummonDialog';
import { useRunAvailability } from '@/agents/useRunAvailability';
import { FolderPicker } from '@/folders/FolderUI';
import { useFileItem, useFolders } from '@/folders/model';
import { IssuePins } from '@/devmode/IssuePins';
import { DescriptionHistory } from './DescriptionHistory';
import { LABELS_MAX, STATUSES } from './meta';
import { IssueReviews, useReviewState } from './IssueReviews';
import { CloseParentDialog, IssueChecklist, ParentField, SubIssues } from './IssueFamily';
import { IssueTriage } from './IssueTriage';
import { titleToSave } from './edit';
import { LabelsChip } from './LabelsChip';
import type { Status } from './meta';
import { composing, modalOpen, pageKey } from '@/lib/keys';
import { useListKeys } from '@/lib/useKeys';
import { useIsMobile } from '@/hooks/use-mobile';
import { phoneHeaderItems, runRefusal } from './phoneHeader';
import { IssueGitHub } from '@/github/IssueGitHub';
import { MergeBanner } from '@/github/MergeBanner';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { DateField } from '@/components/DateField';
import { cn } from '@/lib/utils';
import type { Crumb } from '@/components/ui/breadcrumb';
import { AttachedFiles, SentFilesMenu } from '@/attachments/AttachUI';
import { issueFiles, removeFromIssue, withFiles } from '@/attachments/files';
import { useAttachLimits, useFileDrop, useMayRemoveIssueFile, useUploads } from '@/attachments/useUploads';
import { IssueAttachments } from './IssueAttachments';

/** The agent working on the issue, and whether its claim has lapsed (KOB-14). Ticks, so a claim lapses on screen too. */
function ClaimState({ claim }: { claim: { by: string; session?: string; lapsesAt: number } }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(tick);
  }, []);
  // The holder is the assignee, shown just above, so the session is what this adds.
  const who = claim.session ? `Session ${claim.session}` : claim.by;
  if (now >= claim.lapsesAt) return <span className="px-2 text-sm text-subtle-foreground">Lapsed, was {claim.by}</span>;
  return (
    <span className="flex min-w-0 items-baseline gap-1.5 px-2 text-sm">
      <span className="truncate">{who}</span>
      <span className="shrink-0 text-xs text-subtle-foreground">{formatDistanceToNowStrict(claim.lapsesAt)} left</span>
    </span>
  );
}

/** Keyed by issue, so one issue's drafts and editor state never carry over to another. */
export function IssueDetail() {
  const { issueId } = useParams();
  return <IssueDetailView key={issueId} />;
}

/**
 * The issue's title, editable in place. The page's heading is a hidden copy of it, as on a doc: a heading that only
 * wraps the field has no name of its own, so a screen reader's heading list read it as empty.
 */
export function IssueTitle({
  title,
  canEdit,
  onChange,
  onDone,
}: {
  title: string;
  canEdit: boolean;
  onChange: (title: string) => void;
  onDone: () => void;
}) {
  return (
    <>
      <h1 className="sr-only">{title.trim() || 'Untitled'}</h1>
      <label htmlFor="issue-title-edit" className="sr-only">
        Title
      </label>
      <TitleField
        id="issue-title-edit"
        value={title}
        readOnly={!canEdit}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onDone}
        onKeyDown={(e) => e.key === 'Enter' && !composing(e) && e.currentTarget.blur()}
        className="-mx-1 w-[calc(100%+0.5rem)] bg-transparent px-1 type-title"
      />
    </>
  );
}

/** A property row (spec 7): 32 px, a 12 text-3 label in 88 px, the value as a ghost trigger in text-1. */
function Property({ label, children, top }: { label: string; children: ReactNode; top?: boolean }) {
  return (
    <div className={cn('flex min-h-8 gap-2', top ? 'items-start' : 'items-center')}>
      <dt className={cn('w-22 shrink-0 text-xs text-subtle-foreground', top && 'pt-2')}>{label}</dt>
      <dd className="flex min-w-0 flex-1 flex-wrap items-center gap-1">{children}</dd>
    </div>
  );
}

/** The issues of the project in list order (by status, then rank), for the header's "3 / 9" stepper. */
function useSiblings(projectId: Id<'projects'> | undefined) {
  const list = useQuery(api.issues.list, projectId ? { projectId } : 'skip');
  return useMemo(
    () =>
      list ? STATUSES.flatMap((s) => list.rows.filter((r) => r.issue.status === s)).map((r) => r.issue._id) : undefined,
    [list],
  );
}

function IssueDetailView() {
  const { projectId, issueId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId);
  // A mistyped or cut-off link, or an id of another table, is Not found with no call.
  const valid = isIdOf(issueId, 'issues');
  const data = useQuery(api.issues.get, valid ? { issueId: issueId as Id<'issues'> } : 'skip');
  const back = `/w/${w.workspace._id}/p/${projectId}/issues`;
  const parent = [homeCrumb(w, projectId), { label: 'Issues', to: back }];
  const late = useSkeletonDelay(valid && data === undefined);

  if (!valid || data === null || !entry)
    return (
      <div className="flex min-h-(--shell-h) flex-col">
        <NotFound kind="record" noun="issue" parent={parent} back={{ label: 'Back to issues', href: back }} />
      </div>
    );
  if (data === undefined)
    return (
      <div className="flex min-h-(--shell-h) flex-col">
        <PageHeader headless trail={parent} />
        {late && <PageSkeleton kind="record" />}
      </div>
    );
  return <Loaded data={data} back={back} parent={parent} entry={entry} />;
}

type IssueData = NonNullable<ReturnType<typeof useQuery<typeof api.issues.get>>>;

function Loaded({
  data,
  back,
  parent,
  entry,
}: {
  data: IssueData;
  back: string;
  parent: Crumb[];
  entry: NonNullable<ReturnType<typeof useProject>>;
}) {
  const w = useWorkspace();
  const { issue, canEdit, canComment } = data;
  // Newest first, a page at a time; the page on screen is the latest activity.
  const activity = usePaginatedQuery(api.issues.activity, { issueId: issue._id }, { initialNumItems: 50 });
  const update = useUpdateIssue();
  const comment = useMutation(api.issues.comment);
  const moveIssue = useMutation(api.issueBulk.move);
  const removeFile = useMutation(removeFromIssue);
  const mayRemoveFile = useMayRemoveIssueFile();
  // Files on the issue, where the backend takes them (the core's own; today's backend has none).
  const limits = useAttachLimits();
  const files = useQuery(issueFiles, limits ? { issueId: issue._id } : 'skip');
  const descriptionUploads = useUploads(limits ? { issueId: issue._id } : null, limits);
  const pasteFiles = useFileDrop(descriptionUploads);
  const navigate = useNavigate();
  const mobile = useIsMobile();
  const [title, setTitle] = useState(issue.title);
  const [editingDesc, setEditingDesc] = useState(false);
  const [desc, setDesc] = useState('');
  // The description revision the editor started from, so a save over someone else's newer text is refused.
  const [descFrom, setDescFrom] = useState(0);
  const [history, setHistory] = useState(false);
  const [label, setLabel] = useState('');
  const [running, setRunning] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [adding, setAdding] = useState(false);
  const [recording, setRecording] = useState(false);
  // A close of a parent whose sub-issues are open, waiting to be confirmed (KOB-127).
  const [closing, setClosing] = useState<Status | null>(null);
  const folders = useFolders(entry.project._id);
  const fileItem = useFileItem();
  const review = useReviewState(issue._id);
  const siblings = useSiblings(entry.project._id);
  const at = siblings?.indexOf(issue._id) ?? -1;
  const prev = at > 0 ? siblings![at - 1] : undefined;
  const next = at >= 0 && siblings && at < siblings.length - 1 ? siblings[at + 1] : undefined;

  const [seenTitle, setSeenTitle] = useState(issue.title);
  if (issue.title !== seenTitle) {
    setSeenTitle(issue.title);
    setTitle(issue.title);
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Not with a description being written: Escape from its Save button would throw the draft away.
      if (e.key === 'Escape' && pageKey(e) && !editingDesc && !modalOpen()) navigate(back);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate, back, editingDesc]);
  useListKeys({
    down: () => {
      if (next) void navigate(`${back}/${next}`);
    },
    up: () => {
      if (prev) void navigate(`${back}/${prev}`);
    },
  });

  const set = (patch: Omit<Parameters<typeof update>[0], 'issueId'>) =>
    update({ issueId: issue._id, ...patch }).catch((e) => toast.error(errorText(e)));
  const canDelete = mayDeleteForever(w, issue.creatorId);
  const openChildren = issue.children ? issue.children.total - issue.children.done : 0;
  const setStatus = (status: Status) => {
    const closes = (s: Status) => s === 'done' || s === 'canceled';
    if (closes(status) && !closes(issue.status) && openChildren > 0) setClosing(status);
    else void set({ status });
  };
  // The key at the front of the branch is what lets GitHub link the pull request to this issue.
  const branch = branchName(data.key, issue.title);
  const copyBranch = () => void copyText(branch).then((ok) => ok && toast.success('Branch name copied'));
  const editDescription = (text: string) => {
    setDesc(text);
    setDescFrom(issue.descriptionRevision ?? 0);
    setEditingDesc(true);
  };
  const saveDescription = async () => {
    try {
      await update({ issueId: issue._id, description: desc, descriptionRevision: descFrom });
      setEditingDesc(false);
    } catch (e) {
      // The text stays in the editor, so nothing typed is lost when someone else saved first.
      toast.error(errorText(e));
    }
  };
  const moveTo = async (target: Id<'projects'>, name: string) => {
    try {
      const { moved, skipped } = await moveIssue({ issueIds: [issue._id], projectId: target });
      if (moved[0]) {
        toast.success(`Moved to ${name} as ${moved[0].key}`);
        navigate(`/w/${w.workspace._id}/p/${target}/issues/${moved[0].issueId}`);
      } else if (skipped[0]) toast.error(`Not moved: ${skipped[0].reason}`);
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  const canRun = atLeast(entry.perms.agents, 'edit');
  // A phone asks only when the menu needs it; a computer's Assign agent asks for itself.
  const refused = runRefusal(useRunAvailability(mobile && canRun));
  const others = w.projects.filter((p) => p.project._id !== entry.project._id && p.project.status !== 'archived');
  const more: MenuItemSpec[] = [
    // On a phone the header's icons are rows here, each with its name (phoneHeader.ts).
    ...(mobile
      ? phoneHeaderItems({
          copyBranch,
          run: canRun ? { onSelect: () => setRunning(true), blocked: refused } : undefined,
        })
      : []),
    {
      id: 'copy-link',
      label: 'Copy link',
      icon: Link2,
      onSelect: () =>
        void copyText(window.location.href.split('?')[0]).then((ok) => ok && toast.success('Link copied')),
    },
    ...(canEdit && entry.project.status !== 'archived' && !issue.parentId
      ? [{ id: 'sub-issue', label: 'Add sub-issue', icon: ListPlus, onSelect: () => setAdding(true) }]
      : []),
    ...(review?.canRecord
      ? [{ id: 'review', label: 'Record a review round', icon: GitPullRequest, onSelect: () => setRecording(true) }]
      : []),
    ...(canEdit && others.length
      ? [
          {
            id: 'move',
            label: 'Move to project',
            icon: ArrowRightLeft,
            items: others.map((p) => ({
              id: `move-${p.project._id}`,
              label: p.project.name,
              onSelect: () => void moveTo(p.project._id, p.project.name),
            })),
          },
        ]
      : []),
    ...(canDelete
      ? [
          { separator: true } as const,
          { id: 'delete', label: 'Delete…', icon: Trash2, danger: true, onSelect: () => setDeleting(true) },
        ]
      : []),
  ];

  const lastTouched = Math.max(issue._creationTime, ...activity.results.map((a) => a.entry._creationTime));
  const properties = (
    <dl className="flex flex-col">
      <Property label="Status">
        <StatusPicker value={issue.status} disabled={!canEdit} onChange={setStatus} />
      </Property>
      <Property label="Priority">
        <PriorityPicker value={issue.priority} disabled={!canEdit} onChange={(priority) => void set({ priority })} />
      </Property>
      <Property label="Assignee">
        <AssigneePicker
          projectId={issue.projectId}
          folderId={issue.folderId}
          value={data.assignee}
          disabled={!canEdit}
          onChange={(assigneeId) => void set({ assigneeId })}
        />
      </Property>
      {(data.parent || (canEdit && !issue.children)) && (
        <Property label="Parent">
          <ParentField
            issue={issue}
            parent={data.parent}
            canEdit={canEdit}
            issuesPath={back}
            onChange={(parentId) => void set({ parentId })}
          />
        </Property>
      )}
      {data.claim && (
        <Property label="Claim">
          <ClaimState claim={data.claim} />
        </Property>
      )}
      {(folders.folders.length > 0 || issue.folderId) && (
        <Property label="Folder">
          <FolderPicker
            projectId={issue.projectId}
            value={issue.folderId}
            disabled={!canEdit}
            onChange={(to) => void fileItem('issue', issue._id, to)}
            className="max-w-full"
          />
        </Property>
      )}
      <Property label="Due">
        <DateField
          look="picker"
          value={issue.dueDate ?? ''}
          disabled={!canEdit}
          onChange={(due) => void set({ dueDate: due || null })}
          placeholder="No due date"
          aria-label="Due date"
        />
      </Property>
      <Property label="Labels" top={issue.labels.length > 0}>
        {issue.labels.map((l) => (
          <span
            key={l}
            className="inline-flex h-6 items-center gap-0.5 rounded-xs border border-border-strong pr-0.5 pl-2 text-xs text-muted-foreground"
          >
            {l}
            {canEdit && (
              <Hint label={`Remove label ${l}`}>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="size-5"
                  aria-label={`Remove label ${l}`}
                  onClick={() => void set({ labels: issue.labels.filter((x) => x !== l) })}
                >
                  <X className="size-3" />
                </Button>
              </Hint>
            )}
          </span>
        ))}
        {canEdit && issue.labels.length >= LABELS_MAX && (
          <span className="text-xs text-subtle-foreground">{LABELS_MAX} labels at most</span>
        )}
        {canEdit && issue.labels.length < LABELS_MAX && (
          // The New issue control, so it keeps its size at any width rather than taking a phone field's 16 px.
          <LabelsChip
            look="add"
            labels={issue.labels}
            label={label}
            onLabel={setLabel}
            onLabels={(labels) => void set({ labels })}
          />
        )}
      </Property>
    </dl>
  );
  // After the list, not in it: a dl holds only its label and value pairs.
  const facts = (
    <>
      <p className="mt-4 text-xs text-subtle-foreground">
        Updated {formatDistanceToNowStrict(lastTouched, { addSuffix: true })}
        {issue.completedAt && <> · done {format(issue.completedAt, 'd MMM')}</>}
      </p>
      <PanelBoundary label="GitHub section">
        <IssueGitHub issueId={issue._id} />
      </PanelBoundary>
    </>
  );

  return (
    <div className="flex min-h-(--shell-h) flex-col">
      <PageHeader
        headless
        trail={[...parent, { label: data.key, whole: true }]}
        actions={
          <div className="flex items-center gap-1">
            {siblings && at >= 0 && !mobile && (
              <div className="mr-1 flex items-center gap-1">
                <span className="text-xs text-subtle-foreground tabular-nums">
                  {at + 1} / {siblings.length}
                </span>
                <Hint label="Previous issue" shortcut="list.up">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Previous issue"
                    disabled={!prev}
                    onClick={() => prev && navigate(`${back}/${prev}`)}
                  >
                    <ChevronUp />
                  </Button>
                </Hint>
                <Hint label="Next issue" shortcut="list.down">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Next issue"
                    disabled={!next}
                    onClick={() => next && navigate(`${back}/${next}`)}
                  >
                    <ChevronDown />
                  </Button>
                </Hint>
              </div>
            )}
            {!mobile && (
              <Hint label={`Copy branch name: ${branch}`}>
                <Button variant="ghost" size="icon-sm" aria-label="Copy branch name" onClick={copyBranch}>
                  <GitBranch />
                </Button>
              </Hint>
            )}
            {canRun && !mobile && <AssignAgentButton onOpen={() => setRunning(true)} />}
            <MoreMenu items={more} />
          </div>
        }
      />
      <PanelBoundary label="GitHub banner">
        <MergeBanner projectId={entry.project._id} projectName={entry.project.name} issueId={issue._id} />
      </PanelBoundary>

      <div className="flex flex-1 max-lg:flex-col">
        <div className="min-w-0 flex-1">
          <PageBody width="read" className="max-lg:pb-6">
            <IssueTitle
              title={title}
              canEdit={canEdit}
              onChange={setTitle}
              onDone={() => {
                const nextTitle = titleToSave(title, issue.title);
                if (nextTitle) void set({ title: nextTitle });
                else setTitle(issue.title);
              }}
            />

            <IssueTriage issue={issue} issueKey={data.key} filedBy={data.creator?.name} canEdit={canEdit} />

            <div className="mt-3">
              <IssueAttachments issueId={issue._id} files={files} uploads={descriptionUploads} canEdit={canEdit}>
                {editingDesc ? (
                  <div className="flex flex-col gap-2">
                    <Textarea
                      value={desc}
                      onChange={(e) => setDesc(e.target.value)}
                      onPaste={pasteFiles.onPaste}
                      rows={10}
                      autoFocus
                      aria-label="Description (Markdown)"
                    />
                    <div className="flex justify-end gap-2">
                      <Button variant="ghost" size="sm" className="touch-face" onClick={() => setEditingDesc(false)}>
                        Cancel
                      </Button>
                      <Button size="sm" className="touch-face" onClick={() => void saveDescription()}>
                        Save
                      </Button>
                    </div>
                  </div>
                ) : issue.description ? (
                  <div className="group/desc">
                    <Markdown body={issue.description} className="text-sm leading-5 text-foreground" />
                    <div className="mt-1 flex gap-1 opacity-0 transition-opacity duration-(--dur-fast) group-hover/desc:opacity-100 focus-within:opacity-100 max-md:opacity-100">
                      {canEdit && (
                        <Button
                          variant="ghost"
                          size="xs"
                          className="-ml-2"
                          onClick={() => editDescription(issue.description ?? '')}
                        >
                          <Pencil /> Edit
                        </Button>
                      )}
                      {(issue.descriptionRevision ?? 0) > 0 && (
                        <Button variant="ghost" size="xs" aria-haspopup="dialog" onClick={() => setHistory(true)}>
                          <History /> Earlier versions
                        </Button>
                      )}
                    </div>
                  </div>
                ) : canEdit ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="-ml-2 font-normal text-subtle-foreground"
                    onClick={() => editDescription('')}
                  >
                    Add description…
                  </Button>
                ) : null}
              </IssueAttachments>
            </div>

            {mobile && (
              <div className="mt-4 border-y border-border py-2">
                {properties}
                {facts}
              </div>
            )}

            <IssueChecklist issue={issue} tickers={data.tickers} canEdit={canEdit} />

            <SubIssues issue={issue} issueKey={data.key} issuesPath={back} adding={adding} onAdding={setAdding} />

            <IssuePins issueId={issue._id} />

            <IssueReviews
              issueId={issue._id}
              issuesPath={back}
              projectArchived={entry.project.status === 'archived'}
              recording={recording}
              onRecording={setRecording}
            />

            <section className="mt-10" aria-label="Activity">
              <h2 className="mb-3 type-section">Activity</h2>
              <ol className="flex flex-col gap-2">
                <ActivityLine
                  avatar={
                    <Avatar
                      name={data.creator?.name ?? '?'}
                      url={data.creator?.avatarUrl}
                      agent={data.creator?.kind === 'agent'}
                      size="xs"
                    />
                  }
                >
                  <b className="font-medium text-foreground">{data.creator?.name}</b> created the issue ·{' '}
                  {formatDistanceToNowStrict(issue.createdAt ?? issue._creationTime, { addSuffix: true })}
                </ActivityLine>
                {activity.status === 'CanLoadMore' && (
                  <li>
                    <Button variant="ghost" size="xs" className="-ml-2" onClick={() => activity.loadMore(50)}>
                      Show earlier activity
                    </Button>
                  </li>
                )}
                {[...activity.results].reverse().map(({ entry, author, names }) =>
                  entry.kind === 'change' ? (
                    entry.github ? (
                      <ActivityLine key={entry._id} avatar={<ServiceMark icon={<GitBranch className="size-2.5" />} />}>
                        <a
                          href={entry.github.url}
                          target="_blank"
                          rel="noreferrer"
                          className="font-medium text-foreground hover:underline"
                        >
                          {entry.github.login ? `${entry.github.login} on GitHub` : 'GitHub'}
                        </a>{' '}
                        {entry.body} · {formatDistanceToNowStrict(entry._creationTime, { addSuffix: true })}
                      </ActivityLine>
                    ) : entry.source ? (
                      // A linked service opened or moved the issue. It links to its own record.
                      <ActivityLine key={entry._id} avatar={<ServiceMark icon={<Link2 className="size-2.5" />} />}>
                        <a
                          href={entry.source.url}
                          target="_blank"
                          rel="noreferrer"
                          className="font-medium text-foreground hover:underline"
                        >
                          {entry.source.name}
                        </a>{' '}
                        {entry.body} · {formatDistanceToNowStrict(entry._creationTime, { addSuffix: true })}
                      </ActivityLine>
                    ) : (
                      <ActivityLine
                        key={entry._id}
                        avatar={
                          <Avatar
                            name={author?.name ?? '?'}
                            url={author?.avatarUrl}
                            agent={author?.kind === 'agent'}
                            size="xs"
                          />
                        }
                      >
                        <b className="font-medium text-foreground">{author?.name}</b> {entry.body} ·{' '}
                        {formatDistanceToNowStrict(entry._creationTime, { addSuffix: true })}
                      </ActivityLine>
                    )
                  ) : (
                    <li key={entry._id} className="group/comment flex gap-3 py-2">
                      <Avatar
                        name={author?.name ?? '?'}
                        url={author?.avatarUrl}
                        agent={author?.kind === 'agent'}
                        size="sm"
                        className="mt-0.5"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="issue-activity-heading flex items-baseline gap-2">
                          <span className="text-sm font-medium">{author?.name}</span>
                          {author?.kind === 'agent' && <span className="text-xs text-subtle-foreground">agent</span>}
                          <Hint label={format(entry._creationTime, 'PPpp')}>
                            <time className="text-xs text-subtle-foreground">
                              {formatDistanceToNowStrict(entry._creationTime, { addSuffix: true })}
                            </time>
                          </Hint>
                          {/* A sent comment's files are taken off from its menu, never from the file itself. */}
                          <SentFilesMenu
                            files={(files ?? []).filter((f) => f.activityId === entry._id)}
                            onRemove={(f) => removeFile({ issueId: issue._id, storageId: f.storageId })}
                            canRemove={(f) => canComment && mayRemoveFile(f)}
                            label={`More actions: ${author?.name ?? 'comment'}, ${formatDistanceToNowStrict(entry._creationTime, { addSuffix: true })}`}
                            className="-my-1 ml-auto self-center opacity-0 group-hover/comment:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100 max-md:-my-3 max-md:opacity-100"
                          />
                        </div>
                        {/* A comment of files alone has no words to show. */}
                        {entry.body && <Markdown body={entry.body} names={names} className="text-sm" />}
                        <AttachedFiles files={(files ?? []).filter((f) => f.activityId === entry._id)} />
                      </div>
                    </li>
                  ),
                )}
              </ol>
              {canComment && (
                <div className="mt-4">
                  <Composer
                    allowQuestion={false}
                    projectId={issue.projectId}
                    placeholder="Leave a comment"
                    attach={{ issueId: issue._id }}
                    onSend={async (body, { files: attached }) => {
                      try {
                        await comment(withFiles({ issueId: issue._id, body }, attached));
                      } catch (e) {
                        toast.error(errorText(e));
                        throw e;
                      }
                    }}
                  />
                </div>
              )}
            </section>
          </PageBody>
        </div>

        {!mobile && (
          <aside
            className="w-70 shrink-0 border-l border-border px-4 pt-6 pb-16 max-lg:w-full max-lg:border-t max-lg:border-l-0"
            aria-label="Properties"
          >
            {properties}
            {facts}
          </aside>
        )}
      </div>
      <CloseParentDialog
        issueKey={data.key}
        closing={closing}
        open={openChildren}
        onCancel={() => setClosing(null)}
        onConfirm={(status) => {
          setClosing(null);
          void set({ status, closeWithOpenChildren: true });
        }}
      />
      <DeleteForeverDialog
        target={{ kind: 'issue', id: issue._id }}
        subject={issue.title}
        subIssues={issue.children?.total ?? 0}
        open={deleting}
        onOpenChange={setDeleting}
        onDeleted={() => navigate(back)}
      />
      {running && (
        <SummonDialog
          issueId={issue._id}
          projectId={issue.projectId}
          defaultPrompt={`Work on ${data.key}: ${issue.title}. Claim it, do it, and comment on the issue when you are done.`}
          onClose={() => setRunning(false)}
        />
      )}
      <DescriptionHistory
        issueId={issue._id}
        open={history}
        onOpenChange={setHistory}
        onUse={
          canEdit
            ? (text) => {
                setHistory(false);
                editDescription(text);
              }
            : undefined
        }
      />
    </div>
  );
}

/**
 * The header's Assign agent. It is ready at once: while run access is still being asked it is enabled and says
 * nothing about access (F34). That is safe, because the Start a run dialog it opens asks again, keeps Start off
 * until access is known and says why a run is refused. Once access is known and no agent may run, it is off and
 * its hint says why.
 */
export function AssignAgentButton({ onOpen }: { onOpen: () => void }) {
  const refused = runRefusal(useRunAvailability());
  return (
    <Hint label={refused ?? 'Assign agent'}>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Assign agent"
        aria-haspopup="dialog"
        onClick={onOpen}
        disabled={!!refused}
      >
        <Bot />
      </Button>
    </Hint>
  );
}

/** One line of activity (spec 7): 13 text-2 with an Avatar xs. */
function ActivityLine({ avatar, children }: { avatar: ReactNode; children: ReactNode }) {
  return (
    <li className="flex min-h-6 items-start gap-2 text-sm text-muted-foreground">
      <span className="mt-0.5 flex shrink-0">{avatar}</span>
      <span className="min-w-0">{children}</span>
    </li>
  );
}

/** A linked service in place of an avatar: a 16 px round with its icon. */
function ServiceMark({ icon }: { icon: ReactNode }) {
  return (
    <span
      aria-hidden
      className="flex size-4 items-center justify-center rounded-full bg-fill-selected text-faint-foreground"
    >
      {icon}
    </span>
  );
}

/** The record page's "⋯" (spec 3.5): one menu, a sheet on a phone when it runs long. */
function MoreMenu({ items }: { items: MenuItemSpec[] }) {
  const asSheet = useMenuAsSheet(items);
  const [sheet, setSheet] = useState(false);
  // Not wrapped in a Hint here: the trigger is also DropdownMenuTrigger's render, and a Hint inside it eats the menu.
  const trigger = (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="More actions"
      onClick={asSheet ? () => setSheet(true) : undefined}
    >
      <Ellipsis aria-hidden />
    </Button>
  );
  if (asSheet)
    return (
      <>
        <Hint label="More actions">{trigger}</Hint>
        <MenuSheet items={items} open={sheet} onOpenChange={setSheet} />
      </>
    );
  return (
    <DropdownMenu>
      <Hint label="More actions">
        <DropdownMenuTrigger render={trigger} />
      </Hint>
      <MenuPopup items={items} width="md" />
    </DropdownMenu>
  );
}
