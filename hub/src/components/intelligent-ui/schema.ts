/**
 * Intelligent UI, version 1: the shape of a Knowledge App Page and of a sandboxed widget's manifest.
 *
 * A page spec is data written by a person or an agent. Nothing in it runs: Tier 1 blocks are drawn by
 * the Kernel renderer, and Tier 2 widgets run inside a sandboxed iframe with only what their manifest
 * declares. Every data binding names a database and a property by their stable ids, never by display
 * name, so a renamed property keeps working and a deleted one is reported instead of guessed at.
 *
 * `validateUiPageSpec` and `validateWidgetManifest` check untrusted input strictly: unknown block types,
 * unknown fields, oversized trees and unsafe URL schemes are all refused with a path to the problem.
 */

import { BLOCKS, DRAWINGS, PARTS, choicesOf, isObject, needs, type Field } from './grammar';

// ---------------------------------------------------------------------------------------------------------
// Shared value types

/** What a cell may hold. Mirrors `CellValue` in shared/databases.ts. */
export type UiCellValue = null | string | number | boolean | string[] | { start: string; end?: string; timeZone?: string };

export const AGGREGATIONS = ['count', 'sum', 'avg', 'min', 'max'] as const;
export type UiAggregation = (typeof AGGREGATIONS)[number];

/** `duration` is a number of minutes, said as hours and minutes. */
export const VALUE_FORMATS = ['currency_inr', 'currency_usd', 'number', 'percent', 'duration'] as const;
export type UiValueFormat = (typeof VALUE_FORMATS)[number];

export const FILTER_OPS = [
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
  'any_of',
  'none_of',
  'is_checked',
  'is_unchecked',
  'in_current_month',
  'in_previous_month',
  'within_past_days',
  'within_next_days',
  'before_today',
  'on_or_before_today',
  'on_or_after_today',
] as const;
export type UiFilterOp = (typeof FILTER_OPS)[number];
/** Conditions that need no value. */
export const VALUELESS_FILTER_OPS: readonly UiFilterOp[] = [
  'empty',
  'not_empty',
  'is_checked',
  'is_unchecked',
  'in_current_month',
  'in_previous_month',
  'before_today',
  'on_or_before_today',
  'on_or_after_today',
];

export type UiFilter =
  | { propertyId: string; op: UiFilterOp; value?: UiCellValue }
  | { op: 'and' | 'or'; filters: UiFilter[] };

export type UiSort = { propertyId: string; direction: 'asc' | 'desc' };

/** A spending cap or target that turns a KPI into a progress bar. */
export type UiCapTarget = {
  unconfirmed?: true;
  value: number;
  /** Share of the cap at which the bar turns to a warning, 0 to 1. Default 0.8. */
  warnAt?: number;
  label?: string;
};

/** A number to reach, or with `limit` one to stay under, such as a month's spending. */
export type UiTarget = { value: number; label?: string; limit?: true };

/**
 * The last so many days, weeks, months or years, this one counted. `last` is 1 unless it is given, so
 * `{unit: 'month'}` is this month. What is shown over it is also compared with the same time before.
 */
export type UiOver = { propertyId: string; last?: number; unit: 'day' | 'week' | 'month' | 'year' };

// ---------------------------------------------------------------------------------------------------------
// Actions

export type UiAction =
  | { type: 'db_row_create'; databaseId: string; values?: Record<string, UiCellValue> }
  | { type: 'db_row_update'; databaseId: string; rowId: string; values: Record<string, UiCellValue> }
  | { type: 'open_url'; url: string };
export const ACTION_TYPES = ['db_row_create', 'db_row_update', 'open_url'] as const;

// ---------------------------------------------------------------------------------------------------------
// Blocks

type BlockBase = {
  /** Stable within the page: embeds, repairs and diagnostics name a block by it. */
  id: string;
  /** Columns this block covers inside a grid. Default 1. */
  span?: 1 | 2 | 3 | 4;
};

export type GridBlock = BlockBase & { type: 'grid'; columns: 1 | 2 | 3 | 4; children: UiBlock[] };
export type StackBlock = BlockBase & { type: 'stack'; gap?: 'sm' | 'md' | 'lg'; children: UiBlock[] };
export type TabsBlock = BlockBase & { type: 'tabs'; tabs: { id: string; label: string; children: UiBlock[] }[] };
export type SectionBlock = BlockBase & { type: 'section'; title: string; description?: string; children: UiBlock[] };

/** Blocks the viewer can narrow down: a control for each property, and a field to find rows by name. */
export type FilterGroupBlock = BlockBase & {
  type: 'filter_group';
  databaseId: string;
  controls?: { propertyId: string; label?: string }[];
  search?: boolean;
  children: UiBlock[];
};

export type KpiCardBlock = BlockBase & {
  type: 'kpi_card';
  title: string;
  databaseId: string;
  /** Optional for `count`, which counts rows. */
  propertyId?: string;
  aggregation: UiAggregation;
  format: UiValueFormat;
  filter?: UiFilter;
  capTarget?: UiCapTarget;
  caption?: string;
  target?: UiTarget;
  over?: UiOver;
  /** What the figure counts, in a word or two: "glasses", "a night". */
  unit?: string;
};

export type DataTableBlock = BlockBase & {
  type: 'data_table';
  title?: string;
  databaseId: string;
  propertyIds: string[];
  filter?: UiFilter;
  sort?: UiSort[];
  groupByPropertyId?: string;
  showTotals?: boolean;
  /** Rows shown at most. Default 50. */
  limit?: number;
};

export type BoardViewBlock = BlockBase & {
  type: 'board_view';
  title?: string;
  databaseId: string;
  groupByPropertyId: string;
  cardPropertyIds: string[];
  filter?: UiFilter;
  /** Added up over each column. */
  valuePropertyId?: string;
  format?: UiValueFormat;
  sort?: UiSort[];
};

export type CalendarViewBlock = BlockBase & {
  type: 'calendar_view';
  title?: string;
  databaseId: string;
  datePropertyId: string;
  titlePropertyId: string;
  badgePropertyId?: string;
  filter?: UiFilter;
  /** Days ahead to show. Default 60. */
  windowDays?: number;
  press?: UiPress;
};

