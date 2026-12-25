/**
 * The blocks that show rows themselves: a list, a gallery, the day as a clock, today's row to fill in, and what goes
 * together. As in resolve.ts, each says what it asks and then turns the answers into what to draw.
 */
import { characters, initial } from '@/print/app/initial';
import { filled } from './adds';
import { MAX_ROWS, both, matchesFilter, textOf, type UiAsk, type UiDataSource } from './answers';
import { bind, type Resolved } from './binder';
import { DRAWINGS } from './grammar';
import type { FactorsBlock, GalleryViewBlock, ListViewBlock, LogBlock, TimeViewBlock, UiCellValue, UiFilter, UiPress, UiTimes, UiValueFormat } from './schema';
import { within } from './stretch';
import {
  addDays,
  cellText,
  daysBetween,
  fieldOf,
  formatValue,
  kindOf,
  propertyFormat,
  shortValue,
  tagsOf,
  timeOf,
  toDay,
  toMoment,
  type ResolveContext,
  type UiDatabaseInfo,
  type UiField,
  type UiProperty,
  type UiRow,
} from './values';

const once = (ids: (string | undefined)[]) => [...new Set(ids.flatMap((id) => id ?? []))];

// ---------------------------------------------------------------------------------------------------------
// A button on a row

/** What a row's button writes, and what was there, to put it back. `done` when the row says so already. */
export type RowPress = { label: string; values: Record<string, UiCellValue>; before: Record<string, UiCellValue>; done: boolean };

/** The columns a button writes. They are read with the row, for what was in them. */
export const pressIds = (press: UiPress | undefined) => Object.keys(press?.values ?? {});

/** Undefined where there is no button, or a column it writes is gone. */
export function pressOn(press: UiPress | undefined, row: UiRow, db: UiDatabaseInfo, ctx: ResolveContext): RowPress | undefined {
  if (!press || !pressIds(press).every((id) => db.properties.some((p) => p.id === id))) return undefined;
  const values = filled(press.values, ctx.today);
  const before = Object.fromEntries(Object.keys(values).map((id) => [id, row.values[id] ?? null]));
  const said = (v: UiCellValue) => (v === false ? '' : (v && typeof v === 'object' && !Array.isArray(v) && toDay(v, ctx.timeZone)) || textOf(v));
  return { label: press.label, values, before, done: Object.entries(values).every(([id, v]) => said(v) === said(before[id])) };
}

// ---------------------------------------------------------------------------------------------------------
// Rows on lines

/** A row on a line: words under its name, and its other details across from it. */
export type ListRow = { id: string; title: string; under: string; ends: UiField[]; press?: RowPress };
export type ListData = { title?: string; databaseName: string; rows: ListRow[]; count: number; empty: string };

export const listAsks = (block: ListViewBlock): UiAsk[] => [
  {
    databaseId: block.databaseId,
    filter: block.filter,
    rows: { propertyIds: once([...(block.propertyIds ?? []), ...pressIds(block.press)]), sort: block.sort, limit: block.limit ?? 10 },
  },
];

const emptyWords = (block: { empty?: string }, db: UiDatabaseInfo) => block.empty ?? (db.rowCount ? 'No rows match.' : 'No rows yet.');

export function resolveList(block: ListViewBlock, source: UiDataSource, ctx: ResolveContext): Resolved<ListData> {
  const [b, named] = bind(block, source);
  const shown = named.each('propertyIds').filter((p) => p.type !== 'title');
  return b.done(ctx, listAsks(block), (db, [answer]) => {
    const rows = answer.rows ?? [];
    // Words stand under the name, and so do tags when a row has many of them.
    const many = (p: UiProperty) => p.type === 'multi_select' && rows.some((r) => (tagsOf(r.values[p.id], p)?.length ?? 0) > 2);
    const under = new Set(shown.filter((p) => kindOf(p) === 'words' || many(p)));
    return {
      title: block.title,
      databaseName: db.name,
      count: answer.matched,
      empty: emptyWords(block, db),
      rows: rows.map((r) => ({
        id: r.id,
        title: r.title || 'Untitled',
        under: [...under].flatMap((p) => cellText(r.values[p.id], p, db, ctx.locale) || []).join(', '),
        ends: shown.flatMap((p) => (under.has(p) ? [] : [fieldOf(r.values[p.id], p, db, ctx)])).filter((f) => f.text),
        press: pressOn(block.press, r, db, ctx),
      })),
    };
  });
}

// ---------------------------------------------------------------------------------------------------------
// Printed cards

