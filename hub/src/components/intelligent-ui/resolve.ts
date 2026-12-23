/**
 * Pure resolution: a block of a page spec plus loaded database snapshots in, the numbers, rows, groups
 * and series to draw out. No React, no network: the same functions run in the app, in previews and in
 * tests, and an agent can call `collectBrokenBindings` to find what needs repair.
 *
 * Bindings name properties by id, so a renamed property shows its live name. A database or property that
 * is gone, or whose type no longer fits (a number turned into text), comes back as a `BrokenBinding`
 * with the properties that could replace it, never as an exception.
 */
import { calendarDay, relativeDay } from '@/lib/dates';
import { localDay, resultType, type Property } from '../../../shared/databases';
import type {
  BoardViewBlock,
  CalendarViewBlock,
  ChartBlock,
  DataTableBlock,
  KpiCardBlock,
  UiAggregation,
  UiBlock,
  UiCellValue,
  UiFilter,
  UiFilterOp,
  UiPageSpecV1,
  UiSort,
  UiValueFormat,
  UiWidgetBinding,
  UiWidgetManifestV1,
} from './schema';
import { RESERVED_KEYS, findWidgetDefinition, validateUiPageSpec, walkBlocks } from './schema';

// ---------------------------------------------------------------------------------------------------------
// The data adapter

/** A property as the renderer needs it. KRNL's `Property` (shared/databases.ts) fits as it is. */
export type UiProperty = Pick<Property, 'id' | 'name' | 'type' | 'settings'>;
export type UiRow = { id: string; values: Record<string, UiCellValue> };
export type UiDatabaseSnapshot = {
  id: string;
  name: string;
  properties: UiProperty[];
  rows: UiRow[];
  /** Names for person ids and titles for the ids of linked rows, so a cell reads as words rather than ids. */
  labels?: Record<string, string>;
};

/**
 * Where blocks read from. KRNL wraps its database queries in one (see `snapshotFromKrnl`); tests and
 * previews use `createStaticDataSource`. `undefined` means the database does not exist (or is not
 * visible), which the renderer reports as a broken binding.
 */
export interface UiDataSource {
  getDatabase(databaseId: string): UiDatabaseSnapshot | undefined;
}

export function createStaticDataSource(databases: UiDatabaseSnapshot[]): UiDataSource {
  const byId = new Map(databases.map((d) => [d.id, d]));
  return { getDatabase: (id) => byId.get(id) };
}

/** Turns a KRNL database document and its rows (`DatabaseRow`) into a snapshot. */
export function snapshotFromKrnl(
  database: { _id: string; name: string; properties: Property[] },
  rows: {
    _id: string;
    values: Record<string, UiCellValue>;
    archived?: boolean;
    relations?: Record<string, { rows: { id: string; title: string }[] }>;
  }[],
  names?: Record<string, string>,
): UiDatabaseSnapshot {
  const labels = { ...names };
  for (const row of rows)
    for (const links of Object.values(row.relations ?? {}))
      for (const link of links.rows) labels[link.id] = link.title || 'Untitled';
  return {
    id: database._id,
    name: database.name,
    properties: database.properties,
    rows: rows.filter((r) => !r.archived).map((r) => ({ id: r._id, values: r.values })),
    labels,
  };
}

export type ResolveContext = {
  /** The viewer's calendar day, YYYY-MM-DD. Relative date filters and the calendar count from it. */
  today: string;
  locale: 'en-IN' | 'en-US';
};

export function defaultContext(spec?: Pick<UiPageSpecV1, 'locale'>, now = new Date()): ResolveContext {
  return { today: localDay(now), locale: spec?.locale ?? 'en-IN' };
}

// ---------------------------------------------------------------------------------------------------------
// Diagnostics

export type BindingPath = (string | number)[];

export type BrokenBinding = {
  blockId: string;
  /** Where in the block the binding sits, such as ['propertyIds', 2] or ['filter', 'filters', 0, 'propertyId']. */
  path: BindingPath;
  /** What the binding is for, in words: "Value", "Group by", "Column". */
  role: string;
  reason: 'database_missing' | 'property_missing' | 'property_incompatible';
  databaseId: string;
  databaseName?: string;
  propertyId?: string;
  /** The property's current name and type when it still exists but no longer fits. */
  propertyName?: string;
  propertyType?: string;
  /** Properties of the same database that would fit here. */
  replacements: { propertyId: string; name: string; type: string }[];
  /** A required binding stops the block; an optional one (a column, a card field) only hides itself. */
  required: boolean;
};

export type Resolved<T> =
  | { status: 'ok'; data: T; warnings: BrokenBinding[] }
  | { status: 'broken'; broken: BrokenBinding[]; warnings: BrokenBinding[] };

/** What a binding needs of its property: a named kind, or a test of its own (a filter's). */
type Need = 'any' | 'number' | 'date' | 'groupable' | 'text' | ((property: UiProperty) => boolean);

const NUMERIC = ['number'];
const DATES = ['date', 'created_time', 'edited_time'];
const UNGROUPABLE = ['files', 'relation', 'rollup'];

function fits(property: UiProperty, need: Need): boolean {
  if (typeof need === 'function') return need(property);
  const type = resultType(property);
  if (need === 'number') return NUMERIC.includes(type);
  if (need === 'date') return DATES.includes(type);
  if (need === 'groupable') return !UNGROUPABLE.includes(property.type) && type !== 'files';
  if (need === 'text') return !['files'].includes(type);
  return true;
}

/** Looks properties up for one block and records what is missing. */
class Binder {
  readonly broken: BrokenBinding[] = [];
  readonly warnings: BrokenBinding[] = [];
  constructor(
    private readonly blockId: string,
    readonly database: UiDatabaseSnapshot | undefined,
    private readonly databaseId: string,
  ) {
    if (!database)
      this.broken.push({
        blockId,
        path: ['databaseId'],
        role: 'Database',
        reason: 'database_missing',
        databaseId,
        replacements: [],
        required: true,
      });
  }

