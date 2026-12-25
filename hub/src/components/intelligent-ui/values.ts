/**
 * What a cell holds and how it reads: numbers, days, options, people and money. No React and no network, so the app,
 * previews, tests and the engine in answers.ts share it.
 */
import { calendarDay, partsIn, relativeDay } from '@/lib/dates';
import { localDay, resultType, viewerZone, type Property } from '../../../shared/databases';
import type { UiCellValue, UiPageSpecV1, UiValueFormat } from './schema';

/** A property as the renderer needs it. KRNL's `Property` (shared/databases.ts) fits as it is. */
export type UiProperty = Pick<Property, 'id' | 'name' | 'type' | 'settings'>;
export type UiRow = { id: string; values: Record<string, UiCellValue> };

/** What a block needs to know of a database besides its answers. */
export type UiDatabaseInfo = {
  id: string;
  name: string;
  properties: UiProperty[];
  /** How many rows it has, before any filter. */
  rowCount: number;
  /** Names for person ids and titles for the ids of linked rows, so a cell reads as words rather than ids. */
  labels?: Record<string, string>;
};

export type ResolveContext = {
  /** The viewer's calendar day, YYYY-MM-DD. Relative date filters and the calendar count from it. */
  today: string;
  locale: 'en-IN' | 'en-US';
  /** Where the viewer is, for a time that names its zone. Default: the browser's. */
  timeZone?: string;
};

export function defaultContext(spec?: Pick<UiPageSpecV1, 'locale'>, now = new Date()): ResolveContext {
  return { today: localDay(now), locale: spec?.locale ?? 'en-IN' };
}

export const NUMERIC = ['number'];
export const DATES = ['date', 'created_time', 'edited_time'];
export const isDateProperty = (property: UiProperty | undefined) => !!property && DATES.includes(resultType(property));

export function toNumber(value: UiCellValue | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** When a value is: the viewer's day, and the hour when it says one. `minute` counts from midnight. */
export type Moment = { day: string; hour: number | null; minute?: number };

/** The day and hour an instant falls on in a time zone. */
function momentAt(ms: number, timeZone = viewerZone()): Moment | null {
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
  const part = partsIn(ms, timeZone);
  return { day: `${part.year.padStart(4, '0')}-${part.month}-${part.day}`, hour: Number(part.hour), minute: Number(part.hour) * 60 + Number(part.minute) };
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})/;
const isRealDay = (y: number, m: number, d: number) => {
  const date = new Date(Date.UTC(2000, 0, 1));
  date.setUTCFullYear(y, m - 1, d);
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};

/** When a date-like value is, or null. An instant falls on the viewer's day; a time with no zone, on the day it says. */
export function toMoment(value: UiCellValue | undefined, timeZone?: string): Moment | null {
  if (typeof value === 'number') return momentAt(value, timeZone);
  const text = typeof value === 'string' ? value : value && typeof value === 'object' && !Array.isArray(value) ? value.start : null;
  const found = typeof text === 'string' ? DAY.exec(text) : null;
  if (!text || !found || !isRealDay(Number(found[1]), Number(found[2]), Number(found[3]))) return null;
  const rest = text.slice(10);
  if (!rest.startsWith('T')) return { day: found[0], hour: null };
  if (/(Z|[+-].*)$/.test(rest)) return momentAt(Date.parse(text), timeZone);
  const [, hour, minute] = /^T(\d{2})(?::(\d{2}))?/.exec(rest) ?? [];
  if (!hour || Number(hour) > 23) return { day: found[0], hour: null };
  return { day: found[0], hour: Number(hour), minute: Number(hour) * 60 + Number(minute ?? 0) };
}

