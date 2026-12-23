import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

/*
 * The filter model behind the header's Filter control and its chips (docs/design/kernel-ui-spec.md 3.5 and 3.6):
 * pure functions, so a page can keep its filters in the address or in a saved view and test them without React.
 */

/** How a filter matches: "is" for one value, "is any of" for more, their negations, and "contains" for text. */
export type FilterOp = 'is' | 'is not' | 'is any of' | 'is none of' | 'contains';

/** The operator for a number of values: "is" for one, "is any of" for more, and their negations. */
export function opFor(count: number, negated = false): FilterOp {
  if (negated) return count > 1 ? 'is none of' : 'is not';
  return count > 1 ? 'is any of' : 'is';
}

/** Whether an operator excludes its values. */
export function isNegated(op: FilterOp): boolean {
  return op === 'is not' || op === 'is none of';
}

/** A value to filter by. `glyph` (a status ring, an avatar) shows in place of `icon` when it is given. */
export type FilterValue = { id: string; label: string; icon?: LucideIcon; glyph?: ReactNode };

export type FilterField = {
  id: string;
  label: string;
  icon: LucideIcon;
  values: () => FilterValue[] | Promise<FilterValue[]>;
  /** One value at a time (Pinned, Stale, a folder): choosing one replaces the last and closes the popover. */
  single?: boolean;
  /** It only ever includes, so its chip offers no "is not". */
  only?: boolean;
};

/** One filter that is set: which field, how, and which values (by id). A text filter holds its text as one value. */
export type ActiveFilter = { field: string; op: FilterOp; values: string[] };

/** The text filter's field: typing what no field matches offers "Title contains '…'". */
export type TextField = { id: string; label: string };
export const TITLE_FIELD: TextField = { id: 'title', label: 'Title' };

/** The filters with `field` set to `values`, keeping its place and whether it excludes. No values removes it. */
export function setValues(filters: ActiveFilter[], field: string, values: string[]): ActiveFilter[] {
  const at = filters.findIndex((f) => f.field === field);
  if (!values.length) return at < 0 ? filters : filters.filter((_, i) => i !== at);
  const negated = at >= 0 && isNegated(filters[at].op);
  const next: ActiveFilter = { field, op: opFor(values.length, negated), values };
  return at < 0 ? [...filters, next] : filters.map((f, i) => (i === at ? next : f));
}

/** The filters with one value of `field` turned on or off. A single-value field swaps its value instead. */
export function toggleValue(
  filters: ActiveFilter[],
  field: Pick<FilterField, 'id' | 'single'>,
  value: string,
): ActiveFilter[] {
  const now = filters.find((f) => f.field === field.id)?.values ?? [];
  if (field.single) return setValues(filters, field.id, now[0] === value ? [] : [value]);
  return setValues(filters, field.id, now.includes(value) ? now.filter((v) => v !== value) : [...now, value]);
}

/** The filters with `field` switched between "is" and "is not". */
export function setNegated(filters: ActiveFilter[], field: string, negated: boolean): ActiveFilter[] {
  return filters.map((f) =>
    f.field === field && f.op !== 'contains' ? { ...f, op: opFor(f.values.length, negated) } : f,
  );
}

/** The filters with the text filter on `field` set to `text`. Blank text removes it. */
export function setText(filters: ActiveFilter[], field: string, text: string): ActiveFilter[] {
  const t = text.trim();
  if (!t) return filters.filter((f) => f.field !== field);
  const next: ActiveFilter = { field, op: 'contains', values: [t] };
  return filters.some((f) => f.field === field)
    ? filters.map((f) => (f.field === field ? next : f))
    : [...filters, next];
}

/** Every field whose label holds the query, ignoring case. */
export function matchingFields(fields: FilterField[], query: string): FilterField[] {
  const q = query.trim().toLowerCase();
  return q ? fields.filter((f) => f.label.toLowerCase().includes(q)) : fields;
}

/** What `toolbarSlots` reads from a Toolbar's props. */
export type ToolbarShape = {
  filter?: unknown;
  display?: unknown;
  view?: unknown;
  search?: unknown;
  action?: unknown;
  more?: unknown[];
};

/** Which slots are filled, in the order they show. At most four, plus "⋯", whatever a page passes. */
export function toolbarSlots(props: ToolbarShape, phone: boolean): string[] {
  const slots: string[] = [];
  if (props.filter) slots.push('filter');
  if (props.display !== undefined || (phone && props.view)) slots.push('display');
  if (props.search) slots.push('search');
  if (props.view && !phone) slots.push('view');
  if (props.action) slots.push('action');
  if (props.more?.length) slots.push('more');
  return slots;
}