export type ChartBlock = BlockBase & {
  type: 'chart_block';
  title?: string;
  databaseId: string;
  chartType: 'bar' | 'line' | 'donut' | 'weeks' | 'trend';
  groupByPropertyId: string;
  /** Optional for `count`. */
  valuePropertyId?: string;
  aggregation: UiAggregation;
  format: UiValueFormat;
  filter?: UiFilter;
  over?: UiOver;
  /** How finely dates are grouped. Worked out from the time shown unless it is given. */
  grain?: 'hour' | 'weekday' | 'day' | 'week' | 'month' | 'year';
  target?: UiTarget;
  /** Each date adds to the ones before it. */
  running?: boolean;
  /** Draws each bar as its parts, a colour for each. For totals and counts. */
  splitByPropertyId?: string;
  unit?: string;
};

/** A button on each row that sets a few of its values: "Watered" sets the day it was last watered. "@today" is the day of the press. */
export type UiPress = { label: string; values: Record<string, UiCellValue> };

/** Rows on lines: a name, a few details, and the last of them across from it. */
export type ListViewBlock = BlockBase & {
  type: 'list_view';
  title?: string;
  databaseId: string;
  propertyIds?: string[];
  filter?: UiFilter;
  sort?: UiSort[];
  /** Default 10. */
  limit?: number;
  /** A face with initials before each name, for rows that are people. */
  faces?: boolean;
  press?: UiPress;
  /** What is said when there are none. */
  empty?: string;
};

/** Rows as printed cards, each with a drawing and a colour of its own. */
export type GalleryViewBlock = BlockBase & {
  type: 'gallery_view';
  title?: string;
  databaseId: string;
  captionPropertyIds?: string[];
  /** Holds the name of a drawing or one character. The first letter of the name is drawn without it. */
  drawingPropertyId?: string;
  /** Holds a colour such as #d7263d, or an option, whose colour it takes. */
  colourPropertyId?: string;
  /** Out of five. */
  ratingPropertyId?: string;
  filter?: UiFilter;
  sort?: UiSort[];
  /** Default 24. */
  limit?: number;
  large?: boolean;
  empty?: string;
};

/** Things with a time: one day as a clock, or the last days side by side. */
/** Rows with a time: from when to when, or a moment for one with no end. */
export type UiTimes = {
  databaseId: string;
  datePropertyId: string;
  /** What sort of thing each is. */
  kindPropertyId?: string;
  /** What they all are, such as "Sleep", when no property says it. */
  name?: string;
  filter?: UiFilter;
};
export type TimeViewBlock = BlockBase & UiTimes & {
  type: 'time_view';
  title?: string;
  shows: 'day' | 'days';
  /** Days side by side. Default 30. */
  days?: number;
  /** Two lines to keep to, such as 23:00 and 07:00. */
  target?: { from: string; to: string };
  /** Other tables with times, drawn on the same day. */
  also?: UiTimes[];
};

/** Today's row, to fill in with a tap. The first tap of a day makes the row. */
export type LogBlock = BlockBase & {
  type: 'log_block';
  title?: string;
  databaseId: string;
  datePropertyId: string;
  entries: { propertyId: string; label?: string; most?: number; step?: number; unit?: string }[];
};

/** What goes together: the average of a number on the days something was so, beside all the others. */
export type FactorsBlock = BlockBase & {
  type: 'factors_block';
  title?: string;
  databaseId: string;
  propertyId: string;
  format?: UiValueFormat;
  filter?: UiFilter;
  datePropertyId?: string;
  /** How many days later the number is read. Needs `datePropertyId`. */
  after?: number;
  factors: { say: string; filter: UiFilter }[];
};

export type ActionButtonBlock = BlockBase & {
  type: 'action_button';
  label: string;
  variant?: 'default' | 'outline' | 'secondary' | 'ghost' | 'destructive';
  action: UiAction;
  confirmMessage?: string;
};

/** One read slot of a widget filled from the workspace. The key must be declared in the manifest's `reads`. */
export type UiWidgetBinding =
  | { kind: 'rows'; databaseId: string; propertyIds: string[]; filter?: UiFilter; sort?: UiSort[]; limit?: number }
  | {
      kind: 'aggregate';
      databaseId: string;
      propertyId?: string;
      aggregation: UiAggregation;
      format?: UiValueFormat;
      filter?: UiFilter;
    }
  | { kind: 'value'; value: string | number | boolean | null; valueType?: 'number'; unconfirmed?: true };

export type EmbeddedWidgetBlock = BlockBase & {
  type: 'embedded_widget';
  title?: string;
  widgetSlug?: string;
  widgetId?: string;
  /** Initial height in px; the widget may resize itself between 80 and 1600. */
  height?: number;
  bindings: Record<string, UiWidgetBinding>;
};

export type UiLayoutBlock = GridBlock | StackBlock | TabsBlock | SectionBlock | FilterGroupBlock;
export type UiDataBlock =
  | KpiCardBlock
  | DataTableBlock
  | BoardViewBlock
  | CalendarViewBlock
  | ChartBlock
  | ListViewBlock
  | GalleryViewBlock
  | TimeViewBlock
  | LogBlock
  | FactorsBlock
  | ActionButtonBlock
  | EmbeddedWidgetBlock;
export type UiBlock = UiLayoutBlock | UiDataBlock;
export type UiBlockType = UiBlock['type'];

export const BLOCK_TYPES = Object.keys(BLOCKS) as UiBlockType[];

// ---------------------------------------------------------------------------------------------------------
// Widgets

export type UiWidgetRead = { key: string; kind: 'rows' | 'aggregate' | 'value'; description?: string };

/** What a widget may ask the host to do. Database grants name the properties it may write. */
export type UiWidgetActionGrant =
  | { type: 'db_row_create' | 'db_row_update'; databaseId: string; propertyIds: string[] }
  | { type: 'open_url'; urlPrefixes: string[] };

export type UiWidgetManifestV1 = {
  manifestVersion: 1;
  slug: string;
  name: string;
  /** Semantic version of the widget's code, such as 1.2.0. */
  version: string;
  description?: string;
  reads: UiWidgetRead[];
  allowedActions: UiWidgetActionGrant[];
};

export type UiWidgetDefinitionV1 = {
  id: string;
  manifest: UiWidgetManifestV1;
  /** Body markup with its own inline <style> and <script>. Runs only inside the sandbox. */
  htmlBundle: string;
};

// ---------------------------------------------------------------------------------------------------------
// The page

/** One number or name an app's cover speaks of. */
export type UiFigure = {
  /** Put in the words as {name}. */
  name: string;
  databaseId: string;
  aggregation?: UiAggregation;
  propertyId?: string;
  format?: UiValueFormat;
  filter?: UiFilter;
  over?: UiOver;
  /** Says what is left of this number instead: 30 with 12 done is 18. */
  leftOf?: number;
  /** Says what the first row has here, in the order of `sort`, instead of a number. */
  showPropertyId?: string;
  sort?: UiSort[];
};