  /**
   * The bound property, or undefined with the problem recorded. `taken` lists ids already bound beside
   * this one (the other columns of a table), so a repair never offers one and makes a duplicate.
   */
  property(propertyId: string, path: BindingPath, role: string, need: Need, required = true, taken: readonly string[] = []): UiProperty | undefined {
    const db = this.database;
    if (!db) return undefined;
    const property = db.properties.find((p) => p.id === propertyId);
    if (property && fits(property, need)) return property;
    const issue: BrokenBinding = {
      blockId: this.blockId,
      path,
      role,
      reason: property ? 'property_incompatible' : 'property_missing',
      databaseId: this.databaseId,
      databaseName: db.name,
      propertyId,
      propertyName: property?.name,
      propertyType: property?.type,
      replacements: db.properties
        .filter((p) => fits(p, need) && (p.id === propertyId || !taken.includes(p.id)))
        .map((p) => ({ propertyId: p.id, name: p.name, type: p.type })),
      required,
    };
    (required ? this.broken : this.warnings).push(issue);
    return undefined;
  }

  /**
   * Checks every condition of a filter. A filter on a missing property would silently match everything,
   * and one whose property changed type (a checkbox condition on what is now text) would silently match
   * the wrong rows, so both stop the block.
   */
  filter(filter: UiFilter | undefined, path: BindingPath = ['filter']) {
    if (!filter) return;
    if ('filters' in filter) filter.filters.forEach((f, i) => this.filter(f, [...path, 'filters', i]));
    else this.property(filter.propertyId, [...path, 'propertyId'], 'Filter', (p) => filterFits(p, filter.op, filter.value));
  }

  sorts(sort: UiSort[] | undefined) {
    sort?.forEach((s, i) => this.property(s.propertyId, ['sort', i, 'propertyId'], 'Sort', 'any', false));
  }

  done<T>(make: (db: UiDatabaseSnapshot) => T): Resolved<T> {
    if (this.broken.length || !this.database) return { status: 'broken', broken: this.broken, warnings: this.warnings };
    return { status: 'ok', data: make(this.database), warnings: this.warnings };
  }
}

/** Text-like types: compared as text or as option ids. */
const isTextLike = (type: string) => !NUMERIC.includes(type) && !DATES.includes(type) && type !== 'checkbox';

/** Whether a filter condition means something on a property of this type, with this operand. */
export function filterFits(property: UiProperty, op: UiFilterOp, value: UiCellValue | undefined): boolean {
  const type = resultType(property);
  const isDate = DATES.includes(type);
  const isNumber = NUMERIC.includes(type);
  switch (op) {
    case 'empty':
    case 'not_empty':
      return true;
    case 'is_checked':
    case 'is_unchecked':
      return type === 'checkbox';
    case 'in_current_month':
    case 'in_previous_month':
    case 'within_past_days':
    case 'within_next_days':
    case 'before_today':
    case 'on_or_after_today':
      return isDate;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return (isNumber && typeof value === 'number') || (isDate && toDay(value) != null);
    case 'contains':
    case 'not_contains':
      return isTextLike(type) && typeof value === 'string';
    case 'any_of':
    case 'none_of':
      return isTextLike(type) && (typeof value === 'string' || Array.isArray(value));
    case 'equals':
    case 'not_equals':
      if (type === 'checkbox') return typeof value === 'boolean';
      if (isNumber) return typeof value === 'number';
      if (isDate) return toDay(value) != null;
      return typeof value === 'string';
  }
}

// ---------------------------------------------------------------------------------------------------------
// Values, days and formatting

export function toNumber(value: UiCellValue | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

const DAY = /^\d{4}-\d{2}-\d{2}/;
/** The calendar day a date-like value falls on, YYYY-MM-DD, or null. */
export function toDay(value: UiCellValue | undefined): string | null {
  if (typeof value === 'string') return DAY.test(value) ? value.slice(0, 10) : null;
  if (typeof value === 'number' && Number.isFinite(value)) return localDay(new Date(value));
  if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.start === 'string')
    return DAY.test(value.start) ? value.start.slice(0, 10) : null;
  return null;
}

export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + n));
  return date.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  const ms = (s: string) => {
    const [y, m, d] = s.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((ms(to) - ms(from)) / 86_400_000);
}

export const dayLabel = (day: string) => calendarDay(day);
export const monthLabel = (month: string) => calendarDay(month, 'month');

/** The placeholder for a figure with nothing to count. */
export const NO_VALUE = 'No data';

/**
 * A figure in the spec's format. Rupees group the Indian way (₹1,23,456), dollars the US way
 * ($123,456); whole amounts drop the paise or cents. Percent takes a share: 0.42 reads 42%.
 */
export function formatValue(value: number | null, format: UiValueFormat, locale: 'en-IN' | 'en-US' = 'en-IN'): string {
  if (value == null || !Number.isFinite(value)) return NO_VALUE;
  const whole = Number.isInteger(Math.round(value * 100) / 100) && Math.abs(value - Math.round(value)) < 1e-9;
  const digits = whole ? 0 : 2;
  switch (format) {
    case 'currency_inr':
      return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
    case 'currency_usd':
      return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
    case 'percent':
      return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(value);
    case 'number':
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);
  }
}

/** An option as a table, a board and a calendar draw it: its name and its colour. */
export type UiTag = { text: string; color?: string };

/** The options a select, status or multi-select cell holds, or undefined for any other property. */
function tagsOf(value: UiCellValue | undefined, property: UiProperty): UiTag[] | undefined {
  const options = property.settings?.options;
  if (!options || !['select', 'status', 'multi_select'].includes(property.type)) return undefined;
  return (Array.isArray(value) ? value : [value]).flatMap((v) => {
    const option = options.find((o) => o.id === v);
    return option ? [{ text: option.name, color: option.color }] : [];
  });
}

/** The format a number property asks for in its own settings. */
export function propertyFormat(property: UiProperty | undefined): UiValueFormat {
  const s = property?.settings;
  if (s?.format === 'currency') return s.currency === '$' ? 'currency_usd' : 'currency_inr';
  if (s?.format === 'percent') return 'percent';
  return 'number';
}

