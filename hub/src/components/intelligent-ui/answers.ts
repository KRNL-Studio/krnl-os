/**
 * The questions a block asks of its databases, and the engine that answers them.
 *
 * A block never reads a table. It asks for what it draws (some figures, the same figures by group, or a few rows) and
 * gets only that. In the app the Rust core answers every question of a page in one read (krnl-api's ui_data.rs). Here
 * is the same engine over rows held in the browser, for previews and tests. The two are kept to the same answers by
 * the cases both run (ui_data_cases.json).
 */
import type { UiAggregation, UiCellValue, UiFilter, UiSort } from './schema';
import { DATES, addDays, daysBetween, toMoment, toNumber, type ResolveContext, type UiDatabaseInfo, type UiProperty, type UiRow } from './values';
import { resultType } from '../../../shared/databases';

export type UiMeasure = { aggregation: UiAggregation; propertyId?: string };

/** How finely dates group. A week is named by its Monday, and a weekday by its number, Monday being 1. */
export type UiGrain = 'day' | 'week' | 'month' | 'year' | 'weekday' | 'hour';

export type UiAsk = {
  databaseId: string;
  filter?: UiFilter;
  /** Figures over every row the filter keeps, and over each group. */
  measures?: UiMeasure[];
  by?: {
    propertyId: string;
    grain?: UiGrain;
    /** The groups to keep: the largest by the first measure. The rest fold into one, `__other`. */
    most?: number;
    /** For dates, how many of the latest to keep. */
    dates?: number;
    /** Each group's first figure once more, for each value of another property: the largest `most` of them, with the rest as one. */
    split?: { propertyId: string; most?: number };
  };
  rows?: { propertyIds: string[]; sort?: UiSort[]; limit: number };
};

export type UiGroup = { key: string; rows: number; values: (number | null)[]; /** One for each of the answer's `splits`. */ parts?: (number | null)[] };
export type UiAnswerRow = UiRow & {
  title: string;
  /** True when a status of the row is one of its done options. */
  done?: true;
};
export type UiAnswer = {
  /** Rows the filter keeps. */
  matched: number;
  /** One figure per measure, null when there is nothing to work it out from, and how many rows each came from. */
  values: (number | null)[];
  used: number[];
  groups?: UiGroup[];
  /** What the groups are split into, by key, largest first. */
  splits?: string[];
  rows?: UiAnswerRow[];
};

/**
 * Where blocks read from. KRNL asks its core; tests and previews use `createStaticDataSource`. `undefined` means the
 * database does not exist (or is not visible), which the renderer reports as a broken binding.
 */
export interface UiDataSource {
  getDatabase(databaseId: string): UiDatabaseInfo | undefined;
  /** `undefined` while the answer is on its way. */
  answer(ask: UiAsk, ctx: ResolveContext): UiAnswer | undefined;
  /** Whether nothing is known of a database yet, so a block waits instead of offering a repair. */
  isPending?(databaseId: string): boolean;
  /** The title of a row some answer holds, to name it before it is changed. */
  rowTitle?(databaseId: string, rowId: string): string | undefined;
}

/** A whole database held in the browser. */
export type UiDatabaseSnapshot = Omit<UiDatabaseInfo, 'rowCount'> & { rows: UiRow[] };

export function createStaticDataSource(databases: UiDatabaseSnapshot[]): UiDataSource {
  const byId = new Map(databases.map((d) => [d.id, d]));
  return {
    getDatabase: (id) => {
      const db = byId.get(id);
      return db && { id: db.id, name: db.name, properties: db.properties, labels: db.labels, rowCount: db.rows.length };
    },
    answer: (ask, ctx) => {
      const db = byId.get(ask.databaseId);
      return db && answerAsk(db, ask, ctx);
    },
    rowTitle: (id, rowId) => {
      const db = byId.get(id);
      const row = db?.rows.find((r) => r.id === rowId);
      return db && row && titleOf(row, db);
    },
  };
}

/** One text for one question, the same however its fields are ordered in memory. */
export const askKey = (ask: UiAsk) =>
  JSON.stringify([ask.databaseId, ask.filter, ask.measures?.map((m) => [m.aggregation, m.propertyId]), ask.by, ask.rows]);

