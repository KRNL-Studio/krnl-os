import { useEffect, useState } from 'react';
import { useMutation, usePaginatedQuery, useQuery } from 'convex/react';
import { useUpdateIssue } from './optimistic';
import { Link, useNavigate, useParams } from 'react-router';
import { format, formatDistanceStrict, formatDistanceToNowStrict } from 'date-fns';
import { Bot, GitBranch, History, Link2, Pencil, SlidersHorizontal, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { TitleField } from '@/components/TitleField';
import { DeleteForeverDialog } from '@/components/DeleteForeverDialog';
import { mayDeleteForever } from '@/lib/deleteForever';
import { Badge } from '@/components/ui/badge';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { Avatar } from '@/shell/Avatar';
import { useProject, useWorkspace } from '@/shell/workspace';
import { Markdown } from '@/chat/Markdown';
import { Composer } from '@/chat/Composer';
import { errorText } from '@/lib/errors';
import { branchName } from '../../shared/branchName';
import { AssigneePicker, PriorityPicker, StatusPicker } from './pickers';
import { SummonDialog } from '@/agents/SummonDialog';
import { useRunAvailability } from '@/agents/useRunAvailability';
import { atLeast } from '@/shell/workspace';
import { FolderPicker } from '@/folders/FolderUI';
import { useFileItem, useFolders } from '@/folders/model';
import { IssuePins } from '@/devmode/IssuePins';
import { DescriptionHistory } from './DescriptionHistory';
import { LABEL_MAX, LABELS_MAX, STATUS } from './meta';
import { staleSince, statusSince } from '../../shared/issueView';
import { IssueReviews } from './IssueReviews';
import { CloseParentDialog, IssueChecklist, ParentField, SubIssues } from './IssueFamily';
import { IssueTriage } from './IssueTriage';
import { titleToSave, withLabel } from './edit';
import type { Status } from './meta';
import { composing, modalOpen, pageKey } from '@/lib/keys';
import { useIsMobile } from '@/hooks/use-mobile';
import { IssueGitHub } from '@/github/IssueGitHub';
import { MergeBanner } from '@/github/MergeBanner';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { Card } from '@/components/ui/card';
import { DateField } from '@/components/DateField';
import { AttachedFiles } from '@/attachments/AttachUI';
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
  if (now >= claim.lapsesAt) return <span className="text-muted-foreground" title={`Was held by ${claim.by}`}>Claim lapsed</span>;
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
      <span className="truncate">{who}</span>
      <span className="text-sm text-muted-foreground">lapses in {formatDistanceToNowStrict(claim.lapsesAt)}</span>
    </span>
  );
}

/** How long the issue has been In progress or In review, where waiting matters, and whether it has gone stale (KOB-129).
 *  Render it keyed by statusSince(issue), so a status change starts a fresh clock: the clock read when the page
 *  opened would put the change after "now", and the age shown would be the time from opening the page to the change. */
function StatusAge({ issue }: { issue: Doc<'issues'> }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(tick);
  }, []);
  if (issue.status !== 'in_progress' && issue.status !== 'in_review') return null;
  const stale = staleSince(issue, now) !== null;
  return (
    <span
      className="text-sm text-muted-foreground"
      title={stale ? 'Stale: in review, or in progress with no activity, for more than 3 days' : undefined}
    >
      {STATUS[issue.status].label} for {formatDistanceStrict(statusSince(issue), now)}
      {stale && ' · stale'}
    </span>
  );
}

/** Keyed by issue, so one issue's drafts and editor state never carry over to another. */
export function IssueDetail() {
  const { issueId } = useParams();
  return <IssueDetailView key={issueId} />;
}