export type GalleryCard = { id: string; title: string; captions: string[]; drawing: string; colour?: string; rating?: number | null };
export type GalleryData = { title?: string; databaseName: string; cards: GalleryCard[]; count: number; empty: string; rated: boolean };

export const galleryAsks = (block: GalleryViewBlock): UiAsk[] => [
  {
    databaseId: block.databaseId,
    filter: block.filter,
    rows: {
      propertyIds: once([...(block.captionPropertyIds ?? []), block.drawingPropertyId, block.colourPropertyId, block.ratingPropertyId]),
      sort: block.sort,
      limit: block.limit ?? 24,
    },
  },
];

const HEX = /^#[0-9a-f]{6}$/i;
/** What to draw for a row: a drawing by its name, one character, or else the first letter of the row's own name. */
export function drawingFor(text: string, title: string): string {
  const named = text.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(DRAWINGS, named)) return named;
  const [only, ...more] = characters(text.trim());
  return (only && !more.length ? only : initial(title)) || '?';
}

export function resolveGallery(block: GalleryViewBlock, source: UiDataSource, ctx: ResolveContext): Resolved<GalleryData> {
  const [b, named] = bind(block, source);
  const captions = named.each('captionPropertyIds');
  const [drawing, colour, rating] = ['drawingPropertyId', 'colourPropertyId', 'ratingPropertyId'].map(named.one);
  return b.done(ctx, galleryAsks(block), (db, [answer]) => ({
    title: block.title,
    databaseName: db.name,
    count: answer.matched,
    empty: emptyWords(block, db),
    rated: !!rating,
    cards: (answer.rows ?? []).map((r) => {
      const title = r.title || 'Untitled';
      const says = colour ? cellText(r.values[colour.id], colour, db, ctx.locale).trim() : '';
      const stars = rating ? r.values[rating.id] : undefined;
      return {
        id: r.id,
        title,
        captions: captions.flatMap((p) => cellText(r.values[p.id], p, db, ctx.locale) || []),
        drawing: drawingFor(drawing ? cellText(r.values[drawing.id], drawing, db, ctx.locale) : '', title),
        colour: HEX.test(says) ? says : colour ? tagsOf(r.values[colour.id], colour)?.[0]?.color : undefined,
        rating: typeof stars === 'number' ? stars : null,
      };
    }),
  }));
}

// ---------------------------------------------------------------------------------------------------------
// Things with a time

/** Something that goes on from one minute to another, counted from midnight of the day it is shown on. */
export type Spell = { id: string; databaseId: string; title: string; from: number; to: number; kind: number; says: string };
/** Something that happens at a minute. */
export type TimeMark = { id: string; databaseId: string; title: string; at: number; says: string };
export type TimeData = {
  title?: string;
  databaseName: string;
  /** The names of the kinds, the first being drawn in the app's own colour. */
  kinds: string[];
  days: { day: string; spells: Spell[]; marks: TimeMark[] }[];
  /** Minutes of the first kind on the day, or the average of the days. */
  main: { value: number; formatted: string; name: string } | null;
  target?: { from: number; to: number };
};

const DAY = 1440;
export const TIME_DAYS = 30;
const minuteOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/** The tables a clock reads: the block's own, and any others beside it. */
const timesOf = (block: TimeViewBlock): UiTimes[] => [block, ...(block.also ?? [])];

export const timeAsks = (block: TimeViewBlock, ctx: ResolveContext, day = ctx.today): UiAsk[] => {
  const back = block.shows === 'day' ? 1 : (block.days ?? TIME_DAYS);
  return timesOf(block).map(({ databaseId, datePropertyId, kindPropertyId, filter }) => ({
    databaseId,
    // A night begins on the evening before the day it ends on.
    filter: both(filter, within(datePropertyId, { from: addDays(day, -back), to: day })),
    rows: { propertyIds: once([datePropertyId, kindPropertyId]), sort: [{ propertyId: datePropertyId, direction: 'asc' }], limit: MAX_ROWS },
  }));
};

/** When a row begins and ends, in minutes from midnight of `day`. */
export function minutesOn(value: UiCellValue | undefined, day: string, zone: string | undefined): { from: number; to?: number } | null {
  const start = toMoment(value, zone);
  if (start?.minute === undefined) return null;
  const from = daysBetween(day, start.day) * DAY + start.minute;
  const end = value && typeof value === 'object' && !Array.isArray(value) && value.end ? toMoment(value.end, zone) : null;
  if (end?.minute === undefined) return { from };
  const to = daysBetween(day, end.day) * DAY + end.minute;
  return to > from ? { from, to } : { from };
}

