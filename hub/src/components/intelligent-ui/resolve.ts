/**
 * Pure resolution: a block of a page spec in, the numbers, rows, groups and series to draw out. No React, no network:
 * the same functions run in the app, in previews and in tests, and an agent can call `collectBrokenBindings` to find
 * what needs repair.
 *
 * Each block has two halves. `asksOf` says what it needs to know, as questions (answers.ts), so a page can ask for all
 * of its blocks at once. Its `resolve` function turns the answers into what to draw.
 *
 * Bindings name properties by id, so a renamed property shows its live name. A database or property that
 * is gone, or whose type no longer fits (a number turned into text), comes back as a `BrokenBinding`
 * with the properties that could replace it, never as an exception.
 */
import { calendarDay, relativeDay } from '@/lib/dates';
import { resultType } from '../../../shared/databases';
import {
  EMPTY_GROUP,
  MAX_DATES,
  MAX_GROUPS,
  MAX_ROWS,
  OTHER_GROUP,
  aggregate,
  both,
  grainKey,
  groupKeys,
  type UiAnswer,
  type UiAsk,
  type UiDataSource,
  type UiGrain,
} from './answers';
import { Binder, bind, figure, type BindingPath, type BrokenBinding, type Resolved } from './binder';
import { slotsOf } from './grammar';
import { factorsAsks, galleryAsks, listAsks, logAsks, pressIds, pressOn, resolveFactors, resolveGallery, resolveList, resolveLog, resolveTimes, timeAsks, type RowPress } from './resolveRows';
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
  UiOver,
  UiPageSpecV1,
  UiSort,
  UiTarget,
  UiValueFormat,
  UiWidgetBinding,
  UiWidgetDefinitionV1,
  UiWidgetManifestV1,
} from './schema';
import { RESERVED_KEYS, findWidgetDefinition, validateUiPageSpec, walkBlocks } from './schema';
import {
  beforeWords,
  dayOfKey,
  during,
  grainFor,
  keysOf,
  marksOf,
  soFarBefore,
  stretchBefore,
  stretchOf,
  type DateGrain,
  type Stretch,
} from './stretch';
import {
  DATES,
  NUMERIC,
  addDays,
  averageText,
  cellText,
  dayLabel,
  daysBetween,
  defaultContext,
  fieldOf,
  formatValue,
  groundOf,
  monthLabel,
  propertyFormat,
  shortValue,
  tagsOf,
  timeOf,
  toMoment,
  type ResolveContext,
  type UiDatabaseInfo,
  type UiField,
  type UiProperty,
  type UiRow,
  type UiTag,
} from './values';

export * from './answers';
export * from './binder';
export * from './resolveRows';
export * from './stretch';
export * from './values';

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
  /** The page's own caption, else what the figure was worked out from. A count is of rows, and its title says which. */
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
  target?: TargetData;
  unit?: string;
  /** How the figure stands beside the same time before. */
  note?: string;
  /** The figure for each date of the time it covers. Null is a date with nothing to go by. */
  trend?: (number | null)[];
};

/** A number to reach or to stay under, and how near this one is. */
export type TargetData = { value: number; label: string; limit?: true; ratio: number; words: string };
function targetOf(target: UiTarget | undefined, value: number | null, format: UiValueFormat, locale: ResolveContext['locale']): TargetData | undefined {
  if (!target) return undefined;
  const gap = target.value - (value ?? 0);
  const words = gap > 0 ? `${shortValue(gap, format, locale)} ${target.limit ? 'left' : 'to go'}` : gap < 0 ? `${shortValue(-gap, format, locale)} over` : 'Reached';
  return { value: target.value, label: target.label ?? shortValue(target.value, format, locale), limit: target.limit, ratio: (value ?? 0) / target.value, words };
}

/** "23 min less than the 30 days before", or nothing where there was nothing before. */
function comparison(now: number | null, then: UiAnswer | undefined, over: UiOver, format: UiValueFormat, locale: ResolveContext['locale']): string | undefined {
  const was = then?.matched ? figure(then) : null;
  if (now == null || was == null) return undefined;
  const gap = Math.abs(now - was);
  if (gap <= Math.abs(was) * 0.02) return `About the same as ${beforeWords(over)}`;
  return `${shortValue(gap, format, locale)} ${now > was ? 'more' : 'less'} than ${beforeWords(over)}`;
}

const kpiAsks = (block: KpiCardBlock, ctx: ResolveContext): UiAsk[] => {
  const { databaseId, filter, over } = block;
  const measures = [{ aggregation: block.aggregation, propertyId: block.propertyId }];
  if (!over) return [{ databaseId, filter, measures }];
  const now = stretchOf(over, ctx.today);
  return [
    { databaseId, filter: during(filter, over, now), measures, by: { propertyId: over.propertyId, grain: grainFor(now), dates: MAX_DATES } },
    { databaseId, filter: during(filter, over, soFarBefore(over, ctx.today)), measures },
  ];
};

/** A block's own figure as it says it. */
const figureText = (aggregation: UiAggregation, value: number | null, format: UiValueFormat, { locale }: ResolveContext) => (aggregation === 'avg' ? averageText : formatValue)(value, format, locale);

