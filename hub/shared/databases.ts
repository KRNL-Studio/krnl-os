export const propertyTypes = [
  'title',
  'text',
  'number',
  'select',
  'multi_select',
  'status',
  'date',
  'person',
  'checkbox',
  'url',
  'email',
  'phone',
  'files',
  'created_time',
  'created_by',
  'edited_time',
  'edited_by',
  'unique_id',
  'relation',
  'rollup',
  'formula',
] as const;
export type PropertyType = (typeof propertyTypes)[number];
export const rollupOperations = [
  'count',
  'count_values',
  'sum',
  'average',
  'min',
  'max',
  'earliest',
  'latest',
  'percent_checked',
] as const;
export const computed = (type: PropertyType) => ['rollup', 'formula'].includes(type);
export function resultType(property: Property): PropertyType {
  if (property.type === 'formula') return property.settings?.formula?.resultType ?? 'text';
  if (property.type === 'rollup')
    return ['earliest', 'latest'].includes(property.settings?.rollup?.operation ?? '') ? 'date' : 'number';
  return property.type;
}
export type Property = {
  id: string;
  name: string;
  type: PropertyType;
  settings?: {
    formula?: {
      expression: string;
      resultType: 'number' | 'text' | 'date' | 'checkbox';
      bindings?: Record<string, string>;
      relatedBindings?: Record<string, string>;
    };
    rollup?: { relationId: string; propertyId?: string; operation: (typeof rollupOperations)[number] };
    relation?: { databaseId: string; pairedPropertyId?: string; twoWay?: boolean };
    format?: 'plain' | 'comma' | 'currency' | 'percent';
    currency?: '₹' | '$';
    min?: number;
    max?: number;
    prefix?: string;
    relative?: boolean;
    /** Record pages fold an empty property into "Show N empty fields". Absent means yes. */
    hideWhenEmpty?: boolean;
    options?: { id: string; name: string; color: string; group?: 'todo' | 'in_progress' | 'done' }[];
  };
};
export type CellValue =
  null | string | number | boolean | string[] | { start: string; end?: string; timeZone?: string };
export type Values = Record<string, CellValue>;
export const filterOps = [
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'empty',
  'not_empty',
  // Choice properties: the row's value is (or is none of) a list of option ids. Saved as an array.
  'any_of',
  'none_of',
  // Date and created/edited time properties, relative to the viewer's `today`. within_* take a number of days.
  'within_past',
  'within_next',
  'before_today',
  'after_today',
  'is_today',
] as const;
/** Conditions that test a day relative to the request's `today` (YYYY-MM-DD in the viewer's time zone). */
export const dayFilterOps: readonly string[] = [
  'within_past',
  'within_next',
  'before_today',
  'after_today',
  'is_today',
];
/** Conditions that take no value. Every other condition needs one before it applies. */
export const valuelessFilterOps: readonly string[] = ['empty', 'not_empty', 'before_today', 'after_today', 'is_today'];
export type Filter =
  { propertyId: string; op: (typeof filterOps)[number]; value?: CellValue } | { op: 'and' | 'or'; filters: Filter[] };
/**
 * Whether a filter compares days. Its answer then depends on the viewer's own day and time zone, and nothing else in a request
 * does. A condition with a day in its value counts, whatever its property is.
 */
