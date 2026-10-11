import {
  dayFilterOps,
  parseCell,
  resultType,
  valuelessFilterOps,
  type CellValue,
  type Filter,
  type Property,
} from '../../shared/databases';

export type Leaf = Exclude<Filter, { filters: Filter[] }>;
export type FilterSet = Extract<Filter, { filters: Filter[] }>;

const choiceTypes = ['select', 'status', 'multi_select', 'person', 'created_by', 'edited_by'];
export const textTypes = ['title', 'text', 'url', 'email', 'phone', 'multi_select', 'person', 'files', 'unique_id'];

/** How a filter value is typed for a property: each kind has its own input and its own validity. */
type Kind = 'choice' | 'bool' | 'date' | 'time' | 'number' | 'text';
export function kindOf(property: Property): Kind {
  if (choiceTypes.includes(property.type)) return 'choice';
  if (property.type === 'checkbox') return 'bool';
  if (['created_time', 'edited_time'].includes(property.type)) return 'time';
  const result = resultType(property);
  if (result === 'checkbox') return 'bool';
  if (result === 'date') return 'date';
  if (result === 'number') return 'number';
  return 'text';
}

export const needsValue = (op: Leaf['op']) => !valuelessFilterOps.includes(op);

/** The most days a relative condition can count, either way. */
export const maxFilterDays = 3650;

/** A condition applies only once its value is complete. Incomplete conditions stay in the editor. */
export function completeCondition(leaf: Leaf, property: Property | undefined) {
  if (!property || !needsValue(leaf.op)) return !!property;
  const value = leaf.value;
  if (leaf.op === 'any_of' || leaf.op === 'none_of')
    return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string' && v !== '');
  if (dayFilterOps.includes(leaf.op))
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= maxFilterDays;
  switch (kindOf(property)) {
    case 'bool':
      return typeof value === 'boolean';
    case 'choice':
      return Array.isArray(value)
        ? value.length > 0 && value.every((v) => typeof v === 'string' && v !== '')
        : typeof value === 'string' && value !== '';
    case 'date':
      return (
        typeof value === 'object' && value !== null && !Array.isArray(value) && /^\d{4}-\d{2}-\d{2}/.test(value.start)
      );
    case 'time':
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    default:
      return typeof value === 'string' && value.trim() !== '';
  }
}

/** Strips conditions that cannot run (from older saved views). The query only ever sees complete ones. */
export function sanitizeFilter(filter: Filter | undefined, properties: Property[]): Filter | undefined {
  if (!filter) return undefined;
  if ('filters' in filter) {
    const filters = filter.filters.map((f) => sanitizeFilter(f, properties)).filter((f): f is Filter => !!f);
    return filters.length ? { ...filter, filters } : undefined;
  }
  const property = properties.find((p) => p.id === filter.propertyId);
  return property && completeCondition(filter, property) ? filter : undefined;
}

export function textFor(value: CellValue | undefined, property: Property | undefined, op?: Leaf['op']): string {
  if (!property) return '';
  // A relative condition counts days, so its number is shown as typed, not as a date.
  if (op === 'within_past' || op === 'within_next') return typeof value === 'number' ? String(value) : '';
  const kind = kindOf(property);
  if (kind === 'date' && value && typeof value === 'object' && !Array.isArray(value)) return value.start.slice(0, 10);
  if (kind === 'time' && typeof value === 'number') return new Date(value).toISOString().slice(0, 10);
  if (kind === 'number' && typeof value === 'number') return String(value);
  if (kind === 'text' && typeof value === 'string') return value;
  return '';
}

/** Turns typed text into a value for the property, or undefined while the text is not valid. */
export function valueFromText(text: string, property: Property, op: Leaf['op']): CellValue | undefined {
  const kind = kindOf(property);
  try {
    if (kind === 'time') {
      const time = new Date(text).getTime();
      return Number.isFinite(time) ? time : undefined;
    }
    if (kind === 'date') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return undefined;
      return parseCell(text, property);
    }
    if (kind === 'number') {
      if (!text.trim()) return undefined;
      const number = Number(text);
      return Number.isFinite(number) ? number : undefined;
    }
    if (op.includes('contains') || kind === 'text') return text.trim() ? text : undefined;
    return text.trim() ? parseCell(text, property) : undefined;
  } catch {
    return undefined;
  }
}

/** Every condition in the filter, with the path of group indexes that leads to it. */
export type LeafRef = { path: number[]; leaf: Leaf };
export function leafRefs(filter: Filter | undefined, path: number[] = []): LeafRef[] {
  if (!filter) return [];
  if ('filters' in filter) return filter.filters.flatMap((f, i) => leafRefs(f, [...path, i]));
  return [{ path, leaf: filter }];
}

export function removeAt(set: FilterSet, [index, ...rest]: number[]): FilterSet {
  if (rest.length === 0) return { ...set, filters: set.filters.filter((_, j) => j !== index) };
  return {
    ...set,
    filters: set.filters.map((f, j) => (j === index && 'filters' in f ? removeAt(f, rest) : f)),
  };
}

export function asSet(filter: Filter | undefined): FilterSet {
  if (filter && 'filters' in filter) return filter;
  return { op: 'and', filters: filter ? [filter] : [] };
}
