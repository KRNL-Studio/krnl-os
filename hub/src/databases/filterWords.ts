import { calendarDay, duration } from '@/lib/dates';
import type { FilterOp } from '@/lib/filters';
import { kindOf, needsValue, textFor, type Leaf } from './filterRules';
import type { Property } from '../../shared/databases';

/* How a database filter rule reads: in the Filter panel's condition menu and as a FilterChip under the view bar. */

export type Member = { id: string; name: string };

/** Sentence wording for a condition: "Status is Sent", "Sent at is on or after". */
export function labelFor(op: Leaf['op'], kind: string): string {
  const dates = kind === 'date' || kind === 'time';
  switch (op) {
    case 'equals':
      return 'is';
    case 'not_equals':
      return 'is not';
    case 'contains':
      return 'contains';
    case 'not_contains':
      return 'does not contain';
    case 'gt':
      return dates ? 'is after' : kind === 'number' ? 'is greater than' : 'is after';
    case 'gte':
      return dates ? 'is on or after' : 'is at least';
    case 'lt':
      return dates ? 'is before' : 'is less than';
    case 'lte':
      return dates ? 'is on or before' : 'is at most';
    case 'empty':
      return 'is empty';
    case 'not_empty':
      return 'is not empty';
    case 'any_of':
      return 'is any of';
    case 'none_of':
      return 'is none of';
    case 'within_past':
      return 'is within past';
    case 'within_next':
      return 'is within next';
    case 'before_today':
      return 'is before today';
    case 'after_today':
      return 'is after today';
    case 'is_today':
      return 'is today';
  }
}

/** The condition's values as a chip reads them: "7 days" for a relative condition, option and member names. */
function valuesFor(leaf: Leaf, property: Property, members: Member[]): string[] {
  if (leaf.op === 'within_past' || leaf.op === 'within_next')
    return typeof leaf.value === 'number' ? [duration(leaf.value, 'day')] : [];
  const value = leaf.value;
  if (value === undefined || value === null || value === '') return [];
  if (typeof value === 'boolean') return [value ? 'Yes' : 'No'];
  if (typeof value === 'object' && !Array.isArray(value)) return [calendarDay(value.start.slice(0, 10))];
  if (typeof value === 'number' && kindOf(property) === 'time') return [calendarDay(textFor(value, property))];
  const ids = Array.isArray(value) ? value : [String(value)];
  return ids.map(
    (id) =>
      members.find((m) => m.id === id)?.name ??
      property.settings?.options?.find((o) => o.id === id)?.name ??
      String(id),
  );
}

/**
 * A rule as a FilterChip's three segments. The chip shows the database's own wording ("is on or after"); a rule with
 * no value ("is empty", "is before today") gives its last words to the value segment: Due · is · before today.
 */
export function chipParts(
  leaf: Leaf,
  property: Property | undefined,
  members: Member[],
): { op: FilterOp; values: string[] } {
  const wording = property ? labelFor(leaf.op, kindOf(property)) : 'is';
  const values = property && needsValue(leaf.op) ? valuesFor(leaf, property, members) : [];
  if (values.length || !property) return { op: wording as FilterOp, values };
  const negated = wording.startsWith('is not ');
  const head = negated ? 'is not' : wording.startsWith('is ') ? 'is' : wording;
  return { op: head as FilterOp, values: [wording.slice(head.length).trim() || 'set'] };
}