/** A cell as text for display: option names, person names, formatted numbers and dates. */
export function cellText(value: UiCellValue | undefined, property: UiProperty | undefined, db: Pick<UiDatabaseSnapshot, 'labels'>, locale: 'en-IN' | 'en-US' = 'en-IN'): string {
  if (value == null || value === '') return '';
  const type = property ? resultType(property) : 'text';
  const options = property?.settings?.options;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value) && type === 'relation') {
    // A linked row the reader may not open has no title here. Say so, as the database does, and never show its id.
    const titles = value.flatMap((v) => db.labels?.[v] ?? []);
    const restricted = value.length - titles.length;
    return [...titles, ...(restricted ? [`${restricted} restricted`] : [])].join(', ');
  }
  if (Array.isArray(value)) return value.map((v) => options?.find((o) => o.id === v)?.name ?? db.labels?.[v] ?? v).join(', ');
  if (DATES.includes(type) || (typeof value === 'object' && 'start' in value)) {
    const day = toDay(value);
    if (!day) return String(typeof value === 'object' ? value.start : value);
    const end = typeof value === 'object' && value.end ? toDay(value.end) : null;
    return end ? `${dayLabel(day)} to ${dayLabel(end)}` : dayLabel(day);
  }
  if (typeof value === 'number') {
    // A number with no format reads as it was typed, as in its database: a year is 2023, not 2,023.
    const plain = property?.type === 'number' && (property.settings?.format ?? 'plain') === 'plain';
    return plain ? String(value) : formatValue(value, propertyFormat(property), locale);
  }
  if (options) return options.find((o) => o.id === value)?.name ?? value;
  if (type === 'person' || type === 'created_by' || type === 'edited_by') return db.labels?.[value] ?? value;
  return value;
}

// ---------------------------------------------------------------------------------------------------------
// Filters, sorts and aggregation

const isEmpty = (v: UiCellValue | undefined) => v == null || v === '' || (Array.isArray(v) && v.length === 0);
const scalar = (v: UiCellValue | undefined) => (v && typeof v === 'object' && !Array.isArray(v) ? v.start : v);
/** A filter's value as text, for text and option comparisons. */
const textOf = (v: UiCellValue | undefined): string => {
  const s = scalar(v);
  return s == null ? '' : Array.isArray(s) ? s.join(',') : String(s);
};

function compare(a: UiCellValue | undefined, b: UiCellValue | undefined, isDate = false): number | null {
  const na = toNumber(a);
  const nb = toNumber(b);
  if (na != null && nb != null) return na - nb;
  if (isDate || (typeof a === 'object' && a != null && 'start' in a) || (typeof b === 'object' && b != null && 'start' in b)) {
    const da = toDay(a);
    const db = toDay(b);
    if (da && db) return da < db ? -1 : da > db ? 1 : 0;
  }
  return null;
}

export function matchesFilter(
  row: UiRow,
  filter: UiFilter | undefined,
  ctx: ResolveContext,
  db?: Pick<UiDatabaseSnapshot, 'properties'>,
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
  const day = prop ? (isDate ? toDay(value) : null) : toDay(value);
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
        : scalar(value) === scalar(target) || (isDate && day != null && day === toDay(target ?? null));
      return filter.op === 'equals' ? same : !same;
    }
    case 'contains':
    case 'not_contains': {
      const needle = textOf(target).toLowerCase();
      const hay = Array.isArray(value) ? value.join('\u0000').toLowerCase() : String(scalar(value) ?? '').toLowerCase();
      const has = needle !== '' && hay.includes(needle);
      return filter.op === 'contains' ? has : !has;
    }
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const c = compare(value, target, prop ? isDate : true);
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
    case 'on_or_after_today':
      return day != null && day >= ctx.today;
  }
}

function sortRows(rows: UiRow[], sort: UiSort[] | undefined, db: UiDatabaseSnapshot): UiRow[] {
  const usable = (sort ?? []).filter((s) => db.properties.some((p) => p.id === s.propertyId));
  if (!usable.length) return rows;
  return [...rows].sort((a, b) => {
    for (const s of usable) {
      const va = a.values[s.propertyId];
      const vb = b.values[s.propertyId];
      // Empty values sort last in both directions.
      if (isEmpty(va) !== isEmpty(vb)) return isEmpty(va) ? 1 : -1;
      const property = db.properties.find((p) => p.id === s.propertyId);
      let c = compare(va, vb);
      if (c == null) c = cellText(va, property, db).localeCompare(cellText(vb, property, db), undefined, { numeric: true, sensitivity: 'base' });
      if (c !== 0) return s.direction === 'asc' ? c : -c;
    }
    return 0;
  });
}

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
// Blocks

/** What an aggregation is called beside its figure. */
const AGGREGATION_WORD: Record<UiAggregation, string> = {
  count: 'Total',
  sum: 'Total',
  avg: 'Average',
  min: 'Lowest',
  max: 'Highest',
};
const rowsText = (n: number) => `${n} ${n === 1 ? 'row' : 'rows'}`;

export type KpiData = {
  title: string;
  databaseName: string;
  propertyName?: string;
  value: number | null;
  formatted: string;
  rowCount: number;
  /** The page's own caption, else what the figure was worked out from. */
  caption: string;
  cap?: {
    value: number;
    formatted: string;
    label: string;
    /** Spent share of the cap, 0 and up (1.2 is 20% over). */
    ratio: number;
    state: 'ok' | 'warning' | 'breach';
    /** What is left, or how far over, already formatted. */
    remaining: string;
  };
};

export function resolveKpi(block: KpiCardBlock, source: UiDataSource, ctx: ResolveContext): Resolved<KpiData> {
  const b = new Binder(block.id, source.getDatabase(block.databaseId), block.databaseId);
  const property = block.propertyId
    ? b.property(block.propertyId, ['propertyId'], 'Value', block.aggregation === 'count' ? 'any' : 'number')
    : undefined;
  b.filter(block.filter);
  return b.done((db) => {
    const rows = db.rows.filter((r) => matchesFilter(r, block.filter, ctx, db));
    const value = aggregate(rows, block.propertyId, block.aggregation);
    // A row with nothing in the property is not in the figure, so the caption does not count it.
    const used = rows.filter((r) => block.propertyId && toNumber(r.values[block.propertyId]) != null).length;
    const format = block.aggregation === 'count' ? 'number' : block.format;
    let cap: KpiData['cap'];
    if (block.capTarget && !block.capTarget.unconfirmed) {
      const ratio = (value ?? 0) / block.capTarget.value;
      const warnAt = block.capTarget.warnAt ?? 0.8;
      const left = block.capTarget.value - (value ?? 0);
      cap = {
        value: block.capTarget.value,
        formatted: formatValue(block.capTarget.value, format, ctx.locale),
        label: block.capTarget.label ?? 'Cap',
        ratio,
        state: ratio >= 1 ? 'breach' : ratio >= warnAt ? 'warning' : 'ok',
        remaining: left >= 0 ? `${formatValue(left, format, ctx.locale)} left` : `${formatValue(-left, format, ctx.locale)} over`,
      };
    }
    return {
      title: block.title,
      databaseName: db.name,
      propertyName: property?.name,
      value,
      formatted: formatValue(value, format, ctx.locale),
      rowCount: rows.length,
      caption:
        block.caption ??
        (block.aggregation === 'count'
          ? db.name
          : used
            ? `${AGGREGATION_WORD[block.aggregation]} of ${rowsText(used)}`
            : rows.length
              ? 'No values yet'
              : db.rows.length
                ? 'No rows match'
                : 'No rows yet'),
      cap,
    };
  });
}

