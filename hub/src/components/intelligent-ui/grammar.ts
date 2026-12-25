/**
 * The shared table of blocks (shared/uiBlocks.json): what fields each block has, and what each one is. The checks here,
 * the core's own (krnl-api ui_spec.rs), the repair card and the guide agents read all follow it, so a new field is
 * written once.
 */
import table from '../../../shared/uiBlocks.json';
import drawings from '../../../shared/uiDrawings.json';

/**
 * What a binding needs of its property. `figure` is a number, unless the block only counts rows. `splits` is what a chart can be
 * split by: anything rows can be grouped by, and the rows of another table they are linked to.
 */
export type Fit = 'any' | 'number' | 'date' | 'groupable' | 'splits' | 'text' | 'figure';
/** Needed always, or unless another field is there (null) or has this value. */
type Must = true | { unless: Record<string, string | null> };
export type Field = {
  name: string;
  is:
    | 'text'
    | 'id'
    | 'slug'
    | 'database'
    | 'property'
    | 'properties'
    | 'one'
    | 'yes'
    | 'true'
    | 'whole'
    | 'number'
    | 'colour'
    | 'drawing'
    | 'time'
    | 'filter'
    | 'sort'
    | 'action'
    | 'values'
    | 'bindings'
    | 'blocks'
    | 'tabs'
    | 'part'
    | 'parts';
  must?: Must;
  min?: number;
  max?: number;
  above?: number;
  /** The choices of a `one`, or the name of a list or a part. */
  of?: string | (string | number)[];
  fit?: Fit;
  /** What the property is for, in words. */
  as?: string;
  /** A binding the block can be drawn without. */
  soft?: boolean;
};
type Part = { word: string; fields: Field[] };
type Shape = { layout?: boolean; fields: Field[] };

const lists: Record<string, string[]> = table.lists;
export const PARTS = table.parts as unknown as Record<string, Part>;
export const BLOCKS = table.blocks as unknown as Record<string, Shape>;

/** Drawings an app can have on its cover and a gallery on its cards, by name. */
export const DRAWINGS: Record<string, number[][]> = drawings;

export const choicesOf = (field: Field): (string | number)[] => (typeof field.of === 'string' ? (lists[field.of] ?? []) : (field.of ?? []));

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Whether this field has to be there, given the others. */
export function needs(field: Field, value: Record<string, unknown>): boolean {
  if (field.must === undefined || field.must === true) return !!field.must;
  return !Object.entries(field.must.unless).some(([key, is]) => (is === null ? value[key] !== undefined : value[key] === is));
}

export type Slot = { path: (string | number)[]; field: Field; within: Record<string, unknown>; database: string };

/**
 * Every field of a block that names a property, a filter or a sort, in the table's order, with the database it reads.
 * The blocks inside a layout are not looked into.
 */
export function slotsOf(block: { type: string }): Slot[] {
  return slotsIn(block, BLOCKS[block.type]?.fields ?? []);
}

export function slotsIn(value: object, list: Field[]): Slot[] {
  const out: Slot[] = [];
  const walk = (value: Record<string, unknown>, fields: Field[], path: Slot['path'], database: string) => {
    const own = fields.some((f) => f.is === 'database') && typeof value.databaseId === 'string' ? value.databaseId : database;
    for (const field of fields) {
      const v = value[field.name];
      if (v === undefined) continue;
      const at = [...path, field.name];
      if (field.is === 'property' || field.is === 'properties' || field.is === 'filter' || field.is === 'sort')
        out.push({ path: at, field, within: value, database: own });
      else if (field.is === 'part' && isObject(v)) walk(v, PARTS[field.of as string].fields, at, own);
      else if (field.is === 'parts' && Array.isArray(v))
        v.forEach((item, i) => isObject(item) && walk(item, PARTS[field.of as string].fields, [...at, i], own));
    }
  };
  walk(value as Record<string, unknown>, list, [], '');
  return out;
}