export function comparesDays(filter: Filter | undefined): boolean {
  if (!filter) return false;
  if ('filters' in filter) return filter.filters.some(comparesDays);
  return dayFilterOps.includes(filter.op) || /"\d{4}-\d{2}-\d{2}"/.test(JSON.stringify(filter.value ?? null));
}
export type Sort = { propertyId: string; direction: 'asc' | 'desc' };
export type ViewType = 'table' | 'board' | 'list' | 'gallery' | 'calendar' | 'timeline';
export type ViewConfig = {
  filters?: Filter;
  sorts?: Sort[];
  groupBy?: string;
  visibleProperties?: string[];
  widths?: Record<string, number>;
  frozen?: number;
  totals?: Record<string, 'sum' | 'average' | 'min' | 'max' | 'count'>;
  settings?: {
    swimlane?: string;
    dateProperty?: string;
    coverProperty?: string;
    cardSize?: 'small' | 'medium' | 'large';
    calendarMode?: 'month' | 'week';
    endDateProperty?: string;
    timelineZoom?: 'day' | 'week' | 'month' | 'quarter';
    timelineTable?: boolean;
  };
};
export type ViewRequest = ViewConfig & {
  /** The viewer's calendar day, for the relative date conditions. The server uses its own UTC day when absent. */
  today?: string;
  /** The viewer's IANA time zone. A date filter on a datetime compares the day it falls on there. UTC when absent. */
  timeZone?: string;
  search?: string;
  cursor?: string | null;
  limit?: number;
  rowIds?: string[];
  nested?: boolean;
  dateRange?: { propertyId: string; endPropertyId?: string; start: string; end: string };
  /** Set by the server, never by a client: the option and member names that choice and person sorts order by. */
  labels?: Record<string, Record<string, string>>;
};
export type DatabaseRow = {
  _id: string;
  _creationTime: number;
  databaseId: string;
  workspaceId: string;
  values: Values;
  order: number;
  createdBy: string;
  editedBy: string;
  editedAt: number;
  archived: boolean;
  sequence: number;
  pageId?: string;
  parentId?: string;
  ancestors?: string[];
  hierarchyOrder?: number[];
  contextOnly?: boolean;
  hasChildren?: boolean;
  nestedKeys?: CellValue[];
  /** The row's position in a flat view, as the server sorted it. Live updates merge rows by these keys. */
  sortKeys?: CellValue[];
  searchText: string;
  computedErrors?: Record<string, string>;
  relations?: Record<
    string,
    { rows: { id: string; title: string; href: string }[]; hidden: number; available?: boolean }
  >;
};
export type ViewResult = {
  fingerprint?: string;
  rows: DatabaseRow[];
  cursor: string | null;
  total: number;
  /** At most groupLimit groups, largest first. groupsTotal counts every group. */
  groups: { value: CellValue; count: number }[];
  groupsTotal: number;
  groupsTruncated: boolean;
  aggregates: Record<string, number | null>;
};
/** The longest name a database may have. */
export const DATABASE_NAME_MAX = 200;
/** The longest description a database may have. */
export const DATABASE_DESCRIPTION_MAX = 5000;
/** The longest icon a page or a database may have: an emoji, or a short name. */
export const ICON_MAX = 32;
/** Group metadata is capped at this many groups per view response. */
export const groupLimit = 200;
/** Text in a group key, and each text in a list key, is cut to this many characters (code points). */
export const groupTextLimit = 200;
/**
 * The key a row's value groups by. Text longer than groupTextLimit groups by its first characters, and the
 * server's group metadata uses the same cut, so a page's rows and its group chips always agree.
 */
export function groupKey(value: CellValue | undefined): CellValue {
  const cut = (text: string) => [...text].slice(0, groupTextLimit).join('');
  if (typeof value === 'string') return cut(value);
  if (Array.isArray(value)) return value.map(cut);
  return value ?? null;
}
/** The identity a group chip and its rows share, for collapsing and hiding groups. */
export const groupId = (value: CellValue | undefined) => JSON.stringify(groupKey(value));
/** A group's label: option names, "Unknown option" for an option id the property no longer has, or the value. */
export function groupLabel(value: CellValue | undefined, property?: Property): string {
  if (property && ['select', 'status', 'multi_select'].includes(property.type) && value != null) {
    const options = property.settings?.options ?? [];
    const ids: CellValue[] = Array.isArray(value) ? value : [value];
    return ids.map((id) => options.find((o) => o.id === id)?.name ?? 'Unknown option').join(', ');
  }
  return displayValue(value, property);
}
/** The viewer's calendar day as YYYY-MM-DD, sent as the request's `today` for the relative date conditions. */
export function localDay(now = new Date()) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
/** The viewer's IANA time zone, sent as the request's `timeZone` with `today`. */
export function viewerZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}
export const automatic = (type: PropertyType) =>
  ['created_time', 'created_by', 'edited_time', 'edited_by', 'unique_id', 'rollup', 'formula'].includes(type);

/**
 * A value as plain text, for editing drafts, copying, CSV export and type conversion. Dates stay ISO so
 * the text parses back; screens format them with presentValue. A checkbox reads Yes or No, which
 * parseCell and the CSV importer both accept.
 */