export function resolveTimes(block: TimeViewBlock, source: UiDataSource, ctx: ResolveContext, day = ctx.today): Resolved<TimeData> {
  const [b, named] = bind(block, source);
  // Another table that is gone leaves the day without it.
  const read = timesOf(block).flatMap((times, i) => (i === 0 || source.getDatabase(times.databaseId) || source.isPending?.(times.databaseId) ? [{ times, i }] : []));
  const asks = timeAsks(block, ctx, day);
  return b.done(ctx, read.map(({ i }) => asks[i]), (db, answers) => {
    const kinds: string[] = [];
    const count = block.shows === 'day' ? 1 : (block.days ?? TIME_DAYS);
    const days = Array.from({ length: count }, (_, i) => ({ day: addDays(day, i + 1 - count), spells: [] as Spell[], marks: [] as TimeMark[] }));
    read.forEach(({ times: { databaseId, name }, i }, k) => {
      const from = source.getDatabase(databaseId);
      const at = i ? `also.${i - 1}.` : '';
      const [date, kind] = [named.one(`${at}datePropertyId`), named.one(`${at}kindPropertyId`)];
      if (!from || !date) return;
      const rows = answers[k].rows ?? [];
      const saidOf = (r: UiRow) => (kind && cellText(r.values[kind.id], kind, from, ctx.locale)) || name || date.name;
      const said = new Set(rows.map(saidOf));
      for (const known of [...(kind?.settings?.options?.map((o) => o.name) ?? []), ...said]) if (said.has(known) && !kinds.includes(known)) kinds.push(known);
      for (const r of rows) {
        const title = (kind || !name ? r.title : '') || saidOf(r);
        const it = { id: r.id, databaseId, title };
        for (const d of days) {
          const when = minutesOn(r.values[date.id], d.day, ctx.timeZone);
          if (!when) continue;
          if (when.to === undefined) {
            if (when.from >= 0 && when.from < DAY) d.marks.push({ ...it, at: when.from, says: `At ${timeOf(when.from)}` });
          } else if (when.to > 0 && when.to <= DAY) {
            // It belongs to the day it ends on.
            d.spells.push({ ...it, from: when.from, to: when.to, kind: kinds.indexOf(saidOf(r)), says: `${timeOf(when.from)} to ${timeOf(when.to)}, ${formatValue(when.to - when.from, 'duration')}` });
          }
        }
      }
    });
    const sums = days.flatMap((d) => {
      const first = d.spells.filter((s) => s.kind === 0);
      return first.length ? [first.reduce((t, s) => t + s.to - s.from, 0)] : [];
    });
    const value = sums.reduce((a, b) => a + b, 0) / (sums.length || 1);
    return {
      title: block.title,
      databaseName: db.name,
      kinds,
      days,
      main: sums.length ? { value, formatted: formatValue(value, 'duration'), name: kinds[0] } : null,
      target: block.target && { from: minuteOf(block.target.from), to: minuteOf(block.target.to) },
    };
  });
}

// ---------------------------------------------------------------------------------------------------------
// Today's row

export type LogEntry = {
  propertyId: string;
  label: string;
  /** How it is filled in: a number with buttons, one or more of the options, a tick, from when to when, or words. */
  how: 'number' | 'one' | 'many' | 'tick' | 'times' | 'words';
  value: UiCellValue;
  /** A value as the block says it, for one that has just been entered too. */
  say: (value: UiCellValue) => string;
  most?: number;
  step: number;
  unit?: string;
  options: { id: string; name: string }[];
};
export type LogData = {
  title?: string;
  databaseName: string;
  rowId?: string;
  /** The property a new row's name goes in. */
  titleId?: string;
  entries: LogEntry[];
};

const HOW: Record<string, LogEntry['how']> = { number: 'number', select: 'one', status: 'one', multi_select: 'many', checkbox: 'tick', date: 'times' };
/** Worked out by KRNL, or not a thing to type here. */
const NOT_LOGGED = ['formula', 'rollup', 'relation', 'files', 'person', 'created_time', 'created_by', 'edited_time', 'edited_by', 'unique_id'];

export const logAsks = (block: LogBlock, day: string): UiAsk[] => [
  {
    databaseId: block.databaseId,
    filter: within(block.datePropertyId, { from: day, to: day }),
    rows: { propertyIds: once(block.entries.map((e) => e.propertyId)), limit: 1 },
  },
];

