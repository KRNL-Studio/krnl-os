import { memo, useEffect, useState, type ReactNode } from 'react';
import { useConvex, useMutation, usePaginatedQuery, useQuery } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { useNavigate } from 'react-router';
import {
  ArrowRightLeft,
  Bot,
  ChevronDown,
  ChevronRight,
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
import { useServerReason } from '@/components/serverAction';
import { toast } from 'sonner';
import { api, type Doc, type Id } from '../../shared/api';
import { branchName } from '../../shared/branchName';
import type { Run } from '@/agents/model';
import { SourceRequests } from '@/agents/RunRequests';
import { SummonDialog } from '@/agents/SummonDialog';
import { useRunAvailability } from '@/agents/useRunAvailability';
import { errorCode } from '@/appPages/core';
import { AttachedFiles, SentFilesMenu } from '@/attachments/AttachUI';
import { issueFiles, removeFromIssue } from '@/attachments/files';
import { useAttachLimits, useFileDrop, useMayRemoveIssueFile, useUploads } from '@/attachments/useUploads';
import { Composer } from '@/chat/Composer';
import { chatDraftKey } from '@/chat/drafts';
import { Markdown } from '@/chat/Markdown';
import { DeleteForeverDialog } from '@/components/DeleteForeverDialog';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { MenuPopup, MenuSheet, useMenuAsSheet, type MenuItemSpec } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Textarea } from '@/components/ui/textarea';
import { IssuePins } from '@/devmode/IssuePins';
import { FolderPicker } from '@/folders/FolderUI';
import { useFileItem, useFolders } from '@/folders/model';
import { IssueGitHub } from '@/github/IssueGitHub';
import { MergeBanner } from '@/github/MergeBanner';
import { Ago } from '@/lib/Ago';
import { aiName } from '@/lib/aiName';
import { copyText } from '@/lib/clipboard';
import { changeDates, elapsed, shortDay, stamp, timeLeft } from '@/lib/dates';
import { mayDeleteForever } from '@/lib/deleteForever';
import { errorText } from '@/lib/errors';
import { FIRST_ACTIVITY } from '@/lib/opens';
import { same } from '@/lib/same';
import { signedBy } from '@/lib/signed';
import { Avatar } from '@/shell/Avatar';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { atLeast, useWorkspace, type useProject } from '@/shell/workspace';
import { activityRows } from './activityRows';
import { keepDescription } from './descriptionDraft';
import { DescriptionHistory } from './DescriptionHistory';
import { IssueAttachments } from './IssueAttachments';
import { CloseParentDialog, IssueChecklist, ParentField, SubIssues } from './IssueFamily';
import { IssueReviews, useReviewState } from './IssueReviews';
import type { Doing, IssueData } from './IssueSheet';
import { IssueTriage } from './IssueTriage';
import { LabelsChip } from './LabelsChip';
import { LABELS_MAX } from './meta';
import { isNew, useComment, useMoveIssues, useUpdateIssue } from './optimistic';

type Entry = NonNullable<ReturnType<typeof useProject>>;
type Shared = { data: IssueData; entry: Entry; back: string; onDoing: (doing: Doing | null) => void };