export function resolveKpi(block: KpiCardBlock, source: UiDataSource, ctx: ResolveContext): Resolved<KpiData> {
  const [b, named] = bind(block, source);
  const property = named.one('propertyId');
  return b.done(ctx, kpiAsks(block, ctx), (db, [answer, then]) => {
    const value = figure(answer);
    // A row with nothing in the property is not in the figure, so the caption does not count it.
    const used = answer.used[0] ?? 0;
    const format = block.aggregation === 'count' ? 'number' : block.format;
    const { over } = block;
    const adds = block.aggregation === 'count' || block.aggregation === 'sum';
    let trend: KpiData['trend'];
    if (over) {
      const stretch = stretchOf(over, ctx.today);
      const found = new Map((answer.groups ?? []).map((g) => [g.key, g.values[0] ?? null]));
      const keys = keysOf({ ...stretch, to: stretch.to < ctx.today ? stretch.to : ctx.today }, grainFor(stretch));
      if (keys.length > 4) trend = keys.map((key) => found.get(key) ?? (adds ? 0 : null));
    }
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
      formatted: figureText(block.aggregation, value, format, ctx),
      rowCount: answer.matched,
      caption:
        block.caption ??
        (block.aggregation === 'count'
          ? ''
          : used
            ? `${AGGREGATION_WORD[block.aggregation]} of ${rowsText(used)}`
            : answer.matched
              ? 'No values yet'
              : db.rowCount
                ? 'No rows match'
                : 'No rows yet'),
      cap,
      target: targetOf(block.target, value, format, ctx.locale),
      unit: block.unit,
      note: over && comparison(value, then, over, format, ctx.locale),
      trend,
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

const totalText = (value: number | null, property: UiProperty, ctx: ResolveContext) => formatValue(value, propertyFormat(property), ctx.locale);

type Group<R extends UiRow = UiRow> = { key: string; label: string; order: number; rows: R[] };

const HOUR = (key: string) => `${key}:00`;
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const grainLabel = (key: string, grain: UiGrain) => {
  if (grain === 'month') return monthLabel(key);
  if (grain === 'week') return `Week of ${calendarDay(key, 'tick')}`;
  if (grain === 'weekday') return WEEKDAYS[Number(key) - 1] ?? key;
  if (grain === 'hour') return HOUR(key);
  return grain === 'year' ? key : calendarDay(key, 'tick');
};

/** A date in a word, for under a column: its day, its month, its hour. */
const shortLabel = (key: string, grain: UiGrain) => {
  if (key === EMPTY_GROUP) return 'None';
  if (grain === 'month') return monthLabel(key).split(' ')[0];
  if (grain === 'week' || grain === 'day') return calendarDay(key, 'tick');
  return grain === 'hour' ? key : grainLabel(key, grain);
};

/** What a group is called and where it stands: options keep the property's order, dates theirs, and the empty group is last. */
export function groupFace(key: string, property: UiProperty, db: Pick<UiDatabaseInfo, 'labels'>, grain: UiGrain): { label: string; order: number } {
  if (key === EMPTY_GROUP) return { label: `No ${property.name.toLowerCase()}`, order: Infinity };
  if (key === OTHER_GROUP) return { label: 'Other', order: Number.MAX_SAFE_INTEGER };
  const options = property.settings?.options ?? [];
  const i = options.findIndex((o) => o.id === key);
  if (i >= 0) return { label: options[i].name, order: i };
  const type = resultType(property);
  if (DATES.includes(type)) return { label: grainLabel(key, grain), order: Number(key.replace(/-/g, '')) };
  if (type === 'checkbox') return { label: key === 'true' ? 'Yes' : 'No', order: key === 'true' ? 0 : 1 };
  if (NUMERIC.includes(type)) return { label: cellText(Number(key), property, db), order: Number(key) };
  // A linked row the reader may not open is not named, and its id says nothing.
  if (property.type === 'relation') return { label: db.labels?.[key] ?? 'Restricted', order: options.length };
  return { label: db.labels?.[key] ?? cellText(key, property, db), order: options.length };
}

/** Splits rows an answer holds by a property, in the groups' own order. Every option is there, with or without rows. */
function groupRows<R extends UiRow>(rows: R[], property: UiProperty, db: UiDatabaseInfo, ctx: ResolveContext): Group<R>[] {
  const groups = new Map<string, Group<R>>();
  const group = (key: string) => {
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, ...groupFace(key, property, db, 'month'), rows: [] }));
    return g;
  };
  for (const o of property.settings?.options ?? []) group(o.id);
  for (const row of rows) for (const key of groupKeys(row.values[property.id], property, 'month', ctx)) group(key).rows.push(row);
  return [...groups.values()].sort((a, b) => (a.order === b.order ? 0 : a.order - b.order));
}

const tableAsks = (block: DataTableBlock): UiAsk[] => [
  {
    databaseId: block.databaseId,
    filter: block.filter,
    // Totals cover every matching row, not only the ones shown. A column that is no number has none.
    measures: block.showTotals ? block.propertyIds.map((propertyId) => ({ aggregation: 'sum', propertyId })) : undefined,
    rows: {
      propertyIds: [...new Set([...block.propertyIds, ...(block.groupByPropertyId ? [block.groupByPropertyId] : [])])],
      sort: block.sort,
      limit: block.limit ?? 50,
    },
  },
];