export const EMPTY_GROUP = '__empty';
export const OTHER_GROUP = '__other';
/** The most rows one answer holds, and the most groups (the core's caps). */
export const MAX_ROWS = 500;
export const MAX_GROUPS = 100;
export const MAX_DATES = 400;

// ---------------------------------------------------------------------------------------------------------
// Filters

export const isEmpty = (v: UiCellValue | undefined) => v == null || v === '' || (Array.isArray(v) && v.length === 0);
const scalar = (v: UiCellValue | undefined) => (v && typeof v === 'object' && !Array.isArray(v) ? v.start : v);
/** A value as text, for text and option comparisons. */
export const textOf = (v: UiCellValue | undefined): string => {
  const s = scalar(v);
  return s == null ? '' : Array.isArray(s) ? s.join(',') : String(s);
};

export function matchesFilter(
  row: UiRow,
  filter: UiFilter | undefined,
  ctx: ResolveContext,
  db?: Pick<UiDatabaseInfo, 'properties'>,
): boolean {
  if (!filter) return true;
  if ('filters' in filter) {
    return filter.op === 'and'
      ? filter.filters.every((f) => matchesFilter(row, f, ctx, db))
      : filter.filters.some((f) => matchesFilter(row, f, ctx, db));
  }
  const value = row.values[filter.propertyId];
  const target = filter.value;
  const prop = db?.properties.find((p) => p.id === filter.propertyId);
  const isDate = prop ? DATES.includes(resultType(prop)) : typeof value === 'object' && value != null && 'start' in value;
  const day = !prop || isDate ? (toMoment(value, ctx.timeZone)?.day ?? null) : null;
  const targetDay = () => toMoment(target, ctx.timeZone)?.day ?? null;
  switch (filter.op) {
    case 'empty':
      return isEmpty(value);
    case 'not_empty':
      return !isEmpty(value);
    case 'is_checked':
      return value === true;
    case 'is_unchecked':
      return value !== true;
    case 'equals':
    case 'not_equals': {
      const same = Array.isArray(value)
        ? value.includes(textOf(target))
        : (scalar(value) ?? null) === (scalar(target) ?? null) || (isDate && day != null && day === targetDay());
      return filter.op === 'equals' ? same : !same;
    }
    case 'contains':
    case 'not_contains': {
      const needle = textOf(target).toLowerCase();
      const has = needle !== '' && (Array.isArray(value) ? value : [textOf(value)]).some((v) => v.toLowerCase().includes(needle));
      return filter.op === 'contains' ? has : !has;
    }
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const [a, b] = [toNumber(value), toNumber(target)];
      const other = targetDay();
      const c = a != null && b != null ? a - b : day != null && other != null ? (day < other ? -1 : day > other ? 1 : 0) : null;
      if (c == null) return false;
      return filter.op === 'gt' ? c > 0 : filter.op === 'gte' ? c >= 0 : filter.op === 'lt' ? c < 0 : c <= 0;
    }
    case 'any_of':
    case 'none_of': {
      const wanted = Array.isArray(target) ? target : target == null ? [] : [textOf(target)];
      const has = (Array.isArray(value) ? value : value == null ? [] : [textOf(value)]).some((v) => wanted.includes(v));
      return filter.op === 'any_of' ? has : !has;
    }
    case 'in_current_month':
      return day != null && day.slice(0, 7) === ctx.today.slice(0, 7);
    case 'in_previous_month': {
      const firstOfMonth = `${ctx.today.slice(0, 7)}-01`;
      return day != null && day.slice(0, 7) === addDays(firstOfMonth, -1).slice(0, 7);
    }
    case 'within_past_days':
      // Today is one of them, so the past 7 days are a week.
      return day != null && day <= ctx.today && day >= addDays(ctx.today, 1 - Math.max(1, Number(target ?? 0)));
    case 'within_next_days':
      return day != null && day >= ctx.today && day <= addDays(ctx.today, Number(target ?? 0));
    case 'before_today':
      return day != null && day < ctx.today;
    case 'on_or_before_today':
      return day != null && day <= ctx.today;
    case 'on_or_after_today':
      return day != null && day >= ctx.today;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Order

type Piece = [rank: 0 | 1 | 2, value: string | bigint];
/** A text in the pieces a person sorts by: letters whatever their case or accent, and numbers by size, so 2 is before 10. */
function natural(text: string): Piece[] {
  const out: Piece[] = [];
  for (const [piece] of text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().matchAll(/[0-9]+|./gsu))
    out.push(/^[0-9]/.test(piece) ? [1, BigInt(piece)] : [/\p{Alphabetic}/u.test(piece) ? 2 : 0, piece]);
  return out;
}
export function compareText(a: string, b: string): number {
  const [x, y] = [natural(a), natural(b)];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i][0] !== y[i][0]) return x[i][0] - y[i][0];
    if (x[i][1] === y[i][1]) continue;
    if (x[i][0] === 1) return x[i][1] < y[i][1] ? -1 : 1;
    return String(x[i][1]).codePointAt(0)! - String(y[i][1]).codePointAt(0)!;
  }
  return x.length - y.length;
}

