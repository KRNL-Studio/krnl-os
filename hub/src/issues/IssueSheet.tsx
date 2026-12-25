import { Suspense, useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { ChevronDown, ChevronUp, Ellipsis, X } from 'lucide-react';
import { toast } from 'sonner';
import { api, type Id } from '../../shared/api';
import { Hint } from '@/components/Hint';
import { TitleField } from '@/components/TitleField';
import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { useIsMobile } from '@/hooks/use-mobile';
import { errorText } from '@/lib/errors';
import { isIdOf } from '@/lib/ids';
import { composing, modalOpen, pageKey } from '@/lib/keys';
import { IssueBody, IssueMenu } from '@/lib/lazyPages';
import { useListKeys } from '@/lib/useKeys';
import { notFoundLine } from '@/shell/NotFound';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useTabName } from '@/shell/tabName';
import { atLeast, useProject, useWorkspace } from '@/shell/workspace';
import { keptDescription } from './descriptionDraft';
import { titleToSave } from './edit';
import type { ListIssue } from './IssueList';
import { IssueSay } from './IssueSay';
import { WaitingIssue } from './IssueWait';
import { isClosed, type Status } from './meta';
import { useUpdateIssue } from './optimistic';

export type IssueData = NonNullable<FunctionReturnType<typeof api.issues.get>>;
/** What is being done to the issue in a dialog or an editor of its own. */
export type Doing =
  | { what: 'write'; text: string; kept?: { revision: number } }
  | { what: 'close'; status: Status }
  | { what: 'history' | 'agent' | 'sub' | 'review' | 'delete' };

type SheetProps = {
  /** The issue in the address. */
  issueId?: string;
  projectId?: string;
  /** What the list already knows of an issue: enough to open it on its title at once. */
  find: (id: string) => ListIssue | undefined;
  prev?: string;
  next?: string;
  onGo: (id: string) => void;
  onClose: () => void;
};

/**
 * The issue in the address, on a second sheet over the list. It comes in once: another issue changes what is on it. On
 * its way out it keeps the issue it held.
 */
export function IssueSheet({ issueId, projectId, ...p }: SheetProps) {
  const [held, setHeld] = useState(issueId && projectId ? { issueId, projectId } : null);
  // A page that opens on an issue leaves the focus alone. Opening one from the list, or the next one, moves it.
  const [arrived, setArrived] = useState(!issueId);
  if (issueId && projectId && held?.issueId !== issueId) {
    setHeld({ issueId, projectId });
    if (held) setArrived(true);
  }
  if (!held) return null;
  const leaving = !issueId;
  return (
    <section
      className="issue-sheet"
      aria-label="Issue"
      data-leaving={leaving || undefined}
      inert={leaving}
      onAnimationEnd={(e) => {
        if (leaving && e.target === e.currentTarget) {
          setHeld(null);
          setArrived(true);
        }
      }}
    >
      <OpenIssue key={held.issueId} {...held} {...p} focus={arrived} />
    </section>
  );
}

function OpenIssue({
  issueId,
  projectId,
  find,
  prev,
  next,
  onGo,
  onClose,
  focus,
}: Omit<SheetProps, 'issueId' | 'projectId'> & { issueId: string; projectId: string; focus: boolean }) {
  const w = useWorkspace();
  const phone = useIsMobile();
  const entry = useProject(projectId);
  // A mistyped or cut-off link, or an id of another table, is Not found with no call.
  const valid = isIdOf(issueId, 'issues');
  const data = useQuery(api.issues.get, valid ? { issueId: issueId as Id<'issues'> } : 'skip');
  const row = data === undefined ? find(issueId) : data;
  const gone = !valid || data === null || !entry;
  // Words left unsaved in the description are there again, in the editor they were written in.
  const [doing, setDoing] = useState<Doing | null>(() => keptDescription(w.me._id, issueId));
  // The rest of the issue is built after its head is on screen, a little at a time.
  const body = useDeferredValue(gone ? undefined : (data ?? undefined), undefined);
  const late = useSkeletonDelay(!gone && !row);
  useTabName(!gone && row ? `${row.key} ${row.issue.title}` : undefined);
  const back = `/w/${w.workspace._id}/p/${projectId}/issues`;
  const writing = doing?.what === 'write';

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Not with a description being written: Escape from its Save button would throw the draft away.
      if (e.key === 'Escape' && !e.defaultPrevented && pageKey(e) && !writing && !modalOpen()) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, writing]);
  useListKeys({ down: () => next && onGo(next), up: () => prev && onGo(prev) });

  return (
    <article className="issue-open">
      <header className="issue-top">
        <span className="issue-top-key">{row?.key}</span>
        {!phone && (prev || next) && (
          <>
            <Hint label="Previous issue" shortcut="list.up">
              <Button variant="ghost" size="icon" aria-label="Previous issue" disabled={!prev} onClick={() => prev && onGo(prev)}>
                <ChevronUp />
              </Button>
            </Hint>
            <Hint label="Next issue" shortcut="list.down">
              <Button variant="ghost" size="icon" aria-label="Next issue" disabled={!next} onClick={() => next && onGo(next)}>
                <ChevronDown />
              </Button>
            </Hint>
          </>
        )}
        <Suspense fallback={<MenuFace />}>
          {body && entry ? <IssueMenu data={body} entry={entry} back={back} onDoing={setDoing} /> : <MenuFace />}
        </Suspense>
        <Hint label="Close">
          <Button variant="ghost" size="icon" aria-label="Close issue" onClick={onClose}>
            <X />
          </Button>
        </Hint>
      </header>
      {gone ? (
        <Empty line={notFoundLine('record', 'issue')} action={{ label: 'Back to issues', onClick: onClose }} />
      ) : !row ? (
        late && <WaitingIssue />
      ) : (
        <>
          <Head
            row={row}
            canEdit={data ? data.canEdit : atLeast(entry.perms.issues, 'edit') && entry.project.status !== 'archived'}
            focus={focus}
            onDoing={setDoing}
          />
          <Suspense fallback={null}>
            {body && <IssueBody data={body} entry={entry} back={back} doing={doing} onDoing={setDoing} onGone={onClose} />}
          </Suspense>
        </>
      )}
    </article>
  );
}