export type TableColumn = { propertyId: string; name: string; type: string; numeric: boolean };
export type TableRowData = {
  id: string;
  /** Every cell as text. */
  cells: Record<string, string>;
  /** The options of a select, status or multi-select cell, for pills. */
  tags: Record<string, UiTag[]>;
};
export type TableTotals = Record<string, string>;
export type TableGroup = { key: string; label: string; rows: TableRowData[]; totals?: TableTotals };
export type TableData = {
  title?: string;
  databaseName: string;
  columns: TableColumn[];
  /** The column that names a row and opens it: the title, else the first. */
  titleId?: string;
  groups: TableGroup[];
  grouped: boolean;
  groupName?: string;
  totals?: TableTotals;
  rowCount: number;
  shown: number;
  /** Rows in the database before the filter, so an empty table can say which it is. */
  allRows: number;
};

function totalsFor(rows: UiRow[], columns: TableColumn[], db: UiDatabaseSnapshot, ctx: ResolveContext): TableTotals {
  const totals: TableTotals = {};
  for (const c of columns) {
    if (!c.numeric) continue;
    const property = db.properties.find((p) => p.id === c.propertyId);
    totals[c.propertyId] = formatValue(aggregate(rows, c.propertyId, 'sum'), propertyFormat(property), ctx.locale);
  }
  return totals;
}

type Group = { key: string; label: string; order: number; rows: UiRow[] };

/** How finely dates group. A week is named by its Monday, and 5 January 1970 was one. */
type Grain = 'day' | 'week' | 'month';
const mondayOf = (day: string) => addDays(day, -(((daysBetween('1970-01-05', day) % 7) + 7) % 7));
const grainKey = (day: string, grain: Grain) => (grain === 'day' ? day : grain === 'week' ? mondayOf(day) : day.slice(0, 7));
const grainLabel = (key: string, grain: Grain) =>
  grain === 'month' ? monthLabel(key) : grain === 'week' ? `Week of ${calendarDay(key, 'tick')}` : calendarDay(key, 'tick');
const grainBefore = (key: string, grain: Grain) =>
  grain === 'month' ? addDays(`${key}-01`, -1).slice(0, 7) : addDays(key, grain === 'week' ? -7 : -1);

/** Splits rows by a property. Options keep the property's order; dates group by month unless told; empties go last. */
function groupRows(rows: UiRow[], property: UiProperty, db: UiDatabaseSnapshot, grain: Grain = 'month'): Group[] {
  const groups = new Map<string, Group>();
  const options = property.settings?.options ?? [];
  const type = resultType(property);
  const add = (key: string, label: string, order: number, row: UiRow) => {
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, label, order, rows: [] }));
    g.rows.push(row);
  };
  if (options.length) options.forEach((o, i) => groups.set(o.id, { key: o.id, label: o.name, order: i, rows: [] }));
  for (const row of rows) {
    const value = row.values[property.id];
    if (isEmpty(value)) {
      add('__empty', `No ${property.name.toLowerCase()}`, Number.MAX_SAFE_INTEGER, row);
      continue;
    }
    if (Array.isArray(value)) {
      for (const v of value) {
        const i = options.findIndex((o) => o.id === v);
        add(v, i >= 0 ? options[i].name : (db.labels?.[v] ?? v), i >= 0 ? i : options.length, row);
      }
      continue;
    }
    if (DATES.includes(type)) {
      const day = toDay(value);
      const key = day && grainKey(day, grain);
      if (key) add(key, grainLabel(key, grain), Number(key.replace(/-/g, '')), row);
      else add('__empty', `No ${property.name.toLowerCase()}`, Number.MAX_SAFE_INTEGER, row);
      continue;
    }
    if (typeof value === 'boolean') {
      add(String(value), value ? 'Yes' : 'No', value ? 0 : 1, row);
      continue;
    }
    const key = String(scalar(value));
    const i = options.findIndex((o) => o.id === key);
    add(key, i >= 0 ? options[i].name : cellText(value, property, db), i >= 0 ? i : options.length, row);
  }
  return [...groups.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label, undefined, { numeric: true }));
}

export function resolveTable(block: DataTableBlock, source: UiDataSource, ctx: ResolveContext): Resolved<TableData> {
  const b = new Binder(block.id, source.getDatabase(block.databaseId), block.databaseId);
  const columns: TableColumn[] = [];
  block.propertyIds.forEach((pid, i) => {
    const p = b.property(pid, ['propertyIds', i], 'Column', 'any', false, block.propertyIds);
    if (p) columns.push({ propertyId: p.id, name: p.name, type: p.type, numeric: resultType(p) === 'number' });
  });
  const groupBy = block.groupByPropertyId ? b.property(block.groupByPropertyId, ['groupByPropertyId'], 'Group by', 'groupable', false) : undefined;
  b.filter(block.filter);
  b.sorts(block.sort);
  return b.done((db) => {
    const limit = block.limit ?? 50;
    const matching = sortRows(db.rows.filter((r) => matchesFilter(r, block.filter, ctx, db)), block.sort, db);
    const visible = matching.slice(0, limit);
    const properties = columns.map((c) => db.properties.find((p) => p.id === c.propertyId)!);
    const toRow = (r: UiRow): TableRowData => ({
      id: r.id,
      cells: Object.fromEntries(properties.map((p) => [p.id, cellText(r.values[p.id], p, db, ctx.locale)])),
      tags: Object.fromEntries(properties.flatMap((p) => [[p.id, tagsOf(r.values[p.id], p)]]).filter(([, tags]) => tags)),
    });
    const groups: TableGroup[] = groupBy
      ? groupRows(visible, groupBy, db)
          .filter((g) => g.rows.length)
          .map((g) => ({ key: g.key, label: g.label, rows: g.rows.map(toRow), totals: block.showTotals ? totalsFor(g.rows, columns, db, ctx) : undefined }))
      : [{ key: '__all', label: db.name, rows: visible.map(toRow) }];
    return {
      title: block.title,
      databaseName: db.name,
      columns,
      titleId: (columns.find((c) => c.type === 'title') ?? columns[0])?.propertyId,
      groups,
      grouped: !!groupBy,
      groupName: groupBy?.name,
      // Totals cover every matching row, not only the ones shown.
      totals: block.showTotals ? totalsFor(matching, columns, db, ctx) : undefined,
      rowCount: matching.length,
      shown: visible.length,
      allRows: db.rows.length,
    };
  });
}