/** What an app says and shows before it is opened: a drawing in a colour, and an answer worked out from its own data. */
export type UiCover = {
  /** Such as #d7263d. Every drawing in the app is in it. */
  colour?: string;
  /** One of the drawings by name, one character, or outlines on a sheet 128 units each way from its middle. */
  drawing?: string | { lines: number[][] };
  /** The first of these that is so is the headline. One with no `figure` is always so. */
  says: { say: string; line?: string; figure?: string; op?: 'equals' | 'not_equals' | 'gt' | 'gte' | 'lt' | 'lte'; value?: number }[];
  figures?: UiFigure[];
};

export type UiPageSpecV1 = {
  specVersion: 1;
  id: string;
  title: string;
  description?: string;
  /** The template this page was made from, such as `burn_tracker`. */
  templateKey?: string;
  /** `en-IN` groups digits 1,23,456; `en-US` groups 123,456. Default en-IN. */
  locale?: 'en-IN' | 'en-US';
  /** Which blocks may be embedded on their own inside a doc or another view. */
  embeddable?: { allowed: boolean; blockIds?: string[] };
  cover?: UiCover;
  root: UiBlock;
  widgets?: UiWidgetDefinitionV1[];
};

// ---------------------------------------------------------------------------------------------------------
// Limits

export const LIMITS = {
  maxDepth: 8,
  maxNodes: 200,
  maxChildren: 48,
  maxTabs: 12,
  maxPropertyIds: 32,
  maxFilterDepth: 4,
  maxFilterConditions: 32,
  maxString: 2_000,
  maxId: 128,
  maxWidgets: 16,
  maxWidgetReads: 16,
  maxWidgetActions: 16,
  maxBindings: 16,
  maxHtmlBundleBytes: 512 * 1024,
  /** Characters of text an action may write across all its values together. */
  maxActionPayloadChars: 20_000,
  /** Values one array cell may hold. */
  maxCellValues: 64,
  maxRowsLimit: 500,
  minWidgetHeight: 80,
  maxWidgetHeight: 1600,
} as const;

// ---------------------------------------------------------------------------------------------------------
// URL safety

const URL_SCHEMES = new Set(['https:', 'http:', 'mailto:']);

/**
 * True for an in-app path (`/w/…`) or an http, https or mailto URL. Refuses `javascript:`, `data:`,
 * `vbscript:`, `file:`, `blob:`, anything with control characters, a backslash, surrounding whitespace,
 * or a protocol-relative `//host`.
 */
export function isSafeUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (!raw || raw.length > LIMITS.maxString) return false;
  // " https://x" is not the address it looks like once a browser trims it, so it is refused, not trimmed.
  if (raw !== raw.trim()) return false;
  // Browsers drop tabs and newlines inside a scheme ("java\tscript:"), so refuse every control character.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return false;
  if (raw.startsWith('/')) return !raw.startsWith('//');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  return URL_SCHEMES.has(parsed.protocol.toLowerCase());
}

/** The base an in-app path is parsed against. It is never shown or opened. */
const IN_APP_BASE = 'https://in-app.krnl.invalid';

type ParsedUrl = { inApp: boolean; url: URL };

/**
 * A link a widget may be allowed to open, parsed the way a browser will: an in-app path or an absolute
 * http(s) URL, with no credentials and no encoded slash that a server might decode into a new segment.
 */
