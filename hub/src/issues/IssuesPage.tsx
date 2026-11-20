import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from 'convex/react';
import { useMoveIssue, useUpdateIssue } from './optimistic';
import { Link, useNavigate, useParams } from 'react-router';
import { ChevronRight, Columns3, List, Plus, Search } from 'lucide-react';
import { toast } from 'sonner';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Kbd } from '@/components/ui/kbd';
import { OptionSelect } from '@/components/OptionSelect';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { Avatar } from '@/shell/Avatar';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { useIsMobile } from '@/hooks/use-mobile';
import { DueLabel, PRIORITIES, PriorityIcon, STATUS, STATUSES, StatusIcon, priorityOf, type Status } from './meta';
import { AssigneePicker, PriorityPicker, StatusPicker } from './pickers';
import { NewIssueDialog } from './NewIssue';
import { FolderChip } from '@/folders/FolderUI';
import { DRAG_TYPE, dragProps, matchesFolder, useFolders, type FolderTree } from '@/folders/model';
import { modalOpen, onControl, pageKey } from '@/lib/keys';
import { WorkQueue } from './WorkQueue';
import { IssueBulkBar } from './IssueBulkBar';
import { BulkJobBar, useBulkJob } from './useBulkJob';
import { MergeBanner } from '@/github/MergeBanner';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { useChecked } from '@/lib/selection';
import { FilterBar, FilterSheet } from './IssueFilters';
import { useIssueView } from './useIssueView';
import { ReviewChip } from './IssueReviews';
import { ProgressChip } from './IssueFamily';
import { PIN_LABEL } from '../../convex/lib/devmode';
import { filterCount, matchesFilter, sortRows, staleSince, type IssueView } from '../../shared/issueView';

type Row = NonNullable<FunctionReturnType<typeof api.issues.list>>['rows'][number];
type Columns = NonNullable<FunctionReturnType<typeof api.issues.list>>['columns'];
/** Closed issues fetched per column at first, and added each time the reader asks for more. */
const CLOSED_PAGE = 200;
type View = 'list' | 'board' | 'queue';

const VIEW_KEY = 'atlas.issues.view';
function savedView(): View {
  try { return (localStorage.getItem(VIEW_KEY) as View) || 'list'; } catch { return 'list'; }
}

/** The last answer while the next one loads, so changing a filter does not blank the list. */
function useKept<T>(value: T | undefined, key: string): T | undefined {
  const [kept, setKept] = useState<{ key: string; value: T } | undefined>();
  if (value !== undefined && (kept?.value !== value || kept.key !== key)) setKept({ key, value });
  return value ?? (kept?.key === key ? kept.value : undefined);
}

const CLOSED_STATUSES: readonly Status[] = ['done', 'canceled'];