/** What a cell sorts by, or null when it is empty: those come last either way. */
function sortKey(value: UiCellValue | undefined, property: UiProperty, db: Pick<UiDatabaseInfo, 'labels'>, ctx: ResolveContext) {
  if (value == null || isEmpty(value)) return null;
  const n = toNumber(value);
  if (n != null) return n;
  if (DATES.includes(resultType(property))) {
    const at = toMoment(value, ctx.timeZone);
    return at && ([at.day, textOf(value)] as const);
  }
  const people = ['person', 'created_by', 'edited_by'].includes(property.type);
  const name = (v: string) => property.settings?.options?.find((o) => o.id === v)?.name ?? (people ? db.labels?.[v] : undefined) ?? v;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return Array.isArray(value) ? value.map(name).join(', ') : name(textOf(value));
}

function compareKeys(a: NonNullable<ReturnType<typeof sortKey>>, b: NonNullable<ReturnType<typeof sortKey>>): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return compareText(a, b);
  if (typeof a === 'object' && typeof b === 'object') return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
  const rank = (k: typeof a) => (typeof k === 'number' ? 0 : typeof k === 'object' ? 1 : 2);
  return rank(a) - rank(b);
}

export function sortRows(rows: UiRow[], sort: UiSort[] | undefined, db: Pick<UiDatabaseInfo, 'properties' | 'labels'>, ctx: ResolveContext): UiRow[] {
  const by = (sort ?? []).flatMap((s) => {
    const property = db.properties.find((p) => p.id === s.propertyId);
    return property ? [{ keys: new Map(rows.map((r) => [r, sortKey(r.values[property.id], property, db, ctx)])), up: s.direction === 'asc' ? 1 : -1 }] : [];
  });
  if (!by.length) return rows;
  return [...rows].sort((a, b) => {
    for (const { keys, up } of by) {
      const [x, y] = [keys.get(a) ?? null, keys.get(b) ?? null];
      if (x == null && y == null) continue;
      if (x == null || y == null) return x == null ? 1 : -1;
      const c = compareKeys(x, y);
      if (c !== 0) return c * up;
    }
    return 0;
  });
}

// ---------------------------------------------------------------------------------------------------------
// Figures

/** Neumaier's compensated sum: plain addition loses the small parts of a long list of mixed sizes. */
function compensatedSum(nums: number[]): number {
  let sum = 0;
  let carry = 0;
  for (const n of nums) {
    const t = sum + n;
    carry += Math.abs(sum) >= Math.abs(n) ? sum - t + n : n - t + sum;
    sum = t;
  }
  return sum + carry;
}

/**
 * A total read back at 15 significant digits, the most a double always holds exactly, so 0.1 + 0.2 is 0.3.
 * Scaling to fixed decimals instead would overflow huge totals to Infinity and round tiny ones to 0.
 * Null when the true total is beyond what a number can hold.
 */
function exactSum(nums: number[]): number | null {
  if (nums.length === 1) return Number.isFinite(nums[0]) ? nums[0] : null;
  const total = compensatedSum(nums);
  if (!Number.isFinite(total)) return null;
  if (total === 0) return 0;
  if (Number.isSafeInteger(total) && nums.every(Number.isSafeInteger)) return total;
  return Number(total.toPrecision(15));
}