function parseGrantableUrl(raw: unknown): ParsedUrl | null {
  if (!isSafeUrl(raw)) return null;
  const inApp = raw.startsWith('/');
  let url: URL;
  try {
    url = inApp ? new URL(raw, IN_APP_BASE) : new URL(raw);
  } catch {
    return null;
  }
  if (inApp ? url.origin !== IN_APP_BASE : url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  // "/.//evil.example" resolves to the path "//evil.example", which a browser reads as another host.
  if (inApp && url.pathname.startsWith('//')) return null;
  if (url.username || url.password) return null;
  if (/%2f|%5c/i.test(url.pathname)) return null;
  return { inApp, url };
}

/**
 * A grant's URL prefix, parsed: an https or http prefix that names its host and ends it with `/`, or an
 * in-app path. No query, no fragment. Null when the prefix is not one.
 */
export function parseUrlPrefix(raw: unknown): ParsedUrl | null {
  const parsed = parseGrantableUrl(raw);
  if (!parsed || typeof raw !== 'string') return null;
  if (raw.includes('?') || raw.includes('#')) return null;
  if (!parsed.inApp && !/^https?:\/\/[^/?#]+\//i.test(raw)) return null;
  return parsed;
}

/**
 * The canonical form of `raw` when one of `prefixes` covers it, else null. Both sides are parsed with
 * the URL parser, so dot segments (`/allowed/../secret`) are resolved before comparing, and a prefix
 * covers whole path segments only (`/allowed` covers `/allowed/x`, never `/allowed-evil`). The caller
 * opens the returned string, never `raw`.
 */
export function matchUrlGrant(prefixes: readonly string[], raw: unknown): string | null {
  const target = parseGrantableUrl(raw);
  if (!target) return null;
  for (const p of prefixes) {
    const prefix = parseUrlPrefix(p);
    if (!prefix || prefix.inApp !== target.inApp || prefix.url.origin !== target.url.origin) continue;
    const pp = prefix.url.pathname;
    const tp = target.url.pathname;
    const covered = pp.endsWith('/') ? tp.startsWith(pp) : tp === pp || tp.startsWith(`${pp}/`);
    if (covered) return target.inApp ? `${tp}${target.url.search}${target.url.hash}` : target.url.href;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------
// Validation

export type ValidationIssue = { path: string; message: string };
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: ValidationIssue[] };

const ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEMVER = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

/** Names an id may never take: as a key they would reach an object's prototype. */
export const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

type Ctx = {
  errors: ValidationIssue[];
  /** Every problem found, counted past the cap on `errors`: validity is `failures === 0`, never the list's length. */
  failures: number;
  nodes: number;
  blockIds: Set<string>;
  widgetRefs: { path: string; block: EmbeddedWidgetBlock }[];
};

const MAX_ERRORS = 100;
const newCtx = (): Ctx => ({ errors: [], failures: 0, nodes: 0, blockIds: new Set(), widgetRefs: [] });

const fail = (ctx: Ctx, path: string, message: string) => {
  ctx.failures += 1;
  // Enough to fix the spec; a hostile input should not produce an unbounded list.
  if (ctx.errors.length < MAX_ERRORS) ctx.errors.push({ path, message });
};
const hasOwn = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);
/** What a value is, for a message, without calling anything on it. */
const kindOf = (v: unknown) => (typeof v === 'string' ? v.slice(0, 40) : v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/** Whether an object has more than `max` own keys, without listing them all. */
function moreKeysThan(value: Record<string, unknown>, max: number): boolean {
  let n = 0;
  for (const key in value) if (hasOwn(value, key) && ++n > max) return true;
  return false;
}

function onlyKeys(ctx: Ctx, path: string, value: Record<string, unknown>, allowed: readonly string[]) {
  let unknown = 0;
  for (const key in value) {
    if (!hasOwn(value, key) || allowed.includes(key)) continue;
    // The first says what goes there; the rest of the same object need not say it again.
    fail(ctx, `${path}.${key.slice(0, 64)}`, unknown ? 'Unknown field' : `Unknown field. Use ${allowed.join(', ')}`);
    // One unknown field already makes the spec invalid; a million of them need not be listed.
    if (++unknown >= 8) return;
  }
}

function str(ctx: Ctx, path: string, value: unknown, { required = true, max = LIMITS.maxString }: { required?: boolean; max?: number } = {}) {
  if (value === undefined && !required) return;
  if (typeof value !== 'string') return fail(ctx, path, 'Expected text');
  // The length first: trimming a huge string would copy it.
  if (value.length > max) return fail(ctx, path, `Longer than ${max} characters`);
  if (required && !value.trim()) fail(ctx, path, 'Expected text');
}

function id(ctx: Ctx, path: string, value: unknown, required = true) {
  if (value === undefined && !required) return;
  if (typeof value !== 'string' || value.length > LIMITS.maxId || !ID.test(value) || RESERVED_KEYS.has(value)) fail(ctx, path, 'Expected an id');
}

function oneOf<T extends string | number>(ctx: Ctx, path: string, value: unknown, options: readonly T[], required = true) {
  if (value === undefined && !required) return;
  if (!options.includes(value as T)) fail(ctx, path, `Expected one of ${options.join(', ')}`);
}

function bool(ctx: Ctx, path: string, value: unknown) {
  if (value !== undefined && typeof value !== 'boolean') fail(ctx, path, 'Expected true or false');
}

function int(ctx: Ctx, path: string, value: unknown, min: number, max: number) {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    fail(ctx, path, `Expected a whole number from ${min} to ${max}`);
}

function idList(ctx: Ctx, path: string, value: unknown, { min = 1, max = LIMITS.maxPropertyIds }: { min?: number; max?: number } = {}) {
  if (!Array.isArray(value) || value.length < min || value.length > max)
    return fail(ctx, path, `Expected a list of ${min} to ${max} ids`);
  value.forEach((v: unknown, i) => id(ctx, `${path}[${i}]`, v));
  if (new Set(value).size !== value.length) fail(ctx, path, 'Lists the same id twice');
}

/** Characters of text in a cell value that has already been checked. */
function textSize(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.reduce((n: number, v) => n + (typeof v === 'string' ? v.length : 0), 0);
  if (isObject(value))
    return ['start', 'end', 'timeZone'].reduce((n, k) => {
      const part = value[k];
      return n + (typeof part === 'string' ? part.length : 0);
    }, 0);
  return 0;
}

function cellValue(ctx: Ctx, path: string, value: unknown) {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') return Number.isFinite(value) ? undefined : fail(ctx, path, 'Expected a finite number');
  if (typeof value === 'string') return str(ctx, path, value, { required: false });
  if (Array.isArray(value)) {
    if (value.length > LIMITS.maxCellValues) return fail(ctx, path, 'Too many values');
    for (let i = 0; i < value.length; i++) {
      const v: unknown = value[i];
      if (typeof v === 'string') str(ctx, `${path}[${i}]`, v, { required: false });
      else fail(ctx, `${path}[${i}]`, 'Expected text');
    }
    return;
  }
  if (isObject(value)) {
    onlyKeys(ctx, path, value, ['start', 'end', 'timeZone']);
    str(ctx, `${path}.start`, value.start, { max: 40 });
    str(ctx, `${path}.end`, value.end, { required: false, max: 40 });
    str(ctx, `${path}.timeZone`, value.timeZone, { required: false, max: 64 });
    return;
  }
  fail(ctx, path, 'Expected a cell value');
}

function values(ctx: Ctx, path: string, value: unknown, required: boolean) {
  if (value === undefined && !required) return;
  if (!isObject(value)) return fail(ctx, path, 'Expected property values keyed by property id');
  // Counted before anything is listed or checked, so an oversized map costs nothing.
  if (moreKeysThan(value, LIMITS.maxPropertyIds)) return fail(ctx, path, 'Too many properties');
  let chars = 0;
  for (const key of Object.keys(value)) {
    const p = `${path}.${key.slice(0, 64)}`;
    id(ctx, p, key);
    const before = ctx.failures;
    cellValue(ctx, p, value[key]);
    if (ctx.failures === before) chars += textSize(value[key]);
  }
  if (chars > LIMITS.maxActionPayloadChars) fail(ctx, path, `More than ${LIMITS.maxActionPayloadChars} characters of text in all`);
}

function filter(ctx: Ctx, path: string, value: unknown, depth = 0, count = { n: 0 }) {
  if (value === undefined) return;
  if (!isObject(value)) return fail(ctx, path, 'Expected a filter');
  if (depth > LIMITS.maxFilterDepth) return fail(ctx, path, `Filters nest deeper than ${LIMITS.maxFilterDepth}`);
  if (++count.n > LIMITS.maxFilterConditions) return fail(ctx, path, `More than ${LIMITS.maxFilterConditions} conditions`);
  if (value.op === 'and' || value.op === 'or') {
    onlyKeys(ctx, path, value, ['op', 'filters']);
    if (!Array.isArray(value.filters) || value.filters.length === 0) return fail(ctx, `${path}.filters`, 'Expected a list of filters');
    // A list longer than the whole budget is refused before any of it is read.
    if (count.n + value.filters.length > LIMITS.maxFilterConditions) return fail(ctx, `${path}.filters`, `More than ${LIMITS.maxFilterConditions} conditions`);
    for (let i = 0; i < value.filters.length; i++) filter(ctx, `${path}.filters[${i}]`, value.filters[i], depth + 1, count);
    return;
  }
  onlyKeys(ctx, path, value, ['propertyId', 'op', 'value']);
  id(ctx, `${path}.propertyId`, value.propertyId);
  oneOf(ctx, `${path}.op`, value.op, FILTER_OPS);
  const valueless = VALUELESS_FILTER_OPS.includes(value.op as UiFilterOp);
  if (!valueless && value.value === undefined) fail(ctx, `${path}.value`, 'This condition needs a value');
  if (value.value !== undefined) cellValue(ctx, `${path}.value`, value.value);
  if ((value.op === 'within_past_days' || value.op === 'within_next_days') && (typeof value.value !== 'number' || value.value < 0 || value.value > 3660))
    fail(ctx, `${path}.value`, 'Expected a number of days');
}

function sorts(ctx: Ctx, path: string, value: unknown) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 4) return fail(ctx, path, 'Expected up to 4 sorts, each {propertyId, direction}');
  value.forEach((s: unknown, i) => {
    const p = `${path}[${i}]`;
    if (!isObject(s)) return fail(ctx, p, 'Expected a sort');
    onlyKeys(ctx, p, s, ['propertyId', 'direction']);
    id(ctx, `${p}.propertyId`, s.propertyId);
    oneOf(ctx, `${p}.direction`, s.direction, ['asc', 'desc'] as const);
  });
}

/** Checks an action from a spec or from a widget. Exported for the widget bridge. */
export function validateUiAction(value: unknown, path = 'action'): ValidationResult<UiAction> {
  const ctx = newCtx();
  action(ctx, path, value);
  return ctx.failures ? { ok: false, errors: ctx.errors } : { ok: true, value: value as UiAction };
}

function action(ctx: Ctx, path: string, value: unknown) {
  if (!isObject(value)) return fail(ctx, path, 'Expected an action');
  switch (value.type) {
    case 'db_row_create':
      onlyKeys(ctx, path, value, ['type', 'databaseId', 'values']);
      id(ctx, `${path}.databaseId`, value.databaseId);
      values(ctx, `${path}.values`, value.values, false);
      return;
    case 'db_row_update':
      onlyKeys(ctx, path, value, ['type', 'databaseId', 'rowId', 'values']);
      id(ctx, `${path}.databaseId`, value.databaseId);
      id(ctx, `${path}.rowId`, value.rowId);
      values(ctx, `${path}.values`, value.values, true);
      return;
    case 'open_url':
      onlyKeys(ctx, path, value, ['type', 'url']);
      if (!isSafeUrl(value.url)) fail(ctx, `${path}.url`, 'Only https, http, mailto and in-app links are allowed');
      return;
    default:
      fail(ctx, `${path}.type`, `Unknown action. Expected one of ${ACTION_TYPES.join(', ')}`);
  }
}

function binding(ctx: Ctx, path: string, value: unknown) {
  if (!isObject(value)) return fail(ctx, path, 'Expected a binding');
  switch (value.kind) {
    case 'rows':
      onlyKeys(ctx, path, value, ['kind', 'databaseId', 'propertyIds', 'filter', 'sort', 'limit']);
      id(ctx, `${path}.databaseId`, value.databaseId);
      idList(ctx, `${path}.propertyIds`, value.propertyIds);
      filter(ctx, `${path}.filter`, value.filter);
      sorts(ctx, `${path}.sort`, value.sort);
      int(ctx, `${path}.limit`, value.limit, 1, LIMITS.maxRowsLimit);
      return;
    case 'aggregate':
      onlyKeys(ctx, path, value, ['kind', 'databaseId', 'propertyId', 'aggregation', 'format', 'filter']);
      id(ctx, `${path}.databaseId`, value.databaseId);
      oneOf(ctx, `${path}.aggregation`, value.aggregation, AGGREGATIONS);
      id(ctx, `${path}.propertyId`, value.propertyId, value.aggregation !== 'count');
      oneOf(ctx, `${path}.format`, value.format, VALUE_FORMATS, false);
      filter(ctx, `${path}.filter`, value.filter);
      return;
    case 'value':
      onlyKeys(ctx, path, value, ['kind', 'value', 'valueType', 'unconfirmed']);
      if (value.valueType !== undefined && (value.valueType !== 'number' || !(value.value === null || typeof value.value === 'number')))
        fail(ctx, path, 'Expected a numeric binding');
      if (value.unconfirmed !== undefined && (value.unconfirmed !== true || value.valueType !== 'number' || typeof value.value !== 'number'))
        fail(ctx, path, 'Expected a number to confirm');
      if (!(value.value === null || ['string', 'number', 'boolean'].includes(typeof value.value)))
        fail(ctx, `${path}.value`, 'Expected text, a number, true or false');
      if (typeof value.value === 'string') str(ctx, `${path}.value`, value.value, { required: false });
      if (typeof value.value === 'number' && !Number.isFinite(value.value)) fail(ctx, `${path}.value`, 'Expected a finite number');
      return;
    default:
      fail(ctx, `${path}.kind`, 'Expected rows, aggregate or value');
  }
}

const BASE_KEYS = ['id', 'type', 'span'] as const;

function children(ctx: Ctx, path: string, value: unknown, depth: number) {
  if (!Array.isArray(value)) return fail(ctx, path, 'Expected a list of blocks');
  if (value.length > LIMITS.maxChildren) return fail(ctx, path, `More than ${LIMITS.maxChildren} blocks`);
  for (let i = 0; i < value.length; i++) block(ctx, `${path}[${i}]`, value[i], depth + 1);
}

function block(ctx: Ctx, path: string, value: unknown, depth: number) {
  if (depth > LIMITS.maxDepth) return fail(ctx, path, `Blocks nest deeper than ${LIMITS.maxDepth}`);
  if (++ctx.nodes > LIMITS.maxNodes) {
    if (ctx.nodes === LIMITS.maxNodes + 1) fail(ctx, path, `More than ${LIMITS.maxNodes} blocks`);
    return;
  }
  if (!isObject(value)) return fail(ctx, path, 'Expected a block');
  if (!BLOCK_TYPES.includes(value.type as UiBlockType)) return fail(ctx, `${path}.type`, `Unknown block type: ${kindOf(value.type)}`);
  id(ctx, `${path}.id`, value.id);
  if (typeof value.id === 'string') {
    if (ctx.blockIds.has(value.id)) fail(ctx, `${path}.id`, `Another block already uses the id ${value.id}`);
    ctx.blockIds.add(value.id);
  }
  oneOf(ctx, `${path}.span`, value.span, [1, 2, 3, 4] as const, false);
  const { fields: list } = BLOCKS[value.type as string];
  onlyKeys(ctx, path, value, [...BASE_KEYS, ...list.map((f) => f.name)]);
  fields(ctx, path, value, list, depth);
  if (value.type === 'embedded_widget' && value.widgetSlug === undefined && value.widgetId === undefined)
    fail(ctx, path, 'Name the widget with widgetSlug or widgetId');
}

const COLOUR = /^#[0-9a-f]{6}$/i;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Each field of a block or a part of one, as the shared table says it is. */
function fields(ctx: Ctx, path: string, value: Record<string, unknown>, list: Field[], depth: number) {
  for (const field of list) {
    const p = `${path}.${field.name}`;
    const v = value[field.name];
    const required = needs(field, value);
    if (v === undefined && !required) continue;
    const { min = 0, max } = field;
    switch (field.is) {
      case 'text':
        str(ctx, p, v, { required, max });
        break;
      case 'id':
      case 'database':
      case 'property':
        id(ctx, p, v);
        break;
      case 'slug':
        if (typeof v !== 'string' || !SLUG.test(v)) fail(ctx, p, 'Expected a slug of lower-case letters, digits and hyphens');
        break;
      case 'properties':
        idList(ctx, p, v, { min, max });
        break;
      case 'one':
        oneOf(ctx, p, v, choicesOf(field));
        break;
      case 'yes':
        bool(ctx, p, v);
        break;
      case 'true':
        if (v !== true) fail(ctx, p, 'Expected true, or leave it out');
        break;
      case 'whole':
        int(ctx, p, v, min, max!);
        break;
      case 'number':
        if (typeof v !== 'number' || !Number.isFinite(v) || (field.above !== undefined && v <= field.above) || (max !== undefined && v > max))
          fail(ctx, p, `Expected a number${field.above === undefined ? '' : ` above ${field.above}`}${max === undefined ? '' : ` and up to ${max}`}`);
        break;
      case 'colour':
        if (typeof v !== 'string' || !COLOUR.test(v)) fail(ctx, p, 'Expected a colour such as #d7263d');
        break;
      case 'drawing':
        drawing(ctx, p, v);
        break;
      case 'time':
        if (typeof v !== 'string' || !TIME.test(v)) fail(ctx, p, 'Expected a time such as 07:30');
        break;
      case 'filter':
        if (v === undefined) fail(ctx, p, 'Expected a filter');
        filter(ctx, p, v);
        break;
      case 'sort':
        sorts(ctx, p, v);
        break;
      case 'action':
        action(ctx, p, v);
        break;
      case 'values':
        values(ctx, p, v, true);
        if (isObject(v) && !Object.keys(v).length) fail(ctx, p, 'Expected a value to set');
        break;
      case 'bindings':
        bindings(ctx, path, value);
        break;
      case 'blocks':
        children(ctx, p, v, depth);
        break;
      case 'tabs':
        tabs(ctx, p, v, depth);
        break;
      case 'part':
        part(ctx, p, v, field.of as string, depth);
        break;
      case 'parts':
        if (!Array.isArray(v) || v.length < min || v.length > max!) fail(ctx, p, `Expected a list of ${min} to ${max}`);
        else v.forEach((item, i) => part(ctx, `${p}[${i}]`, item, field.of as string, depth));
        break;
    }
  }
}

function part(ctx: Ctx, path: string, value: unknown, name: string, depth: number) {
  const { word, fields: list } = PARTS[name];
  if (!isObject(value)) return fail(ctx, path, `Expected ${word}`);
  onlyKeys(ctx, path, value, list.map((f) => f.name));
  fields(ctx, path, value, list, depth);
}

/** A drawing by its name, one character, or its outlines. */
function drawing(ctx: Ctx, path: string, value: unknown) {
  if (typeof value === 'string') {
    if ([...value].length !== 1 && !hasOwn(DRAWINGS, value)) fail(ctx, path, `Expected one character, or one of ${Object.keys(DRAWINGS).sort().join(', ')}`);
    return;
  }
  if (!isObject(value)) return fail(ctx, path, 'Expected a drawing');
  onlyKeys(ctx, path, value, ['lines']);
  const { lines } = value;
  const outline = (l: unknown) => Array.isArray(l) && l.length >= 6 && l.length <= 400 && l.length % 2 === 0 && l.every((n) => typeof n === 'number' && Math.abs(n) <= 128);
  if (!Array.isArray(lines) || !lines.length || lines.length > 24 || !lines.every(outline))
    fail(ctx, `${path}.lines`, 'Expected 1 to 24 outlines, each [x, y, x, y, ...] with 3 to 200 points from -128 to 128');
}

function tabs(ctx: Ctx, path: string, value: unknown, depth: number) {
  if (!Array.isArray(value) || value.length === 0 || value.length > LIMITS.maxTabs) return fail(ctx, path, `Expected 1 to ${LIMITS.maxTabs} tabs`);
  const tabIds = new Set<unknown>();
  value.forEach((tab: unknown, i) => {
    const p = `${path}[${i}]`;
    if (!isObject(tab)) return fail(ctx, p, 'Expected a tab');
    onlyKeys(ctx, p, tab, ['id', 'label', 'children']);
    id(ctx, `${p}.id`, tab.id);
    if (tabIds.has(tab.id)) fail(ctx, `${p}.id`, 'Another tab already uses this id');
    tabIds.add(tab.id);
    str(ctx, `${p}.label`, tab.label, { max: 80 });
    children(ctx, `${p}.children`, tab.children, depth);
  });
}

function bindings(ctx: Ctx, path: string, value: Record<string, unknown>) {
  const all = value.bindings;
  if (!isObject(all)) return fail(ctx, `${path}.bindings`, 'Expected bindings keyed by read');
  if (moreKeysThan(all, LIMITS.maxBindings)) return fail(ctx, `${path}.bindings`, `More than ${LIMITS.maxBindings} bindings`);
  const before = ctx.failures;
  for (const key of Object.keys(all)) {
    id(ctx, `${path}.bindings.${key.slice(0, 64)}`, key);
    binding(ctx, `${path}.bindings.${key.slice(0, 64)}`, all[key]);
  }
  // Only well-formed bindings are compared with the widget's reads below.
  if (ctx.failures === before) ctx.widgetRefs.push({ path, block: value as EmbeddedWidgetBlock });
}

/** What stands in braces in a cover's words: "{late}" is that figure, and "{late|bill|bills}" the word that goes with it, for 1 and for any other. */
export const inBraces = (words = '') => [...words.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1].split('|'));

/** The words of a cover may only name figures it has. */
function cover(ctx: Ctx, value: unknown) {
  if (value === undefined) return;
  const before = ctx.failures;
  part(ctx, 'cover', value, 'cover', 0);
  if (ctx.failures !== before) return;
  const { says, figures = [] } = value as UiCover;
  const names = figures.map((f) => f.name);
  names.forEach((name, i) => names.indexOf(name) < i && fail(ctx, `cover.figures[${i}].name`, `Another figure is already called ${name}`));
  says.forEach((s, i) => {
    const unknown = (name: string) => `No figure is called ${name.slice(0, 40)}`;
    for (const key of ['say', 'line'] as const)
      for (const [name, ...forms] of inBraces(s[key])) {
        if (!names.includes(name)) fail(ctx, `cover.says[${i}].${key}`, unknown(name));
        else if (![0, 2].includes(forms.length)) fail(ctx, `cover.says[${i}].${key}`, `Expected the word for 1 and the word for more, as in {${name}|thing|things}`);
      }
    if (s.figure === undefined) return;
    if (!names.includes(s.figure)) fail(ctx, `cover.says[${i}].figure`, unknown(s.figure));
    if (s.op === undefined || s.value === undefined) fail(ctx, `cover.says[${i}]`, 'A figure to go by needs op and value');
  });
}

function manifest(ctx: Ctx, path: string, value: unknown) {
  if (!isObject(value)) return fail(ctx, path, 'Expected a widget manifest');
  onlyKeys(ctx, path, value, ['manifestVersion', 'slug', 'name', 'version', 'description', 'reads', 'allowedActions']);
  if (value.manifestVersion !== 1) fail(ctx, `${path}.manifestVersion`, 'Only manifest version 1 is supported');
  if (typeof value.slug !== 'string' || !SLUG.test(value.slug)) fail(ctx, `${path}.slug`, 'Expected a slug of lower-case letters, digits and hyphens');
  str(ctx, `${path}.name`, value.name, { max: 120 });
  if (typeof value.version !== 'string' || !SEMVER.test(value.version)) fail(ctx, `${path}.version`, 'Expected a version such as 1.0.0');
  str(ctx, `${path}.description`, value.description, { required: false, max: 400 });
  const reads = value.reads;
  if (!Array.isArray(reads) || reads.length > LIMITS.maxWidgetReads) fail(ctx, `${path}.reads`, `Expected up to ${LIMITS.maxWidgetReads} reads`);
  else {
    const keys = new Set<unknown>();
    reads.forEach((r: unknown, i) => {
      const p = `${path}.reads[${i}]`;
      if (!isObject(r)) return fail(ctx, p, 'Expected a read');
      onlyKeys(ctx, p, r, ['key', 'kind', 'description']);
      id(ctx, `${p}.key`, r.key);
      if (keys.has(r.key)) fail(ctx, `${p}.key`, 'Another read already uses this key');
      keys.add(r.key);
      oneOf(ctx, `${p}.kind`, r.kind, ['rows', 'aggregate', 'value'] as const);
      str(ctx, `${p}.description`, r.description, { required: false, max: 200 });
    });
  }
  const grants = value.allowedActions;
  if (!Array.isArray(grants) || grants.length > LIMITS.maxWidgetActions)
    return fail(ctx, `${path}.allowedActions`, `Expected up to ${LIMITS.maxWidgetActions} actions`);
  grants.forEach((g: unknown, i) => {
    const p = `${path}.allowedActions[${i}]`;
    if (!isObject(g)) return fail(ctx, p, 'Expected an action grant');
    if (g.type === 'db_row_create' || g.type === 'db_row_update') {
      onlyKeys(ctx, p, g, ['type', 'databaseId', 'propertyIds']);
      id(ctx, `${p}.databaseId`, g.databaseId);
      idList(ctx, `${p}.propertyIds`, g.propertyIds, { min: g.type === 'db_row_create' ? 0 : 1 });
    } else if (g.type === 'open_url') {
      onlyKeys(ctx, p, g, ['type', 'urlPrefixes']);
      if (!Array.isArray(g.urlPrefixes) || g.urlPrefixes.length === 0 || g.urlPrefixes.length > 16)
        fail(ctx, `${p}.urlPrefixes`, 'Expected 1 to 16 URL prefixes');
      else
        g.urlPrefixes.forEach((u: unknown, j) => {
          // A prefix must pin a host ("https:" alone would allow every site) and carry no query or fragment.
          if (!parseUrlPrefix(u)) fail(ctx, `${p}.urlPrefixes[${j}]`, 'Expected an https or in-app prefix that ends its host with /');
        });
    } else fail(ctx, `${p}.type`, `Unknown action. Expected one of ${ACTION_TYPES.join(', ')}`);
  });
}

function widgetDefinition(ctx: Ctx, path: string, value: unknown) {
  if (!isObject(value)) return fail(ctx, path, 'Expected a widget');
  onlyKeys(ctx, path, value, ['id', 'manifest', 'htmlBundle']);
  id(ctx, `${path}.id`, value.id);
  manifest(ctx, `${path}.manifest`, value.manifest);
  const html = value.htmlBundle;
  const tooLarge = `Larger than ${LIMITS.maxHtmlBundleBytes / 1024} KB`;
  if (typeof html !== 'string') return fail(ctx, `${path}.htmlBundle`, 'Expected the widget markup');
  // Every UTF-16 unit is at least one UTF-8 byte, so a string longer than the limit is refused before it
  // is encoded, trimmed or copied.
  if (html.length > LIMITS.maxHtmlBundleBytes) return fail(ctx, `${path}.htmlBundle`, tooLarge);
  if (!html.trim()) return fail(ctx, `${path}.htmlBundle`, 'Expected the widget markup');
  if (new TextEncoder().encode(html).length > LIMITS.maxHtmlBundleBytes) fail(ctx, `${path}.htmlBundle`, tooLarge);
}

/** How a block names its widget. */
export type UiWidgetRef = { widgetId?: string; widgetSlug?: string };

/**
 * The one definition a block's `widgetId` / `widgetSlug` names, shared by the validator and the renderer.
 * By id when there is one (and then the slug, if given, must be that same definition's); else by slug.
 * The first match wins, so a spec's own widgets come before a registry's. Never falls back from a
 * mismatched id to a slug, or the other way.
 */
export function findWidgetDefinition<T extends { id: string; manifest: { slug: string } }>(definitions: readonly T[], ref: UiWidgetRef): T | undefined {
  if (ref.widgetId !== undefined) {
    const byId = definitions.find((d) => d.id === ref.widgetId);
    if (!byId) return undefined;
    return ref.widgetSlug === undefined || byId.manifest.slug === ref.widgetSlug ? byId : undefined;
  }
  if (ref.widgetSlug !== undefined) return definitions.find((d) => d.manifest.slug === ref.widgetSlug);
  return undefined;
}

/** Checks a page spec from an agent, a template or storage. Returns the spec, typed, or every problem found. */
export function validateUiPageSpec(input: unknown): ValidationResult<UiPageSpecV1> {
  const ctx = newCtx();
  if (!isObject(input)) return { ok: false, errors: [{ path: '', message: 'Expected a page spec' }] };
  onlyKeys(ctx, '', input, ['specVersion', 'id', 'title', 'description', 'templateKey', 'locale', 'embeddable', 'cover', 'root', 'widgets']);
  if (input.specVersion !== 1) fail(ctx, 'specVersion', 'Only spec version 1 is supported');
  id(ctx, 'id', input.id);
  str(ctx, 'title', input.title, { max: 200 });
  str(ctx, 'description', input.description, { required: false });
  id(ctx, 'templateKey', input.templateKey, false);
  oneOf(ctx, 'locale', input.locale, ['en-IN', 'en-US'] as const, false);
  block(ctx, 'root', input.root, 1);
  cover(ctx, input.cover);
  if (input.embeddable !== undefined) {
    const e = input.embeddable;
    if (!isObject(e)) fail(ctx, 'embeddable', 'Expected embedding settings');
    else {
      onlyKeys(ctx, 'embeddable', e, ['allowed', 'blockIds']);
      if (typeof e.allowed !== 'boolean') fail(ctx, 'embeddable.allowed', 'Expected true or false');
      if (e.blockIds !== undefined) {
        idList(ctx, 'embeddable.blockIds', e.blockIds, { max: LIMITS.maxNodes });
        if (Array.isArray(e.blockIds))
          e.blockIds.forEach((b, i) => {
            if (typeof b === 'string' && !ctx.blockIds.has(b)) fail(ctx, `embeddable.blockIds[${i}]`, `No block has the id ${b}`);
          });
      }
    }
  }
  const widgets: UiWidgetDefinitionV1[] = [];
  let widgetsValid = true;
  if (input.widgets !== undefined) {
    if (!Array.isArray(input.widgets) || input.widgets.length > LIMITS.maxWidgets) {
      widgetsValid = false;
      fail(ctx, 'widgets', `Expected up to ${LIMITS.maxWidgets} widgets`);
    } else {
      const ids = new Set<string>();
      const slugs = new Set<string>();
      input.widgets.forEach((w: unknown, i) => {
        const before = ctx.failures;
        widgetDefinition(ctx, `widgets[${i}]`, w);
        if (ctx.failures !== before) return void (widgetsValid = false);
        const def = w as UiWidgetDefinitionV1;
        // Two definitions under one id or slug would let the validator and the renderer pick different ones.
        if (ids.has(def.id)) fail(ctx, `widgets[${i}].id`, `Another widget already uses the id ${def.id}`);
        if (slugs.has(def.manifest.slug)) fail(ctx, `widgets[${i}].manifest.slug`, `Another widget already uses the slug ${def.manifest.slug}`);
        ids.add(def.id);
        slugs.add(def.manifest.slug);
        widgets.push(def);
      });
    }
  }
  // A widget defined in the spec must have a declared read for every binding. Widgets from the host's
  // registry are checked when they are mounted (resolveWidgetReads drops undeclared keys). Only a fully
  // valid widget list is read here: a definition that failed is never treated as one.
  if (widgetsValid)
    for (const { path, block: w } of ctx.widgetRefs) {
      const def = findWidgetDefinition(widgets, w);
      if (!def) {
        if (w.widgetId !== undefined && w.widgetSlug !== undefined && widgets.some((d) => d.id === w.widgetId))
          fail(ctx, `${path}.widgetSlug`, `The widget ${w.widgetId} is not ${w.widgetSlug}`);
        continue;
      }
      const m = def.manifest;
      for (const key of Object.keys(w.bindings)) {
        const read = m.reads.find((r) => r.key === key);
        if (!read) fail(ctx, `${path}.bindings.${key}`, `The widget ${m.slug} declares no read named ${key}`);
        else if (read.kind !== w.bindings[key].kind) fail(ctx, `${path}.bindings.${key}.kind`, `The widget expects ${read.kind} here`);
      }
    }
  return ctx.failures ? { ok: false, errors: ctx.errors } : { ok: true, value: input as UiPageSpecV1 };
}

/**
 * `validateUiPageSpec` for a renderer: it never throws. Input that defeats the checks themselves (a
 * proxy, a getter that throws) is reported as one problem with the spec.
 */
export function checkUiPageSpec(input: unknown): ValidationResult<UiPageSpecV1> {
  const held = typeof input === 'object' && input !== null;
  const before = held && CHECKED.get(input);
  if (before) return before;
  let result: ValidationResult<UiPageSpecV1>;
  try {
    result = validateUiPageSpec(input);
  } catch {
    result = { ok: false, errors: [{ path: '', message: 'The spec could not be read' }] };
  }
  if (held) CHECKED.set(input, result);
  return result;
}
/** A page's cover, its tabs and its blocks all read the one spec, which is checked once. A changed spec is another object. */
const CHECKED = new WeakMap<object, ValidationResult<UiPageSpecV1>>();

/** Checks a widget manifest on its own, as a registry would before storing it. */
export function validateWidgetManifest(input: unknown): ValidationResult<UiWidgetManifestV1> {
  const ctx = newCtx();
  manifest(ctx, '', input);
  return ctx.failures
    ? { ok: false, errors: ctx.errors.map((e) => ({ ...e, path: e.path.replace(/^\./, '') })) }
    : { ok: true, value: input as UiWidgetManifestV1 };
}

/** Every block in the tree, depth first, with tab contents included. */
export function walkBlocks(root: UiBlock, visit: (block: UiBlock) => void) {
  visit(root);
  if (root.type === 'tabs') for (const tab of root.tabs) for (const child of tab.children) walkBlocks(child, visit);
  else if ('children' in root) for (const child of root.children) walkBlocks(child, visit);
}

/** The block with this id, or undefined. */
export function findBlock(spec: UiPageSpecV1, blockId: string): UiBlock | undefined {
  let found: UiBlock | undefined;
  walkBlocks(spec.root, (b) => {
    if (!found && b.id === blockId) found = b;
  });
  return found;
}