export function resolveTable(block: DataTableBlock, source: UiDataSource, ctx: ResolveContext): Resolved<TableData> {
  const [b, named] = bind(block, source);
  const columns = named.each('propertyIds').map((p): TableColumn => ({ propertyId: p.id, name: p.name, type: p.type, numeric: resultType(p) === 'number' }));
  const groupBy = named.one('groupByPropertyId');
  return b.done(ctx, tableAsks(block), (db, [answer]) => {
    const visible = answer.rows ?? [];
    const totals = (value: (propertyId: string) => number | null): TableTotals =>
      Object.fromEntries(columns.flatMap((c, i) => (c.numeric ? [[c.propertyId, totalText(value(c.propertyId), properties[i], ctx)]] : [])));
    const properties = columns.map((c) => db.properties.find((p) => p.id === c.propertyId)!);
    const toRow = (r: UiRow): TableRowData => ({
      id: r.id,
      cells: Object.fromEntries(properties.map((p) => [p.id, cellText(r.values[p.id], p, db, ctx.locale)])),
      tags: Object.fromEntries(properties.flatMap((p) => [[p.id, tagsOf(r.values[p.id], p)]]).filter(([, tags]) => tags)),
    });
    const groups: TableGroup[] = groupBy
      ? groupRows(visible, groupBy, db, ctx)
          .filter((g) => g.rows.length)
          .map((g) => ({ key: g.key, label: g.label, rows: g.rows.map(toRow), totals: block.showTotals ? totals((id) => aggregate(g.rows, id, 'sum')) : undefined }))
      : [{ key: '__all', label: db.name, rows: visible.map(toRow) }];
    return {
      title: block.title,
      databaseName: db.name,
      columns,
      titleId: (columns.find((c) => c.type === 'title') ?? columns[0])?.propertyId,
      groups,
      grouped: !!groupBy,
      groupName: groupBy?.name,
      totals: block.showTotals ? totals((id) => figure(answer, block.propertyIds.indexOf(id))) : undefined,
      rowCount: answer.matched,
      shown: visible.length,
      allRows: db.rowCount,
    };
  });
}

export type BoardCard = {
  id: string;
  title: string;
  fields: UiField[];
};
export type BoardColumn = {
  key: string;
  label: string;
  color?: string;
  cards: BoardCard[];
  /** Every row there is, also past the ones that are cards. */
  count: number;
  total?: number;
  formattedTotal?: string;
};
export type BoardData = {
  title?: string;
  databaseName: string;
  groupName: string;
  columns: BoardColumn[];
  rowCount: number;
  /** What the totals add up. */
  valueName?: string;
  /** Whether a card can be moved: its column is one option of the row, and not worked out. */
  moves: boolean;
};

/** Whether a filter keeps no row with this option, whatever else the row holds. */
function leavesOut(filter: UiFilter | undefined, propertyId: string, option: string): boolean {
  if (!filter) return false;
  if ('filters' in filter) return filter.filters.length > 0 && filter.filters[filter.op === 'and' ? 'some' : 'every']((f) => leavesOut(f, propertyId, option));
  if (filter.propertyId !== propertyId) return false;
  const named = (Array.isArray(filter.value) ? filter.value : [filter.value]).includes(option);
  if (filter.op === 'equals' || filter.op === 'any_of') return !named;
  return filter.op === 'not_equals' || filter.op === 'none_of' ? named : filter.op === 'empty';
}

const boardAsks = (block: BoardViewBlock): UiAsk[] => [
  {
    databaseId: block.databaseId,
    filter: block.filter,
    measures: [{ aggregation: 'count' }, ...(block.valuePropertyId ? [{ aggregation: 'sum' as const, propertyId: block.valuePropertyId }] : [])],
    by: { propertyId: block.groupByPropertyId, most: MAX_GROUPS },
    rows: { propertyIds: [...new Set([block.groupByPropertyId, ...block.cardPropertyIds])], sort: block.sort, limit: MAX_ROWS },
  },
];

export function resolveBoard(block: BoardViewBlock, source: UiDataSource, ctx: ResolveContext): Resolved<BoardData> {
  const [b, named] = bind(block, source);
  const groupBy = named.one('groupByPropertyId');
  const fields = named.each('cardPropertyIds');
  const value = named.one('valuePropertyId');
  return b.done(ctx, boardAsks(block), (db, [answer]) => {
    const sums = new Map((answer.groups ?? []).map((g) => [g.key, g.values]));
    // A column the filter leaves nothing in is not on the board. An empty one that can be filled is.
    const lanes = groupRows(answer.rows ?? [], groupBy!, db, ctx).filter((g) => g.rows.length || !leavesOut(block.filter, groupBy!.id, g.key));
    const columns = lanes.map((g) => ({
      key: g.key,
      label: g.label,
      color: groupBy!.settings?.options?.find((o) => o.id === g.key)?.color,
      count: sums.get(g.key)?.[0] ?? 0,
      ...(value && {
        total: sums.get(g.key)?.[1] ?? 0,
        formattedTotal: shortValue(sums.get(g.key)?.[1] ?? 0, block.format ?? propertyFormat(value), ctx.locale),
      }),
      cards: g.rows.map((r) => ({
        id: r.id,
        title: r.title || 'Untitled',
        fields: fields.map((p) => fieldOf(r.values[p.id], p, db, ctx)).filter((f) => f.text),
      })),
    }));
    return {
      title: block.title,
      databaseName: db.name,
      groupName: groupBy!.name,
      columns,
      rowCount: answer.matched,
      valueName: value?.name,
      moves: groupBy!.type === 'select' || groupBy!.type === 'status',
    };
  });
}

export type CalendarEntry = { id: string; title: string; day: string; dayLabel: string; /** The date without its year. */ short: string; relative: string; /** When on the day it begins. */ time?: string; badge?: { text: string; color?: string }; press?: RowPress };
export type CalendarBucket = { key: 'overdue' | 'today' | 'week' | 'later'; label: string; entries: CalendarEntry[] };
export type CalendarData = { title?: string; databaseName: string; dateName: string; buckets: CalendarBucket[]; count: number };

/** Days back a date is still shown as overdue. */
const OVERDUE_DAYS = 30;
const calendarAsks = (block: CalendarViewBlock, ctx: ResolveContext): UiAsk[] => {
  const on = (op: 'gte' | 'lte', away: number): UiFilter => ({ propertyId: block.datePropertyId, op, value: addDays(ctx.today, away) });
  const near: UiFilter[] = [on('gte', -OVERDUE_DAYS), on('lte', block.windowDays ?? 60)];
  return [
    {
      databaseId: block.databaseId,
      filter: { op: 'and', filters: block.filter ? [...near, block.filter] : near },
      rows: {
        propertyIds: [...new Set([block.datePropertyId, block.titlePropertyId, ...(block.badgePropertyId ? [block.badgePropertyId] : []), ...pressIds(block.press)])],
        sort: [{ propertyId: block.datePropertyId, direction: 'asc' }],
        limit: MAX_ROWS,
      },
    },
  ];
};

