/** Finding the properties a block names, and saying which are gone or no longer fit, with what could replace them. */
import { resultType } from '../../../shared/databases';
import type { UiAnswer, UiAsk, UiDataSource } from './answers';
import { slotsOf, type Fit, type Slot } from './grammar';
import type { UiBlock, UiCellValue, UiFilter, UiFilterOp, UiSort } from './schema';
import { DATES, NUMERIC, toDay, type ResolveContext, type UiDatabaseInfo, type UiProperty } from './values';

// ---------------------------------------------------------------------------------------------------------
// Diagnostics

export type BindingPath = (string | number)[];

export type BrokenBinding = {
  blockId: string;
  /** Where in the block the binding sits, such as ['propertyIds', 2] or ['filter', 'filters', 0, 'propertyId']. */
  path: BindingPath;
  /** What the binding is for, in words: "Value", "Group by", "Column". */
  role: string;
  reason: 'database_missing' | 'property_missing' | 'property_incompatible';
  databaseId: string;
  databaseName?: string;
  propertyId?: string;
  /** The property's current name and type when it still exists but no longer fits. */
  propertyName?: string;
  propertyType?: string;
  /** Properties of the same database that would fit here. */
  replacements: { propertyId: string; name: string; type: string }[];
  /** A required binding stops the block; an optional one (a column, a card field) only hides itself. */
  required: boolean;
};

export type Resolved<T> =
  | { status: 'ok'; data: T; warnings: BrokenBinding[] }
  /** The answers are on their way. */
  | { status: 'loading'; warnings: BrokenBinding[] }
  | { status: 'broken'; broken: BrokenBinding[]; warnings: BrokenBinding[] };

/** What a binding needs of its property: a named kind, or a test of its own (a filter's). */
type Need = Exclude<Fit, 'figure'> | ((property: UiProperty) => boolean);

const UNGROUPABLE = ['files', 'relation', 'rollup'];

function fits(property: UiProperty, need: Need): boolean {
  if (typeof need === 'function') return need(property);
  const type = resultType(property);
  if (need === 'number') return NUMERIC.includes(type);
  if (need === 'date') return DATES.includes(type);
  if (need === 'splits' && property.type === 'relation') return true;
  if (need === 'groupable' || need === 'splits') return !UNGROUPABLE.includes(property.type) && type !== 'files';
  if (need === 'text') return !['files'].includes(type);
  return true;
}

/** The properties a block names, by the field that names them: `one('over.propertyId')`, `each('propertyIds')`. */
export type Bound = { one: (at: string) => UiProperty | undefined; each: (at: string) => UiProperty[] };

/** Looks properties up for one block and records what is missing. */
export class Binder {
  readonly broken: BrokenBinding[] = [];
  readonly warnings: BrokenBinding[] = [];
  readonly database: UiDatabaseInfo | undefined;
  private readonly pending: boolean;
  constructor(
    private readonly blockId: string,
    private readonly source: UiDataSource,
    private readonly databaseId: string,
  ) {
    this.database = source.getDatabase(databaseId);
    this.pending = !this.database && !!source.isPending?.(databaseId);
    if (!this.database && !this.pending)
      this.broken.push({
        blockId,
        path: ['databaseId'],
        role: 'Database',
        reason: 'database_missing',
        databaseId,
        replacements: [],
        required: true,
      });
  }

  /**
   * The bound property, or undefined with the problem recorded. `taken` lists ids already bound beside
   * this one (the other columns of a table), so a repair never offers one and makes a duplicate.
   */
  property(propertyId: string, path: BindingPath, role: string, need: Need, required = true, taken: readonly string[] = [], db = this.database): UiProperty | undefined {
    if (!db) return undefined;
    const property = db.properties.find((p) => p.id === propertyId);
    if (property && fits(property, need)) return property;
    const issue: BrokenBinding = {
      blockId: this.blockId,
      path,
      role,
      reason: property ? 'property_incompatible' : 'property_missing',
      databaseId: db.id,
      databaseName: db.name,
      propertyId,
      propertyName: property?.name,
      propertyType: property?.type,
      replacements: db.properties
        .filter((p) => fits(p, need) && (p.id === propertyId || !taken.includes(p.id)))
        .map((p) => ({ propertyId: p.id, name: p.name, type: p.type })),
      required,
    };
    (required ? this.broken : this.warnings).push(issue);
    return undefined;
  }