export function aggregate(rows: UiRow[], propertyId: string | undefined, aggregation: UiAggregation): number | null {
  if (aggregation === 'count') return propertyId ? rows.filter((r) => !isEmpty(r.values[propertyId])).length : rows.length;
  if (!propertyId) return null;
  const nums: number[] = [];
  for (const r of rows) {
    const n = toNumber(r.values[propertyId]);
    if (n != null) nums.push(n);
  }
  if (!nums.length) return aggregation === 'sum' ? 0 : null;
  switch (aggregation) {
    case 'sum':
      return exactSum(nums);
    case 'avg': {
      const total = compensatedSum(nums);
      if (Number.isFinite(total)) return total / nums.length;
      // The total overflowed; a running mean never holds it, so it fits wherever the values do.
      let mean = 0;
      for (let i = 0; i < nums.length; i++) mean += (nums[i] - mean) / (i + 1);
      return Number.isFinite(mean) ? mean : null;
    }
    // A loop, not Math.min(...nums): spreading a large list overflows the call stack.
    case 'min':
      return nums.reduce((m, n) => (n < m ? n : m), nums[0]);
    case 'max':
      return nums.reduce((m, n) => (n > m ? n : m), nums[0]);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Groups

/** 5 January 1970 was a Monday. */
const weekdayOf = (day: string) => ((daysBetween('1970-01-05', day) % 7) + 7) % 7;
export const mondayOf = (day: string) => addDays(day, -weekdayOf(day));

/** The group a day is in. */
export function grainKey(day: string, grain: UiGrain, hour: number | null = null): string | null {
  switch (grain) {
    case 'day':
      return day;
    case 'week':
      return mondayOf(day);
    case 'month':
      return day.slice(0, 7);
    case 'year':
      return day.slice(0, 4);
    case 'weekday':
      return String(weekdayOf(day) + 1);
    case 'hour':
      return hour == null ? null : String(hour).padStart(2, '0');
  }
}

/** Every group a cell puts its row in. */
export function groupKeys(value: UiCellValue | undefined, property: UiProperty, grain: UiGrain, ctx: ResolveContext): string[] {
  if (isEmpty(value)) return [EMPTY_GROUP];
  if (DATES.includes(resultType(property))) {
    const at = toMoment(value, ctx.timeZone);
    return [(at && grainKey(at.day, grain, at.hour)) ?? EMPTY_GROUP];
  }
  return Array.isArray(value) ? value : [textOf(value)];
}

/**
 * The groups a property splits rows into, each row in every group it belongs to. Dates come oldest first and keep the
 * latest. Anything else comes largest first, and what is past `most` is one group of the rest.
 */
function groupsOf(rows: UiRow[], ask: UiAsk, property: UiProperty, ctx: ResolveContext): [string, UiRow[]][] {
  const by = ask.by!;
  const found = new Map<string, UiRow[]>();
  for (const row of rows)
    for (const key of groupKeys(row.values[by.propertyId], property, by.grain ?? 'month', ctx)) {
      const group = found.get(key);
      if (group) group.push(row);
      else found.set(key, [row]);
    }
  const empty = found.get(EMPTY_GROUP);
  found.delete(EMPTY_GROUP);
  let groups = [...found].sort(([a], [b]) => (a < b ? -1 : 1));
  const last: [string, UiRow[]][] = empty ? [[EMPTY_GROUP, empty]] : [];
  const other = (rest: [string, UiRow[]][]): [string, UiRow[]] => {
    // A row in two of the groups folded together is still one row of the rest.
    const inRest = new Set(rest.flatMap(([, list]) => list));
    return [OTHER_GROUP, rows.filter((r) => inRest.has(r))];
  };
  if (DATES.includes(resultType(property))) {
    if (by.dates === undefined && by.most !== undefined && groups.length + last.length > by.most) {
      const kept = by.most > 1 ? groups.slice(1 - by.most) : [];
      return [...kept, other([...groups.slice(0, groups.length - kept.length), ...last])];
    }
    return [...groups.slice(-(by.dates ?? MAX_DATES)), ...last];
  }
  const first = ask.measures?.[0] ?? { aggregation: 'count' as const };
  const size = new Map(groups.map(([key, list]) => [key, aggregate(list, first.propertyId, first.aggregation) ?? -Infinity]));
  groups = [...groups.sort(([a], [b]) => size.get(b)! - size.get(a)! || 0), ...last];
  const most = by.most ?? MAX_GROUPS;
  return groups.length > most ? [...groups.slice(0, most - 1), other(groups.slice(most - 1))] : groups;
}

// ---------------------------------------------------------------------------------------------------------
// Answers

const isDone = (row: UiRow, db: Pick<UiDatabaseInfo, 'properties'>) =>
  db.properties.some((p) => p.type === 'status' && p.settings?.options?.some((o) => o.id === row.values[p.id] && o.group === 'done'));

function titleOf(row: UiRow, db: Pick<UiDatabaseInfo, 'properties'>): string {
  const p = db.properties.find((q) => q.type === 'title');
  const title = p && row.values[p.id];
  return typeof title === 'string' ? title : '';
}

/** Whether every property the question needs is there. A column, a figure or a sort that is gone only drops out. */
function answerable(ask: UiAsk, db: Pick<UiDatabaseInfo, 'properties'>): boolean {
  const has = (id: string | undefined) => id === undefined || db.properties.some((p) => p.id === id);
  const inFilter = (f: UiFilter): boolean => ('filters' in f ? f.filters.every(inFilter) : has(f.propertyId));
  return (!ask.filter || inFilter(ask.filter)) && has(ask.by?.propertyId);
}

export function answerAsk(db: UiDatabaseSnapshot, ask: UiAsk, ctx: ResolveContext): UiAnswer | undefined {
  if (!answerable(ask, db)) return undefined;
  const rows = db.rows.filter((r) => matchesFilter(r, ask.filter, ctx, db));
  const known = (id: string | undefined) => id === undefined || db.properties.some((p) => p.id === id);
  const measures = ask.measures ?? [];
  const valuesOf = (list: UiRow[]) => measures.map((m) => (known(m.propertyId) ? aggregate(list, m.propertyId, m.aggregation) : null));
  const answer: UiAnswer = {
    matched: rows.length,
    values: valuesOf(rows),
    used: measures.map(({ aggregation, propertyId: id }) =>
      id === undefined ? rows.length : !known(id) ? 0 : rows.filter((r) => (aggregation === 'count' ? !isEmpty(r.values[id]) : toNumber(r.values[id]) != null)).length,
    ),
  };
  const property = ask.by && db.properties.find((p) => p.id === ask.by?.propertyId);
  if (property) {
    const first = ask.measures?.[0] ?? { aggregation: 'count' as const };
    const { split } = ask.by!;
    const by = split && db.properties.find((p) => p.id === split.propertyId);
    // The rows of each part, so a group's part is the rows in both.
    const parts = by && groupsOf(rows, { ...ask, by: split }, by, ctx).map(([key, list]) => ({ key, has: new Set(list) }));
    answer.splits = parts?.map((p) => p.key);
    answer.groups = groupsOf(rows, ask, property, ctx).map(([key, list]) => ({
      key,
      rows: list.length,
      values: valuesOf(list),
      ...(parts && { parts: parts.map(({ has }) => (known(first.propertyId) ? aggregate(list.filter((r) => has.has(r)), first.propertyId, first.aggregation) : null)) }),
    }));
  }
  if (ask.rows) {
    const ids = ask.rows.propertyIds.filter((id) => db.properties.some((p) => p.id === id));
    answer.rows = sortRows(rows, ask.rows.sort, db, ctx)
      .slice(0, ask.rows.limit)
      .map((r) => ({
        id: r.id,
        title: titleOf(r, db),
        values: Object.fromEntries(ids.map((id) => [id, r.values[id] ?? null])),
        ...(isDone(r, db) && { done: true as const }),
      }));
  }
  return answer;
}

/** One filter for both, one level deep where it can be. */
export function both(...filters: (UiFilter | undefined)[]): UiFilter | undefined {
  const all = filters.flatMap((f) => (!f ? [] : 'filters' in f && f.op === 'and' ? f.filters : [f]));
  return all.length > 1 ? { op: 'and', filters: all } : all[0];
}