/**
 * Upcoming dates (renewals, deadlines) in four buckets: overdue (last 30 days), today, the next 7 days, later.
 * A row whose status is done is not overdue: it leaves the list once its day has passed.
 */
export function resolveCalendar(block: CalendarViewBlock, source: UiDataSource, ctx: ResolveContext): Resolved<CalendarData> {
  const [b, named] = bind(block, source);
  const date = named.one('datePropertyId');
  const title = named.one('titlePropertyId');
  const badge = named.one('badgePropertyId');
  return b.done(ctx, calendarAsks(block, ctx), (db, [answer]) => {
    const buckets: CalendarBucket[] = [
      { key: 'overdue', label: 'Overdue', entries: [] },
      { key: 'today', label: 'Today', entries: [] },
      { key: 'week', label: 'Next 7 days', entries: [] },
      { key: 'later', label: 'Later', entries: [] },
    ];
    const entries = (answer.rows ?? []).flatMap((r) => {
      const at = toMoment(r.values[date!.id], ctx.timeZone);
      const away = at ? daysBetween(ctx.today, at.day) : 0;
      return at && (away >= 0 || !r.done) ? [{ r, ...at, away }] : [];
    });
    for (const { r, day, minute, away } of entries) {
      const badgeValue = badge ? r.values[badge.id] : undefined;
      const badgeText = badge ? cellText(badgeValue, badge, db, ctx.locale) : '';
      const entry: CalendarEntry = {
        id: r.id,
        title: cellText(r.values[title!.id], title, db, ctx.locale) || 'Untitled',
        day,
        dayLabel: dayLabel(day),
        short: calendarDay(day, 'tick'),
        relative: relativeDay(away),
        ...(minute !== undefined && { time: timeOf(minute) }),
        badge: badgeText ? { text: badgeText, color: badge?.settings?.options?.find((o) => o.id === badgeValue)?.color } : undefined,
        press: pressOn(block.press, r, db, ctx),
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
  /** The label as it stands under a narrow column. */
  short: string;
  value: number;
  formatted: string;
  /** For dates, the day the point stands on, counted from 1970, so a line spaces its points by time. */
  at?: number;
  /** Nothing was entered here. The value is between its neighbours', so a line can go past it. */
  none?: true;
  /** How much of it each of the chart's `parts` is, when it is split. */
  parts?: { value: number; formatted: string }[];
};
export type ChartData = {
  title?: string;
  databaseName: string;
  chartType: ChartBlock['chartType'];
  groupName: string;
  valueName: string;
  series: ChartPoint[];
  /** What each bar is split into, largest first, with what each comes to over all of them. */
  parts?: { key: string; label: string; formatted: string }[];
  /**
   * The aggregation over every matching row, each row once: not the sum of the series, which counts a
   * multi-select row once per option and leaves out what a line chart trims.
   */
  total: number;
  formattedTotal: string;
  /** What the total is: "Total", "Average", "Lowest" or "Highest". Nothing for percentages, which do not add up. */
  totalWord?: string;
  /** The values a line is drawn between. A total or a count is measured from 0; an average, lowest or highest is not. */
  scale: {
    low: number;
    high: number;
    /** Where a line's ground is: 0, or a little under the lowest when that is far from 0. */
    from: number;
    /** What a full bar stands for, when that is not the longest of them. */
    whole?: number;
  };
  /** Whether the values add up, so 0 is where they start. */
  adds: boolean;
  /** Whether the groups have an order along a line: dates, hours, numbers. Kinds of things have none. */
  upright: boolean;
  /** Dates or names to write under a line. */
  marks: { at: number; label: string }[];
  /** What a reader has to know to read the drawing right. */
  key?: string;
  /** Set when the points are dates one after the other, with none left out. */
  time?: {
    grain: DateGrain;
    /** How far along today is, from 0 to 1. */
    until: number;
    /** The same time before, date for date. */
    before?: number[];
    /** The last date is not over, so its total is still on its way up. */
    filling?: true;
  };
  target?: TargetData;
  note?: string;
  unit?: string;
  /** Each point says how many rows there are, so each row can be a dot. */
  counts: boolean;
};

/** The most groups a chart draws; the rest fold into "Other" (a line and a run of dates keep the latest instead). */
export const MAX_CHART_GROUPS = 10;
export const MAX_DONUT_GROUPS = 6;
/** The most dates a chart draws: a month of days, half a year of weeks or a year of months. */
const CHART_DATES = { day: 32, week: 27, month: 12 } as const;
type ChartGrain = keyof typeof CHART_DATES;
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

const grainBefore = (key: string, grain: ChartGrain) =>
  grain === 'month' ? addDays(`${key}-01`, -1).slice(0, 7) : addDays(key, grain === 'week' ? -7 : -1);

/**
 * The keys of the dates a chart draws, oldest first, up to the most it holds. For a total or a count a date with no
 * rows is a real 0 and is drawn, up to today when the window ends today. For an average there is nothing to draw there.
 */
function chartDates(keys: string[], grain: ChartGrain, countsGaps: boolean, today: string | undefined): string[] {
  const most = CHART_DATES[grain];
  if (!keys.length || !countsGaps) return keys.slice(-most);
  const last = keys[keys.length - 1];
  const now = today && grainKey(today, grain);
  const out: string[] = [];
  for (let key = now && now > last ? now : last; key >= keys[0] && out.length < most; key = grainBefore(key, grain)) out.unshift(key);
  return out;
}

/** How finely a chart draws dates: by the window its filter keeps, so it never has more points than it can show. */
function chartGrain(block: ChartBlock): ChartGrain {
  const days = windowOf(block.filter, block.groupByPropertyId)?.days ?? Infinity;
  const limits = GRAIN_DAYS[block.chartType === 'line' ? 'line' : 'bar'];
  return days <= limits.day ? 'day' : days <= limits.week ? 'week' : 'month';
}

/** How many days of columns stand side by side before they are weeks. */
const COLUMN_DAYS = 31;
/** The dates a chart goes through, one after the other, when it is over a stretch of time. */
function chartTime(block: ChartBlock, ctx: ResolveContext): { over: UiOver; stretch: Stretch; grain: DateGrain } | undefined {
  const over = block.over ?? (block.chartType === 'weeks' ? { propertyId: block.groupByPropertyId, last: 26, unit: 'week' as const } : undefined);
  if (!over || over.propertyId !== block.groupByPropertyId || block.chartType === 'donut' || block.grain === 'hour' || block.grain === 'weekday') return undefined;
  const whole = stretchOf(over, ctx.today);
  // A dot for each day, up to today: there is nothing to say of the days to come.
  if (block.chartType === 'weeks') return { over, stretch: { ...whole, to: whole.to < ctx.today ? whole.to : ctx.today }, grain: 'day' };
  const long = daysBetween(whole.from, whole.to) >= COLUMN_DAYS;
  // Every reading is a dot of its own in a trend, for as long as there is room for them.
  const usual = block.chartType === 'trend' && daysBetween(whole.from, whole.to) < 200 ? 'day' : grainFor(whole);
  const grain = block.grain ?? (block.chartType === 'bar' && long && usual === 'day' ? 'week' : usual);
  return { over, stretch: whole, grain };
}

/** Only bars that add up have parts. */
const isSplit = (block: ChartBlock) => !!block.splitByPropertyId && block.chartType === 'bar' && !block.running && ['sum', 'count'].includes(block.aggregation);

const chartAsks = (block: ChartBlock, ctx: ResolveContext): UiAsk[] => {
  const time = chartTime(block, ctx);
  // As many colours as a donut has.
  const split = isSplit(block) && { split: { propertyId: block.splitByPropertyId!, most: MAX_DONUT_GROUPS } };
  const measures = [{ aggregation: block.aggregation, propertyId: block.valuePropertyId }];
  if (time) {
    const { over, stretch, grain } = time;
    const by = { propertyId: block.groupByPropertyId, grain, dates: MAX_DATES, ...split };
    const ask = (days: Stretch) => ({ databaseId: block.databaseId, filter: during(block.filter, over, days), measures });
    if (block.chartType === 'weeks') return [{ ...ask(stretch), by }];
    return [{ ...ask(stretch), by }, ask(soFarBefore(over, ctx.today)), ...(block.chartType === 'line' ? [{ ...ask(stretchBefore(over, ctx.today)), by }] : [])];
  }
  const grain = block.grain ?? chartGrain(block);
  const donut = block.chartType === 'donut';
  return [
    {
      databaseId: block.databaseId,
      filter: during(block.filter, block.over, block.over && stretchOf(block.over, ctx.today)),
      measures,
      by: {
        propertyId: block.groupByPropertyId,
        grain: donut ? 'month' : grain,
        // A donut has five series colours and a neutral "Other"; bars and lines carry more.
        most: donut ? MAX_DONUT_GROUPS : MAX_CHART_GROUPS,
        dates: donut ? undefined : grain in CHART_DATES ? CHART_DATES[grain as ChartGrain] : MAX_CHART_GROUPS * 3,
        ...split,
      },
    },
  ];
};

/** Each date of a stretch, with the ones nothing was entered on between their neighbours. */
function timePoints(keys: string[], groups: UiAnswer['groups'], adds: boolean, running: boolean): { value: number; none?: true }[] {
  const found = new Map((groups ?? []).map((g) => [g.key, g.values[0] ?? null]));
  const raw = keys.map((key) => found.get(key) ?? (adds ? 0 : null));
  if (running) {
    let sum = 0;
    return raw.map((v) => ({ value: (sum += v ?? 0) }));
  }
  const known = raw.flatMap((v, i) => (v === null ? [] : [i]));
  let next = 0;
  return raw.map((v, i) => {
    if (v !== null) return { value: v };
    while (next < known.length && known[next] < i) next += 1;
    const [a, b] = [known[next - 1] ?? known[next], known[next] ?? known[next - 1]];
    if (a === undefined) return { value: 0, none: true };
    return { value: raw[a]! + (a === b ? 0 : ((raw[b]! - raw[a]!) * (i - a)) / (b - a)), none: true };
  });
}

export function resolveChart(block: ChartBlock, source: UiDataSource, ctx: ResolveContext): Resolved<ChartData> {
  const [b, named] = bind(block, source);
  const groupBy = named.one('groupByPropertyId');
  const valueProperty = named.one('valuePropertyId');
  const splitBy = named.one('splitByPropertyId');
  if (groupBy && ['line', 'weeks', 'trend'].includes(block.chartType) && block.over?.propertyId === block.groupByPropertyId)
    b.property(groupBy.id, ['groupByPropertyId'], 'Group by', 'date');
  else if (groupBy && (block.chartType === 'weeks' || block.chartType === 'trend')) b.property(groupBy.id, ['groupByPropertyId'], 'Group by', 'date');
  return b.done(ctx, chartAsks(block, ctx), (db, answers) => {
    const [answer] = answers;
    const format = block.aggregation === 'count' ? 'number' : block.format;
    const adds = block.aggregation === 'count' || block.aggregation === 'sum';
    const time = chartTime(block, ctx);
    const rawTotal = figure(answer);
    const total = rawTotal != null && Number.isFinite(rawTotal) ? rawTotal : 0;
    const drawn = time ? timeSeries(block, time, answers, format, adds, ctx) : { series: groupSeries(block, groupBy!, db, answer, format, adds, ctx) };
    const parts = splitBy && isSplit(block) ? partsOf(drawn.series, answer, splitBy, db, (value) => figureText(block.aggregation, value, format, ctx)) : undefined;
    const values = drawn.series.map((p) => p.value);
    const low = values.reduce((m, v) => Math.min(m, v), adds ? 0 : Infinity);
    const high = values.reduce((m, v) => Math.max(m, v), adds ? 0 : -Infinity);
    const target = targetOf(block.target, rawTotal, format, ctx.locale);
    const before = drawn.time?.before ?? [];
    const from = block.chartType === 'line' ? groundOf([...values, ...before, ...(target ? [target.value] : [])], adds) : 0;
    const upright = !!time || [...DATES, ...NUMERIC].includes(resultType(groupBy!));
    // Beside a target, or the whole of a percentage, a bar says how far along it is. Otherwise the longest is full.
    const whole = block.chartType !== 'bar' || upright ? undefined : (target?.value ?? (format === 'percent' ? 1 : undefined));
    const short = target && !parts && block.chartType === 'bar' && upright && values.some((v) => misses(target, v));
    const key = [
      before.length > 0 && `The thin line is ${beforeWords(time!.over).replace(/ by now$/, '')}.`,
      drawn.time?.filling && `${{ day: 'Today', week: 'This week', month: 'This month', year: 'This year' }[drawn.time.grain]} is still filling up.`,
      from !== 0 && `The hill starts at ${shortValue(from, format, ctx.locale)}, not at 0.`,
      whole && target && high <= whole && `A full bar is ${target.label}.`,
      short && `Grey ones ${target.limit ? 'went over' : 'fall short of'} ${target.label}.`,
    ].filter(Boolean);
    return {
      title: block.title,
      databaseName: db.name,
      chartType: block.chartType,
      groupName: groupBy!.name,
      valueName: valueProperty?.name ?? 'Rows',
      ...drawn,
      ...parts,
      total,
      formattedTotal: figureText(block.aggregation, rawTotal, format, ctx),
      totalWord: adds && format === 'percent' ? undefined : AGGREGATION_WORD[block.aggregation],
      scale: { low, high, from, ...(whole && { whole }) },
      adds,
      upright,
      marks: drawn.time ? marksOf(drawn.series.map((p) => p.key), drawn.time.grain) : marksUnder(drawn.series),
      key: key.join(' ') || undefined,
      target,
      note: time && chartNote(block, target, comparison(rawTotal, answers[1], time.over, format, ctx.locale)),
      unit: block.unit,
      counts: block.aggregation === 'count' && !block.running,
    };
  });
}

/** The bars with their parts in them. Undefined when there is only one part, which says nothing. */
function partsOf(series: ChartPoint[], answer: UiAnswer, by: UiProperty, db: UiDatabaseInfo, say: (value: number) => string): Pick<ChartData, 'series' | 'parts'> | undefined {
  const keys = answer.splits ?? [];
  if (keys.length < 2) return undefined;
  const found = new Map((answer.groups ?? []).map((g) => [g.key, g.parts]));
  const of = (key: string) => keys.map((_, i) => found.get(key)?.[i] ?? 0);
  return {
    series: series.map((p) => ({ ...p, parts: of(p.key).map((value) => ({ value, formatted: say(value) })) })),
    parts: keys.map((key, i) => ({ key, label: groupFace(key, by, db, 'month').label, formatted: say(series.reduce((sum, p) => sum + of(p.key)[i], 0)) })),
  };
}

/** Up to six names spread along a line that has no dates. */
function marksUnder(series: ChartPoint[]) {
  const step = Math.ceil(series.length / 6);
  return series.flatMap((p, at) => (at % step ? [] : [{ at, label: p.short }]));
}

/** Whether a figure falls short of a target, or goes over a limit. */
export const misses = ({ value, limit }: Pick<TargetData, 'value' | 'limit'>, figure: number) => (limit ? figure > value : figure < value);

/** How a chart's figure stands: against its target when it runs up to one, else beside the same time before. */
function chartNote(block: ChartBlock, target: TargetData | undefined, beside: string | undefined): string | undefined {
  if (!block.running || !target) return beside;
  const what = target.limit ? 'the limit' : 'the target';
  if (target.words === 'Reached') return `On ${what}`;
  if (target.words.endsWith('left')) return `${target.words} of ${target.label}`;
  return target.words.endsWith('over') ? `${target.words} ${what}` : `${target.words} to ${what}`;
}

function timeSeries(
  block: ChartBlock,
  { over, stretch, grain }: NonNullable<ReturnType<typeof chartTime>>,
  [answer, , then]: UiAnswer[],
  format: UiValueFormat,
  adds: boolean,
  ctx: ResolveContext,
): Pick<ChartData, 'series' | 'time'> {
  const running = !!block.running && adds;
  const all = keysOf(stretch, grain);
  // Before the first reading ever there is nothing to draw an average of, and a flat line there would say there was.
  const first = adds || then?.matched || block.chartType === 'weeks' ? 0 : all.findIndex((key) => answer.groups?.some((g) => g.key === key && g.values[0] != null));
  const keys = all.slice(Math.max(0, Math.min(first, all.length - 2)));
  const series = timePoints(keys, answer.groups, adds, running).map(({ value, none }, i): ChartPoint => {
    const at = daysBetween('1970-01-01', dayOfKey(keys[i]));
    return { key: keys[i], label: grainLabel(keys[i], grain), short: shortLabel(keys[i], grain), value, formatted: none ? 'Nothing entered' : figureText(block.aggregation, value, format, ctx), at, ...(none && { none }) };
  });
  const before = then?.matched ? timePoints(keysOf(stretchBefore(over, ctx.today), grain), then.groups, adds, running).map((p) => p.value) : undefined;
  const now = keys.indexOf(grainKey(ctx.today, grain)!);
  // What adds up is short of itself until its date is over. Drawn as the others are, it would look like a fall.
  const filling = block.chartType === 'line' && adds && !running && now > 0;
  return {
    series,
    time: { grain, until: now < 0 || keys.length < 2 ? 1 : (filling ? now - 1 : now) / (keys.length - 1), before: before?.slice(0, keys.length), ...(filling && { filling }) },
  };
}

function groupSeries(block: ChartBlock, groupBy: UiProperty, db: UiDatabaseInfo, answer: UiAnswer, format: UiValueFormat, adds: boolean, ctx: ResolveContext): ChartPoint[] {
  const line = block.chartType === 'line' || block.chartType === 'trend';
  const steady = block.grain === 'hour' || block.grain === 'weekday';
  const dates = block.chartType !== 'donut' && !steady && DATES.includes(resultType(groupBy));
  const grain = block.grain ?? chartGrain(block);
  const found = new Map((answer.groups ?? []).map((g) => [g.key, g.values[0] ?? null]));
  let keys = [...found.keys()];
  if (dates) {
    const today = windowOf(block.filter, groupBy.id)?.endsToday ? ctx.today : undefined;
    const undated = keys.filter((k) => k === EMPTY_GROUP && !line);
    const dated = keys.filter((k) => k !== EMPTY_GROUP);
    keys = [...(grain in CHART_DATES ? chartDates(dated, grain as ChartGrain, adds, today) : dated), ...undated];
  } else {
    // A line is drawn over every option in its order, so one with no rows is a point too. So is every day of the week.
    const options = steady && block.grain === 'weekday' ? ['1', '2', '3', '4', '5', '6', '7'] : line ? (groupBy.settings?.options ?? []).map((o) => o.id) : [];
    if (options.length <= MAX_CHART_GROUPS) keys = [...new Set([...options, ...keys])];
    if (line || steady) keys = keys.filter((k) => k !== EMPTY_GROUP && k !== OTHER_GROUP);
  }
  const faces = keys.map((key) => ({ key, ...groupFace(key, groupBy, db, block.chartType === 'donut' ? 'month' : grain) }));
  // Kinds of things have no order of their own, so the largest is first. A status has one, and so has a number.
  const ranked = !line && !steady && groupBy.type !== 'status' && !NUMERIC.includes(resultType(groupBy));
  const size = (key: string) => found.get(key) ?? 0;
  const rest = (key: string) => Number(key === EMPTY_GROUP) + 2 * Number(key === OTHER_GROUP);
  if (!dates && ranked) faces.sort((a, b) => rest(a.key) - rest(b.key) || size(b.key) - size(a.key));
  else if (!dates) faces.sort((a, b) => (a.order === b.order ? 0 : a.order - b.order));
  return faces.flatMap(({ key, label }): ChartPoint[] => {
    const raw = found.has(key) ? found.get(key)! : adds ? 0 : null;
    // A line has no point where there is nothing to average: a 0 there would be a fall that never happened.
    if (raw == null && line) return [];
    const value = raw != null && Number.isFinite(raw) ? raw : 0;
    const at = dates && key !== EMPTY_GROUP ? daysBetween('1970-01-01', dayOfKey(key)) : undefined;
    const short = at !== undefined || steady ? shortLabel(key, grain) : label;
    return [{ key, label, short, value, formatted: figureText(block.aggregation, raw, format, ctx), ...(at !== undefined && { at }) }];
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
  /** Some reads are still on their way. */
  loading: boolean;
};

const widgetAsk = (binding: Exclude<UiWidgetBinding, { kind: 'value' }>): UiAsk =>
  binding.kind === 'aggregate'
    ? { databaseId: binding.databaseId, filter: binding.filter, measures: [{ aggregation: binding.aggregation, propertyId: binding.propertyId }] }
    : {
        databaseId: binding.databaseId,
        filter: binding.filter,
        rows: { propertyIds: binding.propertyIds, sort: binding.sort, limit: binding.limit ?? 200 },
      };

const bindingOf = (bindings: Record<string, UiWidgetBinding>, read: { key: string; kind: string }) => {
  const binding = Object.prototype.hasOwnProperty.call(bindings, read.key) ? bindings[read.key] : undefined;
  return binding?.kind === read.kind ? binding : undefined;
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
  const out: WidgetReads = { reads: Object.create(null) as Record<string, WidgetReadPayload | null>, broken: [], deliveredRowIds: new Map(), undeclared: [], loading: false };
  for (const key of Object.keys(bindings)) if (!manifest.reads.some((r) => r.key === key)) out.undeclared.push(key);
  for (const read of manifest.reads) {
    const binding = bindingOf(bindings, read);
    out.reads[read.key] = null;
    if (!binding) continue;
    if (binding.kind === 'value') {
      out.reads[read.key] = { kind: 'value', value: binding.unconfirmed ? null : binding.value };
      continue;
    }
    const path: BindingPath = ['bindings', read.key];
    const b = new Binder(blockId, source, binding.databaseId);
    if (b.broken.length) b.broken[0].path = [...path, 'databaseId'];
    if (binding.kind === 'aggregate') {
      if (binding.propertyId)
        b.property(binding.propertyId, [...path, 'propertyId'], `${read.key} value`, binding.aggregation === 'count' ? 'any' : 'number');
      b.filter(binding.filter, [...path, 'filter']);
      const r = b.done(ctx, [widgetAsk(binding)], (_, [answer]) => {
        const value = figure(answer);
        return { kind: 'aggregate' as const, value, formatted: formatValue(value, binding.aggregation === 'count' ? 'number' : (binding.format ?? 'number'), ctx.locale), rowCount: answer.matched };
      });
      if (r.status === 'ok') out.reads[read.key] = r.data;
      else if (r.status === 'broken') out.broken.push(...r.broken);
      else out.loading = true;
      continue;
    }
    const props = binding.propertyIds
      .map((pid, i) => b.property(pid, [...path, 'propertyIds', i], `${read.key} column`, 'any', true, binding.propertyIds))
      .filter((p): p is UiProperty => !!p);
    b.filter(binding.filter, [...path, 'filter']);
    binding.sort?.forEach((s, i) => b.property(s.propertyId, [...path, 'sort', i, 'propertyId'], 'Sort', 'any', false));
    const r = b.done(ctx, [widgetAsk(binding)], (db, [answer]): WidgetRowsPayload => {
      const rows = answer.rows ?? [];
      return {
        kind: 'rows',
        database: { id: db.id, name: db.name },
        columns: props.map((p) => ({ propertyId: p.id, name: p.name, type: p.type })),
        rows: rows.map((row) => ({
          id: row.id,
          values: Object.fromEntries(props.map((p) => [p.id, row.values[p.id] ?? null])),
          text: Object.fromEntries(props.map((p) => [p.id, cellText(row.values[p.id], p, db, ctx.locale)])),
        })),
        total: answer.matched,
      };
    });
    if (r.status === 'ok') {
      out.reads[read.key] = r.data;
      let ids = out.deliveredRowIds.get(binding.databaseId);
      if (!ids) out.deliveredRowIds.set(binding.databaseId, (ids = new Set()));
      for (const row of r.data.rows) ids.add(row.id);
    } else if (r.status === 'broken') out.broken.push(...r.broken);
    else out.loading = true;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// The whole page

/**
 * Every question a block and the blocks inside it ask, so a page can ask them all at once. A tab's own are left out:
 * it asks when it is opened.
 */
export function asksOf(block: UiBlock, ctx: ResolveContext, widgets: readonly UiWidgetDefinitionV1[] = []): UiAsk[] {
  switch (block.type) {
    case 'grid':
    case 'stack':
    case 'section':
      return block.children.flatMap((b) => asksOf(b, ctx, widgets));
    // Until a viewer chooses something, its blocks ask what they would ask anywhere.
    case 'filter_group':
      return [{ databaseId: block.databaseId }, ...block.children.flatMap((b) => asksOf(b, ctx, widgets))];
    case 'kpi_card':
      return kpiAsks(block, ctx);
    case 'data_table':
      return tableAsks(block);
    case 'board_view':
      return boardAsks(block);
    case 'calendar_view':
      return calendarAsks(block, ctx);
    case 'chart_block':
      return chartAsks(block, ctx);
    case 'list_view':
      return listAsks(block);
    case 'gallery_view':
      return galleryAsks(block);
    case 'time_view':
      return timeAsks(block, ctx);
    case 'log_block':
      return logAsks(block, ctx.today);
    case 'factors_block':
      return factorsAsks(block);
    case 'embedded_widget': {
      const manifest = findWidgetDefinition(widgets, block)?.manifest;
      const reads = (manifest?.reads ?? []).flatMap((read) => {
        const binding = bindingOf(block.bindings, read);
        return binding && binding.kind !== 'value' ? [widgetAsk(binding)] : [];
      });
      // What a widget may change is named before the person says yes to it.
      const writes = (manifest?.allowedActions ?? []).flatMap((a) => (a.type === 'open_url' ? [] : [{ databaseId: a.databaseId }]));
      return [...reads, ...writes];
    }
    // Nothing to work out, only what the database and its properties are called.
    case 'action_button':
      return block.action.type === 'open_url' ? [] : [{ databaseId: block.action.databaseId }];
    case 'tabs':
      return [];
  }
}

/** The same block, and those inside it, looking only at the rows of a database that a filter keeps. */
export function narrowed(block: UiBlock, databaseId: string, filter: UiFilter): UiBlock {
  const within = (b: UiBlock) => narrowed(b, databaseId, filter);
  if (block.type === 'tabs') return { ...block, tabs: block.tabs.map((t) => ({ ...t, children: t.children.map(within) })) };
  if ('children' in block) return { ...block, children: block.children.map(within) };
  if (!('databaseId' in block) || block.databaseId !== databaseId || block.type === 'log_block') return block;
  return { ...block, filter: both(block.filter, filter) };
}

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
    case 'list_view':
      return resolveList(block, source, ctx);
    case 'gallery_view':
      return resolveGallery(block, source, ctx);
    case 'time_view':
      return resolveTimes(block, source, ctx);
    case 'log_block':
      return resolveLog(block, source, ctx);
    case 'factors_block':
      return resolveFactors(block, source, ctx);
    case 'filter_group':
      return bind(block, source)[0].done(ctx, [], () => null);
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
    if (!r || r.status === 'loading') return;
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
  for (const { path, field, within } of slotsOf(block)) {
    const value = within[field.name];
    if (field.is === 'property') out.push(path);
    else if (field.is === 'properties') (value as string[]).forEach((_, i) => out.push([...path, i]));
    else if (field.is === 'sort') sortSlots(value as UiSort[], path, out);
    else filterSlots(value as UiFilter, path, out);
  }
  if (block.type !== 'embedded_widget') return out;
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
