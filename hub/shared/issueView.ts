// What a person sees of a project's issues: which ones (filters) and in what order (sort).
// One shape for the address bar, a saved view and the server, so they cannot drift apart.
// Pure functions only: the page, the server and the tests all use these.

export const ISSUE_STATUSES = ['triage', 'backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];
/** The quick choice "Not done": every status except done and canceled, and Triage, which is hidden until asked for. */
export const NOT_DONE: readonly IssueStatus[] = ['backlog', 'todo', 'in_progress', 'in_review'];

/** Priorities as stored: 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
export const PRIORITY_LEVELS = [0, 1, 2, 3, 4] as const;

export const SORT_KEYS = ['priority', 'updated', 'created', 'due', 'title'] as const;
export type SortKey = (typeof SORT_KEYS)[number];
export type SortDir = 'asc' | 'desc';
export type IssueSort = { by: SortKey; dir: SortDir };
/** The direction each sort starts in: most urgent, newest, soonest and A to Z first. */
export const FIRST_DIR: Record<SortKey, SortDir> = {
  priority: 'desc',
  updated: 'desc',
  created: 'desc',
  due: 'asc',
  title: 'asc',
};

export const WHO = ['all', 'me', 'agents', 'none'] as const;
export type Who = (typeof WHO)[number];

export type IssueView = {
  /** Words that must appear in the key, title or a label. */
  q: string;
  who: Who;
  /** "all", "none" (not in a folder) or a folder id. */
  folder: string;
  /** Only issues pinned in dev mode. */
  pins: boolean;
  /** Only issues that have gone stale (staleSince). */
  stale: boolean;
  /** Any of these labels. Empty means every label. */
  labels: string[];
  /** Any of these priorities. Empty means every priority. */
  priorities: number[];
  /** Any of these statuses. Empty means every status. */
  statuses: IssueStatus[];
  /** Null keeps the board order: by rank within each status. */
  sort: IssueSort | null;
};

/** A view as saved. Views saved before the Stale filter (KOB-129) have no `stale`. */
export type SavedIssueView = Omit<IssueView, 'stale'> & { stale?: boolean };

export const EMPTY_VIEW: IssueView = {
  q: '',
  who: 'all',
  folder: 'all',
  pins: false,
  stale: false,
  labels: [],
  priorities: [],
  statuses: [],
  sort: null,
};

/** The part of a view the server can apply while it reads the issues. */
export type IssueFilter = Pick<IssueView, 'labels' | 'priorities' | 'statuses'>;

const Q_MAX = 200;
const LABEL_TEXT_MAX = 64;
const LABELS_FILTER_MAX = 20;
const FOLDER_MAX = 64;

/** A stored priority as one of the known levels. Anything else (written before the server refused it) counts as none. */
export function priorityLevel(priority: number): number {
  return Number.isInteger(priority) && priority >= 0 && priority < PRIORITY_LEVELS.length ? priority : 0;
}

const cleanQ = (q: string) => q.trim().slice(0, Q_MAX);
const unique = <T>(values: T[]) => [...new Set(values)];

function cleanLabels(labels: readonly string[]) {
  const clean = labels.map((l) => l.trim().toLowerCase()).filter((l) => l && l.length <= LABEL_TEXT_MAX);
  return unique(clean).sort().slice(0, LABELS_FILTER_MAX);
}
const cleanPriorities = (values: readonly number[]) =>
  unique(values.filter((p) => Number.isInteger(p) && p >= 0 && p < PRIORITY_LEVELS.length)).sort((a, b) => a - b);
const cleanStatuses = (values: readonly string[]) => ISSUE_STATUSES.filter((s) => values.includes(s));

/** A filter in its one plain form: lower-case labels, known priorities and statuses, each once, in a fixed order. */
export function cleanFilter(f: Partial<IssueFilter> | undefined): IssueFilter {
  return {
    labels: cleanLabels(f?.labels ?? []),
    priorities: cleanPriorities(f?.priorities ?? []),
    statuses: cleanStatuses(f?.statuses ?? []),
  };
}

/** Whether an issue passes the filter: every part that is set must match, and within a part any value will do. */
export function matchesFilter(
  issue: { status: string; priority: number; labels: readonly string[] },
  filter: Partial<IssueFilter>,
): boolean {
  const { labels, priorities, statuses } = filter;
  if (statuses?.length && !statuses.includes(issue.status as IssueStatus)) return false;
  if (priorities?.length && !priorities.includes(priorityLevel(issue.priority))) return false;
  if (labels?.length && !issue.labels.some((l) => labels.includes(l.toLowerCase()))) return false;
  return true;
}

/* ----------------------------------------------------------------- aging */

/** How long an issue may sit In review, or In progress with nothing on its activity, before it is stale (KOB-129). */
export const STALE_MS = 3 * 24 * 60 * 60_000;
/** An issue waiting in Triage for longer than this has waited too long for a person to look at it (KOB-126). */
export const TRIAGE_STALE_MS = 2 * 24 * 60 * 60_000;

export type Aging = {
  status: string;
  statusAt?: number;
  updatedAt?: number;
  createdAt?: number;
  _creationTime: number;
};

/** When an issue entered its status. Issues filed before this was recorded count from when they were made. */
export const statusSince = (issue: Aging) => issue.statusAt ?? issue.createdAt ?? issue._creationTime;

/**
 * Since when a stale issue has been waiting: In review or Triage since it got there, or In progress since its last
 * activity. Null for an issue that is not stale, and for every other status.
 */
export function staleSince(issue: Aging, now: number): number | null {
  let since: number;
  if (issue.status === 'triage') return now - statusSince(issue) > TRIAGE_STALE_MS ? statusSince(issue) : null;
  if (issue.status === 'in_review') since = statusSince(issue);
  else if (issue.status === 'in_progress') since = Math.max(statusSince(issue), issue.updatedAt ?? 0);
  else return null;
  return now - since > STALE_MS ? since : null;
}

/* ------------------------------------------------------------------ sort */

export type Sortable = {
  title: string;
  priority: number;
  dueDate?: string;
  createdAt?: number;
  updatedAt?: number;
  _creationTime: number;
};

/** Most urgent is highest, "no priority" lowest. */
const importance = (priority: number) => {
  const level = priorityLevel(priority);
  return level === 0 ? 0 : PRIORITY_LEVELS.length - level;
};

function keyOf(issue: Sortable, by: SortKey): number | string | null {
  switch (by) {
    case 'priority':
      return importance(issue.priority);
    case 'created':
      return issue.createdAt ?? issue._creationTime;
    // An issue nobody has touched since updates were recorded was last changed when it was made.
    case 'updated':
      return issue.updatedAt ?? issue.createdAt ?? issue._creationTime;
    case 'due':
      return issue.dueDate || null;
    case 'title':
      return issue.title;
  }
}

/**
 * Rows in the order asked for. Issues with no due date come last whichever way it runs. Rows that
 * compare equal keep the order they came in, so a sort never shuffles the board order beneath it.
 */
export function sortRows<T extends { issue: Sortable }>(rows: readonly T[], sort: IssueSort | null): readonly T[] {
  if (!sort) return rows;
  const sign = sort.dir === 'asc' ? 1 : -1;
  const keyed = rows.map((row, index) => ({ row, index, key: keyOf(row.issue, sort.by) }));
  keyed.sort((a, b) => {
    if (a.key === null || b.key === null) return a.key === b.key ? a.index - b.index : a.key === null ? 1 : -1;
    const order =
      typeof a.key === 'string' && typeof b.key === 'string'
        ? a.key.localeCompare(b.key, 'en', { numeric: true, sensitivity: 'base' })
        : Number(a.key) - Number(b.key);
    return sign * order || a.index - b.index;
  });
  return keyed.map((k) => k.row);
}

/* --------------------------------------------------------------- address */

/** A view as address parameters: only what differs from the default, in a fixed order, so equal views give equal addresses. */
export function viewQuery(view: SavedIssueView): URLSearchParams {
  const p = new URLSearchParams();
  const f = cleanFilter(view);
  if (cleanQ(view.q)) p.set('q', cleanQ(view.q));
  if (view.who !== 'all') p.set('who', view.who);
  if (view.folder !== 'all') p.set('folder', view.folder);
  if (view.pins) p.set('pins', '1');
  if (view.stale) p.set('stale', '1');
  for (const l of f.labels) p.append('label', l);
  for (const n of f.priorities) p.append('priority', String(n));
  for (const s of f.statuses) p.append('status', s);
  if (view.sort) {
    p.set('sort', view.sort.by);
    if (view.sort.dir !== FIRST_DIR[view.sort.by]) p.set('dir', view.sort.dir);
  }
  return p;
}

/** A view from address parameters. Anything unknown or out of range is dropped, never an error: a stale link still opens. */
export function parseView(p: URLSearchParams): IssueView {
  const who = p.get('who');
  const folder = p.get('folder');
  const by = SORT_KEYS.find((k) => k === p.get('sort'));
  const dir = p.get('dir');
  return {
    q: cleanQ(p.get('q') ?? ''),
    who: WHO.find((w) => w === who) ?? 'all',
    folder: folder && folder.length <= FOLDER_MAX ? folder : 'all',
    pins: p.get('pins') === '1',
    stale: p.get('stale') === '1',
    ...cleanFilter({
      labels: p.getAll('label'),
      priorities: p.getAll('priority').map((n) => (/^\d+$/.test(n) ? Number(n) : NaN)),
      statuses: p.getAll('status') as IssueStatus[],
    }),
    sort: by ? { by, dir: dir === 'asc' || dir === 'desc' ? dir : FIRST_DIR[by] } : null,
  };
}

/** A view in its one plain form, whatever it was made from. */
export const cleanView = (view: SavedIssueView): IssueView => parseView(viewQuery(view));

export const sameView = (a: SavedIssueView, b: SavedIssueView) => viewQuery(a).toString() === viewQuery(b).toString();

/** How many kinds of filter are on (the search words, the assignee, a label...). The sort is not one. */
export function filterCount(view: IssueView): number {
  return [
    view.q.trim() !== '',
    view.who !== 'all',
    view.folder !== 'all',
    view.pins,
    view.stale,
    view.labels.length > 0,
    view.priorities.length > 0,
    view.statuses.length > 0,
  ].filter(Boolean).length;
}

/** Nothing filtered and no sort: the list as it opens. */
export const isDefaultView = (view: IssueView) => filterCount(view) === 0 && !view.sort;
