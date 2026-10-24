import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useQuery } from 'convex/react';
import { useMoveIssue, useUpdateIssue } from './optimistic';
import { Link, useNavigate, useParams } from 'react-router';
import { ChevronRight, Columns3, List, MapPin, Plus, Search } from 'lucide-react';
import { toast } from 'sonner';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Kbd } from '@/components/ui/kbd';
import { NativeSelect } from '@/components/NativeSelect';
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
import { FolderChip, FolderFilter } from '@/folders/FolderUI';
import { DRAG_TYPE, dragProps, matchesFolder, useFolders, type FolderTree } from '@/folders/model';
import { modalOpen, onControl, pageKey } from '@/lib/keys';
import { WorkQueue } from './WorkQueue';
import { PIN_LABEL } from '../../convex/lib/devmode';

type Row = NonNullable<FunctionReturnType<typeof api.issues.list>>['rows'][number];
type Columns = NonNullable<FunctionReturnType<typeof api.issues.list>>['columns'];
/** Closed issues fetched per column at first, and added each time the reader asks for more. */
const CLOSED_PAGE = 200;
type View = 'list' | 'board' | 'queue';

const VIEW_KEY = 'atlas.issues.view';
function savedView(): View {
  try { return (localStorage.getItem(VIEW_KEY) as View) || 'list'; } catch { return 'list'; }
}