export function displayValue(value: CellValue | undefined, property?: Property): string {
  if (value == null) return '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value))
    return value.map((v) => property?.settings?.options?.find((o) => o.id === v)?.name ?? v).join(', ');
  if (typeof value === 'object') return `${value.start}${value.end ? ` → ${value.end}` : ''}`;
  if (property?.type === 'number' && typeof value === 'number') {
    const format = property.settings?.format;
    // 0.29 * 100 is 28.999999999999996 in floating point; twelve significant digits drop that noise.
    if (format === 'percent') return `${Number((value * 100).toPrecision(12))}%`;
    if (format === 'currency')
      return new Intl.NumberFormat(property.settings?.currency === '$' ? 'en-US' : 'en-IN', {
        style: 'currency',
        currency: property.settings?.currency === '$' ? 'USD' : 'INR',
      }).format(value);
    if (format === 'comma') return new Intl.NumberFormat('en-IN').format(value);
  }
  return property?.settings?.options?.find((o) => o.id === value)?.name ?? String(value);
}

/** An ISO date or datetime that names a real calendar day (2026-02-30 is rejected, not rolled over). */
export function validDate(s?: string) {
  return (
    typeof s === 'string' &&
    /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(s) &&
    Number.isFinite(Date.parse(s)) &&
    new Date(`${s.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === s.slice(0, 10)
  );
}
/**
 * `strict` is for text typed by a program (an agent's tool call), where nobody can be asked what they
 * meant. A number that reads two ways is refused instead of guessed: "1,5" is one and a half in some
 * countries and fifteen in others, and "7 000" is seven thousand or two numbers. Spreadsheets, CSV files
 * and pasted cells keep their lenient reading, since people write "1,25,000" and exports produce it.
 */
export function parseCell(text: string, property: Property, options: { strict?: boolean } = {}): CellValue {
  if (computed(property.type)) return parseCell(text, { ...property, type: resultType(property) }, options);
  if (!text.trim()) return property.type === 'title' ? 'Untitled' : null;
  if (property.type === 'number') {
    if (options.strict && !/^[+-]?[₹$]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?%?$/.test(text.trim()))
      throw new Error(
        `${property.name} needs a plain number such as 1.5 or 7000. "${text.trim().slice(0, 40)}" can be read more than one way: use a dot for decimals and no commas or spaces.`,
      );
    const cleaned = text.replace(/[₹$,%\s]/g, '');
    if (!cleaned) throw new Error(`${property.name} needs a number`);
    const value = Number(cleaned);
    if (!Number.isFinite(value)) throw new Error(`${property.name} needs a number`);
    return text.includes('%') ? value / 100 : value;
  }
  if (property.type === 'checkbox') {
    if (!/^(true|false|yes|no|1|0|checked|unchecked)$/i.test(text)) throw new Error(`${property.name} needs Yes or No`);
    return /^(true|yes|1|checked)$/i.test(text);
  }
  if (property.type === 'date') {
    const [start, end] = text.split(/\s*→\s*/);
    return { start, ...(end ? { end } : {}) };
  }
  const option = (name: string) =>
    property.settings?.options?.find((o) => o.name === name.trim() || o.id === name.trim())?.id ?? name.trim();
  // A title with commas ("Smith, John") arrives in pieces; the server joins them back (resolveRelations).
  if (property.type === 'relation')
    return text
      .split(',')
      .map((ref) => ref.trim())
      .filter(Boolean);
  if (property.type === 'multi_select')
    return joinKnown(text.split(','), (name) => property.settings?.options?.some((o) => o.name === name) ?? false).map(
      option,
    );
  if (['person', 'files'].includes(property.type)) return text.split(',').map(option);
  return ['select', 'status'].includes(property.type) ? option(text) : text;
}

/** The most pieces joined back together with commas, at most this many, when looking for a known name. */
export const JOIN_MAX = 5;

/**
 * Splits on commas while keeping known names whole: "Red, green, Blue" with an option "Red, green" is two
 * values, not three. At each piece the longest run that spells a known name wins; otherwise the piece
 * stands alone. Blank pieces are dropped.
 */
export function joinKnown(pieces: string[], known: (name: string) => boolean, separator = ','): string[] {
  const out: string[] = [];
  for (let i = 0; i < pieces.length;) {
    let take = 1;
    for (let n = Math.min(JOIN_MAX, pieces.length - i); n > 1; n--)
      if (
        known(
          pieces
            .slice(i, i + n)
            .join(separator)
            .trim(),
        )
      ) {
        take = n;
        break;
      }
    const name = pieces
      .slice(i, i + take)
      .join(separator)
      .trim();
    if (name) out.push(name);
    i += take;
  }
  return out;
}

/**
 * The epoch milliseconds a date value starts at, so dates compare by instant. A date (2026-10-10) is the
 * start of that day in UTC, and a datetime without an offset is read as UTC too. The SQL sort key in
 * server/engine/databaseQuery.ts computes the same number.
 */
export function instantMs(value: string): number {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return Date.parse(`${value}T00:00:00Z`);
  return Date.parse(/(Z|[+-]\d{2}:\d{2})$/.test(value) ? value : `${value}Z`);
}

export function rowKeys(row: DatabaseRow, request: ViewRequest): CellValue[] {
  if (request.nested && row.nestedKeys) return row.nestedKeys;
  // Labels the server sorted by (option and member names) are not on the row, so its own keys win.
  if (!request.nested && row.sortKeys) return row.sortKeys;
  const sorts = request.sorts ?? [];
  const values = sorts.length
    ? sorts.map((s) => {
        const v = row.values[s.propertyId];
        return v && typeof v === 'object' && !Array.isArray(v) ? instantMs(v.start) : (v ?? null);
      })
    : [row.order];
  return request.nested
    ? [...(sorts.length ? values : []), (row.hierarchyOrder ?? [row.order]) as unknown as CellValue, row._id]
    : [...values, row._id];
}
function compareCell(a: CellValue, b: CellValue): number {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return a.length - b.length;
    for (let i = 0; i < a.length; i++) {
      const c = compareCell(a[i], b[i]);
      if (c) return c;
    }
    return 0;
  }
  if (typeof a === 'string' && typeof b === 'string') {
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      const left = a.codePointAt(i)!;
      const right = b.codePointAt(j)!;
      if (left !== right) return left - right;
      i += left > 65535 ? 2 : 1;
      j += right > 65535 ? 2 : 1;
    }
    return a.length - b.length;
  }
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  const left = stableSerialize(a);
  const right = stableSerialize(b);
  return left < right ? -1 : left > right ? 1 : 0;
}
export function compareKeys(a: CellValue[], b: CellValue[], request: ViewRequest): number {
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    if (a[i] == null || b[i] == null) return a[i] == null ? -1 : 1;
    // PostgreSQL numeric[] paths use lexicographic order; ordinary JSONB cell
    // arrays use length first. Keep a parent immediately before its descendants.
    if (request.nested && i === a.length - 2 && Array.isArray(a[i]) && Array.isArray(b[i])) {
      const left = a[i] as unknown as number[];
      const right = b[i] as unknown as number[];
      for (let j = 0; j < Math.min(left.length, right.length); j++) {
        if (left[j] !== right[j]) return left[j] - right[j];
      }
      if (left.length !== right.length) return left.length - right.length;
      continue;
    }
    const c = compareCell(a[i], b[i]);
    if (c) return request.sorts?.[i]?.direction === 'desc' ? -c : c;
  }
  return 0;
}
export function encodeCursor(fingerprint: string, keys: CellValue[]): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ fingerprint, keys }));
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
export function cursorKeys(cursor: string): CellValue[] {
  const bytes = Uint8Array.from(atob(cursor.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  return (JSON.parse(new TextDecoder().decode(bytes)) as { keys: CellValue[] }).keys;
}

export function stableSerialize(value: unknown): string {
  const normalize = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(normalize)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
              .map((k) => [k, normalize((v as Record<string, unknown>)[k])]),
          )
        : v;
  return JSON.stringify(normalize(value));
}

export function computedViewProperties(properties: Property[], request: ViewRequest) {
  const ids = new Set((request.sorts ?? []).map((s) => s.propertyId));
  function filter(f: Filter) {
    if ('filters' in f) f.filters.forEach(filter);
    else ids.add(f.propertyId);
  }
  if (request.filters) filter(request.filters);
  if (request.groupBy) ids.add(request.groupBy);
  Object.keys(request.totals ?? {}).forEach((id) => ids.add(id));
  return properties.filter((p) => computed(p.type) && ids.has(p.id)).map((p) => p.id);
}