function IssueDetailView() {
  const { projectId, issueId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId)!;
  const data = useQuery(api.issues.get, { issueId: issueId as Id<'issues'> });
  // Newest first, a page at a time; the page on screen is the latest activity.
  const activity = usePaginatedQuery(api.issues.activity, { issueId: issueId as Id<'issues'> }, { initialNumItems: 50 });
  const runAvailability = useRunAvailability();
  const update = useUpdateIssue();
  const comment = useMutation(api.issues.comment);
  const removeFile = useMutation(removeFromIssue);
  const mayRemoveFile = useMayRemoveIssueFile();
  // Files on the issue, where the backend takes them (the core's own; today's backend has none).
  const limits = useAttachLimits();
  const files = useQuery(issueFiles, limits ? { issueId: issueId as Id<'issues'> } : 'skip');
  const descriptionUploads = useUploads(limits ? { issueId: issueId as Id<'issues'> } : null, limits);
  const pasteFiles = useFileDrop(descriptionUploads);
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [editingDesc, setEditingDesc] = useState(false);
  const [desc, setDesc] = useState('');
  // The description revision the editor started from, so a save over someone else's newer text is refused.
  const [descFrom, setDescFrom] = useState(0);
  const [history, setHistory] = useState(false);
  const [label, setLabel] = useState('');
  const [running, setRunning] = useState(false);
  const [propertiesOpen, setPropertiesOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // A close of a parent whose sub-issues are open, waiting to be confirmed (KOB-127).
  const [closing, setClosing] = useState<Status | null>(null);
  const folders = useFolders(projectId);
  const fileItem = useFileItem();
  const mobile = useIsMobile();
  const back = `/w/${w.workspace._id}/p/${projectId}/issues`;

  useEffect(() => {
    if (data) setTitle(data.issue.title);
  }, [data?.issue.title]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Not with a description being written: Escape from its Save button would throw the draft away.
      if (e.key === 'Escape' && pageKey(e) && !editingDesc && !modalOpen()) navigate(back);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate, back, editingDesc]);

  if (data === undefined) return <PageHeader title="Loading…" />;
  if (data === null)
    return (
      <>
        <PageHeader title="Not found" />
        <Empty title="This issue is gone, or you cannot see it" action={{ label: 'Back to issues', render: <Link to={back} /> }} />
      </>
    );

  const { issue, canEdit, canComment } = data;
  const set = (patch: Omit<Parameters<typeof update>[0], 'issueId'>) => update({ issueId: issue._id, ...patch }).catch((e) => toast.error(errorText(e)));
  const canDelete = mayDeleteForever(w, issue.creatorId);
  const openChildren = issue.children ? issue.children.total - issue.children.done : 0;
  const setStatus = (status: Status) => {
    const closes = (s: Status) => s === 'done' || s === 'canceled';
    if (closes(status) && !closes(issue.status) && openChildren > 0) setClosing(status);
    else void set({ status });
  };
  // The key at the front of the branch is what lets GitHub link the pull request to this issue.
  const branch = branchName(data.key, issue.title);
  const copyBranch = async () => {
    try {
      await navigator.clipboard.writeText(branch);
      toast.success('Branch name copied');
    } catch {
      toast.error(`Could not copy. The branch name is ${branch}`);
    }
  };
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

  const properties = (<>
          <dl className="grid grid-cols-[88px_1fr] items-center gap-y-2 text-base">
            <dt className="text-muted-foreground">Status</dt>
            <dd className="flex min-w-0 flex-wrap items-center gap-x-2"><StatusPicker value={issue.status} disabled={!canEdit} onChange={setStatus} /><StatusAge key={statusSince(issue)} issue={issue} /></dd>
            <dt className="text-muted-foreground">Priority</dt>
            <dd><PriorityPicker value={issue.priority} disabled={!canEdit} onChange={(priority) => void set({ priority })} /></dd>
            <dt className="text-muted-foreground">Assignee</dt>
            <dd><AssigneePicker projectId={issue.projectId} folderId={issue.folderId} value={data.assignee} disabled={!canEdit} onChange={(assigneeId) => void set({ assigneeId })} /></dd>
            {(data.parent || (canEdit && !issue.children)) && (
              <>
                <dt className="text-muted-foreground">Parent</dt>
                <dd className="min-w-0">
                  <ParentField issue={issue} parent={data.parent} canEdit={canEdit} issuesPath={back} onChange={(parentId) => void set({ parentId })} />
                </dd>
              </>
            )}
            {data.claim && (
              <>
                <dt className="text-muted-foreground">Claim</dt>
                <dd className="min-w-0"><ClaimState claim={data.claim} /></dd>
              </>
            )}
            {(folders.folders.length > 0 || issue.folderId) && (
              <>
                <dt className="text-muted-foreground">Folder</dt>
                <dd className="min-w-0"><FolderPicker projectId={issue.projectId} value={issue.folderId} disabled={!canEdit} onChange={(to) => void fileItem('issue', issue._id, to)} className="max-w-full" /></dd>
              </>
            )}
            <dt className="text-muted-foreground">Due</dt>
            <dd className="min-w-0">
              <DateField look="picker" value={issue.dueDate ?? ''} disabled={!canEdit} onChange={(due) => void set({ dueDate: due || null })} placeholder="No due date" aria-label="Due date" />
            </dd>
            <dt className="self-start pt-1 text-muted-foreground">Labels</dt>
            <dd className="flex flex-wrap items-center gap-1">
              {issue.labels.map((l) => (
                <Badge key={l} variant="outline" className="gap-1 font-normal">
                  {l}
                  {canEdit && (
                    <button type="button" aria-label={`Remove label ${l}`} onClick={() => void set({ labels: issue.labels.filter((x) => x !== l) })}>
                      <X className="size-3" />
                    </button>
                  )}
                </Badge>
              ))}
              {canEdit && issue.labels.length >= LABELS_MAX && (
                <span className="text-xs text-muted-foreground">{LABELS_MAX} labels at most</span>
              )}
              {canEdit && issue.labels.length < LABELS_MAX && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const labels = withLabel(issue.labels, label);
                    if (labels) void set({ labels });
                    setLabel('');
                  }}
                >
                  <Input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={LABEL_MAX} placeholder="Add label" aria-label={`Add label, up to ${LABEL_MAX} characters`} className="h-7 w-28 text-xs" />
                </form>
              )}
            </dd>
          </dl>
          <p className="mt-6 text-xs text-muted-foreground">
            Updated {formatDistanceToNowStrict(Math.max(issue._creationTime, ...activity.results.map((a) => a.entry._creationTime)), { addSuffix: true })}
            {issue.completedAt && <> · done {format(issue.completedAt, 'd MMM')}</>}
          </p>
          <PanelBoundary label="GitHub section"><IssueGitHub issueId={issue._id} /></PanelBoundary>
  </>);

  const notices = (
    <PanelBoundary label="GitHub banner">
      <MergeBanner projectId={entry.project._id} projectName={entry.project.name} issueId={issue._id} />
    </PanelBoundary>
  );

  return (
    <div className="flex h-(--shell-h) flex-col">
      <PageHeader headless trail={[homeCrumb(w, entry.project._id), { label: 'Issues', to: back }, { label: data.key, whole: true }]}>
        <Button data-mobile-only className="md:hidden" variant="ghost" size="icon-sm" aria-label="Issue properties" title="Issue properties" aria-haspopup="dialog" onClick={() => setPropertiesOpen(true)}><SlidersHorizontal /></Button>
        <Button variant="ghost" size="sm" aria-label="Copy branch name" title={`Copy branch name: ${branch}`} onClick={() => void copyBranch()}>
          <GitBranch /> <span data-mobile-hide>Copy branch name</span>
        </Button>
        {atLeast(entry.perms.agents, 'edit') && (
          <Button variant="outline" size="sm" aria-label="Hand to an agent" aria-haspopup="dialog" onClick={() => setRunning(true)} disabled={!runAvailability?.some((a) => a.access.allowed)} title={runAvailability?.some((a) => a.access.allowed) ? 'Hand to an agent' : runAvailability?.[0]?.access.reason ?? 'Checking run access'}>
            <Bot /> <span data-mobile-hide>Hand to an agent</span>
          </Button>
        )}
        {canDelete && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Delete issue"
            title="Delete issue"
            aria-haspopup="dialog"
            onClick={() => setDeleting(true)}
          >
            <Trash2 />
          </Button>
        )}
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
          open={deleting}
          onOpenChange={setDeleting}
          onDeleted={() => navigate(back)}
        />
        <Button data-mobile-hide variant="ghost" size="icon-sm" aria-label="Close" title="Close (Esc)" render={<Link to={back} />}>
          <X />
        </Button>
      </PageHeader>
      {!mobile && notices}

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
        {/* On a phone the notices scroll away with the issue, so they never hold half the screen. */}
        {mobile && notices}
        <div className="min-w-0 flex-1 px-4 py-6 lg:overflow-y-auto lg:px-10">
          <div className="mx-auto max-w-3xl">
            <label htmlFor="issue-title-edit" className="sr-only">Title</label>
            {/* The title is the page's heading and stays editable: the field sits inside the h1, so a screen reader's
                heading list names the issue, and the crumb above holds only the key. */}
            <h1>
              <TitleField
                id="issue-title-edit"
                value={title}
                readOnly={!canEdit}
                onChange={(e) => setTitle(e.target.value)}
                onBlur={() => {
                  const next = titleToSave(title, issue.title);
                  if (next) void set({ title: next });
                  else setTitle(issue.title);
                }}
                onKeyDown={(e) => e.key === 'Enter' && !composing(e) && e.currentTarget.blur()}
                className="w-full rounded-md bg-transparent font-display text-xl leading-tight font-bold tracking-[-0.03em] sm:text-2xl"
              />
            </h1>

            <IssueTriage issue={issue} issueKey={data.key} filedBy={data.creator?.name} canEdit={canEdit} />

            <div className="mt-4">
              <IssueAttachments issueId={issue._id} files={files} uploads={descriptionUploads} canEdit={canEdit}>
              {editingDesc ? (
                <div className="space-y-2">
                  <Textarea value={desc} onChange={(e) => setDesc(e.target.value)} onPaste={pasteFiles.onPaste} rows={10} autoFocus aria-label="Description (Markdown)" />
                  <div className="flex justify-end gap-2">
                    <Button variant="ghost" size="sm" className="touch-face" onClick={() => setEditingDesc(false)}>Cancel</Button>
                    <Button size="sm" className="touch-face" onClick={() => void saveDescription()}>Save</Button>
                  </div>
                </div>
              ) : issue.description ? (
                <div className="group relative">
                  <Markdown body={issue.description} className="text-md" />
                  <div className="mt-2 flex flex-wrap gap-1">
                    {canEdit && (
                      <Button variant="ghost" size="xs" onClick={() => editDescription(issue.description ?? '')}>
                        <Pencil /> Edit description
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
                <button type="button" onClick={() => editDescription('')} className="text-base text-muted-foreground hover:text-foreground">
                  Add a description…
                </button>
              ) : null}
              </IssueAttachments>
            </div>

            <IssueChecklist issue={issue} tickers={data.tickers} canEdit={canEdit} />

            <SubIssues issue={issue} issueKey={data.key} canEdit={canEdit} issuesPath={back} />

            <IssuePins issueId={issue._id} />

            <IssueReviews issueId={issue._id} issuesPath={back} />

            <section className="mt-10" aria-label="Activity">
              <h2 className="mb-3 text-base font-semibold">Activity</h2>
              <ol className="space-y-3">
                <li className="flex items-center gap-2 text-base text-muted-foreground">
                  <Avatar name={data.creator?.name ?? '?'} url={data.creator?.avatarUrl} agent={data.creator?.kind === 'agent'} size={18} />
                  <span><b className="font-medium text-foreground">{data.creator?.name}</b> created the issue · {formatDistanceToNowStrict(issue.createdAt ?? issue._creationTime, { addSuffix: true })}</span>
                </li>
                {activity.status === 'CanLoadMore' && (
                  <li>
                    <Button variant="ghost" size="sm" onClick={() => activity.loadMore(50)}>Load earlier activity</Button>
                  </li>
                )}
                {[...activity.results].reverse().map(({ entry, author, names }) =>
                  entry.kind === 'change' ? (
                    <li key={entry._id} className="flex items-center gap-2 text-base text-muted-foreground">
                      {entry.github ? (
                        <>
                          <span className="flex size-[18px] shrink-0 items-center justify-center rounded-full bg-muted" aria-hidden><GitBranch className="size-3" /></span>
                          <span>
                            <a href={entry.github.url} target="_blank" rel="noreferrer" className="font-medium text-foreground hover:underline">{entry.github.login ? `${entry.github.login} on GitHub` : 'GitHub'}</a>{' '}
                            {entry.body} · {formatDistanceToNowStrict(entry._creationTime, { addSuffix: true })}
                          </span>
                        </>
                      ) : entry.source ? (
                        // A linked service, such as what's true?, opened or moved the issue. It links to its own record.
                        <>
                          <span className="flex size-[18px] shrink-0 items-center justify-center rounded-full bg-muted" aria-hidden><Link2 className="size-3" /></span>
                          <span>
                            <a href={entry.source.url} target="_blank" rel="noreferrer" className="font-medium text-foreground hover:underline">{entry.source.name}</a>{' '}
                            {entry.body} · {formatDistanceToNowStrict(entry._creationTime, { addSuffix: true })}
                          </span>
                        </>
                      ) : (
                        <>
                          <Avatar name={author?.name ?? '?'} url={author?.avatarUrl} agent={author?.kind === 'agent'} size={18} />
                          <span><b className="font-medium text-foreground">{author?.name}</b> {entry.body} · {formatDistanceToNowStrict(entry._creationTime, { addSuffix: true })}</span>
                        </>
                      )}
                    </li>
                  ) : (
                    <Card render={<li />} key={entry._id} className="p-3">
                      <div className="issue-activity-heading mb-1 flex items-center gap-2 text-base">
                        <Avatar name={author?.name ?? '?'} url={author?.avatarUrl} agent={author?.kind === 'agent'} size={20} />
                        <b className="font-medium">{author?.name}</b>
                        {author?.kind === 'agent' && <Badge className="h-4 px-1 text-2xs">agent</Badge>}
                        <time className="text-xs text-muted-foreground" title={format(entry._creationTime, 'PPpp')}>
                          {formatDistanceToNowStrict(entry._creationTime, { addSuffix: true })}
                        </time>
                      </div>
                      {/* A comment of files alone has no words to show. */}
                      {entry.body && <Markdown body={entry.body} names={names} className="text-base" />}
                      <AttachedFiles
                        files={(files ?? []).filter((f) => f.activityId === entry._id)}
                        onRemove={(f) => removeFile({ issueId: issue._id, storageId: f.storageId })}
                        canRemove={(f) => canComment && mayRemoveFile(f)}
                      />
                    </Card>
                  ),
                )}
              </ol>
              {canComment && (
                <div className="mt-4">
                  <Composer
                    allowQuestion={false}
                    projectId={issue.projectId}
                    placeholder="Leave a comment. @mention a person or an agent"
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
          </div>
        </div>

        <aside data-mobile-hide className="shrink-0 border-t px-4 py-4 lg:w-72 lg:border-t-0 lg:border-l" aria-label="Properties">
          {properties}
        </aside>
      </div>
      <Sheet open={propertiesOpen} onOpenChange={setPropertiesOpen}>
        <SheetContent side="bottom" className="properties-sheet">
          <SheetHeader className="p-0 pr-10 pb-3"><SheetTitle>Issue properties</SheetTitle></SheetHeader>
          {properties}
        </SheetContent>
      </Sheet>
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