/** A project's issues, as a list or a board. Keyboard: c new, / search, j k move, Enter open. */
export function IssuesPage() {
  const { projectId } = useParams();
  const mobile = useIsMobile();
  const w = useWorkspace();
  const projectName = w.projects.find((p) => p.project._id === projectId)?.project.name;
  const [closedLimit, setClosedLimit] = useState(CLOSED_PAGE);
  const { filters, text, setText, set, replace, clearFilters } = useIssueView();
  const [view, setView] = useState<View>(savedView);
  // Label, priority and status narrow what the server reads, so Done and Canceled, which load only
  // their latest issues, are searched in full. The other filters apply to the issues loaded.
  const narrowed = filters.labels.length > 0 || filters.priorities.length > 0 || filters.statuses.length > 0;
  const args = { projectId: projectId as Id<'projects'>, closedLimit };
  const fresh = useQuery(api.issues.list, narrowed && view !== 'queue' ? { ...args, filter: { labels: filters.labels, priorities: filters.priorities, statuses: filters.statuses } } : args);
  const data = useKept(fresh, projectId ?? '');
  const tree = useFolders(projectId);
  const [creating, setCreating] = useState<Status | null>(null);
  const [cursor, setCursor] = useState(0);
  // Done and Canceled start folded, unless the status filter asks for them. A group the reader folds or opens stays so.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const search = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const { checked, toggle, all: checkAll, clear: clearChecked } = useChecked();
  const bulk = useBulkJob();
  // A phone row opens its issue when tapped, so ticking rows there is a mode of its own.
  const [selecting, setSelecting] = useState(false);
  const base = `/w/${w.workspace._id}/p/${projectId}/issues`;
  const change = (patch: Partial<IssueView>) => {
    setCursor(0);
    set(patch);
  };

  // The Stale filter asks how long each issue has waited, so the list keeps a clock.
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
      if (needle && !`${r.key} ${r.issue.title} ${r.issue.labels.join(' ')}`.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [data, filters, tree, w.me._id, now]);

  // The list is ordered by the sort inside each status. The board keeps its own order, which dragging sets.
  const listRows = useMemo(() => sortRows(rows, filters.sort), [rows, filters.sort]);
  const folded = useMemo(
    () => Object.fromEntries(STATUSES.map((s) => [s, toggled[s] ?? (CLOSED_STATUSES.includes(s) && !filters.statuses.includes(s))])) as Record<Status, boolean>,
    [toggled, filters.statuses],
  );
  // The rows on screen, in the order they are drawn: by status, then as sorted. J and K walk this.
  const shown = useMemo(() => STATUSES.flatMap((s) => (folded[s] ? [] : listRows.filter((r) => r.issue.status === s))), [listRows, folded]);
  const at = Math.max(0, Math.min(cursor, shown.length - 1));
  // Ticked issues still in the list: one filtered out, or gone, is not acted on (KOB-52).
  const checkedRows = rows.filter((r) => checked.has(r.issue._id));
  const shownIds = useMemo(() => shown.map((r) => r.issue._id), [shown]);
  const boardIds = STATUSES.flatMap((s) => rows.filter((r) => r.issue.status === s)).map((r) => r.issue._id);
  const stopSelecting = useCallback(() => {
    clearChecked();
    setSelecting(false);
  }, [clearChecked]);

  useEffect(() => {
    try { localStorage.setItem(VIEW_KEY, view); } catch { /* ignore */ }
  }, [view]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!pageKey(e) || modalOpen()) return;
      // A focused button, link or tab keeps Enter and the arrow keys for itself.
      const control = onControl(e.target);
      const key = e.key.length === 1 && !e.shiftKey ? e.key.toLowerCase() : e.key;
      if (key === 'c' && data?.canEdit) { e.preventDefault(); setCreating('todo'); }
      else if (e.key === '/' && view !== 'queue') { e.preventDefault(); search.current?.focus(); }
      else if (view === 'list' && (key === 'j' || (e.key === 'ArrowDown' && !control))) { e.preventDefault(); setCursor(Math.min(shown.length - 1, at + 1)); }
      else if (view === 'list' && (key === 'k' || (e.key === 'ArrowUp' && !control))) { e.preventDefault(); setCursor(Math.max(0, at - 1)); }
      else if (view === 'list' && e.key === 'Enter' && !control && shown[at]) { e.preventDefault(); navigate(`${base}/${shown[at].issue._id}`); }
      else if (view === 'list' && key === 'x' && data?.canEdit && shown[at]) { e.preventDefault(); toggle(shownIds, at, false); }
      else if (e.key === 'Escape' && checked.size) { e.preventDefault(); stopSelecting(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [data?.canEdit, view, shown, at, navigate, base, checked.size, toggle, shownIds, stopSelecting]);

  const open = rows.filter((r) => r.issue.status !== 'done' && r.issue.status !== 'canceled').length;
  const more = () => setClosedLimit((n) => n + CLOSED_PAGE);
  const filtering = filterCount(filters) > 0;
  const bar = { projectId: projectId as Id<'projects'>, filters, set: change, replace: (next: IssueView) => { setCursor(0); replace(next); }, clearFilters: () => { setCursor(0); clearFilters(); }, labels: data?.labels ?? [], tree, sortable: view === 'list' };

  const notices = projectName && (
    <PanelBoundary label="GitHub banner">
      <MergeBanner projectId={projectId as Id<'projects'>} projectName={projectName} />
    </PanelBoundary>
  );
  // On a phone the notices scroll away at the top of the list or the queue, so they never hold half the screen. A
  // board's columns scroll each on their own, so there they stay above it.
  const listing = !!data && view === 'list' && data.rows.length > 0 && !(!rows.length && filtering);
  const noticesInside = mobile && (listing || (!!data && view === 'queue'));

  return (
    <div className="flex h-(--shell-h) flex-col">
      <PageHeader trail={[homeCrumb(w, projectId), { label: 'Issues' }]}>
        {data?.canEdit && (
          <Button size="sm" aria-haspopup="dialog" onClick={() => setCreating('todo')}>
            <Plus /> <span className="max-md:sr-only">New issue</span> <Kbd className="ml-1 hidden sm:inline-flex">C</Kbd>
          </Button>
        )}
      </PageHeader>
      {!noticesInside && notices}
      <div className="issue-filters flex flex-wrap items-center gap-2 border-b border-border/70 px-4 py-2">
        {view !== 'queue' && <>
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input ref={search} value={text} onChange={(e) => { setCursor(0); setText(e.target.value); }} placeholder={mobile ? 'Filter…' : 'Filter issues…'} aria-label="Filter issues" className="h-8 w-56 pl-8" onKeyDown={(e) => e.key === 'Escape' && (setText(''), e.currentTarget.blur())} />
        </div>
        {mobile ? <FilterSheet {...bar} shown={rows.length} /> : <FilterBar {...bar} />}
        <span className="text-base text-muted-foreground">{open} open</span>
        {/* Issues agents file wait in Triage, left out until asked for (KOB-126). */}
        {!!data?.triage && !filters.statuses.includes('triage') && (
          <Button variant="outline" size="sm" className="h-8 gap-1.5" onClick={() => change({ statuses: ['triage'] })}>
            <StatusIcon status="triage" /> {data.triage} waiting for triage
          </Button>
        )}
        {data?.truncated && <span className="text-xs text-muted-foreground">Open columns show their first 1,000 issues.</span>}
        </>}
        {mobile && view === 'list' && data?.canEdit && (
          <Button variant="outline" size="sm" aria-pressed={selecting} onClick={() => (selecting ? stopSelecting() : setSelecting(true))}>
            {selecting ? 'Done' : 'Select'}
          </Button>
        )}
        {mobile && <OptionSelect className="phone-issue-view" aria-label="Issue view" value={view} onChange={(v) => setView(v as View)} options={[{ value: 'list', label: 'List' }, { value: 'board', label: 'Board' }, { value: 'queue', label: 'Work queue' }]} />}
        <div data-mobile-hide className="ml-auto flex rounded-lg bg-muted p-0.5" role="group" aria-label="View">
          <Button variant="ghost" size="xs" className={cn(view === 'list' && 'bg-background text-foreground shadow-raised hover:bg-background dark:bg-white/10')} aria-pressed={view === 'list'} onClick={() => setView('list')}>
            <List /> List
          </Button>
          <Button variant="ghost" size="xs" className={cn(view === 'board' && 'bg-background text-foreground shadow-raised hover:bg-background dark:bg-white/10')} aria-pressed={view === 'board'} onClick={() => setView('board')}>
            <Columns3 /> Board
          </Button>
          <Button variant="ghost" size="xs" className={cn(view === 'queue' && 'bg-background text-foreground shadow-raised hover:bg-background dark:bg-white/10')} aria-pressed={view === 'queue'} onClick={() => setView('queue')}>Work queue</Button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col">
      {data === undefined ? (
        <p className="p-6 text-base text-muted-foreground">Loading…</p>
      ) : data === null ? (
        <Empty title="You cannot see issues here" />
      ) : view === 'queue' ? (
        <WorkQueue projectId={projectId as Id<'projects'>} issues={data.rows} canEdit={data.canEdit} base={base} top={noticesInside && notices} />
      ) : !rows.length && filtering ? (
        <Empty title="No issues match" action={<Button variant="outline" onClick={bar.clearFilters}>Clear filters</Button>}>
          Nothing in this project fits the filters you have chosen.
        </Empty>
      ) : !data.rows.length ? (
        <Empty
          title="No issues yet"
          action={data.canEdit && <Button aria-haspopup="dialog" onClick={() => setCreating('todo')}><Plus /> Create the first one</Button>}
        >
          Issues are the work: give each one an owner, a person or an agent.
        </Empty>
      ) : view === 'list' ? (
        <ListView top={noticesInside && notices} rows={listRows} canEdit={data.canEdit} reviewRounds={data.reviewRounds} base={base} cursor={at} setCursor={setCursor} folded={folded} onToggle={(s) => setToggled((t) => ({ ...t, [s]: !folded[s] }))} onAdd={setCreating} tree={tree} columns={data.columns} onMore={more} sorted={!!filters.sort} busy={fresh === undefined} checked={checked} onCheck={(i, range) => toggle(shownIds, i, range)} selecting={selecting} />
      ) : (
        <BoardView rows={rows} canEdit={data.canEdit} reviewRounds={data.reviewRounds} base={base} onAdd={setCreating} tree={tree} columns={data.columns} onMore={more} busy={fresh === undefined} checked={checked} onCheck={(id, range) => toggle(boardIds, boardIds.indexOf(id), range)} />
      )}
      {(bulk.job || bulk.starting) ? (
        <BulkJobBar job={bulk.job} />
      ) : data?.canEdit && view !== 'queue' && checkedRows.length > 0 && (
        <IssueBulkBar
          projectId={projectId as Id<'projects'>}
          checked={checkedRows.map((r) => ({ id: r.issue._id, key: r.key, folderId: r.issue.folderId, assigneeId: r.issue.assigneeId }))}
          labels={data.labels.map((l) => l.label)}
          matching={view === 'list' ? shownIds.length : boardIds.length}
          onSelectAll={() => checkAll(view === 'list' ? shownIds : boardIds)}
          onJob={bulk.follow}
          onClear={stopSelecting}
        />
      )}
      </div>

      <NewIssueDialog
        projectId={projectId as Id<'projects'>}
        open={creating !== null}
        onOpenChange={(o) => !o && setCreating(null)}
        defaults={{ status: creating ?? 'todo', folderId: filters.folder !== 'all' && filters.folder !== 'none' ? (filters.folder as Id<'folders'>) : undefined }}
      />
    </div>
  );
}

function useIssueActions() {
  const update = useUpdateIssue();
  return (issueId: Id<'issues'>, patch: Parameters<typeof update>[0] extends infer A ? Omit<A & object, 'issueId'> : never) =>
    update({ issueId, ...patch }).catch((e) => toast.error(errorText(e)));
}

function ListView({
  top,
  rows,
  canEdit,
  reviewRounds,
  base,
  cursor,
  setCursor,
  folded,
  onToggle,
  onAdd,
  tree,
  columns,
  onMore,
  sorted,
  busy,
  checked,
  onCheck,
  selecting,
}: {
  /** Shown first in the list's own scroll, so it scrolls away with the rows. */
  top?: ReactNode;
  rows: readonly Row[];
  columns: Columns;
  onMore: () => void;
  canEdit: boolean;
  /** How many review rounds the project allows. */
  reviewRounds: number;
  base: string;
  cursor: number;
  setCursor: (i: number) => void;
  /** Whether each status's group is folded away. */
  folded: Record<Status, boolean>;
  onToggle: (s: Status) => void;
  onAdd: (s: Status) => void;
  tree: FolderTree;
  /** The rows are in a chosen order, not the board's. */
  sorted: boolean;
  /** A newer answer is on its way. */
  busy: boolean;
  /** The ticked issues, and ticking the row drawn at an index; with `range` (Shift), from the last one ticked. */
  checked: ReadonlySet<string>;
  onCheck: (index: number, range: boolean) => void;
  /** Phone rows tick instead of opening. */
  selecting: boolean;
}) {
  const act = useIssueActions();
  const navigate = useNavigate();
  const mobile = useIsMobile();
  let index = -1;
  return (
    <div className={cn('min-h-0 flex-1 overflow-y-auto transition-opacity', busy && 'opacity-60')} role="region" aria-label="Issues" aria-busy={busy} data-selecting={checked.size > 0 || undefined}>
      {top}
      {STATUSES.map((s) => {
        const group = rows.filter((r) => r.issue.status === s);
        if (!group.length) return null;
        const isCollapsed = folded[s];
        return (
          <section key={s} aria-label={STATUS[s].label}>
            {mobile ? (
              <div className="phone-issue-group-header sticky top-0 z-[1] flex items-center gap-2 border-b border-border/60 bg-muted/70 px-3 backdrop-blur-md">
                <StatusIcon status={s} />
                <h2 className="text-xs font-medium">{STATUS[s].label} <span className="ml-1 font-normal text-muted-foreground">{countOf(s, group.length, columns)}</span></h2>
                {(s === 'done' || s === 'canceled') && <Button variant="ghost" size="sm" className="ml-auto" aria-expanded={!isCollapsed} onClick={() => onToggle(s)}>{isCollapsed ? 'Show' : 'Hide'}</Button>}
              </div>
            ) : (
              <div className="issue-group-header sticky top-0 z-[1] flex h-9 items-center gap-2 border-b border-border/60 bg-muted/70 px-4 backdrop-blur-md">
                <button
                  type="button"
                  className="flex items-center gap-2 text-sm font-medium"
                  aria-expanded={!isCollapsed}
                  onClick={() => onToggle(s)}
                >
                  <ChevronRight className={cn('size-4 transition-transform', !isCollapsed && 'rotate-90')} aria-hidden />
                  <StatusIcon status={s} /> {STATUS[s].label}
                  <span className="font-normal text-muted-foreground">{countOf(s, group.length, columns)}</span>
                </button>
                {canEdit && (
                  <Button variant="ghost" size="icon-xs" className="ml-auto" aria-label={`New ${STATUS[s].label} issue`} aria-haspopup="dialog" onClick={() => onAdd(s)}>
                    <Plus />
                  </Button>
                )}
              </div>
            )}
            {!isCollapsed &&
              group.map((r) => {
                index++;
                const i = index;
                const selected = i === cursor;
                const meta = (
                  <span className="phone-issue-meta">
                    <PriorityIcon priority={r.issue.priority} />
                    <span className="font-mono text-xs tabular-nums">{r.key}</span>
                    <StatusIcon status={r.issue.status} />
                    <FolderChip tree={tree} folderId={r.issue.folderId} className="max-w-36" />
                    <ReviewChip issue={r.issue} maxRounds={reviewRounds} />
                    <ProgressChip issue={r.issue} />
                    {r.assignee && <span className="ml-auto"><Avatar name={r.assignee.name} url={r.assignee.avatarUrl} agent={r.assignee.kind === 'agent'} size={18} /></span>}
                  </span>
                );
                if (mobile && selecting) return (
                  <label key={r.issue._id} className={cn('phone-issue-row phone-issue-pick', checked.has(r.issue._id) && 'bg-accent')}>
                    <span className="flex min-w-0 items-center gap-2.5">
                      <input type="checkbox" className="select-check" aria-label={`Select ${r.key}`} checked={checked.has(r.issue._id)} onChange={() => onCheck(i, false)} />
                      <span className="phone-list-title">{r.issue.title}</span>
                    </span>
                    {meta}
                  </label>
                );
                if (mobile) return (
                  <Link key={r.issue._id} to={`${base}/${r.issue._id}`} className="phone-issue-row">
                    <span className="phone-list-title">{r.issue.title}</span>
                    {meta}
                  </Link>
                );
                return (
                  <div
                    key={r.issue._id}
                    role="group"
                    aria-label={`${r.key}: ${r.issue.title}`}
                    {...dragProps({ kind: 'issue', id: r.issue._id, projectId: r.issue.projectId }, canEdit)}
                    data-select-row
                    className={cn('issue-row group flex h-10 items-center gap-2.5 border-b border-border/50 px-4 text-sm transition-colors hover:bg-muted/45', (selected || checked.has(r.issue._id)) && 'bg-accent')}
                    onMouseEnter={() => setCursor(i)}
                  >
                    {canEdit && (
                      <input
                        type="checkbox"
                        className="select-check"
                        aria-label={`Select ${r.key}`}
                        checked={checked.has(r.issue._id)}
                        onChange={() => undefined}
                        onClick={(e) => onCheck(i, e.shiftKey)}
                      />
                    )}
                    <PriorityPicker compact row={`${r.key} ${r.issue.title}`} value={r.issue.priority} disabled={!canEdit} onChange={(priority) => void act(r.issue._id, { priority })} />
                    <span className="issue-key w-12 shrink-0 font-mono sm:w-16 text-xs text-muted-foreground tabular-nums">{r.key}</span>
                    <StatusPicker compact row={`${r.key} ${r.issue.title}`} value={r.issue.status} disabled={!canEdit} onChange={(status) => void act(r.issue._id, { status })} />
                    <button type="button" className="issue-title min-w-0 flex-1 truncate text-left" onClick={() => navigate(`${base}/${r.issue._id}`)}>
                      <span className="block min-w-0 truncate">{r.issue.title}</span>
                    </button>
                    <ReviewChip issue={r.issue} maxRounds={reviewRounds} className="hidden sm:inline-flex" />
                    <ProgressChip issue={r.issue} className="hidden sm:inline-flex" />
                    <FolderChip tree={tree} folderId={r.issue.folderId} className="hidden max-w-44 lg:inline-flex" />
                    <span className="hidden gap-1 md:flex">
                      {r.issue.labels.slice(0, 3).map((l) => (
                        <Badge key={l} variant="outline" className="h-5 gap-1.5 rounded-full font-normal text-muted-foreground"><span className="size-1.5 rounded-full bg-primary/70" aria-hidden />{l}</Badge>
                      ))}
                    </span>
                    {r.issue.dueDate && <span className="hidden sm:contents"><DueLabel date={r.issue.dueDate} done={r.issue.status === 'done'} /></span>}
                    <AssigneePicker compact row={`${r.key} ${r.issue.title}`} projectId={r.issue.projectId} folderId={r.issue.folderId} value={r.assignee} disabled={!canEdit} onChange={(assigneeId) => void act(r.issue._id, { assigneeId })} />
                  </div>
                );
              })}
            {!isCollapsed && <ClosedMore status={s} columns={columns} onMore={onMore} sorted={sorted} className="px-4 py-2" />}
          </section>
        );
      })}
      <p className="hidden px-3 py-3 text-xs text-muted-foreground md:block">
        <Kbd>J</Kbd> <Kbd>K</Kbd> move · <Kbd>Enter</Kbd> open · <Kbd>X</Kbd> select · <Kbd>C</Kbd> new · <Kbd>/</Kbd> filter
      </p>
    </div>
  );
}

function BoardView({ rows, canEdit, reviewRounds, base, onAdd, tree, columns, onMore, busy, checked, onCheck }: { rows: Row[]; canEdit: boolean; reviewRounds: number; base: string; onAdd: (s: Status) => void; tree: FolderTree; columns: Columns; onMore: () => void; busy: boolean; checked: ReadonlySet<string>; onCheck: (id: Id<'issues'>, range: boolean) => void }) {
  const move = useMoveIssue();
  const navigate = useNavigate();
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
    <div className={cn('issue-board flex min-h-0 min-w-0 flex-1 gap-3 overflow-x-auto p-3 transition-opacity', busy && 'opacity-60')} aria-busy={busy} data-selecting={checked.size > 0 || undefined}>
      {STATUSES.map((s) => {
        const column = rows.filter((r) => r.issue.status === s);
        // Triage has a column only while the filter shows it.
        if (s === 'triage' && !column.length) return null;
        return (
          <section
            key={s}
            aria-label={`${STATUS[s].label}, ${countOf(s, column.length, columns)} issues`}
            className={cn('flex w-72 shrink-0 flex-col rounded-xl bg-muted/50', over?.status === s && 'ring-2 ring-primary/40')}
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
            <header className="flex items-center gap-2 px-3 py-2 text-base font-medium">
              <StatusIcon status={s} /> {STATUS[s].label}
              <span className="font-normal text-muted-foreground">{countOf(s, column.length, columns)}</span>
              {canEdit && (
                <Button variant="ghost" size="icon-xs" className="ml-auto phone-add-issue" aria-label={`New ${STATUS[s].label} issue`} aria-haspopup="dialog" onClick={() => onAdd(s)}>
                  <Plus /><span data-mobile-only className="hidden">Add</span>
                </Button>
              )}
            </header>
            <ol className="flex min-h-16 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
              {column.map((r, i) => (
                <li
                  key={r.issue._id}
                  draggable={canEdit}
                  onDragStart={(e) => {
                    setDragging(r.issue._id);
                    // Also droppable on a folder in the sidebar.
                    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ kind: 'issue', id: r.issue._id, projectId: r.issue.projectId }));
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
                    const without = column.filter((x) => x.issue._id !== dragging);
                    const at = Math.min(without.length, idx - (column.findIndex((x) => x.issue._id === dragging) > -1 && column.findIndex((x) => x.issue._id === dragging) < idx ? 1 : 0));
                    setOver({ status: s, index: at });
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    drop(s, over?.status === s ? over.index : i);
                  }}
                  data-select-row
                  className={cn('rounded-lg bg-card p-3 shadow-raised transition-shadow', dragging === r.issue._id && 'opacity-40', canEdit && 'cursor-grab active:cursor-grabbing', checked.has(r.issue._id) && 'outline-2 outline-primary/60')}
                >
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    {canEdit && (
                      <input
                        type="checkbox"
                        className="select-check"
                        aria-label={`Select ${r.key}`}
                        checked={checked.has(r.issue._id)}
                        onChange={() => undefined}
                        onClick={(e) => onCheck(r.issue._id, e.shiftKey)}
                      />
                    )}
                    <span className="font-mono text-2xs tabular-nums">{r.key}</span>
                    <span className="ml-auto">
                      {r.assignee && <Avatar name={r.assignee.name} url={r.assignee.avatarUrl} agent={r.assignee.kind === 'agent'} size={18} />}
                    </span>
                  </div>
                  <button type="button" onClick={() => navigate(`${base}/${r.issue._id}`)} className="mt-1.5 block w-full text-left text-sm leading-snug font-medium">
                    {r.issue.title}
                  </button>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {priorityOf(r.issue.priority) > 0 && (
                      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                        {(() => { const P = PRIORITIES[priorityOf(r.issue.priority)]; return <P.icon className={cn('size-3.5', P.className)} aria-hidden />; })()}
                        {PRIORITIES[priorityOf(r.issue.priority)].label}
                      </span>
                    )}
                    {r.issue.dueDate && <DueLabel date={r.issue.dueDate} done={r.issue.status === 'done'} />}
                    <FolderChip tree={tree} folderId={r.issue.folderId} className="max-w-full" />
                    <ReviewChip issue={r.issue} maxRounds={reviewRounds} />
                    <ProgressChip issue={r.issue} />
                    {r.issue.labels.slice(0, 2).map((l) => (
                      <Badge key={l} variant="outline" className="h-5 gap-1.5 rounded-full font-normal text-muted-foreground"><span className="size-1.5 rounded-full bg-primary/70" aria-hidden />{l}</Badge>
                    ))}
                  </div>
                </li>
              ))}
            </ol>
            <ClosedMore status={s} columns={columns} onMore={onMore} className="px-3 pb-2" />
          </section>
        );
      })}
    </div>
  );
}

/**
 * Done and Canceled show their most recently closed issues first. When there are more, it says how
 * many are shown of how many, and loads the next ones on request. Label, priority and status
 * filters narrow what is counted; the other filters apply to the ones shown.
 */
function ClosedMore({ status, columns, onMore, sorted, className }: { status: Status; columns: Columns; onMore: () => void; sorted?: boolean; className?: string }) {
  if (status !== 'done' && status !== 'canceled') return null;
  const c = columns[status];
  const more = c.shown < c.total;
  if (!more && !c.capped) return null;
  return (
    <p className={cn('flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground', className)}>
      {more ? (
        <>
          Showing the latest {c.shown.toLocaleString()} of {c.total.toLocaleString()}
          {c.capped ? '+' : ''}
          <Button variant="link" size="xs" className="h-auto p-0" onClick={onMore}>
            Show {Math.min(CLOSED_PAGE, c.total - c.shown || CLOSED_PAGE).toLocaleString()} more
          </Button>
        </>
      ) : (
        <>Showing the latest {c.shown.toLocaleString()}. Older ones are not searched.</>
      )}
      {sorted && <>The sort applies to the ones shown.</>}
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
