import { format, formatDistanceToNow, isValid, parseISO } from 'date-fns';
import { automatic, displayValue, resultType, type CellValue, type Property } from '../../shared/databases';

export function presentValue(value: CellValue | undefined, property?: Property): string {
  if (property && ['created_time', 'edited_time'].includes(property.type) && typeof value === 'number')
    return format(new Date(value), 'd MMM yyyy, HH:mm');
  if (property && resultType(property) === 'date' && value && typeof value === 'object' && !Array.isArray(value)) {
    const date = (text: string) => {
      const day = new Date(text.includes('T') ? text : `${text}T00:00:00`);
      if (Number.isNaN(day.getTime())) return text;
      return format(
        day,
        `${day.getFullYear() === new Date().getFullYear() ? 'd MMM' : 'd MMM yyyy'}${text.includes('T') ? ', HH:mm' : ''}`,
      );
    };
    return `${date(value.start)}${value.end ? ` → ${date(value.end)}` : ''}`;
  }
  if (property && resultType(property) === 'number' && typeof value === 'number') {
    if (property.type === 'number' || property.settings?.format)
      return displayValue(value, { ...property, type: 'number' });
    return value.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }
  return displayValue(value, property);
}

/* Option colours. Options store a colour string; the editor offers ten named swatches, and any
 * older colour snaps to the nearest swatch so every select and status pill uses the shared tones. */
export type OptionTone =
  'neutral' | 'info' | 'review' | 'done' | 'progress' | 'blocked' | 'teal' | 'orange' | 'pink' | 'todo';
export const OPTION_COLOURS: { name: string; hex: string; tone: OptionTone }[] = [
  { name: 'Gray', hex: '#6e6878', tone: 'neutral' },
  { name: 'Blue', hex: '#1f5fbf', tone: 'info' },
  { name: 'Violet', hex: '#5b3fd6', tone: 'review' },
  { name: 'Green', hex: '#0f7a57', tone: 'done' },
  { name: 'Amber', hex: '#8a5a00', tone: 'progress' },
  { name: 'Red', hex: '#c81e3a', tone: 'blocked' },
  { name: 'Teal', hex: '#0b7285', tone: 'teal' },
  { name: 'Orange', hex: '#b4500f', tone: 'orange' },
  { name: 'Pink', hex: '#b02a63', tone: 'pink' },
  { name: 'Ink', hex: '#2a2634', tone: 'todo' },
];

function rgb(hex: string): [number, number, number] | null {
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!match) return null;
  const n = Number.parseInt(match[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** The swatch a stored option colour belongs to: exact match, else the nearest one by RGB distance. */
export function optionSwatch(color: string | undefined) {
  const exact = OPTION_COLOURS.find((c) => c.hex.toLowerCase() === color?.toLowerCase());
  if (exact) return exact;
  const target = color ? rgb(color) : null;
  if (!target) return OPTION_COLOURS[0];
  let best = OPTION_COLOURS[0];
  let distance = Infinity;
  for (const swatch of OPTION_COLOURS) {
    const [r, g, b] = rgb(swatch.hex)!;
    const d = (r - target[0]) ** 2 + (g - target[1]) ** 2 + (b - target[2]) ** 2;
    if (d < distance) {
      distance = d;
      best = swatch;
    }
  }
  return best;
}

/** The first swatch no option uses yet, so a new option never shares a colour with its neighbours. */
export function nextOptionColour(options: { color: string }[] = []) {
  const used = new Set(options.map((o) => optionSwatch(o.color).hex));
  return (OPTION_COLOURS.find((c) => !used.has(c.hex)) ?? OPTION_COLOURS[options.length % OPTION_COLOURS.length]).hex;
}

/* Record page grouping. Databases have no sections yet, so groups follow the property type. */
export type RecordGroup = 'dates' | 'people' | 'details' | 'advanced';
export const recordGroupLabel: Record<RecordGroup, string> = {
  dates: 'Dates',
  people: 'People and links',
  details: 'Details',
  advanced: 'Advanced',
};
export function recordGroup(property: Property): RecordGroup {
  if (automatic(property.type)) return 'advanced';
  if (property.type === 'date') return 'dates';
  if (['person', 'relation', 'files'].includes(property.type)) return 'people';
  return 'details';
}
/** Status and select properties sit in the header as pills, so they are left out of the groups. */
export const isHeaderPill = (property: Property) =>
  property.type !== 'title' && ['status', 'select', 'multi_select'].includes(property.type);

/** An empty value, for folding fields away. Unchecked checkboxes hold a value, so they stay visible. */
export function isEmptyValue(value: CellValue | undefined) {
  return value == null || value === '' || (Array.isArray(value) && value.length === 0);
}

/** Dynamic template presets ("Today", "Now") are stored as tokens, not dates. */
export const dynamicDateLabels: Record<string, string> = { '@today': 'Today', '@now': 'Now' };

/** Relative wording for a date value. Tokens and unreadable dates return their own label, never a RangeError. */
export function relativeDate(start: string): string {
  if (dynamicDateLabels[start]) return dynamicDateLabels[start];
  const date = parseISO(start);
  if (!isValid(date)) return start;
  return formatDistanceToNow(date, { addSuffix: true });
}

/* Date inputs. Stored times carry an instant (usually with Z); the native input shows the local wall
 * clock. Conversion is explicit both ways, so blurring an untouched field keeps the same instant. */
export function dateInputValue(iso: string, withTime: boolean): string {
  if (!withTime) return iso.slice(0, 10);
  if (!iso.includes('T')) return '';
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(iso)) return iso.slice(0, 16);
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return format(date, "yyyy-MM-dd'T'HH:mm");
}

/** Turns an input value back into a stored date. Returns null for an empty input. Throws when unreadable. */
export function dateFromInput(input: string, withTime: boolean): string | null {
  if (!input) return null;
  if (!withTime) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) throw new Error('Enter a date');
    return input;
  }
  const date = new Date(input);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(input) || Number.isNaN(date.getTime()))
    throw new Error('Enter a date and time');
  return date.toISOString();
}