/** Everything on an issue under its title and its sentence. */
export function IssueBody({ data, entry, back, doing, onDoing, onGone }: Shared & { doing: Doing | null; onGone: () => void }) {
  const { issue, canEdit, canComment } = data;
  const update = useUpdateIssue();
  const set = (patch: Omit<Parameters<typeof update>[0], 'issueId'>) =>
    void update({ issueId: issue._id, ...patch }).catch((e) => toast.error(errorText(e)));
  const archived = entry.project.status === 'archived';
  const creator = data.creator && signedBy(issue, data.creator.name);
  const limits = useAttachLimits();
  const files = useQuery(issueFiles, limits ? { issueId: issue._id } : 'skip');
  const is = (what: Doing['what']) => doing?.what === what;
  const toggle = (what: 'sub' | 'review' | 'delete' | 'history') => (open: boolean) => onDoing(open ? { what } : null);

  return (
    <>
      <Facts data={data} back={back} set={set} />
      <PanelBoundary label="GitHub banner">
        <MergeBanner projectId={entry.project._id} projectName={entry.project.name} issueId={issue._id} />
      </PanelBoundary>
      <IssueTriage issue={issue} issueKey={data.key} filedBy={creator} canEdit={canEdit} />
      <SourceRequests issueId={issue._id} />
      <Description issue={issue} files={files} canEdit={canEdit} doing={doing} onDoing={onDoing} />
      <AtWork issueId={issue._id} canStop={atLeast(entry.perms.agents, 'edit')} />
      <IssueChecklist issue={issue} tickers={data.tickers} canEdit={canEdit} />
      <SubIssues
        issue={issue}
        issueKey={data.key}
        issuesPath={back}
        canAdd={canEdit && !archived && !issue.parentId}
        adding={is('sub')}
        onAdding={toggle('sub')}
      />
      <IssuePins issueId={issue._id} />
      <IssueReviews
        issueId={issue._id}
        issuesPath={back}
        projectArchived={archived}
        recording={is('review')}
        onRecording={toggle('review')}
      />
      <PanelBoundary label="GitHub section">
        <IssueGitHub issueId={issue._id} />
      </PanelBoundary>
      <Log data={data} files={files} canComment={canComment} creator={creator} />
      <CloseParentDialog
        issueKey={data.key}
        closing={doing?.what === 'close' ? doing.status : null}
        open={issue.children ? issue.children.total - issue.children.done : 0}
        onCancel={() => onDoing(null)}
        onConfirm={(status) => {
          onDoing(null);
          set({ status, closeWithOpenChildren: true });
        }}
      />
      <DeleteForeverDialog
        target={{ kind: 'issue', id: issue._id }}
        subject={issue.title}
        subIssues={issue.children?.total ?? 0}
        open={is('delete')}
        onOpenChange={toggle('delete')}
        onDeleted={onGone}
      />
      {is('agent') && (
        <SummonDialog
          issueId={issue._id}
          projectId={issue.projectId}
          defaultPrompt={`Work on ${data.key}: ${issue.title}. Claim it, do it, and comment on the issue when you are done.`}
          onClose={() => onDoing(null)}
        />
      )}
      <DescriptionHistory
        issueId={issue._id}
        open={is('history')}
        onOpenChange={toggle('history')}
        onUse={canEdit ? (text) => onDoing({ what: 'write', text }) : undefined}
      />
    </>
  );
}

