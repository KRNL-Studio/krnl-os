import { format, formatDistanceToNow, isValid, parseISO } from 'date-fns';
import type { FunctionReturnType } from 'convex/server';
import type { api } from '../../convex/_generated/api';
import { isFormIdentity } from '../lib/members';
import {
  automatic,
  displayValue,
  resultType,
  type CellValue,
  type Property,
  type Values,
  type ViewType,
} from '../../shared/databases';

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
 * older colour snaps to the nearest swatch so every select and status pill uses the shared tones.
 * The hex is only the stored key. Nothing paints with it: a pill, a swatch or a canvas chip takes its
 * tone's tokens, which have their own light and dark values in src/index.css. */
export type OptionTone =
  'neutral' | 'info' | 'review' | 'done' | 'progress' | 'blocked' | 'teal' | 'orange' | 'pink' | 'todo';
/** Each Badge tone's fill and text, by token, so a pill here matches the Badge drawn over the active cell. */
export const TONE_TOKENS: Record<OptionTone, [fill: string, text: string]> = {
  neutral: ['--ink-100', '--ink-700'],
  info: ['--info-bg', '--info-fg'],
  review: ['--status-review-bg', '--status-review-fg'],
  done: ['--status-done-bg', '--status-done-fg'],
  progress: ['--status-progress-bg', '--status-progress-fg'],
  blocked: ['--status-blocked-bg', '--status-blocked-fg'],
  teal: ['--hue-teal-bg', '--hue-teal-fg'],
  orange: ['--hue-orange-bg', '--hue-orange-fg'],
  pink: ['--hue-pink-bg', '--hue-pink-fg'],
  todo: ['--status-todo-bg', '--status-todo-fg'],
};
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

/** What an option's colour paints with: its swatch's fill and ink, as CSS variables that follow the theme. */
export function optionColours(color: string | undefined): { fill: string; ink: string } {
  const [fill, ink] = TONE_TOKENS[optionSwatch(color).tone];
  return { fill: `var(${fill})`, ink: `var(${ink})` };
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

/** A new status property starts with one option in each group, so it is usable before anyone edits it. */
export function defaultStatusOptions(newId: () => string) {
  return [
    { id: newId(), name: 'Not started', color: OPTION_COLOURS[0].hex, group: 'todo' as const },
    { id: newId(), name: 'In progress', color: OPTION_COLOURS[1].hex, group: 'in_progress' as const },
    { id: newId(), name: 'Done', color: OPTION_COLOURS[3].hex, group: 'done' as const },
  ];
}

/** A moment in the app's en-GB style, as created and edited times show it: 16 Oct 2026, 20:50. */
export const formatStamp = (ms: number) => format(new Date(ms), 'd MMM yyyy, HH:mm');

/** A total's name in a menu or the totals row: "Sum", "Count". */
export const totalLabel = (total: string) => total[0].toUpperCase() + total.slice(1);

/* Record page. Automatic and formula properties sit in Advanced; everything else is one list. */
export type RecordGroup = 'dates' | 'people' | 'details' | 'advanced';
export function recordGroup(property: Property): RecordGroup {
  if (automatic(property.type)) return 'advanced';
  if (property.type === 'date') return 'dates';
  if (['person', 'relation', 'files'].includes(property.type)) return 'people';
  return 'details';
}

/** The status shown as a pill under the row's title: the first status property, else none. */
export const leadProperty = (properties: Property[]) => properties.find((p) => p.type === 'status');

/** Pinned properties lead the row page's property list, filled or not. The flag lives in the property's settings. */
export const isPinned = (property: Property) =>
  (property.settings as { pinned?: boolean } | undefined)?.pinned === true;
export function withPin(properties: Property[], id: string, pinned: boolean): Property[] {
  return properties.map((p) => {
    if (p.id !== id) return p;
    const settings: Record<string, unknown> = { ...p.settings };
    if (pinned) settings.pinned = true;
    else delete settings.pinned;
    return { ...p, settings };
  });
}

export type RecordBlock = {
  pinned: Property[];
  /** Filled properties that are not pinned, in property order. */
  filled: Property[];
  /** Empty ones, folded behind "Show N empty". A property set to always show counts as filled. */
  empty: Property[];
  advanced: Property[];
};
/** How a row page lays out its properties. The title and the lead status are shown above, so they are left out. */
export function recordBlock(properties: Property[], values: Values): RecordBlock {
  const lead = leadProperty(properties);
  const block: RecordBlock = { pinned: [], filled: [], empty: [], advanced: [] };
  for (const p of properties) {
    if (p.type === 'title' || p === lead) continue;
    if (isPinned(p)) block.pinned.push(p);
    else if (recordGroup(p) === 'advanced') block.advanced.push(p);
    else if (!isEmptyValue(values[p.id]) || p.settings?.hideWhenEmpty === false) block.filled.push(p);
    else block.empty.push(p);
  }
  return block;
}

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

/** Undo reverts a whole batch, so a change made to many rows at once says how many before it runs. */
export function undoLabel(change: { batchRows: number; batchMore: boolean }) {
  if (change.batchRows <= 1 && !change.batchMore) return { button: 'Undo', note: '' };
  const count = `${change.batchRows.toLocaleString('en-IN')}${change.batchMore ? '+' : ''}`;
  return { button: `Undo for all ${count} rows`, note: `Made to ${count} rows at once.` };
}

/**
 * A workspace member as a person cell names them. `agent` picks the avatar's shape; `archived` members, and a
 * database form's identity (`form`), name the values they are already in, and are offered only there, to be taken out.
 */
export type CellMember = {
  id: string;
  name: string;
  agent?: boolean;
  url?: string;
  archived?: boolean;
  form?: boolean;
};

export const cellMembers = (list: FunctionReturnType<typeof api.members.list> | undefined): CellMember[] =>
  (list ?? []).map((m) => ({
    id: m.member._id,
    name: m.member.name,
    agent: m.member.kind === 'agent',
    url: m.avatarUrl,
    ...(isFormIdentity(m.member) ? { form: true } : {}),
  }));

/**
 * Whether a view with nothing in it gives way to the empty state. A calendar or a timeline shows one period, so
 * an empty period is not an empty view: it keeps its frame, to move to another period or reach undated rows, and
 * says itself when it has no date property. Only an empty database replaces it.
 */
export function emptyStateReplacesView(type: ViewType, noRows: boolean): boolean {
  return noRows || (type !== 'calendar' && type !== 'timeline');
}
