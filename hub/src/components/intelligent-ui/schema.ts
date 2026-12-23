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

// ---------------------------------------------------------------------------------------------------------
// Shared value types

/** What a cell may hold. Mirrors `CellValue` in shared/databases.ts. */
export type UiCellValue = null | string | number | boolean | string[] | { start: string; end?: string; timeZone?: string };

export const AGGREGATIONS = ['count', 'sum', 'avg', 'min', 'max'] as const;
export type UiAggregation = (typeof AGGREGATIONS)[number];

export const VALUE_FORMATS = ['currency_inr', 'currency_usd', 'number', 'percent'] as const;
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
};

export type ChartBlock = BlockBase & {
  type: 'chart_block';
  title?: string;
  databaseId: string;
  chartType: 'bar' | 'line' | 'donut';
  groupByPropertyId: string;
  /** Optional for `count`. */
  valuePropertyId?: string;
  aggregation: UiAggregation;
  format: UiValueFormat;
  filter?: UiFilter;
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

export type UiLayoutBlock = GridBlock | StackBlock | TabsBlock | SectionBlock;
export type UiDataBlock =
  | KpiCardBlock
  | DataTableBlock
  | BoardViewBlock
  | CalendarViewBlock
  | ChartBlock
  | ActionButtonBlock
  | EmbeddedWidgetBlock;
export type UiBlock = UiLayoutBlock | UiDataBlock;
export type UiBlockType = UiBlock['type'];

export const LAYOUT_BLOCK_TYPES = ['grid', 'stack', 'tabs', 'section'] as const;
export const DATA_BLOCK_TYPES = [
  'kpi_card',
  'data_table',
  'board_view',
  'calendar_view',
  'chart_block',
  'action_button',
  'embedded_widget',
] as const;
export const BLOCK_TYPES: readonly UiBlockType[] = [...LAYOUT_BLOCK_TYPES, ...DATA_BLOCK_TYPES];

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
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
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

function int(ctx: Ctx, path: string, value: unknown, min: number, max: number, required = false) {
  if (value === undefined && !required) return;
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
  const keys = (...more: string[]) => onlyKeys(ctx, path, value, [...BASE_KEYS, ...more]);
  const type = value.type as UiBlockType;
  switch (type) {
    case 'grid':
      keys('columns', 'children');
      oneOf(ctx, `${path}.columns`, value.columns, [1, 2, 3, 4] as const);
      children(ctx, `${path}.children`, value.children, depth);
      return;
    case 'stack':
      keys('gap', 'children');
      oneOf(ctx, `${path}.gap`, value.gap, ['sm', 'md', 'lg'] as const, false);
      children(ctx, `${path}.children`, value.children, depth);
      return;
    case 'section':
      keys('title', 'description', 'children');
      str(ctx, `${path}.title`, value.title, { max: 200 });
      str(ctx, `${path}.description`, value.description, { required: false });
      children(ctx, `${path}.children`, value.children, depth);
      return;
    case 'tabs': {
      keys('tabs');
      const tabs = value.tabs;
      if (!Array.isArray(tabs) || tabs.length === 0 || tabs.length > LIMITS.maxTabs)
        return fail(ctx, `${path}.tabs`, `Expected 1 to ${LIMITS.maxTabs} tabs`);
      const tabIds = new Set<unknown>();
      tabs.forEach((tab: unknown, i) => {
        const p = `${path}.tabs[${i}]`;
        if (!isObject(tab)) return fail(ctx, p, 'Expected a tab');
        onlyKeys(ctx, p, tab, ['id', 'label', 'children']);
        id(ctx, `${p}.id`, tab.id);
        if (tabIds.has(tab.id)) fail(ctx, `${p}.id`, 'Another tab already uses this id');
        tabIds.add(tab.id);
        str(ctx, `${p}.label`, tab.label, { max: 80 });
        children(ctx, `${p}.children`, tab.children, depth);
      });
      return;
    }
    case 'kpi_card':
      keys('title', 'databaseId', 'propertyId', 'aggregation', 'format', 'filter', 'capTarget', 'caption');
      str(ctx, `${path}.title`, value.title, { max: 200 });
      id(ctx, `${path}.databaseId`, value.databaseId);
      oneOf(ctx, `${path}.aggregation`, value.aggregation, AGGREGATIONS);
      id(ctx, `${path}.propertyId`, value.propertyId, value.aggregation !== 'count');
      oneOf(ctx, `${path}.format`, value.format, VALUE_FORMATS);
      filter(ctx, `${path}.filter`, value.filter);
      str(ctx, `${path}.caption`, value.caption, { required: false, max: 200 });
      if (value.capTarget !== undefined) {
        const cap = value.capTarget;
        const p = `${path}.capTarget`;
        if (!isObject(cap)) fail(ctx, p, 'Expected a cap');
        else {
          onlyKeys(ctx, p, cap, ['value', 'warnAt', 'label', 'unconfirmed']);
          if (cap.unconfirmed !== undefined && cap.unconfirmed !== true) fail(ctx, p, 'Expected an unconfirmed cap');
          if (typeof cap.value !== 'number' || !Number.isFinite(cap.value) || cap.value <= 0) fail(ctx, `${p}.value`, 'Expected a number above 0');
          if (cap.warnAt !== undefined && (typeof cap.warnAt !== 'number' || cap.warnAt <= 0 || cap.warnAt > 1))
            fail(ctx, `${p}.warnAt`, 'Expected a share above 0 and up to 1');
          str(ctx, `${p}.label`, cap.label, { required: false, max: 80 });
        }
      }
      return;
    case 'data_table':
      keys('title', 'databaseId', 'propertyIds', 'filter', 'sort', 'groupByPropertyId', 'showTotals', 'limit');
      str(ctx, `${path}.title`, value.title, { required: false, max: 200 });
      id(ctx, `${path}.databaseId`, value.databaseId);
      idList(ctx, `${path}.propertyIds`, value.propertyIds);
      filter(ctx, `${path}.filter`, value.filter);
      sorts(ctx, `${path}.sort`, value.sort);
      id(ctx, `${path}.groupByPropertyId`, value.groupByPropertyId, false);
      bool(ctx, `${path}.showTotals`, value.showTotals);
      int(ctx, `${path}.limit`, value.limit, 1, LIMITS.maxRowsLimit);
      return;
    case 'board_view':
      keys('title', 'databaseId', 'groupByPropertyId', 'cardPropertyIds', 'filter');
      str(ctx, `${path}.title`, value.title, { required: false, max: 200 });
      id(ctx, `${path}.databaseId`, value.databaseId);
      id(ctx, `${path}.groupByPropertyId`, value.groupByPropertyId);
      idList(ctx, `${path}.cardPropertyIds`, value.cardPropertyIds, { min: 0 });
      filter(ctx, `${path}.filter`, value.filter);
      return;
    case 'calendar_view':
      keys('title', 'databaseId', 'datePropertyId', 'titlePropertyId', 'badgePropertyId', 'filter', 'windowDays');
      str(ctx, `${path}.title`, value.title, { required: false, max: 200 });
      id(ctx, `${path}.databaseId`, value.databaseId);
      id(ctx, `${path}.datePropertyId`, value.datePropertyId);
      id(ctx, `${path}.titlePropertyId`, value.titlePropertyId);
      id(ctx, `${path}.badgePropertyId`, value.badgePropertyId, false);
      filter(ctx, `${path}.filter`, value.filter);
      int(ctx, `${path}.windowDays`, value.windowDays, 1, 366);
      return;
    case 'chart_block':
      keys('title', 'databaseId', 'chartType', 'groupByPropertyId', 'valuePropertyId', 'aggregation', 'format', 'filter');
      str(ctx, `${path}.title`, value.title, { required: false, max: 200 });
      id(ctx, `${path}.databaseId`, value.databaseId);
      oneOf(ctx, `${path}.chartType`, value.chartType, ['bar', 'line', 'donut'] as const);
      id(ctx, `${path}.groupByPropertyId`, value.groupByPropertyId);
      oneOf(ctx, `${path}.aggregation`, value.aggregation, AGGREGATIONS);
      id(ctx, `${path}.valuePropertyId`, value.valuePropertyId, value.aggregation !== 'count');
      oneOf(ctx, `${path}.format`, value.format, VALUE_FORMATS);
      filter(ctx, `${path}.filter`, value.filter);
      return;
    case 'action_button':
      keys('label', 'variant', 'action', 'confirmMessage');
      str(ctx, `${path}.label`, value.label, { max: 80 });
      oneOf(ctx, `${path}.variant`, value.variant, ['default', 'outline', 'secondary', 'ghost', 'destructive'] as const, false);
      action(ctx, `${path}.action`, value.action);
      str(ctx, `${path}.confirmMessage`, value.confirmMessage, { required: false, max: 400 });
      return;
    case 'embedded_widget': {
      keys('title', 'widgetSlug', 'widgetId', 'height', 'bindings');
      str(ctx, `${path}.title`, value.title, { required: false, max: 200 });
      if (value.widgetSlug === undefined && value.widgetId === undefined) fail(ctx, path, 'Name the widget with widgetSlug or widgetId');
      if (value.widgetSlug !== undefined && (typeof value.widgetSlug !== 'string' || !SLUG.test(value.widgetSlug)))
        fail(ctx, `${path}.widgetSlug`, 'Expected a slug of lower-case letters, digits and hyphens');
      id(ctx, `${path}.widgetId`, value.widgetId, false);
      int(ctx, `${path}.height`, value.height, LIMITS.minWidgetHeight, LIMITS.maxWidgetHeight);
      if (!isObject(value.bindings)) fail(ctx, `${path}.bindings`, 'Expected bindings keyed by read');
      else if (moreKeysThan(value.bindings, LIMITS.maxBindings)) fail(ctx, `${path}.bindings`, `More than ${LIMITS.maxBindings} bindings`);
      else {
        const before = ctx.failures;
        for (const key of Object.keys(value.bindings)) {
          id(ctx, `${path}.bindings.${key.slice(0, 64)}`, key);
          binding(ctx, `${path}.bindings.${key.slice(0, 64)}`, value.bindings[key]);
        }
        // Only well-formed bindings are compared with the widget's reads below.
        if (ctx.failures === before) ctx.widgetRefs.push({ path, block: value as EmbeddedWidgetBlock });
      }
      return;
    }
  }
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
  onlyKeys(ctx, '', input, ['specVersion', 'id', 'title', 'description', 'templateKey', 'locale', 'embeddable', 'root', 'widgets']);
  if (input.specVersion !== 1) fail(ctx, 'specVersion', 'Only spec version 1 is supported');
  id(ctx, 'id', input.id);
  str(ctx, 'title', input.title, { max: 200 });
  str(ctx, 'description', input.description, { required: false });
  id(ctx, 'templateKey', input.templateKey, false);
  oneOf(ctx, 'locale', input.locale, ['en-IN', 'en-US'] as const, false);
  block(ctx, 'root', input.root, 1);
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
  try {
    return validateUiPageSpec(input);
  } catch {
    return { ok: false, errors: [{ path: '', message: 'The spec could not be read' }] };
  }
}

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