export function resolveLog(block: LogBlock, source: UiDataSource, ctx: ResolveContext, day = ctx.today): Resolved<LogData> {
  const [b, named] = bind(block, source);
  return b.done(ctx, logAsks(block, day), (db, [answer]) => {
    const row = answer.rows?.[0];
    return {
      title: block.title,
      databaseName: db.name,
      rowId: row?.id,
      titleId: db.properties.find((p) => p.type === 'title')?.id,
      entries: block.entries.flatMap((entry, i): LogEntry[] => {
        const p = named.one(`entries.${i}.propertyId`);
        if (!p || NOT_LOGGED.includes(p.type) || p.id === block.datePropertyId) return [];
        const value = row?.values[p.id] ?? null;
        const how = HOW[p.type] ?? 'words';
        const say = (v: UiCellValue) => {
          if (how === 'times') {
            const at = minutesOn(v, day, ctx.timeZone);
            return at?.to === undefined ? '' : formatValue(at.to - at.from, 'duration');
          }
          const text = v === null ? '' : cellText(v, p, db, ctx.locale);
          if (!text || !entry.unit || typeof v !== 'number') return text;
          // Minutes are said as hours when that is the unit.
          return entry.unit === 'min' ? formatValue(v, 'duration') : `${text} ${entry.unit}`;
        };
        return [
          {
            propertyId: p.id,
            label: entry.label ?? p.name,
            how,
            value,
            say,
            most: entry.most,
            step: entry.step ?? 1,
            unit: entry.unit,
            options: (p.settings?.options ?? []).map(({ id, name }) => ({ id, name })),
          },
        ];
      }),
    };
  });
}

// ---------------------------------------------------------------------------------------------------------
// What goes together

export type Factor = { say: string; yes: number; no: number; gap: string; more: boolean; same: boolean; days: [number, number] };
export type FactorsData = { title?: string; databaseName: string; valueName: string; factors: Factor[]; low: number; high: number; after: number };

/** Fewer days than this on either side say nothing. */
const ENOUGH = 3;
const namedIn = (filter: UiFilter): string[] => ('filters' in filter ? filter.filters.flatMap(namedIn) : [filter.propertyId]);

export const factorsAsks = (block: FactorsBlock): UiAsk[] => [
  {
    databaseId: block.databaseId,
    filter: block.filter,
    rows: {
      propertyIds: once([block.propertyId, block.datePropertyId, ...block.factors.flatMap((f) => namedIn(f.filter))]),
      sort: block.datePropertyId ? [{ propertyId: block.datePropertyId, direction: 'desc' }] : undefined,
      limit: MAX_ROWS,
    },
  },
];

const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / (list.length || 1);

export function resolveFactors(block: FactorsBlock, source: UiDataSource, ctx: ResolveContext): Resolved<FactorsData> {
  const [b, named] = bind(block, source);
  const value = named.one('propertyId');
  const date = named.one('datePropertyId');
  return b.done(ctx, factorsAsks(block), (db, [answer]) => {
    const rows = answer.rows ?? [];
    const format: UiValueFormat = block.format ?? propertyFormat(value);
    const after = date ? (block.after ?? 0) : 0;
    const later = new Map<string, UiRow>();
    if (after) for (const r of rows) later.set(toDay(r.values[date!.id], ctx.timeZone) ?? '', r);
    const outcome = (r: UiRow): number | null => {
      const day = after ? toDay(r.values[date!.id], ctx.timeZone) : null;
      const from = after ? (day ? later.get(addDays(day, after)) : undefined) : r;
      const v = from?.values[value!.id];
      return typeof v === 'number' ? v : null;
    };
    const factors = block.factors.flatMap(({ say, filter }): Factor[] => {
      const [yes, no]: number[][] = [[], []];
      for (const r of rows) {
        const v = outcome(r);
        if (v !== null) (matchesFilter(r, filter, ctx, db) ? yes : no).push(v);
      }
      if (yes.length < ENOUGH || no.length < ENOUGH) return [];
      const [a, z] = [mean(yes), mean(no)];
      const same = Math.abs(a - z) < Math.abs(z) * 0.015;
      return [{ say, yes: a, no: z, same, more: a > z, gap: same ? 'No difference' : `${a > z ? '+' : '−'}${shortValue(Math.abs(a - z), format, ctx.locale)}`, days: [yes.length, no.length] }];
    });
    const all = factors.flatMap((f) => [f.yes, f.no]);
    const [low, high] = [Math.min(...all), Math.max(...all)];
    return {
      title: block.title,
      databaseName: db.name,
      valueName: value!.name,
      factors: factors.sort((a, b) => b.yes - b.no - (a.yes - a.no)),
      // The bars begin a little under the lowest, so what differs can be seen.
      low: factors.length ? Math.max(0, low - (high - low) * 1.5) : 0,
      high: factors.length ? high : 1,
      after,
    };
  });
}