/** A project's issues, as a list or a board. Keyboard: c new, / search, j k move, Enter open. */
export function IssuesPage() {
  const { projectId } = useParams();
  const mobile = useIsMobile();
  const w = useWorkspace();
  const [closedLimit, setClosedLimit] = useState(CLOSED_PAGE);
  const data = useQuery(api.issues.list, { projectId: projectId as Id<'projects'>, closedLimit });
  const [view, setView] = useState<View>(savedView);
  const [q, setQ] = useState('');
  const [who, setWho] = useState('all');
  const [folder, setFolder] = useState('all');
  const [pinsOnly, setPinsOnly] = useState(false);
  const tree = useFolders(projectId);
  const [creating, setCreating] = useState<Status | null>(null);
  const [cursor, setCursor] = useState(0);
  // Folded groups hide their rows, so the keyboard only moves through (and opens) rows on screen.
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ done: true, canceled: true });
  const search = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const base = `/w/${w.workspace._id}/p/${projectId}/issues`;

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (data?.rows ?? []).filter((r) => {
      if (who === 'me' && r.issue.assigneeId !== w.me._id) return false;
      if (who === 'none' && r.issue.assigneeId) return false;
      if (who === 'agents' && r.assignee?.kind !== 'agent') return false;
      if (!matchesFolder(tree, folder, r.issue.folderId)) return false;
      if (pinsOnly && !r.issue.labels.includes(PIN_LABEL)) return false;
      if (needle && !`${r.key} ${r.issue.title} ${r.issue.labels.join(' ')}`.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [data, q, who, folder, pinsOnly, tree, w.me._id]);

  const shown = useMemo(() => rows.filter((r) => !collapsed[r.issue.status]), [rows, collapsed]);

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
      else if (view === 'list' && (key === 'j' || (e.key === 'ArrowDown' && !control))) { e.preventDefault(); setCursor((c) => Math.min(shown.length - 1, c + 1)); }
      else if (view === 'list' && (key === 'k' || (e.key === 'ArrowUp' && !control))) { e.preventDefault(); setCursor((c) => Math.max(0, c - 1)); }
      else if (view === 'list' && e.key === 'Enter' && !control && shown[cursor]) { e.preventDefault(); navigate(`${base}/${shown[cursor].issue._id}`); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [data?.canEdit, view, shown, cursor, navigate, base]);

  const open = rows.filter((r) => r.issue.status !== 'done' && r.issue.status !== 'canceled').length;
  const more = () => setClosedLimit((n) => n + CLOSED_PAGE);

  return (
    <div className="flex h-(--shell-h) flex-col">
      <PageHeader trail={[homeCrumb(w, projectId), { label: 'Issues' }]}>
        {data?.canEdit && (
          <Button size="sm" aria-haspopup="dialog" onClick={() => setCreating('todo')}>
            <Plus /> <span className="max-md:sr-only">New issue</span> <Kbd className="ml-1 hidden sm:inline-flex">C</Kbd>
          </Button>
        )}
      </PageHeader>
      <div className="issue-filters flex flex-wrap items-center gap-2 border-b border-border/70 px-4 py-2">
        {view !== 'queue' && <>
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input ref={search} value={q} onChange={(e) => setQ(e.target.value)} placeholder={mobile ? 'Filter…' : 'Filter issues…'} aria-label="Filter issues" className="h-8 w-56 pl-8" onKeyDown={(e) => e.key === 'Escape' && (setQ(''), e.currentTarget.blur())} />
        </div>
        <NativeSelect
          className="issue-assignee-filter"
          aria-label="Assignee filter"
          value={who}
          onChange={setWho}
          options={[
            { value: 'all', label: 'Everyone' },
            { value: 'me', label: mobile ? 'Me' : 'Assigned to me' },
            { value: 'agents', label: mobile ? 'Agents' : 'Assigned to agents' },
            { value: 'none', label: 'Unassigned' },
          ]}
        />
        <FolderFilter tree={tree} value={folder} onChange={setFolder} />
        <Button
          variant="outline"
          className="issue-pin-filter aria-pressed:border-primary/40 aria-pressed:bg-primary/10 aria-pressed:text-primary"
          aria-pressed={pinsOnly}
          title="Only issues pinned in dev mode"
          onClick={() => setPinsOnly((on) => !on)}
        >
          <MapPin aria-hidden /> <span className="max-md:sr-only">Pins</span>
        </Button>
        <span className="text-base text-muted-foreground">{open} open</span>
        {data?.truncated && <span className="text-xs text-muted-foreground">Open columns show their first 1,000 issues.</span>}
        </>}
        {mobile && <NativeSelect className="phone-issue-view" aria-label="Issue view" value={view} onChange={(v) => setView(v as View)} options={[{ value: 'list', label: 'List' }, { value: 'board', label: 'Board' }, { value: 'queue', label: 'Work queue' }]} />}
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

      {data === undefined ? (
        <p className="p-6 text-base text-muted-foreground">Loading…</p>
      ) : data === null ? (
        <Empty title="You cannot see issues here" />
      ) : view === 'queue' ? (
        <WorkQueue projectId={projectId as Id<'projects'>} issues={data.rows} canEdit={data.canEdit} base={base} />
      ) : !data.rows.length ? (
        <Empty
          title="No issues yet"
          action={data.canEdit && <Button aria-haspopup="dialog" onClick={() => setCreating('todo')}><Plus /> Create the first one</Button>}
        >
          Issues are the work: give each one an owner, a person or an agent.
        </Empty>
      ) : view === 'list' ? (
        <ListView rows={rows} canEdit={data.canEdit} base={base} cursor={cursor} setCursor={setCursor} collapsed={collapsed} setCollapsed={setCollapsed} onAdd={setCreating} tree={tree} columns={data.columns} onMore={more} />
      ) : (
        <BoardView rows={rows} canEdit={data.canEdit} base={base} onAdd={setCreating} tree={tree} columns={data.columns} onMore={more} />
      )}

      <NewIssueDialog
        projectId={projectId as Id<'projects'>}
        open={creating !== null}
        onOpenChange={(o) => !o && setCreating(null)}
        defaults={{ status: creating ?? 'todo', folderId: folder !== 'all' && folder !== 'none' ? (folder as Id<'folders'>) : undefined }}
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
  rows,
  canEdit,
  base,
  cursor,
  setCursor,
  collapsed,
  setCollapsed,
  onAdd,
  tree,
  columns,
  onMore,
}: {
  rows: Row[];
  columns: Columns;
  onMore: () => void;
  canEdit: boolean;
  base: string;
  cursor: number;
  setCursor: (i: number) => void;
  collapsed: Record<string, boolean>;
  setCollapsed: Dispatch<SetStateAction<Record<string, boolean>>>;
  onAdd: (s: Status) => void;
  tree: FolderTree;
}) {
  const act = useIssueActions();
  const navigate = useNavigate();
  const mobile = useIsMobile();
  let index = -1;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" role="region" aria-label="Issues">
      {STATUSES.map((s) => {
        const group = rows.filter((r) => r.issue.status === s);
        if (!group.length) return null;
        const isCollapsed = collapsed[s];
        return (
          <section key={s} aria-label={STATUS[s].label}>
            {mobile ? (
              <div className="phone-issue-group-header sticky top-0 z-[1] flex items-center gap-2 border-b border-border/60 bg-muted/70 px-3 backdrop-blur-md">
                <StatusIcon status={s} />
                <h2 className="text-xs font-medium">{STATUS[s].label} <span className="ml-1 font-normal text-muted-foreground">{countOf(s, group.length, columns)}</span></h2>
                {(s === 'done' || s === 'canceled') && <Button variant="ghost" size="sm" className="ml-auto" aria-expanded={!isCollapsed} onClick={() => setCollapsed((c) => ({ ...c, [s]: !c[s] }))}>{isCollapsed ? 'Show' : 'Hide'}</Button>}
              </div>
            ) : (
              <div className="issue-group-header sticky top-0 z-[1] flex h-9 items-center gap-2 border-b border-border/60 bg-muted/70 px-4 backdrop-blur-md">
                <button
                  type="button"
                  className="flex items-center gap-2 text-sm font-medium"
                  aria-expanded={!isCollapsed}
                  onClick={() => setCollapsed((c) => ({ ...c, [s]: !c[s] }))}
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
                if (mobile) return (
                  <Link key={r.issue._id} to={`${base}/${r.issue._id}`} className="phone-issue-row">
                    <span className="phone-list-title">{r.issue.title}</span>
                    <span className="phone-issue-meta">
                      <PriorityIcon priority={r.issue.priority} />
                      <span className="font-mono text-xs tabular-nums">{r.key}</span>
                      <StatusIcon status={r.issue.status} />
                      <FolderChip tree={tree} folderId={r.issue.folderId} className="max-w-36" />
                      {r.assignee && <span className="ml-auto"><Avatar name={r.assignee.name} url={r.assignee.avatarUrl} agent={r.assignee.kind === 'agent'} size={18} /></span>}
                    </span>
                  </Link>
                );
                return (
                  <div
                    key={r.issue._id}
                    role="group"
                    aria-label={`${r.key}: ${r.issue.title}`}
                    {...dragProps({ kind: 'issue', id: r.issue._id, projectId: r.issue.projectId }, canEdit)}
                    className={cn('issue-row group flex h-10 items-center gap-2.5 border-b border-border/50 px-4 text-sm transition-colors hover:bg-muted/45', selected && 'bg-accent')}
                    onMouseEnter={() => setCursor(i)}
                  >
                    <PriorityPicker compact value={r.issue.priority} disabled={!canEdit} onChange={(priority) => void act(r.issue._id, { priority })} />
                    <span className="issue-key w-12 shrink-0 font-mono sm:w-16 text-xs text-muted-foreground tabular-nums">{r.key}</span>
                    <StatusPicker compact value={r.issue.status} disabled={!canEdit} onChange={(status) => void act(r.issue._id, { status })} />
                    <button type="button" className="issue-title min-w-0 flex-1 truncate text-left" onClick={() => navigate(`${base}/${r.issue._id}`)}>
                      <span className="block min-w-0 truncate">{r.issue.title}</span>
                    </button>
                    <FolderChip tree={tree} folderId={r.issue.folderId} className="hidden max-w-44 lg:inline-flex" />
                    <span className="hidden gap-1 md:flex">
                      {r.issue.labels.slice(0, 3).map((l) => (
                        <Badge key={l} variant="outline" className="h-5 gap-1.5 rounded-full font-normal text-muted-foreground"><span className="size-1.5 rounded-full bg-primary/70" aria-hidden />{l}</Badge>
                      ))}
                    </span>
                    {r.issue.dueDate && <span className="hidden sm:contents"><DueLabel date={r.issue.dueDate} done={r.issue.status === 'done'} /></span>}
                    <AssigneePicker compact projectId={r.issue.projectId} folderId={r.issue.folderId} value={r.assignee} disabled={!canEdit} onChange={(assigneeId) => void act(r.issue._id, { assigneeId })} />
                  </div>
                );
              })}
            {!isCollapsed && <ClosedMore status={s} columns={columns} onMore={onMore} className="px-4 py-2" />}
          </section>
        );
      })}
      <p className="hidden px-3 py-3 text-xs text-muted-foreground md:block">
        <Kbd>J</Kbd> <Kbd>K</Kbd> move · <Kbd>Enter</Kbd> open · <Kbd>C</Kbd> new · <Kbd>/</Kbd> filter
      </p>
    </div>
  );
}