/** The row's title: the title property, else the first text property, else its id. */
function titleOf(row: UiRow, db: UiDatabaseSnapshot): string {
  const p = db.properties.find((q) => q.type === 'title') ?? db.properties.find((q) => q.type === 'text');
  return (p && cellText(row.values[p.id], p, db)) || 'Untitled';
}

export type BoardCard = {
  id: string;
  title: string;
  fields: { propertyId: string; name: string; text: string; numeric: boolean; tags?: UiTag[] }[];
};
export type BoardColumn = { key: string; label: string; color?: string; cards: BoardCard[] };
export type BoardData = { title?: string; databaseName: string; groupName: string; columns: BoardColumn[]; rowCount: number };

export function resolveBoard(block: BoardViewBlock, source: UiDataSource, ctx: ResolveContext): Resolved<BoardData> {
  const b = new Binder(block.id, source.getDatabase(block.databaseId), block.databaseId);
  const groupBy = b.property(block.groupByPropertyId, ['groupByPropertyId'], 'Group by', 'groupable');
  const fields = block.cardPropertyIds
    .map((pid, i) => b.property(pid, ['cardPropertyIds', i], 'Card field', 'any', false, block.cardPropertyIds))
    .filter((p): p is UiProperty => !!p);
  b.filter(block.filter);
  return b.done((db) => {
    const rows = db.rows.filter((r) => matchesFilter(r, block.filter, ctx, db));
    const columns = groupRows(rows, groupBy!, db).map((g) => ({
      key: g.key,
      label: g.label,
      color: groupBy!.settings?.options?.find((o) => o.id === g.key)?.color,
      cards: g.rows.map((r) => ({
        id: r.id,
        title: titleOf(r, db),
        fields: fields
          .map((p) => ({
            propertyId: p.id,
            name: p.name,
            text: cellText(r.values[p.id], p, db, ctx.locale),
            numeric: resultType(p) === 'number',
            tags: tagsOf(r.values[p.id], p),
          }))
          .filter((f) => f.text),
      })),
    }));
    return { title: block.title, databaseName: db.name, groupName: groupBy!.name, columns, rowCount: rows.length };
  });
}

export type CalendarEntry = { id: string; title: string; day: string; dayLabel: string; relative: string; badge?: { text: string; color?: string } };
export type CalendarBucket = { key: 'overdue' | 'today' | 'week' | 'later'; label: string; entries: CalendarEntry[] };
export type CalendarData = { title?: string; databaseName: string; dateName: string; buckets: CalendarBucket[]; count: number };

/** Whether any status of the row is in its Done group. */
const isDone = (row: UiRow, db: UiDatabaseSnapshot) =>
  db.properties.some(
    (p) => p.type === 'status' && p.settings?.options?.some((o) => o.id === row.values[p.id] && o.group === 'done'),
  );

/**
 * Upcoming dates (renewals, deadlines) in four buckets: overdue (last 30 days), today, the next 7 days, later.
 * A row whose status is done is not overdue: it leaves the list once its day has passed.
 */
export function resolveCalendar(block: CalendarViewBlock, source: UiDataSource, ctx: ResolveContext): Resolved<CalendarData> {
  const b = new Binder(block.id, source.getDatabase(block.databaseId), block.databaseId);
  const date = b.property(block.datePropertyId, ['datePropertyId'], 'Date', 'date');
  const title = b.property(block.titlePropertyId, ['titlePropertyId'], 'Title', 'text');
  const badge = block.badgePropertyId ? b.property(block.badgePropertyId, ['badgePropertyId'], 'Badge', 'any', false) : undefined;
  b.filter(block.filter);
  return b.done((db) => {
    const windowDays = block.windowDays ?? 60;
    const buckets: CalendarBucket[] = [
      { key: 'overdue', label: 'Overdue', entries: [] },
      { key: 'today', label: 'Today', entries: [] },
      { key: 'week', label: 'Next 7 days', entries: [] },
      { key: 'later', label: 'Later', entries: [] },
    ];
    const entries = db.rows
      .filter((r) => matchesFilter(r, block.filter, ctx, db))
      .map((r) => ({ r, day: toDay(r.values[date!.id]) }))
      .filter((e): e is { r: UiRow; day: string } => !!e.day)
      .map((e) => ({ ...e, away: daysBetween(ctx.today, e.day) }))
      .filter((e) => e.away >= -30 && e.away <= windowDays && (e.away >= 0 || !isDone(e.r, db)))
      .sort((a, b) => a.away - b.away);
    for (const { r, day, away } of entries) {
      const badgeValue = badge ? r.values[badge.id] : undefined;
      const badgeText = badge ? cellText(badgeValue, badge, db, ctx.locale) : '';
      const entry: CalendarEntry = {
        id: r.id,
        title: cellText(r.values[title!.id], title, db, ctx.locale) || 'Untitled',
        day,
        dayLabel: dayLabel(day),
        relative: relativeDay(away),
        badge: badgeText ? { text: badgeText, color: badge?.settings?.options?.find((o) => o.id === badgeValue)?.color } : undefined,
      };
      buckets[away < 0 ? 0 : away === 0 ? 1 : away <= 7 ? 2 : 3].entries.push(entry);
    }
    return { title: block.title, databaseName: db.name, dateName: date!.name, buckets: buckets.filter((x) => x.entries.length), count: entries.length };
  });
}

/** One group of a chart. `value` is always a finite number (0 when there is nothing to count). */
export type ChartPoint = {
  key: string;
  label: string;
  value: number;
  formatted: string;
  /** For dates, the day the point stands on, counted from 1970, so a line spaces its points by time. */
  at?: number;
};
export type ChartData = {
  title?: string;
  databaseName: string;
  chartType: ChartBlock['chartType'];
  groupName: string;
  valueName: string;
  series: ChartPoint[];
  /**
   * The aggregation over every matching row, each row once: not the sum of the series, which counts a
   * multi-select row once per option and leaves out what a line chart trims.
   */
  total: number;
  formattedTotal: string;
  /** What the total is: "Total", "Average", "Lowest" or "Highest". */
  totalWord: string;
  /** The values a line is drawn between. A total or a count is measured from 0; an average, lowest or highest is not. */
  scale: { low: number; high: number; lowText: string; highText: string };
};