/** The "⋯" before there is anything in it, so nothing moves when there is. */
const MenuFace = () => (
  <Button variant="ghost" size="icon" aria-hidden tabIndex={-1}>
    <Ellipsis />
  </Button>
);

/** The title, and the four things people ask about an issue as one sentence. Each underlined part changes itself. */
function Head({
  row,
  canEdit,
  focus,
  onDoing,
}: {
  row: Pick<ListIssue, 'issue' | 'key' | 'assignee'>;
  canEdit: boolean;
  focus: boolean;
  onDoing: (doing: Doing) => void;
}) {
  const update = useUpdateIssue();
  const { issue, assignee } = row;
  const [title, setTitle] = useState(issue.title);
  const [seen, setSeen] = useState(issue.title);
  if (issue.title !== seen) {
    setSeen(issue.title);
    // Someone else's new title replaces this one, unless it is being written.
    if (title === seen) setTitle(issue.title);
  }
  const set = (patch: Omit<Parameters<typeof update>[0], 'issueId'>) =>
    void update({ issueId: issue._id, ...patch }).catch((e) => toast.error(errorText(e)));
  const open = issue.children ? issue.children.total - issue.children.done : 0;

  return (
    <>
      <IssueTitle
        title={title}
        saved={title === issue.title}
        canEdit={canEdit}
        focus={focus}
        onChange={setTitle}
        onUndo={() => setTitle(issue.title)}
        onDone={() => {
          const next = titleToSave(title, issue.title);
          if (next) set({ title: next });
          else setTitle(issue.title);
        }}
      />
      <IssueSay
        status={issue.status}
        priority={issue.priority}
        assignee={assignee}
        due={issue.dueDate}
        projectId={issue.projectId}
        folderId={issue.folderId}
        disabled={!canEdit}
        onStatus={(status) => {
          if (isClosed(status) && !isClosed(issue.status) && open > 0) onDoing({ what: 'close', status });
          else set({ status });
        }}
        onPriority={(priority) => set({ priority })}
        onAssignee={(assigneeId) => set({ assigneeId })}
        onDue={(date) => set({ dueDate: date || null })}
      />
    </>
  );
}

/**
 * The issue's title, written in place. The page's heading is a hidden copy of it, as on a doc: a heading that only
 * wraps the field has no name of its own, so a screen reader's heading list read it as empty.
 */
export function IssueTitle({
  title,
  saved,
  canEdit,
  focus,
  onChange,
  onDone,
  onUndo,
}: {
  title: string;
  /** These words are the issue's own, and nothing would be lost with this page. */
  saved: boolean;
  canEdit: boolean;
  /** Take the focus on arrival, so a screen reader says which issue this is. */
  focus?: boolean;
  onChange: (title: string) => void;
  onDone: () => void;
  onUndo?: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [arriving] = useState(focus);
  useLayoutEffect(() => {
    if (arriving) heading.current?.focus({ preventScroll: true });
  }, [arriving]);
  return (
    <>
      <h1 ref={heading} tabIndex={-1} className="sr-only">
        {title.trim() || 'Untitled'}
      </h1>
      <label htmlFor="issue-title-edit" className="sr-only">
        Title
      </label>
      <TitleField
        id="issue-title-edit"
        data-kept={saved ? '' : undefined}
        value={title}
        readOnly={!canEdit}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onDone}
        onKeyDown={(e) => {
          if (composing(e)) return;
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key !== 'Escape' || !onUndo) return;
          e.preventDefault();
          onUndo();
          heading.current?.focus({ preventScroll: true });
        }}
        className="font-display issue-title"
        data-long={title.length > 60 || undefined}
      />
    </>
  );
}
