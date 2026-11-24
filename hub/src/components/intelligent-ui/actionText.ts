import { cellText, type ResolveContext, type UiDataSource } from './resolve';
import type { UiAction } from './schema';

export type ActionSummaryLine = { propertyId: string; name: string; value: string };
export type ActionSummary = {
  title: string;
  confirmLabel: string;
  /** Every field the action writes, with its whole value: the dialog wraps long values, it never cuts them. */
  lines: ActionSummaryLine[];
  /** The link an `open_url` opens. */
  target?: string;
  /** The row a `db_row_update` changes, by its stable id, with its title when it has one. */
  row?: { id: string; title?: string };
};

function exactValueText(value: unknown): string {
  if (value == null || value === '') return '';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'object' && 'start' in value) {
    const d = value as { start: string; end?: string | null };
    return d.end ? `${d.start} to ${d.end}` : d.start;
  }
  return '';
}

function confirmValueText(
  value: UiAction extends never ? never : unknown,
  formatted: string,
): string {
  if (!formatted) return 'Empty';
  if (typeof value === 'number') {
    const raw = String(value);
    const digitsOnly = formatted.replace(/[^0-9eE.+-]/g, '');
    if (digitsOnly !== raw) return `${formatted} (exact: ${raw})`;
  }
  if (typeof value === 'object' && value != null && 'start' in value) {
    const raw = exactValueText(value);
    if (raw && raw !== formatted) return `${formatted} (${raw})`;
  }
  if (typeof value === 'string' && /[T ]\d{2}:\d{2}|Z$|[+-]\d{2}:?\d{2}$/.test(value) && value !== formatted) {
    return `${formatted} (${value})`;
  }
  return formatted;
}

/**
 * What an action will do, in words, with live property names: the confirmation dialog shows this so a
 * person sees exactly which fields a widget wants to write, and to which row.
 */
export function describeAction(action: UiAction, data: UiDataSource, ctx: ResolveContext): ActionSummary {
  if (action.type === 'open_url') return { title: 'Open this link?', confirmLabel: 'Open link', lines: [], target: action.url };
  const db = data.getDatabase(action.databaseId);
  const dbName = db?.name ?? 'a database';
  const values = action.values ?? {};
  const lines = Object.keys(values).map((propertyId) => {
    const property = db?.properties.find((p) => p.id === propertyId);
    const raw = values[propertyId];
    const formatted = cellText(raw, property, db ?? {}, ctx.locale);
    return { propertyId, name: property?.name ?? propertyId, value: confirmValueText(raw, formatted) };
  });
  if (action.type === 'db_row_create') return { title: `Add a row to ${dbName}?`, confirmLabel: 'Add row', lines };
  const row = db?.rows.find((r) => r.id === action.rowId);
  const titleProp = db?.properties.find((p) => p.type === 'title');
  const rowName = row && titleProp ? cellText(row.values[titleProp.id], titleProp, db!) : '';
  return {
    title: `Change ${rowName ? `"${rowName}"` : 'a row'} in ${dbName}?`,
    confirmLabel: 'Save changes',
    lines,
    row: { id: action.rowId, title: rowName || undefined },
  };
}