/** The most groups a chart draws; the rest fold into "Other" (a line and a run of dates keep the latest instead). */
export const MAX_CHART_GROUPS = 8;
export const MAX_DONUT_GROUPS = 6;
/** The most dates a chart draws: a month of days, half a year of weeks or a year of months. */
const MAX_DATES: Record<Grain, number> = { day: 32, week: 27, month: 12 };
/** The longest window, in days, that a line and a bar chart draw by day and by week. A longer or open one is by month. */
const GRAIN_DAYS = { line: { day: 31, week: 184 }, bar: { day: 14, week: 98 } } as const;

/** How many days a filter keeps `propertyId` within, and whether they end today, or undefined when it does not say. */
function windowOf(filter: UiFilter | undefined, propertyId: string): { days: number; endsToday: boolean } | undefined {
  if (!filter) return undefined;
  if ('filters' in filter) {
    if (filter.op !== 'and') return undefined;
    return filter.filters
      .flatMap((f) => windowOf(f, propertyId) ?? [])
      .reduce<ReturnType<typeof windowOf>>((least, w) => (least && least.days <= w.days ? least : w), undefined);
  }
  if (filter.propertyId !== propertyId) return undefined;
  if (filter.op === 'in_current_month' || filter.op === 'in_previous_month')
    return { days: 31, endsToday: filter.op === 'in_current_month' };
  if (filter.op === 'within_past_days' || filter.op === 'within_next_days')
    return { days: Number(filter.value), endsToday: filter.op === 'within_past_days' };
  return undefined;
}

/**
 * The dates a chart draws, oldest first, up to the most it holds. For a total or a count a date with no rows is
 * a real 0 and is drawn, up to today when the window ends today. For an average there is nothing to draw there.
 */
function chartDates(groups: Group[], grain: Grain, countsGaps: boolean, today: string | undefined): Group[] {
  const dated = groups.filter((g) => g.key !== '__empty');
  if (!dated.length || !countsGaps) return dated.slice(-MAX_DATES[grain]);
  const byKey = new Map(dated.map((g) => [g.key, g]));
  const last = dated[dated.length - 1].key;
  const end = today && grainKey(today, grain) > last ? grainKey(today, grain) : last;
  const out: Group[] = [];
  for (let key = end; key >= dated[0].key && out.length < MAX_DATES[grain]; key = grainBefore(key, grain))
    out.unshift(byKey.get(key) ?? { key, label: grainLabel(key, grain), order: 0, rows: [] });
  return out;
}

export function resolveChart(block: ChartBlock, source: UiDataSource, ctx: ResolveContext): Resolved<ChartData> {
  const b = new Binder(block.id, source.getDatabase(block.databaseId), block.databaseId);
  const groupBy = b.property(block.groupByPropertyId, ['groupByPropertyId'], 'Group by', 'groupable');
  const valueProperty = block.valuePropertyId
    ? b.property(block.valuePropertyId, ['valuePropertyId'], 'Value', block.aggregation === 'count' ? 'any' : 'number')
    : undefined;
  b.filter(block.filter);
  return b.done((db) => {
    const format = block.aggregation === 'count' ? 'number' : block.format;
    const rows = db.rows.filter((r) => matchesFilter(r, block.filter, ctx, db));
    const adds = block.aggregation === 'count' || block.aggregation === 'sum';
    const dates = block.chartType !== 'donut' && DATES.includes(resultType(groupBy!));
    const window = dates ? windowOf(block.filter, groupBy!.id) : undefined;
    const days = window?.days ?? Infinity;
    const limits = GRAIN_DAYS[block.chartType === 'line' ? 'line' : 'bar'];
    const grain: Grain = days <= limits.day ? 'day' : days <= limits.week ? 'week' : 'month';
    let groups = groupRows(rows, groupBy!, db, grain).filter((g) => g.rows.length || block.chartType === 'line');
    // A donut has five series colours and a neutral "Other"; bars and lines carry more.
    const max = block.chartType === 'donut' ? MAX_DONUT_GROUPS : MAX_CHART_GROUPS;
    if (dates) {
      const undated = block.chartType === 'bar' ? groups.filter((g) => g.key === '__empty') : [];
      groups = [...chartDates(groups, grain, adds, window?.endsToday ? ctx.today : undefined), ...undated];
    } else if (groups.length > max) {
      if (block.chartType === 'line') groups = groups.filter((g) => g.key !== '__empty').slice(-max);
      else {
        const head = groups.slice(0, max - 1);
        // A multi-select row in two folded groups is still one row of "Other".
        const rest = [...new Set(groups.slice(max - 1).flatMap((g) => g.rows))];
        groups = [...head, { key: '__other', label: 'Other', order: Infinity, rows: rest }];
      }
    }
    const series = groups.flatMap((g): ChartPoint[] => {
      const raw = aggregate(g.rows, block.valuePropertyId, block.aggregation);
      // A line has no point where there is nothing to average: a 0 there would be a fall that never happened.
      if (raw == null && block.chartType === 'line') return [];
      const value = raw != null && Number.isFinite(raw) ? raw : 0;
      const at = dates && g.key !== '__empty' ? daysBetween('1970-01-01', `${g.key}-01`.slice(0, 10)) : undefined;
      return [{ key: g.key, label: g.label, value, formatted: formatValue(raw, format, ctx.locale), ...(at !== undefined && { at }) }];
    });
    const values = series.map((p) => p.value);
    const low = values.reduce((m, v) => Math.min(m, v), adds ? 0 : Infinity);
    const high = values.reduce((m, v) => Math.max(m, v), adds ? 0 : -Infinity);
    const rawTotal = aggregate(rows, block.valuePropertyId, block.aggregation);
    const total = rawTotal != null && Number.isFinite(rawTotal) ? rawTotal : 0;
    return {
      title: block.title,
      databaseName: db.name,
      chartType: block.chartType,
      groupName: groupBy!.name,
      valueName: valueProperty?.name ?? 'Rows',
      series,
      total,
      formattedTotal: formatValue(rawTotal, format, ctx.locale),
      totalWord: AGGREGATION_WORD[block.aggregation],
      scale: { low, high, lowText: formatValue(low, format, ctx.locale), highText: formatValue(high, format, ctx.locale) },
    };
  });
}

