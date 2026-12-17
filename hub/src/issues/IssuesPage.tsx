import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent } from 'react';
import { useQuery } from 'convex/react';
import { useMoveIssue, useUpdateIssue } from './optimistic';
import { Link, useNavigate, useParams } from 'react-router';
import { Columns3, List as ListIcon, ListChecks, Plus } from 'lucide-react';
import { toast } from 'sonner';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Hint } from '@/components/Hint';
import { List, ListGroup, ListRow } from '@/components/ui/list-row';
import { ListSkeleton, Skeleton } from '@/components/ui/skeleton';
import { Empty } from '@/components/ui/empty';
import { Toolbar } from '@/components/ui/toolbar';
import { SelectCheck } from '@/components/SelectionBar';
import { AgentGlyph } from '@/components/texture/AgentGlyph';
import { DeleteForeverDialog } from '@/components/DeleteForeverDialog';
import { PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { Avatar } from '@/shell/Avatar';
import { atLeast, useWorkspace } from '@/shell/workspace';
import { useSkeletonDelay } from '@/shell/QueryState';
import { errorText } from '@/lib/errors';
import { copyText } from '@/lib/clipboard';
import { mayDeleteForever } from '@/lib/deleteForever';
import { cn } from '@/lib/utils';
import { useIsMobile } from '@/hooks/use-mobile';
import { useListKeys } from '@/lib/useKeys';
import { modalOpen, pageKey } from '@/lib/keys';
import { DueLabel, PriorityIcon, STATUS, STATUSES, StatusIcon, priorityOf, type Status } from './meta';
import { AssigneePicker, PriorityPicker, StatusPicker } from './pickers';
import { IssueKey } from './IssueKey';
import { KEY_COLUMN, keyChars } from './keyColumn';
import { NewIssueDialog } from './NewIssue';
import { FolderChip } from '@/folders/FolderUI';
import { DRAG_TYPE, matchesFolder, useFolders, type FolderTree } from '@/folders/model';
import { WorkQueue } from './WorkQueue';
import { IssueBulkBar } from './IssueBulkBar';
import { BulkJobBar, useBulkJob } from './useBulkJob';
import { MergeBanner } from '@/github/MergeBanner';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { useChecked } from '@/lib/selection';
import { IssueChips, IssueDisplay, useIssueFields } from './IssueFilters';
import { activeFilters, viewOf } from './filterModel';
import { useIssueView } from './useIssueView';
import { reviewSummary } from './IssueReviews';
import { checklistProgress } from './IssueFamily';
import { issueMenu, shortAge } from './rowMenu';
import { branchName } from '../../shared/branchName';
import { PIN_LABEL } from '../../convex/lib/devmode';
import { filterCount, matchesFilter, sortRows, staleSince, type IssueView } from '../../shared/issueView';

type Data = NonNullable<FunctionReturnType<typeof api.issues.list>>;
type Row = Data['rows'][number];
type Columns = Data['columns'];
/** Closed issues fetched per column at first, and added each time the reader asks for more. */
const CLOSED_PAGE = 200;
type View = 'list' | 'board' | 'queue';

const VIEW_KEY = 'atlas.issues.view';
function savedView(): View {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return v === 'board' || v === 'queue' ? v : 'list';
  } catch {
    return 'list';
  }
}
const SHOW_CLOSED_KEY = 'atlas.issues.showClosed';
function savedShowClosed(): boolean {
  try {
    return localStorage.getItem(SHOW_CLOSED_KEY) === '1';
  } catch {
    return false;
  }
}

/** The last answer while the next one loads, so changing a filter does not blank the list. */
function useKept<T>(value: T | undefined, key: string): T | undefined {
  const [kept, setKept] = useState<{ key: string; value: T } | undefined>();
  if (value !== undefined && (kept?.value !== value || kept.key !== key)) setKept({ key, value });
  return value ?? (kept?.key === key ? kept.value : undefined);
}

const CLOSED_STATUSES: readonly Status[] = ['done', 'canceled'];

/** Lead cells of a desktop row: priority, key, status, and the agent glyph's room (spec 7, Project issues). The key's
 *  column is as wide as the list's longest key (IssueKey.tsx); its skeleton keeps the 56 px it is at least. */
const LEAD = ['24px', KEY_COLUMN, '24px'];
const LEAD_LIVE = [...LEAD, '14px'];
const SKELETON_LEAD = ['24px', '56px', '24px'];
const TRAIL = ['20px', '64px'];

/** An agent is at work on it now: a queued attempt running, or a run that claimed it while it is in progress. */
export function isLive(row: Pick<Row, 'issue' | 'assignee'>): boolean {
  const { issue } = row;
  if (issue.workQueue?.state === 'working') return true;
  return !!issue.claim?.runId && issue.status === 'in_progress' && row.assignee?.kind === 'agent';
}

const VIEWS = [
  { value: 'list' as const, label: 'List', icon: ListIcon },
  { value: 'board' as const, label: 'Board', icon: Columns3 },
  { value: 'queue' as const, label: 'Work queue', icon: ListChecks },
];