function BoardView({ rows, canEdit, base, onAdd, tree, columns, onMore }: { rows: Row[]; canEdit: boolean; base: string; onAdd: (s: Status) => void; tree: FolderTree; columns: Columns; onMore: () => void }) {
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
    <div className="issue-board flex min-h-0 min-w-0 flex-1 gap-3 overflow-x-auto p-3">
      {STATUSES.map((s) => {
        const column = rows.filter((r) => r.issue.status === s);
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
                  className={cn('rounded-lg bg-card p-3 shadow-raised transition-shadow', dragging === r.issue._id && 'opacity-40', canEdit && 'cursor-grab active:cursor-grabbing')}
                >
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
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
 * many are shown of how many, and loads the next ones on request. Filters apply to the shown ones.
 */
function ClosedMore({ status, columns, onMore, className }: { status: Status; columns: Columns; onMore: () => void; className?: string }) {
  if (status !== 'done' && status !== 'canceled') return null;
  const c = columns[status];
  if (c.shown >= c.total && !c.capped) return null;
  return (
    <p className={cn('flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground', className)}>
      Showing the latest {c.shown.toLocaleString()} of {c.total.toLocaleString()}
      {c.capped ? '+' : ''}
      <Button variant="link" size="xs" className="h-auto p-0" onClick={onMore}>
        Show {Math.min(CLOSED_PAGE, c.total - c.shown || CLOSED_PAGE).toLocaleString()} more
      </Button>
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