// ---------------------------------------------------------------------------------------------------------
// Widget reads

export type WidgetRowsPayload = {
  kind: 'rows';
  database: { id: string; name: string };
  columns: { propertyId: string; name: string; type: string }[];
  rows: { id: string; values: Record<string, UiCellValue>; text: Record<string, string> }[];
  total: number;
};
export type WidgetAggregatePayload = { kind: 'aggregate'; value: number | null; formatted: string; rowCount: number };
export type WidgetValuePayload = { kind: 'value'; value: string | number | boolean | null };
export type WidgetReadPayload = WidgetRowsPayload | WidgetAggregatePayload | WidgetValuePayload;

/** Row ids per database id. A Map, so no id can reach a prototype. */
export type RowIdMap = Map<string, Set<string>>;

export type WidgetReads = {
  /**
   * One entry per read the manifest declares; null when its binding is missing or broken. A prototype-free
   * object: a read key is data, never a property of Object.prototype.
   */
  reads: Record<string, WidgetReadPayload | null>;
  broken: BrokenBinding[];
  /** Row ids these reads hold, per database: an update may only name one of these. */
  deliveredRowIds: RowIdMap;
  /** Binding keys the manifest does not declare. They are never delivered. */
  undeclared: string[];
};

/**
 * Computes exactly the reads a widget's manifest declares, from the block's bindings. A rows read
 * carries only the properties its binding lists. Bindings the manifest does not declare are dropped.
 */