/** The calendar day a date-like value falls on, YYYY-MM-DD, or null. */
export const toDay = (value: UiCellValue | undefined, timeZone?: string): string | null => toMoment(value, timeZone)?.day ?? null;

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
/** Making one costs far more than using it, and a table has a number in every cell. */
const numbers = new Map<string, Intl.NumberFormat>();
function numberText(value: number, locale: string, options: Intl.NumberFormatOptions): string {
  const key = `${locale} ${JSON.stringify(options)}`;
  let format = numbers.get(key);
  if (!format) numbers.set(key, (format = new Intl.NumberFormat(locale, options)));
  // A real minus sign, as wide as the digits beside it.
  return format.format(value).replace('-', '−');
}

/** An average is worked out, so it is no more exact than it needs to be: 71.5 and not 71.49, and no paise on lakhs. */
export function averageText(value: number | null, format: UiValueFormat, locale: 'en-IN' | 'en-US' = 'en-IN'): string {
  const size = Math.abs(value ?? 0);
  const digits = format === 'number' ? (size >= 1000 ? 0 : size >= 1 ? 1 : 2) : format.startsWith('currency') && size >= 100 ? 0 : undefined;
  return formatValue(value === null || digits === undefined ? value : Number(value.toFixed(digits)), format, locale);
}

