import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import { useLocation, useNavigate, useParams } from 'react-router';
import { Columns3, List as ListIcon, ListChecks, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { api, type Id } from '../../shared/api';
import { branchName } from '../../shared/branchName';
import { staleSince } from '../../shared/issueAge';
import { filterCount, matchesFilter, sortRows } from '../../shared/issueView';
import { PIN_LABEL } from '../../shared/pinTitle';
import { DeleteForeverDialog } from '@/components/DeleteForeverDialog';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { SegmentedControl } from '@/components/ui/segmented';
import { DisplayButton, DisplaySection, DisplaySwitch, FilterButton, FilterChips } from '@/components/ui/toolbar';
import { matchesFolder, useFolders } from '@/folders/model';
import { MergeBanner } from '@/github/MergeBanner';
import { useIsMobile } from '@/hooks/use-mobile';
import { isWaiting } from '@/inbox/actions';
import { reviewWaits } from '@/inbox/reviews';
import { copyText } from '@/lib/clipboard';
import { mayDeleteForever } from '@/lib/deleteForever';
import { errorText } from '@/lib/errors';
import { everySeen } from '@/lib/everySeen';
import { whenIdle } from '@/lib/idle';
import { modalOpen, pageKey } from '@/lib/keys';
import { NewIssueDialog } from '@/lib/lazyPages';
import { prefetchIssue } from '@/lib/prefetch';
import { noHover } from '@/lib/noHover';
import { CLOSED_PAGE } from '@/lib/opens';
import { useOverSleep } from '@/lib/overSleep';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { useArrived } from '@/lib/useArrived';
import { Arriving } from '@/shell/Arriving';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { useSkeletonDelay } from '@/shell/QueryState';
import { atLeast, useWorkspace } from '@/shell/workspace';
import { closedMore, countOf } from './ClosedMore';
import { Dots } from './Dots';
import { activeFilters, viewOf } from './filterModel';
import { IssueBulkBar } from './IssueBulkBar';
import { IssueDisplay, useIssueFields } from './IssueFilters';
import { IssueList, type Act, type IssueGroup, type IssueListHandle, type ListIssue } from './IssueList';
import { IssueSheet } from './IssueSheet';
import { Waiting } from './IssueWait';
import { LIST_ORDER, STATUSES, byStatus, isClosed, type Status } from './meta';
import { useMoveIssue, useUpdateIssue } from './optimistic';
import { issueMenu } from './rowMenu';
import { BulkJobBar, useBulkJob } from './useBulkJob';
import { useIssueView } from './useIssueView';

const IssueBoard = lazy(() => import('./IssueBoard').then((m) => ({ default: m.IssueBoard })));
const WorkQueue = lazy(() => import('./WorkQueue').then((m) => ({ default: m.WorkQueue })));

type View = 'list' | 'board' | 'queue';
const VIEWS = [
  { value: 'list' as const, label: 'List', icon: ListIcon },
  { value: 'board' as const, label: 'Board', icon: Columns3 },
  { value: 'queue' as const, label: 'Work queue', icon: ListChecks },
];

const VIEW_KEY = 'atlas.issues.view';
const SHOW_CLOSED_KEY = 'atlas.issues.showClosed';
function read(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function keep(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* A browser that keeps nothing still shows the page. */
  }
}
function savedView(): View {
  const v = read(VIEW_KEY);
  return v === 'board' || v === 'queue' ? v : 'list';
}

/** The last answer while the next one loads, so changing a filter does not blank the list. */
function useKept<T>(value: T | undefined, key: string): T | undefined {
  const [kept, setKept] = useState<{ key: string; value: T } | undefined>();
  if (value !== undefined && (kept?.value !== value || kept.key !== key)) setKept({ key, value });
  return value ?? (kept?.key === key ? kept.value : undefined);
}

/**
 * A project's issues, as a list, a board or the work queue. An issue opens on a second sheet over them, and they stay
 * where they were. Keys: C new, / filter, J K move, Enter open, X select.
 */
export function IssuesPage() {
  const { projectId = '', issueId } = useParams();
  const { search } = useLocation();
  const navigate = useNavigate();
  const phone = useIsMobile();
  // The page has one main heading: the open issue's title, when there is one.
  const Heading = issueId ? 'h2' : 'h1';
  const w = useWorkspace();
  const entry = w.projects.find((p) => p.project._id === projectId);
  const base = `/w/${w.workspace._id}/p/${projectId}/issues`;
  const { filters, set, replace, clearFilters } = useIssueView();
  const [view, setView] = useState<View>(savedView);
  const [showClosed, setShowClosed] = useState(() => read(SHOW_CLOSED_KEY) === '1');
  const [closedLimit, setClosedLimit] = useOverSleep('issues.closed', CLOSED_PAGE);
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
  const data = useArrived(useKept(fresh, projectId));
  const tree = useFolders(projectId);
  const [creating, setCreating] = useState<{ open: boolean; status: Status } | null>(null);
  // What is typed of its title before the window's code is here.
  const [early, setEarly] = useState('');
  // A group the reader folds or opens stays so; otherwise Done and Canceled start folded unless asked for.
  const [toggled, setToggled] = useOverSleep<Partial<Record<Status, boolean>>>('issues.groups', {});
  const [deleting, setDeleting] = useState<ListIssue | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [queueIn, setQueueIn] = useState<string>();
  const { checked, toggle, all: checkAll, clear: clearChecked } = useChecked();
  const bulk = useBulkJob();
  const fields = useIssueFields({ tree, labels: data?.labels ?? [], selectedLabels: filters.labels });
  const active = useMemo(() => activeFilters(filters), [filters]);
  const list = useRef<IssueListHandle>(null);

  useEffect(
    () =>
      whenIdle(() => {
        prefetchIssue();
        NewIssueDialog.prefetch();
      }),
    [],
  );
  useEffect(() => keep(VIEW_KEY, view), [view]);

  // A folder filter that names a folder no longer there falls back to every folder.
  useEffect(() => {
    if (!tree.folders.length || filters.folder === 'all' || filters.folder === 'none') return;
    if (!tree.byId.has(filters.folder as Id<'folders'>)) set({ folder: 'all' });
  }, [tree, filters.folder, set]);

  // The Stale filter and the dates ask how long each issue has waited, so the list keeps a clock.
  const [now, setNow] = useState(Date.now);
  useEffect(() => everySeen(() => setNow(Date.now()), 60_000), []);
  const staleAt = filters.stale ? now : 0;
  const rows = useMemo(() => {
    const needle = filters.q.toLowerCase();
    return (data?.rows ?? []).filter((r) => {
      if (!matchesFilter(r.issue, filters)) return false;
      if (filters.who === 'me' && r.issue.assigneeId !== w.me._id) return false;
      if (filters.who === 'none' && r.issue.assigneeId) return false;
      if (filters.who === 'agents' && r.assignee?.kind !== 'agent') return false;
      if (!matchesFolder(tree, filters.folder, r.issue.folderId)) return false;
      if (filters.pins && !r.issue.labels.includes(PIN_LABEL)) return false;
      if (filters.stale && staleSince(r.issue, staleAt) === null) return false;
      return !needle || `${r.key} ${r.issue.title} ${r.issue.labels.join(' ')}`.toLowerCase().includes(needle);
    });
  }, [data, filters, tree, w.me._id, staleAt]);

  const onList = view === 'list';
  const columns = data?.columns;
  // The list is ordered by the sort inside each status. The board keeps its own order, which dragging sets.
  const groups = useMemo((): IssueGroup[] => {
    if (!columns) return [];
    const by = byStatus(onList ? sortRows(rows, filters.sort) : rows);
    return (onList ? LIST_ORDER : STATUSES).flatMap((status) => {
      const own = by.get(status) ?? [];
      // Triage has a lane only while the filter shows it.
      if (!own.length && (onList || status === 'triage')) return [];
      const folded =
        onList &&
        (toggled[status] ??
          (isClosed(status) &&
            !showClosed &&
            !filters.statuses.includes(status) &&
            !own.some((r) => r.issue._id === issueId)));
      const more = closedMore(status, columns, () => setClosedLimit((n) => n + CLOSED_PAGE), onList && !!filters.sort);
      return [{ status, rows: own, count: countOf(status, own.length, columns), folded, more }];
    });
  }, [rows, columns, onList, filters.sort, filters.statuses, toggled, setClosedLimit, showClosed, issueId]);
  // The rows on screen, in the order they are drawn. J and K walk this, and so do Previous and Next on an issue.
  const order = useMemo(() => groups.flatMap((g) => (g.folded ? [] : g.rows)), [groups]);
  const ids = useMemo(() => order.map((r) => r.issue._id), [order]);
  const at = issueId ? ids.indexOf(issueId as Id<'issues'>) : -1;
  // Ticked issues still in the list: one filtered out, or gone, is not acted on (KOB-52).
  const checkedRows = checked.size ? rows.filter((r) => checked.has(r.issue._id)) : [];

  const canEdit = !!data?.canEdit;
  // While the list loads, the header already shows New issue when the project lets this person edit issues, so
  // Filter and Display do not jump left when the answer comes.
  const canCreate =
    !!entry &&
    entry.project.status !== 'archived' &&
    (data === undefined ? atLeast(entry.perms.issues, 'edit') : canEdit);
  const create = useCallback((status: Status) => setCreating({ open: true, status }), [setCreating]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!pageKey(e) || modalOpen() || e.shiftKey || e.key.toLowerCase() !== 'c' || !canCreate) return;
      e.preventDefault();
      create('todo');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canCreate, create]);

  const update = useUpdateIssue();
  const act = useCallback<Act>(
    (id, patch) => void update({ issueId: id, ...patch }).catch((e) => toast.error(errorText(e))),
    [update],
  );
  const move = useMoveIssue();
  const me = w.me.kind === 'human' ? w.me._id : undefined;
  const menuFor = useCallback(
    (r: ListIssue) => {
      const id = r.issue._id;
      const copy = (text: string, done: string) => void copyText(text).then((ok) => ok && toast.success(done));
      return issueMenu(r.issue, {
        setStatus: canEdit ? (status) => act(id, { status }) : undefined,
        setPriority: canEdit ? (priority) => act(id, { priority }) : undefined,
        assignMe: canEdit && me && r.issue.assigneeId !== me ? () => act(id, { assigneeId: me }) : undefined,
        unassign: canEdit && r.issue.assigneeId ? () => act(id, { assigneeId: null }) : undefined,
        keys: !phone && onList,
        copyLink: () => copy(`${window.location.origin}${base}/${id}`, 'Link copied'),
        copyBranch: () => copy(branchName(r.key, r.issue.title), 'Branch name copied'),
        select:
          canEdit && onList && (phone || noHover())
            ? {
                selected: checked.has(id),
                toggle: () => {
                  if (phone) setChoosing(true);
                  toggle(ids, ids.indexOf(id), false);
                },
              }
            : undefined,
        remove: mayDeleteForever(w, r.issue.creatorId) ? () => setDeleting(r) : undefined,
      });
    },
    [canEdit, act, me, phone, onList, base, w, setDeleting, setChoosing, checked, toggle, ids],
  );

  // The filters stay in the address while an issue is open, so the list behind it stays as it was.
  const go = useCallback((id: string) => void navigate(`${base}/${id}${search}`), [navigate, base, search]);
  const open = useCallback((r: ListIssue) => go(r.issue._id), [go]);
  const close = useCallback(() => void navigate(`${base}${search}`), [navigate, base, search]);
  const href = useCallback((r: ListIssue) => `${base}/${r.issue._id}`, [base]);
  const find = useCallback((id: string) => data?.rows.find((r) => r.issue._id === id), [data]);
  // The list follows the issue that is open, and gets the keyboard back from it.
  const was = useRef<string>(undefined);
  const ready = !!data;
  useLayoutEffect(() => {
    if (!ready) return;
    if (issueId) list.current?.show(issueId, false);
    else if (was.current) list.current?.show(was.current, true);
    was.current = issueId;
  }, [issueId, ready]);

  const inbox = useQuery(api.inbox.list, onList ? { workspaceId: w.workspace._id, done: false } : 'skip');
  const waiting = useMemo(
    () =>
      new Set<string>([
        ...(inbox ?? []).filter(isWaiting).flatMap(({ n }) => [n.issueId ?? '', ...(n.issueIds ?? [])]),
        ...(data?.rows ?? []).flatMap(({ issue }) => (reviewWaits(issue, w.me._id) ? [issue._id] : [])),
      ]),
    [inbox, data, w.me._id],
  );

  const onShowClosed = (v: boolean) => {
    setShowClosed(v);
    setToggled((t) => ({ ...t, done: !v, canceled: !v }));
    keep(SHOW_CLOSED_KEY, v ? '1' : '0');
  };
  const onToggle = (status: Status) =>
    setToggled((t) => ({ ...t, [status]: !groups.find((g) => g.status === status)?.folded }));
  const onCheck = useCallback((i: number, range: boolean) => toggle(ids, i, range), [toggle, ids]);
  const stopChoosing = useCallback(() => setChoosing(false), []);
  useEscapeClears(choosing && !checked.size, stopChoosing);
  const picking = choosing || checkedRows.length > 0;

  const filtering = filterCount(filters) > 0;
  // What waits for triage has no group and no lane, so this line stands for it in both views.
  const triage = !!data?.triage && !filters.statuses.includes('triage') && (
    <Button variant="ghost" className="issue-triage" onClick={() => set({ statuses: ['triage'] })}>
      <Dots status="triage" decorative />
      {data.triage.toLocaleString()} waiting for triage
    </Button>
  );
  const empty = !!data && !rows.length && (filtering || !triage);
  const loading = useSkeletonDelay(data === undefined);
  // A filter can leave out every issue in the queue, and the way to it stays.
  if (queueIn !== projectId && data?.rows.some((r) => r.issue.workQueue)) setQueueIn(projectId);
  const queued = view === 'queue' || queueIn === projectId;
  const working = !!(bulk.job || bulk.starting);
  const views = { 'value': view, 'onValueChange': setView, 'items': VIEWS, 'aria-label': 'View' };

  const display = (
    <DisplayButton inMenu={phone && view !== 'queue'}>
      {view !== 'queue' && (
        <IssueDisplay
          projectId={projectId as Id<'projects'>}
          view={filters}
          set={set}
          replace={replace}
          sortable={onList}
          showClosed={showClosed}
          onShowClosed={onShowClosed}
        />
      )}
      {phone && canEdit && onList && order.length > 0 && (
        <DisplaySection>
          <Button variant="ghost" className="justify-start" onClick={() => setChoosing(true)}>
            <ListChecks aria-hidden /> Select issues
          </Button>
        </DisplaySection>
      )}
      {(phone || !queued) && (
        <DisplaySection>
          <DisplaySwitch
            label="Work queue"
            checked={view === 'queue'}
            onCheckedChange={(on) => setView(on ? 'queue' : 'list')}
          />
        </DisplaySection>
      )}
    </DisplayButton>
  );
  const filterProps = { fields, value: active, onChange: (next: typeof active) => replace(viewOf(next, filters)) };

  return (
    <div className="issues" data-view={view}>
      <div className="issues-page" inert={phone && !!issueId}>
        <header className="issues-head">
          <Heading>{phone && picking ? (checkedRows.length ? `${checkedRows.length} selected` : 'Select issues') : 'Issues'}</Heading>
          {phone && picking ? (
            <Button
              variant="ghost"
              aria-label="Cancel selection"
              onClick={() => {
                stopChoosing();
                clearChecked();
              }}
            >
              <X />
            </Button>
          ) : (
            <>
              {view === 'queue' ? (
                phone && display
              ) : phone ? (
                <FilterButton find {...filterProps}>
                  {display}
                </FilterButton>
              ) : (
                <>
                  <FilterButton {...filterProps} />
                  {display}
                </>
              )}
              <SegmentedControl {...views} iconOnly={phone} items={queued && !phone ? VIEWS : VIEWS.slice(0, 2)} />
              {canCreate && (
                <Hint label="New issue" shortcut="issue.new">
                  <Button className="issues-new" aria-label="New issue" aria-haspopup="dialog" onClick={() => create('todo')}>
                    <Plus aria-hidden />
                    {!phone && 'New issue'}
                  </Button>
                </Hint>
              )}
            </>
          )}
        </header>
        {view !== 'queue' && active.length > 0 && (
          <div className="issues-chips">
            <FilterChips {...filterProps} />
          </div>
        )}
        {entry && (
          <PanelBoundary label="GitHub banner">
            <MergeBanner projectId={entry.project._id} projectName={entry.project.name} />
          </PanelBoundary>
        )}
        {!data ? (
          data === null ? (
            <Empty line="You cannot see issues here" />
          ) : (
            loading && <Waiting />
          )
        ) : view === 'queue' ? (
          <div className="issue-scroll">
            <Suspense fallback={<Waiting />}>
              <WorkQueue projectId={projectId as Id<'projects'>} issues={data.rows} canEdit={data.canEdit} base={base} />
            </Suspense>
          </div>
        ) : empty ? (
          filtering ? (
            <Empty line="No issues match" action={{ label: 'Clear filters', onClick: clearFilters }} />
          ) : (
            <Empty
              line="No issues yet"
              hint={canCreate && !phone && !noHover() ? 'Press C to add one' : undefined}
              action={canCreate && phone ? { label: 'New issue', icon: Plus, onClick: () => create('todo') } : undefined}
            />
          )
        ) : onList ? (
          <IssueList
            ref={list}
            label="Issues"
            groups={groups}
            order={order}
            href={href}
            onOpen={open}
            openId={issueId}
            canEdit={canEdit}
            act={act}
            me={me}
            menuFor={menuFor}
            onToggle={onToggle}
            onAdd={canCreate ? create : undefined}
            checked={checked}
            onCheck={canEdit ? onCheck : undefined}
            choosing={phone && picking}
            waiting={waiting}
            dated={filters.sort?.by === 'updated' ? 'updatedAt' : filters.sort?.by === 'created' ? 'createdAt' : undefined}
            now={now}
            busy={fresh === undefined}
            before={triage}
            after={data.truncated && <p className="issue-note">Open groups show their first 1,000 issues</p>}
          />
        ) : (
          <Suspense fallback={<Waiting />}>
            {triage}
            <IssueBoard
              groups={groups}
              tree={tree}
              href={href}
              onOpen={open}
              openId={issueId}
              canEdit={canEdit}
              me={me}
              onMove={(id, status, before, after) =>
                void move({ issueId: id, status, before, after }).catch((e) => toast.error(errorText(e)))
              }
              menuFor={menuFor}
              onAdd={canCreate ? create : undefined}
              checked={checked}
              onCheck={canEdit ? onCheck : undefined}
              busy={fresh === undefined}
            />
          </Suspense>
        )}
      </div>

      <IssueSheet
        issueId={issueId}
        projectId={projectId}
        find={find}
        prev={ids[at - 1]}
        next={at < 0 ? undefined : ids[at + 1]}
        onGo={go}
        onClose={close}
      />

      {(working || (checkedRows.length > 0 && view !== 'queue' && !issueId)) && (
        <div className="selection-dock issues-dock">
          {working ? (
            <BulkJobBar job={bulk.job} />
          ) : (
            <IssueBulkBar
              projectId={projectId as Id<'projects'>}
              checked={checkedRows.map((r) => ({
                id: r.issue._id,
                key: r.key,
                folderId: r.issue.folderId,
                assigneeId: r.issue.assigneeId,
              }))}
              labels={(data?.labels ?? []).map((l) => l.label)}
              matching={ids.length}
              onSelectAll={() => checkAll(ids)}
              onJob={bulk.follow}
              onClear={clearChecked}
            />
          )}
        </div>
      )}
      {creating && (
        <Arriving label={creating.open ? 'Issue title' : null} value={early} onChange={setEarly}>
          <NewIssueDialog
            projectId={projectId as Id<'projects'>}
            open={creating.open}
            onOpenChange={(o) => {
              if (o) return;
              setCreating({ ...creating, open: false });
              setEarly('');
            }}
            defaults={{
              title: early || undefined,
              status: creating.status,
              folderId:
                filters.folder !== 'all' && filters.folder !== 'none' ? (filters.folder as Id<'folders'>) : undefined,
            }}
          />
        </Arriving>
      )}
      {deleting && (
        <DeleteForeverDialog
          target={{ kind: 'issue', id: deleting.issue._id }}
          subject={deleting.issue.title}
          subIssues={deleting.issue.children?.total ?? 0}
          open
          onOpenChange={(o) => !o && setDeleting(null)}
          onDeleted={() => setDeleting(null)}
        />
      )}
    </div>
  );
}