export function resolveWidgetReads(
  blockId: string,
  manifest: UiWidgetManifestV1,
  bindings: Record<string, UiWidgetBinding>,
  source: UiDataSource,
  ctx: ResolveContext,
): WidgetReads {
  const out: WidgetReads = { reads: Object.create(null) as Record<string, WidgetReadPayload | null>, broken: [], deliveredRowIds: new Map(), undeclared: [] };
  for (const key of Object.keys(bindings)) if (!manifest.reads.some((r) => r.key === key)) out.undeclared.push(key);
  for (const read of manifest.reads) {
    const binding = Object.prototype.hasOwnProperty.call(bindings, read.key) ? bindings[read.key] : undefined;
    out.reads[read.key] = null;
    if (!binding || binding.kind !== read.kind) continue;
    if (binding.kind === 'value') {
      out.reads[read.key] = { kind: 'value', value: binding.unconfirmed ? null : binding.value };
      continue;
    }
    const path: BindingPath = ['bindings', read.key];
    const b = new Binder(blockId, source.getDatabase(binding.databaseId), binding.databaseId);
    if (b.broken.length) b.broken[0].path = [...path, 'databaseId'];
    if (binding.kind === 'aggregate') {
      if (binding.propertyId)
        b.property(binding.propertyId, [...path, 'propertyId'], `${read.key} value`, binding.aggregation === 'count' ? 'any' : 'number');
      b.filter(binding.filter, [...path, 'filter']);
      const r = b.done((db) => {
        const rows = db.rows.filter((row) => matchesFilter(row, binding.filter, ctx, db));
        const value = aggregate(rows, binding.propertyId, binding.aggregation);
        return { kind: 'aggregate' as const, value, formatted: formatValue(value, binding.aggregation === 'count' ? 'number' : (binding.format ?? 'number'), ctx.locale), rowCount: rows.length };
      });
      if (r.status === 'ok') out.reads[read.key] = r.data;
      else out.broken.push(...r.broken);
      continue;
    }
    const props = binding.propertyIds
      .map((pid, i) => b.property(pid, [...path, 'propertyIds', i], `${read.key} column`, 'any', true, binding.propertyIds))
      .filter((p): p is UiProperty => !!p);
    b.filter(binding.filter, [...path, 'filter']);
    binding.sort?.forEach((s, i) => b.property(s.propertyId, [...path, 'sort', i, 'propertyId'], 'Sort', 'any', false));
    const r = b.done((db): WidgetRowsPayload => {
      const matching = sortRows(db.rows.filter((row) => matchesFilter(row, binding.filter, ctx, db)), binding.sort, db);
      const rows = matching.slice(0, binding.limit ?? 200);
      return {
        kind: 'rows',
        database: { id: db.id, name: db.name },
        columns: props.map((p) => ({ propertyId: p.id, name: p.name, type: p.type })),
        rows: rows.map((row) => ({
          id: row.id,
          values: Object.fromEntries(props.map((p) => [p.id, row.values[p.id] ?? null])),
          text: Object.fromEntries(props.map((p) => [p.id, cellText(row.values[p.id], p, db, ctx.locale)])),
        })),
        total: matching.length,
      };
    });
    if (r.status === 'ok') {
      out.reads[read.key] = r.data;
      let ids = out.deliveredRowIds.get(binding.databaseId);
      if (!ids) out.deliveredRowIds.set(binding.databaseId, (ids = new Set()));
      for (const row of r.data.rows) ids.add(row.id);
    } else out.broken.push(...r.broken);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// The whole page

/** Resolves any data block. Layout blocks, buttons and widgets resolve to `null` (nothing to compute here). */
export function resolveBlock(block: UiBlock, source: UiDataSource, ctx: ResolveContext) {
  switch (block.type) {
    case 'kpi_card':
      return resolveKpi(block, source, ctx);
    case 'data_table':
      return resolveTable(block, source, ctx);
    case 'board_view':
      return resolveBoard(block, source, ctx);
    case 'calendar_view':
      return resolveCalendar(block, source, ctx);
    case 'chart_block':
      return resolveChart(block, source, ctx);
    default:
      return null;
  }
}

/**
 * Every broken binding on the page, required and optional, for an agent or a repair screen.
 * Widgets need their manifests: pass the ones the host knows about.
 */
export function collectBrokenBindings(
  spec: UiPageSpecV1,
  source: UiDataSource,
  ctx: ResolveContext = defaultContext(spec),
  manifests: UiWidgetManifestV1[] = (spec.widgets ?? []).map((w) => w.manifest),
): BrokenBinding[] {
  const out: BrokenBinding[] = [];
  walkBlocks(spec.root, (block) => {
    if (block.type === 'embedded_widget') {
      const def = findWidgetDefinition(spec.widgets ?? [], block);
      // A registry manifest has no definition id, so it can only be named by slug.
      const manifest = def?.manifest ?? (block.widgetId === undefined ? manifests.find((m) => m.slug === block.widgetSlug) : undefined);
      if (manifest) out.push(...resolveWidgetReads(block.id, manifest, block.bindings, source, ctx).broken);
      return;
    }
    const r = resolveBlock(block, source, ctx);
    if (!r) return;
    out.push(...(r.status === 'broken' ? r.broken : []), ...r.warnings);
  });
  return out;
}

export type BindingRepair = { blockId: string; path: BindingPath; propertyId: string };

function filterSlots(filter: UiFilter | undefined, path: BindingPath, out: BindingPath[]) {
  if (!filter) return;
  if ('filters' in filter) filter.filters.forEach((f, i) => filterSlots(f, [...path, 'filters', i], out));
  else out.push([...path, 'propertyId']);
}

function sortSlots(sort: UiSort[] | undefined, path: BindingPath, out: BindingPath[]) {
  sort?.forEach((_, i) => out.push([...path, i, 'propertyId']));
}

/** Every place in a block that names a property: the only paths a repair may write. */
export function propertySlots(block: UiBlock): BindingPath[] {
  const out: BindingPath[] = [];
  const list = (key: string, ids: string[]) => ids.forEach((_, i) => out.push([key, i]));
  switch (block.type) {
    case 'kpi_card':
      if (block.propertyId !== undefined) out.push(['propertyId']);
      filterSlots(block.filter, ['filter'], out);
      break;
    case 'data_table':
      list('propertyIds', block.propertyIds);
      if (block.groupByPropertyId !== undefined) out.push(['groupByPropertyId']);
      sortSlots(block.sort, ['sort'], out);
      filterSlots(block.filter, ['filter'], out);
      break;
    case 'board_view':
      out.push(['groupByPropertyId']);
      list('cardPropertyIds', block.cardPropertyIds);
      filterSlots(block.filter, ['filter'], out);
      break;
    case 'calendar_view':
      out.push(['datePropertyId'], ['titlePropertyId']);
      if (block.badgePropertyId !== undefined) out.push(['badgePropertyId']);
      filterSlots(block.filter, ['filter'], out);
      break;
    case 'chart_block':
      out.push(['groupByPropertyId']);
      if (block.valuePropertyId !== undefined) out.push(['valuePropertyId']);
      filterSlots(block.filter, ['filter'], out);
      break;
    case 'embedded_widget':
      for (const key of Object.keys(block.bindings)) {
        if (RESERVED_KEYS.has(key)) continue;
        const b = block.bindings[key];
        const at: BindingPath = ['bindings', key];
        if (b.kind === 'rows') {
          b.propertyIds.forEach((_, i) => out.push([...at, 'propertyIds', i]));
          sortSlots(b.sort, [...at, 'sort'], out);
          filterSlots(b.filter, [...at, 'filter'], out);
        } else if (b.kind === 'aggregate') {
          if (b.propertyId !== undefined) out.push([...at, 'propertyId']);
          filterSlots(b.filter, [...at, 'filter'], out);
        }
      }
      break;
  }
  return out;
}

const samePath = (a: BindingPath, b: BindingPath) => a.length === b.length && a.every((step, i) => step === b[i]);

/**
 * A copy of the spec with one binding pointed at another property, or null when the repair is not one:
 * a path that is not a property slot of that block (`__proto__`, `title`, a made-up index), or a result
 * that would not validate (the replacement is already another column of the same table, say). The
 * original is left alone.
 */
export function repairBinding(spec: UiPageSpecV1, repair: BindingRepair): UiPageSpecV1 | null {
  if (typeof repair.propertyId !== 'string' || !Array.isArray(repair.path) || repair.path.length === 0) return null;
  const next = structuredClone(spec);
  let applied = false;
  walkBlocks(next.root, (block) => {
    if (applied || block.id !== repair.blockId) return;
    if (!propertySlots(block).some((slot) => samePath(slot, repair.path))) return;
    // The slot list came from the block itself, so every step is an own field; check again regardless.
    let at: unknown = block;
    for (const step of repair.path.slice(0, -1)) {
      if (at == null || typeof at !== 'object' || (typeof step === 'string' && RESERVED_KEYS.has(step))) return;
      if (!Object.prototype.hasOwnProperty.call(at, step)) return;
      at = (at as Record<string | number, unknown>)[step];
    }
    const last = repair.path[repair.path.length - 1];
    if (!at || typeof at !== 'object' || !Object.prototype.hasOwnProperty.call(at, last)) return;
    if (typeof (at as Record<string | number, unknown>)[last] !== 'string') return;
    (at as Record<string | number, unknown>)[last] = repair.propertyId;
    applied = true;
  });
  if (!applied) return null;
  return validateUiPageSpec(next).ok ? next : null;
}

/** A number a person gives a widget's `value` read, such as the cash a burn tracker has no way to know. */
export type ValueSet = { blockId: string; key: string; value: number | null };

/**
 * A copy of the spec with one embedded widget's `value` binding set to a number, or null when the set is not
 * one: no such block, a key the block does not bind as a value, a number that is not finite, or a result that
 * would not validate. The original is left alone.
 */
export function setWidgetValue(spec: UiPageSpecV1, set: ValueSet): UiPageSpecV1 | null {
  if (typeof set.key !== 'string' || RESERVED_KEYS.has(set.key)) return null;
  if (set.value !== null && !Number.isFinite(set.value)) return null;
  const next = structuredClone(spec);
  let applied = false;
  walkBlocks(next.root, (block) => {
    if (applied || block.id !== set.blockId || block.type !== 'embedded_widget') return;
    if (!Object.prototype.hasOwnProperty.call(block.bindings, set.key)) return;
    const binding = block.bindings[set.key];
    if (binding.kind !== 'value' || binding.valueType !== 'number') return;
    if (next.templateKey === 'burn_tracker' && set.key === 'hardCap' && binding.unconfirmed) {
      const amount = set.value;
      if (amount === null || amount <= 0) return;
      // The linked card is the one still waiting on this starting cap, whatever its id is now.
      walkBlocks(next.root, (card) => {
        if (card.type !== 'kpi_card') return;
        if (card.capTarget?.unconfirmed && card.capTarget.value === binding.value) {
          card.capTarget.value = amount;
          delete card.capTarget.unconfirmed;
        }
      });
    }
    block.bindings[set.key] = { kind: 'value', valueType: 'number', value: set.value };
    applied = true;
  });
  if (!applied) return null;
  return validateUiPageSpec(next).ok ? next : null;
}