  /**
   * Checks every condition of a filter. A filter on a missing property would silently match everything,
   * and one whose property changed type (a checkbox condition on what is now text) would silently match
   * the wrong rows, so both stop the block.
   */
  filter(filter: UiFilter | undefined, path: BindingPath = ['filter'], db = this.database) {
    if (!filter) return;
    if ('filters' in filter) filter.filters.forEach((f, i) => this.filter(f, [...path, 'filters', i], db));
    else this.property(filter.propertyId, [...path, 'propertyId'], 'Filter', (p) => filterFits(p, filter.op, filter.value), true, [], db);
  }

  sorts(sort: UiSort[] | undefined, path: BindingPath = ['sort'], db = this.database) {
    sort?.forEach((s, i) => this.property(s.propertyId, [...path, i, 'propertyId'], 'Sort', 'any', false, [], db));
  }

  /**
   * Looks up everything the table of blocks says is named here, and gives the properties back by the field they are in.
   * A part that reads a table of its own names properties of that one. When that table is gone, only the part is.
   */
  all(slots: Slot[]): Bound {
    const found = new Map<string, UiProperty | undefined>();
    for (const { path, field, within, database } of slots) {
      const db = database === this.databaseId ? this.database : this.source.getDatabase(database);
      const value = within[field.name];
      const role = field.as ?? '';
      const needed = !field.soft;
      if (field.is === 'filter') this.filter(value as UiFilter, path, db);
      else if (field.is === 'sort') this.sorts(value as UiSort[], path, db);
      else if (field.is === 'property') {
        const need = field.fit === 'figure' ? (within.aggregation === 'count' ? 'any' : 'number') : (field.fit ?? 'any');
        found.set(path.join('.'), this.property(value as string, path, role, need, needed, [], db));
      } else {
        const ids = value as string[];
        ids.forEach((id, i) => found.set([...path, i].join('.'), this.property(id, [...path, i], role, 'any', needed, ids, db)));
      }
    }
    return {
      one: (at) => found.get(at),
      each: (at) => [...found].flatMap(([key, p]) => (p && key.startsWith(`${at}.`) ? [p] : [])),
    };
  }

  /** Reads the block's answers and makes what it draws from them, unless a binding it needs is broken. */
  done<T>(ctx: ResolveContext, asks: UiAsk[], make: (db: UiDatabaseInfo, answers: UiAnswer[]) => T): Resolved<T> {
    if (this.pending) return { status: 'loading', warnings: [] };
    if (this.broken.length || !this.database) return { status: 'broken', broken: this.broken, warnings: this.warnings };
    const answers = asks.flatMap((ask) => this.source.answer(ask, ctx) ?? []);
    if (answers.length < asks.length) return { status: 'loading', warnings: this.warnings };
    return { status: 'ok', data: make(this.database, answers), warnings: this.warnings };
  }
}

/** The answer's own figure, over every row that matched. */
export const figure = (answer: UiAnswer, i = 0): number | null => answer.values[i] ?? null;

/** Text-like types: compared as text or as option ids. */
const isTextLike = (type: string) => !NUMERIC.includes(type) && !DATES.includes(type) && type !== 'checkbox';

/** Whether a filter condition means something on a property of this type, with this operand. */
export function filterFits(property: UiProperty, op: UiFilterOp, value: UiCellValue | undefined): boolean {
  const type = resultType(property);
  const isDate = DATES.includes(type);
  const isNumber = NUMERIC.includes(type);
  switch (op) {
    case 'empty':
    case 'not_empty':
      return true;
    case 'is_checked':
    case 'is_unchecked':
      return type === 'checkbox';
    case 'in_current_month':
    case 'in_previous_month':
    case 'within_past_days':
    case 'within_next_days':
    case 'before_today':
    case 'on_or_before_today':
    case 'on_or_after_today':
      return isDate;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return (isNumber && typeof value === 'number') || (isDate && toDay(value) != null);
    case 'contains':
    case 'not_contains':
      return isTextLike(type) && typeof value === 'string';
    case 'any_of':
    case 'none_of':
      return isTextLike(type) && (typeof value === 'string' || Array.isArray(value));
    case 'equals':
    case 'not_equals':
      if (type === 'checkbox') return typeof value === 'boolean';
      if (isNumber) return typeof value === 'number';
      if (isDate) return toDay(value) != null;
      return typeof value === 'string';
  }
}


/** A block's binder, with everything the block names already looked up. */
export function bind(block: UiBlock & { databaseId: string }, source: UiDataSource): [Binder, Bound] {
  const b = new Binder(block.id, source, block.databaseId);
  return [b, b.all(slotsOf(block))];
}
