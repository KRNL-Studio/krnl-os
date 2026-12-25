/** Where a page adds rows: what a new row starts with to stand among those a block shows, and where a table with none asks for its first. */
import type { UiProperty } from './resolve';
import type { ActionButtonBlock, UiBlock, UiCellValue, UiFilter, UiFilterOp } from './schema';

type Values = Record<string, UiCellValue>;
/** What a new row has anyway, when nobody has filled it in. */
const BLANK: UiFilterOp[] = ['empty', 'is_unchecked', 'not_equals', 'not_contains', 'none_of'];
/** Conditions a row of today meets. */
const TODAY: UiFilterOp[] = ['in_current_month', 'within_past_days', 'within_next_days', 'on_or_before_today', 'on_or_after_today'];
const CHOICES = ['select', 'status'];
const WRITTEN = [...CHOICES, 'multi_select', 'checkbox', 'date', 'number', 'text'];

/** What a new row needs in it for the filter to let it through. Null when that is not for the page to fill in: a bill is not late because someone pressed New. */
export function startsWith(filter: UiFilter | undefined, properties: UiProperty[], today: string): Values | null {
  if (!filter) return {};
  if ('filters' in filter) {
    const all = filter.filters.map((f) => startsWith(f, properties, today));
    if (filter.op === 'or') return all.find((v) => v !== null) ?? null;
    return all.every((v) => v !== null) ? Object.assign({}, ...all) as Values : null;
  }
  const { op, value } = filter;
  const property = properties.find((p) => p.id === filter.propertyId);
  if (!property || !WRITTEN.includes(property.type)) return null;
  const is = (v: UiCellValue): Values => ({ [property.id]: v });
  if (BLANK.includes(op)) return {};
  if (property.type === 'checkbox') return op === 'is_checked' ? is(true) : null;
  if (property.type === 'date') return TODAY.includes(op) ? is({ start: today }) : null;
  if (property.type === 'multi_select') return op === 'contains' && typeof value === 'string' ? is([value]) : null;
  if (!CHOICES.includes(property.type)) return null;
  if (op === 'equals' && typeof value === 'string') return is(value);
  return op === 'any_of' && Array.isArray(value) && typeof value[0] === 'string' ? is(value[0]) : null;
}

/** What a button writes, on the day it is pressed: "@today" is that day, and "@now" the minute. */
export const filled = (values: Values, today: string): Values =>
  Object.fromEntries(
    Object.entries(values).map(([id, v]) => {
      const start = v && typeof v === 'object' && !Array.isArray(v) ? v.start : undefined;
      return [id, start === '@today' ? { start: today } : start === '@now' ? { start: new Date().toISOString() } : v];
    }),
  );

/** The blocks of an open part of a page that show rows of one table, and the button the page has for adding one, if it has. */
export type Place = { blocks: { id: string; filter?: UiFilter }[]; button?: ActionButtonBlock };
const SHOW_ROWS: UiBlock['type'][] = ['board_view', 'gallery_view', 'calendar_view', 'list_view', 'data_table'];

/** The places of each table an open part of a page shows rows of. A day's row to fill in is a way in of its own, and so are tabs inside. */
export function placesOf(blocks: UiBlock[]): ReadonlyMap<string, Place> {
  const places = new Map<string, Place>();
  const buttons = new Map<string, ActionButtonBlock>();
  const filled = new Set<string>();
  const walk = (block: UiBlock) => {
    if ('children' in block) block.children.forEach(walk);
    else if (block.type === 'log_block') filled.add(block.databaseId);
    else if (block.type === 'action_button') {
      if (block.action.type === 'db_row_create' && !buttons.has(block.action.databaseId)) buttons.set(block.action.databaseId, block);
    } else if (SHOW_ROWS.includes(block.type) && 'databaseId' in block) {
      const place = places.get(block.databaseId) ?? { blocks: [] };
      place.blocks.push({ id: block.id, filter: 'filter' in block ? block.filter : undefined });
      places.set(block.databaseId, place);
    }
  };
  blocks.forEach(walk);
  for (const id of filled) places.delete(id);
  for (const [id, place] of places) place.button = buttons.get(id);
  return places;
}

/** The block a table's first row is asked for in: the first that would show it, and otherwise the first. */
export const firstOf = ({ blocks }: Place, properties: UiProperty[], today: string): string =>
  (blocks.find((b) => startsWith(b.filter, properties, today)) ?? blocks[0]).id;