export function formatValue(value: number | null, format: UiValueFormat, locale: 'en-IN' | 'en-US' = 'en-IN'): string {
  if (value == null || !Number.isFinite(value)) return NO_VALUE;
  const whole = Number.isInteger(Math.round(value * 100) / 100) && Math.abs(value - Math.round(value)) < 1e-9;
  const digits = whole ? 0 : 2;
  switch (format) {
    case 'currency_inr':
      return numberText(value, 'en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: digits, maximumFractionDigits: digits });
    case 'currency_usd':
      return numberText(value, 'en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits });
    case 'percent':
      return numberText(value, locale, { style: 'percent', maximumFractionDigits: 1 });
    case 'number':
      return numberText(value, locale, { maximumFractionDigits: 2 });
    case 'duration':
      return durationText(value);
  }
}

/** Minutes as a person says them: 7 h 12 min. */
function durationText(value: number): string {
  const minutes = Math.abs(Math.round(value));
  const parts = [minutes >= 60 && `${Math.floor(minutes / 60)} h`, (minutes % 60 || !minutes) && `${minutes % 60} min`];
  return `${value <= -0.5 ? '−' : ''}${parts.filter(Boolean).join(' ')}`;
}

const cut = (value: number, digits = 1) => String(Number(value.toFixed(digits)));
/** A figure said shortly, for a headline, a column or a difference: ₹12.4 lakh, $1.2M, 7.3. */
export function shortValue(value: number | null, format: UiValueFormat, locale: 'en-IN' | 'en-US' = 'en-IN'): string {
  if (value == null || !Number.isFinite(value)) return NO_VALUE;
  const size = Math.abs(value);
  const indian = format === 'currency_inr' || (format === 'number' && locale === 'en-IN');
  if (indian && size >= 1e5) {
    const [by, word] = size >= 1e7 ? [1e7, 'crore'] : [1e5, 'lakh'];
    return `${value < 0 ? '−' : ''}${format === 'number' ? '' : '₹'}${cut(size / by, size >= 1e7 ? 2 : 1)} ${word}`;
  }
  if (format === 'percent' || format === 'duration') return formatValue(value, format, locale);
  if (size >= 1e5) return numberText(value, 'en-US', { notation: 'compact', maximumFractionDigits: 1, ...(format === 'currency_usd' && { style: 'currency', currency: 'USD' }) });
  return formatValue(Number(value.toFixed(size >= 100 || format !== 'number' ? 0 : 1)), format, locale);
}

/** An option as a table, a board and a calendar draw it: its name and its colour. */
export type UiTag = { text: string; color?: string };

/** The options a select, status or multi-select cell holds, or undefined for any other property. */
export function tagsOf(value: UiCellValue | undefined, property: UiProperty): UiTag[] | undefined {
  const options = property.settings?.options;
  if (!options || !['select', 'status', 'multi_select'].includes(property.type)) return undefined;
  return (Array.isArray(value) ? value : [value]).flatMap((v) => {
    const option = options.find((o) => o.id === v);
    return option ? [{ text: option.name, color: option.color }] : [];
  });
}

/** Where the ground of a hill is. Values far above 0 are shown from a little under the lowest, so what moves can be seen. */
export function groundOf(values: readonly number[], adds = false): number {
  const [least, most] = [Math.min(...values), Math.max(...values)];
  if (adds || least <= most * 0.4) return Math.min(0, least);
  return Math.max(0, least - (most - least) * 0.6);
}

/** What a cell is, for how it stands on a card or a line: numbers and dates across, words under the name, people as faces. */
export type UiCellKind = 'number' | 'date' | 'option' | 'tick' | 'person' | 'words';
export function kindOf(property: UiProperty): UiCellKind {
  const type = resultType(property);
  if (NUMERIC.includes(type)) return 'number';
  if (DATES.includes(type)) return 'date';
  if (['select', 'status', 'multi_select'].includes(type)) return 'option';
  if (type === 'checkbox') return 'tick';
  return type === 'person' ? 'person' : 'words';
}

/** One detail of a row, ready to draw. */
export type UiField = { propertyId: string; name: string; kind: UiCellKind; text: string; tags?: UiTag[]; /** A number that does not say itself what it counts. */ bare?: boolean };
export function fieldOf(value: UiCellValue | undefined, property: UiProperty, db: Pick<UiDatabaseInfo, 'labels'>, ctx: ResolveContext): UiField {
  const kind = kindOf(property);
  const said = kind === 'date' ? nearDay(value, ctx) : '';
  return { propertyId: property.id, name: property.name, kind, text: said || cellText(value, property, db, ctx.locale), tags: tagsOf(value, property), ...(kind === 'number' && propertyFormat(property) === 'number' && { bare: true }) };
}

/** A minute of the day as its time, 23:10. */
export const timeOf = (minute: number) => {
  const t = ((Math.round(minute) % 1440) + 1440) % 1440;
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
};

/** A date as a row says it, with its times when it has them: "6 Jan 2027, 08:45 to 18:30". Null when it is no date. */
function whenText(value: NonNullable<UiCellValue>): string | null {
  const start = toMoment(value);
  if (!start) return null;
  const { day } = start;
  const [from, end] = typeof value === 'object' && !Array.isArray(value) ? [start.minute, value.end ? toMoment(value.end) : null] : [];
  const said = from === undefined ? dayLabel(day) : `${dayLabel(day)}, ${timeOf(from)}`;
  if (!end) return said;
  // A night is a time to a time, though it ends on the day after.
  if (from !== undefined && end.minute !== undefined && daysBetween(day, end.day) * 1440 + end.minute - from < 1440) return `${said} to ${timeOf(end.minute)}`;
  return end.day === day ? said : `${dayLabel(day)} to ${dayLabel(end.day)}`;
}

/** A day beside a name: its time when it is today, how long ago or how soon while it is near, and the date after that. */
function nearDay(value: UiCellValue | undefined, ctx: ResolveContext): string {
  const at = toMoment(value, ctx.timeZone);
  if (!at) return '';
  const { day } = at;
  const away = daysBetween(ctx.today, day);
  if (away === 0 && at.minute !== undefined) return timeOf(at.minute);
  return Math.abs(away) <= 31 ? relativeDay(away) : dayLabel(day);
}

/** The format a number property asks for in its own settings. */
export function propertyFormat(property: UiProperty | undefined): UiValueFormat {
  const s = property?.settings;
  if (s?.format === 'currency') return s.currency === '$' ? 'currency_usd' : 'currency_inr';
  if (s?.format === 'percent') return 'percent';
  return 'number';
}

/** A cell as text for display: option names, person names, formatted numbers and dates. */
export function cellText(value: UiCellValue | undefined, property: UiProperty | undefined, db: Pick<UiDatabaseInfo, 'labels'>, locale: 'en-IN' | 'en-US' = 'en-IN'): string {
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
    return whenText(value) ?? String(typeof value === 'object' ? value.start : value);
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