/** A project's issues, as a list, a board or the work queue. Keys: C new, / filter, J K move, Enter open, X select. */
export function IssuesPage() {
  const { projectId } = useParams();
  const mobile = useIsMobile();
  const w = useWorkspace();
  const entry = w.projects.find((p) => p.project._id === projectId);
  const projectName = entry?.project.name;
  const [closedLimit, setClosedLimit] = useState(CLOSED_PAGE);
  const { filters, set, replace, clearFilters } = useIssueView();
  const [view, setView] = useState<View>(savedView);
  const [showClosed, setShowClosed] = useState(savedShowClosed);
  // Label, priority and status narrow what the server reads, so Done and Canceled, which load only
  // their latest issues, are searched in full. The other filters apply to the issues loaded.
  const narrowed = filters.labels.length > 0 || filters.priorities.length > 0 || filters.statuses.length > 0;
  const args = { projectId: projectId as Id<'projects'>, closedLimit };
  const fresh = useQuery(
    api.issues.list,
    narrowed && view !== 'queue'
      ? { ...args, filter: { labels: filters.labels, priorities: filters.priorities, statuses: filters.statuses } }
      : args,
  );
  const data = useKept(fresh, projectId ?? '');
  const tree = useFolders(projectId);
  const [creating, setCreating] = useState<Status | null>(null);
  // The keyboard's row. None until J, K or a row takes focus, so nothing looks chosen on arrival.
  const [cursor, setCursor] = useState<number | null>(null);
  // A group the reader folds or opens stays so; otherwise Done and Canceled start folded unless asked for.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [deleting, setDeleting] = useState<Id<'issues'> | null>(null);
  // A row's status or priority menu open, from a click or from S or P on the keyboard's row.
  const [picking, setPicking] = useState<Picking | null>(null);
  const navigate = useNavigate();
  const { checked, toggle, all: checkAll, clear: clearChecked } = useChecked();
  const bulk = useBulkJob();
  const base = `/w/${w.workspace._id}/p/${projectId}/issues`;
  const fields = useIssueFields({ tree, labels: data?.labels ?? [], selectedLabels: filters.labels });
  const active = useMemo(() => activeFilters(filters), [filters]);

  const change = (patch: Partial<IssueView>) => {
    setCursor(null);
    set(patch);
  };
  const replaceView = (next: IssueView) => {
    setCursor(null);
    replace(next);
  };

  // A folder filter that names a folder no longer there falls back to every folder.
  useEffect(() => {
    if (!tree.folders.length || filters.folder === 'all' || filters.folder === 'none') return;
    if (!tree.byId.has(filters.folder as Id<'folders'>)) set({ folder: 'all' });
  }, [tree, filters.folder, set]);

  // The Stale filter and the updated column ask how long each issue has waited, so the list keeps a clock.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(tick);
  }, []);
  const rows = useMemo(() => {
    const needle = filters.q.toLowerCase();
    return (data?.rows ?? []).filter((r) => {
      if (!matchesFilter(r.issue, filters)) return false;
      if (filters.who === 'me' && r.issue.assigneeId !== w.me._id) return false;
      if (filters.who === 'none' && r.issue.assigneeId) return false;
      if (filters.who === 'agents' && r.assignee?.kind !== 'agent') return false;
      if (!matchesFolder(tree, filters.folder, r.issue.folderId)) return false;
      if (filters.pins && !r.issue.labels.includes(PIN_LABEL)) return false;
      if (filters.stale && staleSince(r.issue, now) === null) return false;
      if (needle && !`${r.key} ${r.issue.title} ${r.issue.labels.join(' ')}`.toLowerCase().includes(needle))
        return false;
      return true;
    });
  }, [data, filters, tree, w.me._id, now]);

  // The list is ordered by the sort inside each status. The board keeps its own order, which dragging sets.
  const listRows = useMemo(() => sortRows(rows, filters.sort), [rows, filters.sort]);
  const folded = useMemo(
    () =>
      Object.fromEntries(
        STATUSES.map((s) => [
          s,
          toggled[s] ?? (CLOSED_STATUSES.includes(s) && !showClosed && !filters.statuses.includes(s)),
        ]),
      ) as Record<Status, boolean>,
    [toggled, filters.statuses, showClosed],
  );
  // The rows on screen, in the order they are drawn: by status, then as sorted. J and K walk this.
  const shown = useMemo(
    () => STATUSES.flatMap((s) => (folded[s] ? [] : listRows.filter((r) => r.issue.status === s))),
    [listRows, folded],
  );
  const at = cursor === null || !shown.length ? null : Math.max(0, Math.min(cursor, shown.length - 1));
  // Ticked issues still in the list: one filtered out, or gone, is not acted on (KOB-52).
  const checkedRows = rows.filter((r) => checked.has(r.issue._id));
  const shownIds = useMemo(() => shown.map((r) => r.issue._id), [shown]);
  const boardIds = STATUSES.flatMap((s) => rows.filter((r) => r.issue.status === s)).map((r) => r.issue._id);

  useEffect(() => {
    try {
      localStorage.setItem(VIEW_KEY, view);
    } catch {
      /* ignore */
    }
  }, [view]);
  const onShowClosed = (v: boolean) => {
    setShowClosed(v);
    setToggled((t) => ({ ...t, done: !v, canceled: !v }));
    try {
      localStorage.setItem(SHOW_CLOSED_KEY, v ? '1' : '0');
    } catch {
      /* ignore */
    }
  };

  const canEdit = !!data?.canEdit;
  // While the list loads, the header already shows New issue when the project lets this person edit issues, so
  // Filter and Display do not jump left when the answer comes.
  const canCreate = !!entry && entry.project.status !== 'archived' && (data === undefined ? atLeast(entry.perms.issues, 'edit') : canEdit);
  const listKeys = view === 'list' && shown.length > 0;
  useListKeys(
    {
      down: () => setCursor(at === null ? 0 : Math.min(shown.length - 1, at + 1)),
      up: () => setCursor(at === null ? 0 : Math.max(0, at - 1)),
      open: () => {
        if (at !== null && shown[at]) void navigate(`${base}/${shown[at].issue._id}`);
      },
      select: () => canEdit && at !== null && toggle(shownIds, at, false),
    },
    listKeys,
  );
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!pageKey(e) || modalOpen() || e.shiftKey || e.key.toLowerCase() !== 'c' || !canCreate) return;
      e.preventDefault();
      setCreating('todo');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canCreate]);

  // The keyboard's row takes the Issue keys the shortcut sheet lists (lib/shortcuts.ts): S and P open its status and
  // priority menus, I assigns it to me. A phone row has no such menus, so there only I does anything.
  const update = useUpdateIssue();
  const act = useCallback(
    (issueId: Id<'issues'>, patch: Omit<Parameters<typeof update>[0], 'issueId'>) =>
      void update({ issueId, ...patch }).catch((e) => toast.error(errorText(e))),
    [update],
  );
  const cursorRow = listKeys && at !== null ? shown[at] : undefined;
  useEffect(() => {
    if (!cursorRow || !canEdit) return;
    const onKey = (e: KeyboardEvent) => {
      // A held key repeats: one press is one change.
      if (!pageKey(e) || modalOpen() || e.shiftKey || e.repeat) return;
      const key = e.key.toLowerCase();
      const id = cursorRow.issue._id;
      if ((key === 's' || key === 'p') && !mobile) {
        e.preventDefault();
        setPicking({ id, kind: key === 's' ? 'status' : 'priority' });
      } else if (key === 'i' && w.me.kind === 'human' && cursorRow.issue.assigneeId !== w.me._id) {
        e.preventDefault();
        act(id, { assigneeId: w.me._id });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cursorRow, canEdit, mobile, w.me, act]);

  const more = () => setClosedLimit((n) => n + CLOSED_PAGE);
  const filtering = filterCount(filters) > 0;
  const loading = useSkeletonDelay(data === undefined);

  const menuFor = (r: Row) =>
    issueMenu(r.issue, {
      setStatus: canEdit ? (status) => act(r.issue._id, { status }) : undefined,
      setPriority: canEdit ? (priority) => act(r.issue._id, { priority }) : undefined,
      assignMe:
        canEdit && w.me.kind === 'human' && r.issue.assigneeId !== w.me._id
          ? () => act(r.issue._id, { assigneeId: w.me._id })
          : undefined,
      unassign: canEdit && r.issue.assigneeId ? () => act(r.issue._id, { assigneeId: null }) : undefined,
      keys: !mobile,
      copyLink: () =>
        void copyText(`${window.location.origin}${base}/${r.issue._id}`).then(
          (ok) => ok && toast.success('Link copied'),
        ),
      copyBranch: () =>
        void copyText(branchName(r.key, r.issue.title)).then((ok) => ok && toast.success('Branch name copied')),
      remove: mayDeleteForever(w, r.issue.creatorId) ? () => setDeleting(r.issue._id) : undefined,
    });

  const notices = projectName && (
    <PanelBoundary label="GitHub banner">
      <MergeBanner projectId={projectId as Id<'projects'>} projectName={projectName} />
    </PanelBoundary>
  );

  const board = view === 'board';
  const selecting = canEdit && view !== 'queue' && checkedRows.length > 0;
  const working = !!(bulk.job || bulk.starting);

  return (
    <div className={cn('flex flex-col', board ? 'h-(--shell-h)' : 'min-h-(--shell-h)')}>
      <PageHeader
        trail={[homeCrumb(w, projectId), { label: 'Issues' }]}
        actions={
          <Toolbar
            filter={
              view !== 'queue'
                ? { fields, value: active, onChange: (next) => replaceView(viewOf(next, filters)) }
                : undefined
            }
            display={
              view !== 'queue' ? (
                <IssueDisplay
                  projectId={projectId as Id<'projects'>}
                  view={filters}
                  set={change}
                  replace={replaceView}
                  sortable={view === 'list'}
                  showClosed={showClosed}
                  onShowClosed={onShowClosed}
                />
              ) : undefined
            }
            view={{ 'value': view, 'onValueChange': setView, 'items': VIEWS, 'iconOnly': true, 'aria-label': 'View' }}
            action={
              canCreate
                ? { label: 'New issue', icon: Plus, shortcut: 'issue.new', onClick: () => setCreating('todo') }
                : undefined
            }
          />
        }
        chips={
          view !== 'queue' && active.length ? (
            <IssueChips fields={fields} value={active} onChange={(next) => replaceView(viewOf(next, filters))} />
          ) : undefined
        }
      />
      {notices}

      <div className={cn('relative flex flex-1 flex-col', board && 'min-h-0')}>
        {data === undefined ? (
          loading &&
          (board ? (
            <BoardSkeleton />
          ) : (
            <ListSkeleton
              layout="full"
              group
              columns={mobile ? ['56px'] : SKELETON_LEAD}
              trailingColumns={mobile ? ['20px'] : TRAIL}
              rows={12}
              menu
            />
          ))
        ) : data === null ? (
          <Empty line="You cannot see issues here" />
        ) : view === 'queue' ? (
          <WorkQueue projectId={projectId as Id<'projects'>} issues={data.rows} canEdit={data.canEdit} base={base} />
        ) : !rows.length && filtering ? (
          <Empty
            line="No issues match"
            action={{
              label: 'Clear filters',
              onClick: () => {
                setCursor(null);
                clearFilters();
              },
            }}
          />
        ) : !data.rows.length ? (
          <Empty
            line="No issues yet"
            hint={canCreate && !mobile ? 'Press C to add one' : undefined}
            action={canCreate ? { label: 'New issue', icon: Plus, onClick: () => setCreating('todo') } : undefined}
          />
        ) : view === 'list' ? (
          <ListView
            rows={listRows}
            data={data}
            tree={tree}
            base={base}
            now={now}
            cursor={at}
            picking={picking}
            onPicking={setPicking}
            setCursor={setCursor}
            folded={folded}
            onToggle={(s) => setToggled((t) => ({ ...t, [s]: !folded[s] }))}
            onAdd={canCreate ? setCreating : undefined}
            onMore={more}
            sorted={!!filters.sort}
            busy={fresh === undefined}
            checked={checked}
            onCheck={(i, range) => toggle(shownIds, i, range)}
            act={act}
            menuFor={menuFor}
            onTriage={() => change({ statuses: ['triage'] })}
            showTriage={!!data.triage && !filters.statuses.includes('triage')}
          />
        ) : (
          <BoardView
            rows={rows}
            data={data}
            tree={tree}
            base={base}
            onAdd={canCreate ? setCreating : undefined}
            onMore={more}
            busy={fresh === undefined}
            checked={checked}
            onCheck={(id, range) => toggle(boardIds, boardIds.indexOf(id), range)}
          />
        )}
      </div>
      {(working || selecting) && (
        <div className="selection-dock issues-dock">
          {working ? (
            <BulkJobBar job={bulk.job} />
          ) : (
            data && (
              <IssueBulkBar
                projectId={projectId as Id<'projects'>}
                checked={checkedRows.map((r) => ({
                  id: r.issue._id,
                  key: r.key,
                  folderId: r.issue.folderId,
                  assigneeId: r.issue.assigneeId,
                }))}
                labels={data.labels.map((l) => l.label)}
                matching={view === 'list' ? shownIds.length : boardIds.length}
                onSelectAll={() => checkAll(view === 'list' ? shownIds : boardIds)}
                onJob={bulk.follow}
                onClear={clearChecked}
              />
            )
          )}
        </div>
      )}

      <NewIssueDialog
        projectId={projectId as Id<'projects'>}
        open={creating !== null}
        onOpenChange={(o) => !o && setCreating(null)}
        defaults={{
          status: creating ?? 'todo',
          folderId:
            filters.folder !== 'all' && filters.folder !== 'none' ? (filters.folder as Id<'folders'>) : undefined,
        }}
      />
      {deleting && (
        <DeleteForeverDialog
          target={{ kind: 'issue', id: deleting }}
          subject={data?.rows.find((r) => r.issue._id === deleting)?.issue.title}
          subIssues={data?.rows.find((r) => r.issue._id === deleting)?.issue.children?.total ?? 0}
          open={!!deleting}
          onOpenChange={(o) => !o && setDeleting(null)}
          onDeleted={() => setDeleting(null)}
        />
      )}
    </div>
  );
}

/** Which row's status or priority menu is open. */
type Picking = { id: string; kind: 'status' | 'priority' };
/** One row's menu opening or closing. Its closing never closes another's that opened meanwhile. */
const menuOpen =
  (id: string, kind: Picking['kind'], open: boolean) =>
  (now: Picking | null): Picking | null =>
    open ? { id, kind } : now?.id === id && now.kind === kind ? null : now;

type Act = (issueId: Id<'issues'>, patch: Omit<Parameters<ReturnType<typeof useUpdateIssue>>[0], 'issueId'>) => void;

/** Labels a row shows: at most two outline badges, never the dev mode pin. */
function rowLabels(labels: string[]) {
  return labels.filter((l) => l !== PIN_LABEL).slice(0, 2);
}

/** What else a row says, inline after its title in text-3: the review round, sub-issues, the checklist, the folder. */
function RowMeta({ row, rounds, tree }: { row: Row; rounds: number; tree: FolderTree }) {
  const { issue } = row;
  const list = checklistProgress(issue);
  const kids = issue.children;
  const parts: string[] = [];
  if (issue.review) parts.push(reviewSummary(issue.review, rounds + (issue.extraRounds ?? 0)));
  if (kids && kids.total > 0) parts.push(`${kids.done}/${kids.total} sub-issues`);
  if (list) parts.push(`${list.done}/${list.total} done`);
  const folder = issue.folderId && tree.byId.has(issue.folderId) ? tree.path(issue.folderId) : null;
  if (folder) parts.push(folder);
  return parts.length ? (
    <span className={cn(issue.review?.blocking && 'text-danger-fg')}>{parts.join(' · ')}</span>
  ) : null;
}

function ListView({
  rows,
  data,
  tree,
  base,
  now,
  cursor,
  setCursor,
  picking,
  onPicking,
  folded,
  onToggle,
  onAdd,
  onMore,
  sorted,
  busy,
  checked,
  onCheck,
  act,
  menuFor,
  onTriage,
  showTriage,
}: {
  rows: readonly Row[];
  data: Data;
  tree: FolderTree;
  base: string;
  now: number;
  cursor: number | null;
  setCursor: (i: number) => void;
  picking: Picking | null;
  onPicking: (next: (now: Picking | null) => Picking | null) => void;
  /** Whether each status's group is folded away. */
  folded: Record<Status, boolean>;
  onToggle: (s: Status) => void;
  onAdd?: (s: Status) => void;
  onMore: () => void;
  /** The rows are in a chosen order, not the board's. */
  sorted: boolean;
  /** A newer answer is on its way. */
  busy: boolean;
  /** The ticked issues, and ticking the row drawn at an index; with `range` (Shift), from the last one ticked. */
  checked: ReadonlySet<string>;
  onCheck: (index: number, range: boolean) => void;
  act: Act;
  menuFor: (r: Row) => ReturnType<typeof issueMenu>;
  onTriage: () => void;
  showTriage: boolean;
}) {
  const mobile = useIsMobile();
  const { canEdit, columns } = data;
  const list = useRef<HTMLDivElement>(null);
  const live = rows.some(isLive);
  const lead = mobile ? [KEY_COLUMN] : live ? LEAD_LIVE : LEAD;
  // Wide enough for the longest key, so every key's number shows ("ABCDE-123" was cut to "ABCDE-1…").
  const chars = useMemo(() => keyChars(rows.map((r) => r.key)), [rows]);
  // A row that takes focus (a click, Tab, the list's own arrows) becomes the keyboard's row.
  const onFocus = (e: FocusEvent<HTMLDivElement>) => {
    const row = (e.target as Element).closest('[data-slot=list-row]');
    if (!row || !list.current) return;
    const at = [...list.current.querySelectorAll('[data-slot=list-row]')].indexOf(row);
    if (at >= 0 && at !== cursor) setCursor(at);
  };
  let index = -1;
  return (
    <div
      className={cn('pb-16 transition-opacity duration-(--dur-base)', busy && 'opacity-60')}
      aria-busy={busy}
      onFocus={onFocus}
    >
      {showTriage && (
        <List aria-label="Triage" layout="full" density="default" columns={mobile ? undefined : ['24px']}>
          <ListRow
            title={`${data.triage} waiting for triage`}
            lead={
              mobile
                ? undefined
                : [
                    <span key="t" className="flex size-6 items-center justify-center">
                      <StatusIcon status="triage" />
                    </span>,
                  ]
            }
            onOpen={onTriage}
            className="text-muted-foreground"
          />
        </List>
      )}
      <List
        ref={list}
        aria-label="Issues"
        layout="full"
        density="default"
        columns={lead}
        trailingColumns={mobile ? ['20px'] : TRAIL}
      >
        {STATUSES.map((s) => {
          const group = rows.filter((r) => r.issue.status === s);
          if (!group.length) return null;
          const isFolded = folded[s];
          return [
            <ListGroup
              key={`g-${s}`}
              label={STATUS[s].label}
              count={group.length}
              icon={<StatusIcon status={s} />}
              collapsible
              collapsed={isFolded}
              onCollapsedChange={() => onToggle(s)}
              onAdd={onAdd ? () => onAdd(s) : undefined}
              addLabel={`New ${STATUS[s].label} issue`}
            />,
            ...(isFolded
              ? []
              : group.map((r) => {
                  index++;
                  const i = index;
                  const name = `${r.key} ${r.issue.title}`;
                  const labels = rowLabels(r.issue.labels);
                  const updated = r.issue.updatedAt ?? r.issue.createdAt ?? r.issue._creationTime;
                  const avatar = r.assignee ? (
                    <Avatar
                      name={r.assignee.name}
                      url={r.assignee.avatarUrl}
                      agent={r.assignee.kind === 'agent'}
                      size="sm"
                    />
                  ) : null;
                  return (
                    <ListRow
                      key={r.issue._id}
                      href={`${base}/${r.issue._id}`}
                      title={r.issue.title}
                      current={i === cursor}
                      selected={checked.has(r.issue._id)}
                      onSelectedChange={canEdit ? (_, range) => onCheck(i, range) : undefined}
                      dragData={
                        canEdit
                          ? JSON.stringify({ kind: 'issue', id: r.issue._id, projectId: r.issue.projectId })
                          : undefined
                      }
                      menu={menuFor(r)}
                      menuLabel={`More actions for ${r.key}`}
                      lead={
                        mobile
                          ? [<IssueKey key="k" k={r.key} chars={chars} />]
                          : [
                              <span key="p" className="relative z-1">
                                <PriorityPicker
                                  compact
                                  row={name}
                                  open={picking?.id === r.issue._id && picking.kind === 'priority'}
                                  onOpenChange={(o) => onPicking(menuOpen(r.issue._id, 'priority', o))}
                                  value={r.issue.priority}
                                  disabled={!canEdit}
                                  onChange={(priority) => act(r.issue._id, { priority })}
                                />
                              </span>,
                              <IssueKey key="k" k={r.key} chars={chars} />,
                              <span key="s" className="relative z-1">
                                <StatusPicker
                                  compact
                                  row={name}
                                  open={picking?.id === r.issue._id && picking.kind === 'status'}
                                  onOpenChange={(o) => onPicking(menuOpen(r.issue._id, 'status', o))}
                                  value={r.issue.status}
                                  disabled={!canEdit}
                                  onChange={(status) => act(r.issue._id, { status })}
                                />
                              </span>,
                              ...(live
                                ? [
                                    isLive(r) ? (
                                      <AgentGlyph
                                        key="a"
                                        state="running"
                                        label={`${r.assignee?.name ?? 'An agent'} is working on it`}
                                      />
                                    ) : (
                                      <span key="a" />
                                    ),
                                  ]
                                : []),
                            ]
                      }
                      meta={
                        mobile ? undefined : (
                          <span className="flex min-w-0 items-center gap-2">
                            {labels.map((l) => (
                              <Badge key={l} variant="outline" className="shrink-0 font-normal">
                                {l}
                              </Badge>
                            ))}
                            <RowMeta row={r} rounds={data.reviewRounds} tree={tree} />
                            {r.issue.dueDate && <DueLabel date={r.issue.dueDate} status={r.issue.status} />}
                          </span>
                        )
                      }
                      trailing={
                        // On a phone the avatar is the only trailing cell, and a row with no assignee keeps no empty
                        // place for it: the title has the room (spec 7: phone rows show the key and avatar only).
                        mobile
                          ? avatar
                            ? [avatar]
                            : undefined
                          : [
                              <span key="a" className="relative z-1 flex">
                                <AssigneePicker
                                  compact
                                  row={name}
                                  projectId={r.issue.projectId}
                                  folderId={r.issue.folderId}
                                  value={r.assignee}
                                  disabled={!canEdit}
                                  onChange={(assigneeId) => act(r.issue._id, { assigneeId })}
                                />
                              </span>,
                              <Hint
                                key="t"
                                label={`Updated ${new Date(updated).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}`}
                              >
                                <span>{shortAge(updated, now)}</span>
                              </Hint>,
                            ]
                      }
                    />
                  );
                })),
            !isFolded && (
              <ClosedMore
                key={`m-${s}`}
                status={s}
                columns={columns}
                onMore={onMore}
                sorted={sorted}
                className="h-8 pl-6"
              />
            ),
          ];
        })}
      </List>
      {data.truncated && (
        <p className="px-6 pt-3 text-xs text-subtle-foreground">Open columns show their first 1,000 issues</p>
      )}
    </div>
  );
}

function BoardSkeleton() {
  return (
    <div role="status" aria-label="Loading the board" className="flex gap-2 overflow-hidden px-6 pt-4">
      {[0, 1, 2, 3].map((c) => (
        <div key={c} className="flex w-70 shrink-0 flex-col gap-2">
          <div className="flex h-8 items-center gap-2 px-2">
            <Skeleton className="size-3.5 rounded-full" />
            <Skeleton className="h-2.5 w-16" />
          </div>
          {Array.from({ length: 4 - c / 2 }, (_, i) => (
            <Skeleton key={i} className="h-19 rounded-lg" />
          ))}
        </div>
      ))}
    </div>
  );
}

function BoardView({
  rows,
  data,
  tree,
  base,
  onAdd,
  onMore,
  busy,
  checked,
  onCheck,
}: {
  rows: Row[];
  data: Data;
  tree: FolderTree;
  base: string;
  onAdd?: (s: Status) => void;
  onMore: () => void;
  busy: boolean;
  checked: ReadonlySet<string>;
  onCheck: (id: Id<'issues'>, range: boolean) => void;
}) {
  const move = useMoveIssue();
  const { canEdit, columns } = data;
  const [dragging, setDragging] = useState<Id<'issues'> | null>(null);
  const [over, setOver] = useState<{ status: Status; index: number } | null>(null);

  const drop = (status: Status, index: number) => {
    if (!dragging) return;
    const column = rows.filter((r) => r.issue.status === status && r.issue._id !== dragging);
    // Closed columns list the latest first, highest rank on top, so the card shown above has the higher rank.
    const latestFirst = status === 'done' || status === 'canceled';
    const before = (latestFirst ? column[index] : column[index - 1])?.issue._id;
    const after = (latestFirst ? column[index - 1] : column[index])?.issue._id;
    void move({ issueId: dragging, status, before, after }).catch((e) => toast.error(errorText(e)));
    setDragging(null);
    setOver(null);
  };

  return (
    <div
      className={cn(
        'issue-board flex min-h-0 min-w-0 flex-1 gap-2 overflow-x-auto px-6 pt-2 pb-4 transition-opacity duration-(--dur-base) max-md:px-4',
        busy && 'opacity-60',
      )}
      aria-busy={busy}
      data-selecting={checked.size > 0 || undefined}
    >
      {STATUSES.map((s) => {
        const column = rows.filter((r) => r.issue.status === s);
        // Triage has a column only while the filter shows it.
        if (s === 'triage' && !column.length) return null;
        return (
          <section
            key={s}
            aria-label={`${STATUS[s].label}, ${countOf(s, column.length, columns)} issues`}
            className={cn(
              'group/column flex w-70 shrink-0 flex-col rounded-lg transition-colors duration-(--dur-fast)',
              over?.status === s && 'bg-fill-hover',
            )}
            onDragOver={(e) => {
              if (!canEdit || !dragging) return;
              e.preventDefault();
              if (over?.status !== s) setOver({ status: s, index: column.length });
            }}
            onDrop={(e) => {
              e.preventDefault();
              drop(s, over?.status === s ? over.index : column.length);
            }}
          >
            <header className="flex h-8 shrink-0 items-center gap-2 px-2 text-sm font-medium">
              <StatusIcon status={s} /> {STATUS[s].label}
              <span className="font-normal text-subtle-foreground tabular-nums">
                {countOf(s, column.length, columns)}
              </span>
              {onAdd && (
                <Hint label={`New ${STATUS[s].label} issue`}>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="phone-add-issue ml-auto text-faint-foreground opacity-0 group-hover/column:opacity-100 focus-visible:opacity-100 max-md:opacity-100"
                    aria-label={`New ${STATUS[s].label} issue`}
                    aria-haspopup="dialog"
                    onClick={() => onAdd(s)}
                  >
                    <Plus />
                  </Button>
                </Hint>
              )}
            </header>
            <ol className="flex min-h-16 flex-1 flex-col gap-2 overflow-y-auto px-0.5 pt-0.5 pb-2">
              {column.map((r, i) => (
                <li
                  key={r.issue._id}
                  draggable={canEdit}
                  onDragStart={(e) => {
                    setDragging(r.issue._id);
                    // Also droppable on a folder in the sidebar.
                    e.dataTransfer.setData(
                      DRAG_TYPE,
                      JSON.stringify({ kind: 'issue', id: r.issue._id, projectId: r.issue.projectId }),
                    );
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragEnd={() => {
                    setDragging(null);
                    setOver(null);
                  }}
                  onDragOver={(e) => {
                    if (!dragging) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const rect = e.currentTarget.getBoundingClientRect();
                    const idx = e.clientY < rect.top + rect.height / 2 ? i : i + 1;
                    const from = column.findIndex((x) => x.issue._id === dragging);
                    const without = column.filter((x) => x.issue._id !== dragging);
                    setOver({ status: s, index: Math.min(without.length, idx - (from > -1 && from < idx ? 1 : 0)) });
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    drop(s, over?.status === s ? over.index : i);
                  }}
                  data-select-row
                  className={cn(
                    'issue-card group/card relative rounded-lg border border-border bg-card px-3 py-2.5 transition-colors duration-(--dur-fast) hover:border-border-strong hover:duration-0',
                    dragging === r.issue._id && 'opacity-40',
                    checked.has(r.issue._id) && 'border-border-strong bg-fill-selected',
                  )}
                >
                  <BoardCard
                    row={r}
                    tree={tree}
                    base={base}
                    canEdit={canEdit}
                    checked={checked.has(r.issue._id)}
                    onCheck={(range) => onCheck(r.issue._id, range)}
                  />
                </li>
              ))}
            </ol>
            <ClosedMore status={s} columns={columns} onMore={onMore} className="px-2 pb-2" />
          </section>
        );
      })}
    </div>
  );
}

/** A board card (spec 7): the key and the avatar, the title in 13, and one line of what matters. */
function BoardCard({
  row: r,
  tree,
  base,
  canEdit,
  checked,
  onCheck,
}: {
  row: Row;
  tree: FolderTree;
  base: string;
  canEdit: boolean;
  checked: boolean;
  onCheck: (range: boolean) => void;
}) {
  const level = priorityOf(r.issue.priority);
  const kids = r.issue.children;
  const list = checklistProgress(r.issue);
  const folder = r.issue.folderId && tree.byId.has(r.issue.folderId);
  const labels = rowLabels(r.issue.labels);
  const meta =
    level === 1 ||
    level === 2 ||
    r.issue.dueDate ||
    (kids && kids.total > 0) ||
    list ||
    folder ||
    labels.length > 0 ||
    r.issue.review;
  return (
    <>
      <div className="flex h-5 items-center gap-2 text-xs text-subtle-foreground">
        {canEdit && (
          // Closed, the slot is 0 wide and its -mr-2 takes back the row's gap, so the key lines up with the title.
          <span className="relative z-1 -mr-2 flex w-0 overflow-hidden transition-[width] duration-(--dur-fast) group-hover/card:w-6 group-focus-within/card:w-6 max-md:hidden [&:has([data-checked])]:w-6 [[data-selecting]_&]:w-6">
            <SelectCheck name={r.key} checked={checked} onCheck={onCheck} />
          </span>
        )}
        <span className="font-mono tabular-nums">{r.key}</span>
        {isLive(r) && <AgentGlyph state="running" label={`${r.assignee?.name ?? 'An agent'} is working on it`} />}
        <span className="ml-auto">
          {r.assignee && (
            <Avatar name={r.assignee.name} url={r.assignee.avatarUrl} agent={r.assignee.kind === 'agent'} size="xs" />
          )}
        </span>
      </div>
      <Link
        to={`${base}/${r.issue._id}`}
        draggable={false}
        className="mt-1 block text-sm leading-snug text-foreground outline-none after:absolute after:inset-0 after:rounded-lg after:content-[''] focus-visible:after:outline-2 focus-visible:after:outline-ring"
      >
        {r.issue.title}
      </Link>
      {meta && (
        <div className="mt-2 flex h-5 min-w-0 items-center gap-2 overflow-hidden text-xs text-subtle-foreground">
          {(level === 1 || level === 2) && <PriorityIcon priority={level} />}
          {labels.map((l) => (
            <Badge key={l} variant="outline" className="shrink-0 font-normal">
              {l}
            </Badge>
          ))}
          {r.issue.dueDate && <DueLabel date={r.issue.dueDate} status={r.issue.status} />}
          {kids && kids.total > 0 && (
            <span className="shrink-0 tabular-nums">
              {kids.done}/{kids.total}
            </span>
          )}
          {list && (
            <span className="shrink-0 tabular-nums">
              {list.done}/{list.total} done
            </span>
          )}
          {r.issue.review?.blocking ? (
            <span className="shrink-0 text-danger-fg">{r.issue.review.blocking} blocking</span>
          ) : null}
          <FolderChip tree={tree} folderId={r.issue.folderId} className="min-w-0 text-subtle-foreground" />
        </div>
      )}
    </>
  );
}

/**
 * Done and Canceled show their most recently closed issues first. When there are more, it says how many are shown
 * of how many, and loads the next ones on request.
 */
function ClosedMore({
  status,
  columns,
  onMore,
  sorted,
  className,
}: {
  status: Status;
  columns: Columns;
  onMore: () => void;
  sorted?: boolean;
  className?: string;
}) {
  if (status !== 'done' && status !== 'canceled') return null;
  const c = columns[status];
  const more = c.shown < c.total;
  if (!more && !c.capped) return null;
  return (
    <p className={cn('flex flex-wrap items-center gap-x-2 text-xs text-subtle-foreground', className)}>
      {more ? (
        <>
          Latest {c.shown.toLocaleString()} of {c.total.toLocaleString()}
          {c.capped ? '+' : ''}
          {sorted && ', sorted among these'}
          <Button variant="ghost" size="xs" className="-ml-1" onClick={onMore}>
            Show {Math.min(CLOSED_PAGE, c.total - c.shown || CLOSED_PAGE).toLocaleString()} more
          </Button>
        </>
      ) : (
        <>Latest {c.shown.toLocaleString()} only</>
      )}
    </p>
  );
}

/** A column's count. A closed column not loaded in full says how many there are in all. */
function countOf(status: Status, shown: number, columns: Columns) {
  if (status !== 'done' && status !== 'canceled') return String(shown);
  const c = columns[status];
  if (c.shown >= c.total && !c.capped) return String(shown);
  return `${shown} of ${c.total.toLocaleString()}${c.capped ? '+' : ''}`;
}