/** What else is known about it, on one quiet line: its parent, who holds it, its folder, its labels, when it was done. */
function Facts({
  data,
  back,
  set,
}: Pick<Shared, 'data' | 'back'> & { set: (patch: { parentId?: Id<'issues'> | null; labels?: string[] }) => void }) {
  const { issue, canEdit, parent, claim } = data;
  const folders = useFolders(issue.projectId);
  const file = useFileItem();
  const [label, setLabel] = useState('');
  const full = issue.labels.length >= LABELS_MAX;
  const showParent = parent || (canEdit && !issue.children);
  const showFolder = folders.folders.length > 0 || issue.folderId;
  if (!showParent && !showFolder && !claim && !issue.labels.length && !canEdit && !issue.completedAt) return null;
  return (
    <div className="issue-facts">
      {issue.completedAt && <span>Done {shortDay(issue.completedAt)}</span>}
      {claim && <Claim claim={claim} />}
      {issue.labels.map((l) => (
        <span key={l} className="issue-label">
          {l}
          {canEdit && (
            <Hint label={`Remove label ${l}`}>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove label ${l}`}
                onClick={() => set({ labels: issue.labels.filter((x) => x !== l) })}
              >
                <X />
              </Button>
            </Hint>
          )}
        </span>
      ))}
      {canEdit && full && <span>{LABELS_MAX} labels at most</span>}
      {canEdit && !full && (
        <LabelsChip look="add" labels={issue.labels} label={label} onLabel={setLabel} onLabels={(labels) => set({ labels })} />
      )}
      {showParent && (
        <ParentField issue={issue} parent={parent} canEdit={canEdit} issuesPath={back} onChange={(parentId) => set({ parentId })} />
      )}
      {showFolder && (
        <FolderPicker
          projectId={issue.projectId}
          value={issue.folderId}
          disabled={!canEdit}
          onChange={(to) => void file('issue', issue._id, to)}
        />
      )}
    </div>
  );
}

/** The session working on the issue, and whether its claim has lapsed (KOB-14). Ticks, so a claim lapses on screen too. */
function Claim({ claim }: { claim: { by: string; session?: string; lapsesAt: number } }) {
  const now = useTick(30_000);
  const by = aiName(claim.by);
  if (now >= claim.lapsesAt) return <span>Claim lapsed, was {by}</span>;
  return (
    <span>
      Claimed by {by}
      {claim.session && ` in ${claim.session}`}, {timeLeft(claim.lapsesAt, now)} left
    </span>
  );
}

function useTick(every: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(tick);
  }, [every]);
  return now;
}

/** What an AI is doing on this issue right now, from its own output. Nothing when none is. */
function AtWork({ issueId, canStop }: { issueId: Id<'issues'>; canStop: boolean }) {
  const w = useWorkspace();
  const runs = useQuery(api.runs.list, { workspaceId: w.workspace._id, issueId });
  const live = runs?.filter(({ run }) => run.status === 'running' || run.status === 'queued') ?? [];
  return live.map((r) => <LiveRun key={r.run._id} r={r} canStop={canStop} />);
}

/** The last few lines an AI wrote. */
const lines = (tail?: string) =>
  (tail ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-4);

function LiveRun({ r: { run, agent }, canStop }: { r: Run; canStop: boolean }) {
  const name = aiName(agent.name);
  const cancel = useMutation(api.runs.cancel);
  const [stopping, setStopping] = useState(false);
  const running = run.status === 'running';
  const now = useTick(running ? 1000 : 60_000);
  const said = lines(run.tail);
  return (
    <section className="issue-live" aria-label={`${name} on this issue`}>
      <div>
        <i aria-hidden data-running={running || undefined} />
        <h2>
          {name} {running ? 'is working' : 'is waiting to start'}
        </h2>
        {running && <time>{elapsed(now - (run.startedAt ?? run._creationTime))}</time>}
        {canStop && (
          <Button
            variant="ghost"
            disabled={stopping}
            aria-label={`Stop ${name}`}
            onClick={() => {
              setStopping(true);
              cancel({ runId: run._id }).catch((e) => {
                setStopping(false);
                toast.error(errorText(e));
              });
            }}
          >
            Stop
          </Button>
        )}
      </div>
      {said.length > 0 ? said.map((line, i) => <p key={i}>{line}</p>) : !running && run.waiting && <p>{run.waiting}</p>}
    </section>
  );
}

/** The description, read or being written. Files on it are attached by the button, a paste or a drop. */
function Description({
  issue,
  files,
  canEdit,
  doing,
  onDoing,
}: {
  issue: Doc<'issues'>;
  files: Parameters<typeof IssueAttachments>[0]['files'];
  canEdit: boolean;
  doing: Doing | null;
  onDoing: (doing: Doing | null) => void;
}) {
  const limits = useAttachLimits();
  const uploads = useUploads(limits ? { issueId: issue._id } : null, limits);
  const paste = useFileDrop(uploads);
  return (
    <div className="issue-copy">
      <IssueAttachments issueId={issue._id} files={files} uploads={uploads} canEdit={canEdit}>
        {doing?.what === 'write' && (canEdit || !doing.kept) ? (
          <Writing issue={issue} from={doing} onPaste={paste.onPaste} onDone={() => onDoing(null)} />
        ) : issue.description ? (
          <Markdown body={issue.description} />
        ) : (
          canEdit && (
            <Button variant="ghost" className="issue-add-words" onClick={() => onDoing({ what: 'write', text: '' })}>
              Add a description
            </Button>
          )
        )}
      </IssueAttachments>
    </div>
  );
}

function Writing({
  issue,
  from,
  onPaste,
  onDone,
}: {
  issue: Doc<'issues'>;
  from: Extract<Doing, { what: 'write' }>;
  onPaste: ReturnType<typeof useFileDrop>['onPaste'];
  onDone: () => void;
}) {
  const w = useWorkspace();
  const update = useUpdateIssue();
  const [text, setText] = useState(from.text);
  // The revision this text started from, so a save over someone else's newer text is refused.
  const [revision] = useState(from.kept?.revision ?? issue.descriptionRevision ?? 0);
  const [saving, setSaving] = useState(false);
  const reason = useServerReason();
  const write = (next: string) => {
    setText(next);
    keepDescription(w.me._id, issue._id, next === (issue.description ?? '') ? null : { text: next, revision });
  };
  const done = () => {
    keepDescription(w.me._id, issue._id, null);
    onDone();
  };
  const save = async () => {
    if (reason) {
      toast.error(reason);
      return;
    }
    setSaving(true);
    try {
      await update({ issueId: issue._id, description: text, descriptionRevision: revision });
      done();
    } catch (e) {
      // The text stays in the editor, so nothing typed is lost when someone else saved first.
      toast.error(errorText(e));
      // It says to copy the text and reload. The reload then has to show the new version, not these words again.
      if (errorCode(e) === 'conflict') keepDescription(w.me._id, issue._id, null);
      setSaving(false);
    }
  };
  return (
    <div className="flex flex-col gap-2">
      <Textarea
        value={text}
        onChange={(e) => write(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
          e.preventDefault();
          if (!saving) void save();
        }}
        onPaste={onPaste}
        rows={10}
        // Coming back to kept words leaves the focus alone, so J and K still go through the list.
        autoFocus={!from.kept}
        aria-label="Description (Markdown)"
      />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={done}>
          Cancel
        </Button>
        <Button requiresServer disabled={saving} onClick={() => void save()}>
          Save
        </Button>
      </div>
    </div>
  );
}

type Files = NonNullable<Parameters<typeof IssueAttachments>[0]['files']>;
const NO_FILES: Files = [];

/** What happened to the issue, oldest first, and the box to say something. */
export function Log({
  data,
  files,
  canComment,
  creator,
}: {
  data: Pick<IssueData, 'issue'>;
  files: Files | undefined;
  canComment: boolean;
  creator?: string;
}) {
  const { issue } = data;
  const w = useWorkspace();
  const client = useConvex();
  const comment = useComment();
  // Newest first, a page at a time. The page on screen is the latest activity.
  const activity = usePaginatedQuery(api.issues.activity, { issueId: issue._id }, { initialNumItems: FIRST_ACTIVITY });
  const [all, setAll] = useState(false);
  const events = activityRows(activity.results, all);
  // A comment on its way has this device's time, and may yet be refused.
  const landed = activity.results.filter(({ entry }) => !isNew(entry._id));
  const mine = landed.flatMap(({ entry, author }) =>
    entry.kind === 'comment' && author?._id === w.me._id ? [{ body: entry.body, at: entry._creationTime }] : [],
  );
  const Fold = all ? ChevronDown : ChevronRight;
  return (
    <>
      <section className="issue-log" aria-label="Activity">
        <h2 className="sr-only">Activity</h2>
        <ol>
          {events.earlier > 0 && (
            <li>
              <Button variant="ghost" aria-expanded={all} onClick={() => setAll(!all)}>
                <Fold aria-hidden /> {events.earlier} earlier changes
              </Button>
            </li>
          )}
          {events.showCreation && (
            <Line at={issue.createdAt ?? issue._creationTime}>
              <b>{creator ?? 'Someone'}</b> made this issue
            </Line>
          )}
          {activity.status === 'CanLoadMore' && (
            <li>
              <Button variant="ghost" onClick={() => activity.loadMore(50)}>
                Show earlier activity
              </Button>
            </li>
          )}
          {events.rows.map((row) =>
            row.entry.kind === 'change' ? (
              <Changed key={row.entry._id} row={row} />
            ) : (
              <Said
                key={row.entry._id}
                row={row}
                files={files?.filter((f) => f.activityId === row.entry._id) ?? NO_FILES}
                canComment={canComment}
              />
            ),
          )}
        </ol>
      </section>
      {canComment && (
        <div className="issue-write">
          <Composer
            compact
            allowQuestion={false}
            projectId={issue.projectId}
            placeholder="Say something, or ask an AI"
            attach={{ issueId: issue._id }}
            draft={chatDraftKey(client.homeId, w.me._id, issue._id)}
            feed={landed.length ? { newest: landed[0].entry._creationTime, mine } : undefined}
            onSend={async (body, { files: attached }) => {
              try {
                await comment({ issueId: issue._id, body, files: attached });
              } catch (e) {
                toast.error(errorText(e));
                throw e;
              }
            }}
          />
        </div>
      )}
    </>
  );
}

type Row = FunctionReturnType<typeof api.issues.activity>['page'][number];
const byWho = ({ entry, author }: Row) => (author ? signedBy(entry, author.name) : 'Someone');

/** One change. A long issue has hundreds of rows, so each is drawn again only when it says something new. */
const Changed = memo(function Changed({ row }: { row: Row }) {
  const { entry } = row;
  // A linked service, or GitHub, opened or moved the issue. It links to its own record.
  const from = entry.github
    ? { url: entry.github.url, name: entry.github.login ? `${entry.github.login} on GitHub` : 'GitHub' }
    : entry.source;
  return (
    <Line at={entry._creationTime}>
      {from ? (
        <a href={from.url} target="_blank" rel="noreferrer">
          {from.name}
        </a>
      ) : (
        <b>{byWho(row)}</b>
      )}{' '}
      {aiName(changeDates(entry.body))}
    </Line>
  );
}, same);

/** One comment, with its own files. */
const Said = memo(function Said({ row, files, canComment }: { row: Row; files: Files; canComment: boolean }) {
  const { entry, author, names } = row;
  const removeFile = useMutation(removeFromIssue);
  const mayRemoveFile = useMayRemoveIssueFile();
  return (
    <li className="issue-said">
      <Avatar name={author?.name ?? '?'} url={author?.avatarUrl} agent={author?.kind === 'agent'} size="sm" />
      <div>
        <p>
          <b>{byWho(row)}</b>
          <Hint label={stamp(entry._creationTime)}>
            <time dateTime={new Date(entry._creationTime).toISOString()}>
              <Ago at={entry._creationTime} />
            </time>
          </Hint>
          {/* A sent comment's files are taken off from its menu, never from the file itself. */}
          <SentFilesMenu
            files={files}
            onRemove={(f) => removeFile({ issueId: entry.issueId, storageId: f.storageId })}
            canRemove={(f) => canComment && mayRemoveFile(f)}
            label={`More actions: ${author ? byWho(row) : 'comment'}, ${stamp(entry._creationTime)}`}
          />
        </p>
        {/* A comment of files alone has no words to show. */}
        {entry.body && <Markdown body={entry.body} names={names} />}
        <AttachedFiles files={files} />
      </div>
    </li>
  );
}, same);

function Line({ at, children }: { at: number; children: ReactNode }) {
  return (
    <li className="issue-line">
      <span>{children}</span>
      <time dateTime={new Date(at).toISOString()}>
        <Ago at={at} />
      </time>
    </li>
  );
}

/** Why no agent can be started now, from run access as `runLimits:availability` gives it; null while it is still being
 *  asked, or when one can. */
export function runRefusal(
  availability: { access: { allowed: boolean; canRequest?: boolean; reason?: string } }[] | undefined,
) {
  if (!availability || availability.some((a) => a.access.allowed || a.access.canRequest)) return null;
  return aiName(availability[0]?.access.reason ?? 'No agent can be started now');
}

/** The issue's "⋯": one menu, a sheet on a phone when it runs long. */
export function IssueMenu({ data, entry, back, onDoing }: Shared) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const { issue, key, canEdit } = data;
  const moveIssue = useMoveIssues();
  const review = useReviewState(issue._id);
  const [open, setOpen] = useState(false);
  // Run access is asked for as the menu opens. Until it is known Assign agent is on: the dialog it opens asks again,
  // keeps Start off until access is known and says why a run is refused (F34).
  const canRun = atLeast(entry.perms.agents, 'edit');
  const refused = runRefusal(useRunAvailability(open && canRun));
  const others = w.projects.filter((p) => p.project._id !== entry.project._id && p.project.status !== 'archived');
  const copy = (text: string, done: string) => void copyText(text).then((ok) => ok && toast.success(done));
  const moveTo = async (target: Id<'projects'>, name: string) => {
    try {
      const { moved, skipped } = await moveIssue({ issueIds: [issue._id], projectId: target });
      if (moved[0]) {
        toast.success(`Moved to ${name} as ${moved[0].key}`);
        void navigate(`/w/${w.workspace._id}/p/${target}/issues/${moved[0].issueId}`);
      } else if (skipped[0]) toast.error(`Not moved: ${skipped[0].reason}`);
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  const items: MenuItemSpec[] = [
    ...(canRun && refused ? [{ group: refused }] : []),
    ...(canRun
      ? [{ id: 'assign-agent', label: 'Assign agent', icon: Bot, disabled: !!refused, onSelect: () => onDoing({ what: 'agent' }) }]
      : []),
    ...(canEdit
      ? [
          {
            id: 'edit-description',
            label: issue.description ? 'Edit description' : 'Add description',
            icon: Pencil,
            onSelect: () => onDoing({ what: 'write', text: issue.description ?? '' }),
          },
        ]
      : []),
    ...((issue.descriptionRevision ?? 0) > 0
      ? [{ id: 'history', label: 'Earlier versions', icon: History, onSelect: () => onDoing({ what: 'history' }) }]
      : []),
    ...(canEdit && entry.project.status !== 'archived' && !issue.parentId
      ? [{ id: 'sub-issue', label: 'Add sub-issue', icon: ListPlus, onSelect: () => onDoing({ what: 'sub' }) }]
      : []),
    ...(review?.canRecord
      ? [{ id: 'review', label: 'Record a review round', icon: GitPullRequest, onSelect: () => onDoing({ what: 'review' }) }]
      : []),
    { separator: true },
    {
      id: 'copy-link',
      label: 'Copy link',
      icon: Link2,
      onSelect: () => copy(`${window.location.origin}${back}/${issue._id}`, 'Link copied'),
    },
    // The key at the front of the branch is what lets GitHub link the pull request to this issue.
    {
      id: 'copy-branch',
      label: 'Copy branch name',
      icon: GitBranch,
      onSelect: () => copy(branchName(key, issue.title), 'Branch name copied'),
    },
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
    ...(mayDeleteForever(w, issue.creatorId)
      ? [
          { separator: true } as const,
          { id: 'delete', label: 'Delete…', icon: Trash2, danger: true, onSelect: () => onDoing({ what: 'delete' }) },
        ]
      : []),
  ];
  const asSheet = useMenuAsSheet(items);
  // Not wrapped in a Hint here: the trigger is also DropdownMenuTrigger's render, and a Hint inside it eats the menu.
  const trigger = (
    <Button variant="ghost" size="icon" aria-label="More actions" onClick={asSheet ? () => setOpen(true) : undefined}>
      <Ellipsis aria-hidden />
    </Button>
  );
  if (asSheet)
    return (
      <>
        {trigger}
        <MenuSheet items={items} open={open} onOpenChange={setOpen} />
      </>
    );
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Hint label="More actions">
        <DropdownMenuTrigger render={trigger} />
      </Hint>
      <MenuPopup items={items} width="md" />
    </DropdownMenu>
  );
}
