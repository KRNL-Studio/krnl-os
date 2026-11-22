import { Transform } from '@tiptap/pm/transform';
import { internalMutation } from './_generated/server';
import { v } from 'convex/values';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { access, fail } from './lib/access';
import { takeVisible } from './lib/scan';
import { sha256 } from './keys';
import { validateValues } from './lib/databaseValues';
import {
  addFor,
  createFor,
  databaseFor,
  ensurePageFor,
  propertiesFor,
  queryFor,
  updateDatabase,
  updateFor,
  viewsOf,
  visibleView,
  saveViewFor,
  deleteViewFor,
  convertPropertyFor,
  cancelConversionFor,
  appendFilesFor,
} from './databases';
import { computedReferences, prepareLocalComputed } from './lib/databaseComputed';
import { projectDatabase, relationProperties, resolveRelations, restrictedRelations, visibleRelationQuery, visibleRelationValues } from './lib/databaseRelations';
import { setParentFor } from './databaseSubitems';
import { databaseDescendants, databaseRowsFor } from '../server/engine/runtime';
import {
  automatic,
  joinKnown,
  parseCell,
  stableSerialize,
  type CellValue,
  type Filter,
  type Property,
  type Values,
  type ViewConfig,
  type ViewRequest,
} from '../shared/databases';
import { blocksNode, documentBlocks, documentMarkdown } from './lib/document';
import { markdownToBlocks } from './lib/blocknote';
import { commitPreparedDocument, liveDocument, settleEdits } from './prosemirror';

type Ctx = QueryCtx | MutationCtx;
async function currentProperties(ctx: Ctx, me: Doc<'members'>, id: Id<'databases'>) {
  const { properties } = (await ctx.db.get('databases', id))!;
  return relationProperties(properties, await restrictedRelations(ctx, me, properties));
}
type Args = Record<string, unknown>;
const text = (value: unknown, label: string) =>
  typeof value === 'string' && value.length <= 200 ? value : fail('bad_request', `${label} must be text`);
/** Text the function it is passed to checks the length of, as it does for the app. */
const words = (value: unknown, label: string) =>
  typeof value === 'string' ? value : fail('bad_request', `${label} must be text`);
const yesNo = (value: unknown, label: string) =>
  typeof value === 'boolean' ? value : fail('bad_request', `${label} must be true or false`);
/** The one of `all` that `ref` names, by ID or by name. A name more than one has, or a name that is another one's ID,
 *  is refused, never guessed: a template renamed to another's ID once had the other deleted in its place. */
function byRef<T extends { name: string }>(all: T[], ref: string, idOf: (x: T) => string, what: string, list: string, escape = ''): T {
  return findRef(all, ref, idOf, what, list, escape) ?? fail('not_found', `No ${what} ${ref}`);
}
/** As `byRef`, but nothing for a ref that names none, for a caller that reads it another way. */
function findRef<T extends { name: string }>(all: T[], ref: string, idOf: (x: T) => string, what: string, list: string, escape = '') {
  const byId = all.find((x) => idOf(x) === ref);
  const byName = all.filter((x) => x.name.toLowerCase() === ref.toLowerCase());
  if (byId && byName.some((x) => x !== byId))
    fail('bad_request', `${ref} is the ID of ${byId.name} and the name of another ${what}. Use ${byId.name}'s name, or the other's ID from ${list}.${escape}`);
  if (byName.length > 1 && !byId) fail('bad_request', `${byName.length} ${what.replace(/^\w+/, '$&s')} are called ${ref}. Use its ID from ${list}.${escape}`);
  return byId ?? byName[0];
}
/** A person or an option of `property` a value names, by ID or name, as `findRef` finds one. */
const personRef = (members: Doc<'members'>[], ref: string) =>
  findRef(members.filter((m) => !m.removed), ref, (m) => m._id, 'person', 'members')?._id;
const optionRef = (property: Property, ref: string) =>
  findRef(property.settings?.options ?? [], ref, (o) => o.id, `option of ${property.name}`, 'db_schema')?.id;
const named = <T extends { _id: string; name: string }>(all: T[], ref: string, what: string, list: string) =>
  byRef(all, ref, (x) => x._id, what, list);
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : fail('bad_request', 'Expected an object');
/** An object whose fields are all known: a misspelt one is refused, never left out unsaid. */
function onlyKnown(value: unknown, what: string, known: readonly string[]) {
  const o = object(value);
  const odd = Object.keys(o).filter((k) => !known.includes(k));
  if (odd.length) fail('bad_request', `${what} takes ${known.join(', ')}; not ${odd.join(', ')}`);
  return o;
}
/** A property by its name or its ID, as `byRef` finds one: in a row's values, a filter or a removal alike. */
const propertyFor = (properties: Property[], ref: unknown) =>
  byRef(properties, text(ref, 'Property'), (p) => p.id, 'property', 'db_schema', ' If both are taken, rename one with db_property_update and property_id.');
/** The property a call changes: by `property`, its name or ID, or by `property_id`, its ID alone, which reaches a
 *  property whose name and ID are both another's. */
/** What each of db_properties_update's changes may say. */
const PROPERTY_CHANGE_KEYS = ['property', 'property_id', 'name', 'settings'];
function targetFor(properties: Property[], a: Args) {
  if (a.property_id === undefined) return propertyFor(properties, a.property);
  if (a.property !== undefined) fail('bad_request', 'Give property or property_id, not both');
  const id = text(a.property_id, 'property_id');
  return properties.find((p) => p.id === id) ?? fail('not_found', `No property with the ID ${id}`);
}
/** The property a filter or sort names, by `property` (name or ID) or `propertyId` (ID only). Both must name the same
 *  one: otherwise one is quietly ignored, and a view shows rows the caller meant to leave out. */
function selectedProperty(properties: Property[], o: Record<string, unknown>, what: string) {
  if (o.property === null || o.propertyId === null) fail('bad_request', `${what}: property and propertyId are text; leave one out rather than null`);
  const id = o.propertyId === undefined ? undefined : text(o.propertyId, 'Property ID');
  const byId = id === undefined ? undefined : (properties.find((p) => p.id === id) ?? fail('bad_request', `No property with the ID ${id}`));
  const property = o.property === undefined ? byId : propertyFor(properties, o.property);
  if (!property) return fail('bad_request', `${what} needs property or propertyId`);
  if (byId && byId.id !== property.id)
    fail('bad_request', `${what} names two properties: ${text(o.property, 'Property')} and ${byId.id}`);
  return property;
}
async function context(ctx: Ctx, me: Doc<'members'>, a: Args, edit = false) {
  const id = ctx.db.normalizeId('databases', text(a.database, 'Database'));
  if (!id) fail('not_found', 'No such database');
  const database = await databaseFor(ctx, me, id, edit ? 'edit' : 'view');
  const members = await ctx.db
    .query('members')
    .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', me.workspaceId))
    .take(1000);
  return { database, members };
}
/** A row id a call gives; setParentFor checks it is a live row of this database. */
const rowIn = (ctx: Ctx, id: string) => ctx.db.normalizeId('databaseRows', id) ?? fail('not_found', 'No such row');
function strictCell(value: string, property: Property): CellValue {
  try {
    return parseCell(value, property, { strict: true });
  } catch (e) {
    fail('bad_request', e instanceof Error ? e.message : `${property.name} is not valid`);
  }
}
function valueFor(property: Property, value: unknown, members: Doc<'members'>[]): CellValue {
  const member = (v: string) => personRef(members, v) ?? v;
  const option = (v: string) => optionRef(property, v) ?? v;
  if (value === null) return null;
  // The title names the row. Text is read as "Untitled" when blank elsewhere, but a program that sends an
  // empty name has made a mistake, and an unnamed row cannot be found again.
  if (property.type === 'title' && typeof value === 'string' && !value.trim())
    fail('bad_request', `${property.name} is required: give the row a title`);
  if (['created_time', 'edited_time'].includes(property.type) && typeof value === 'string') return Date.parse(value);
  if (['created_by', 'edited_by'].includes(property.type) && typeof value === 'string') return member(value);
  // Options named in text are found once, as optionRef finds them, and stored by the ID found: read again, an ID could
  // be another option's name. A multi-select splits its text as parseCell does, keeping names with commas whole.
  if (['select', 'status'].includes(property.type) && typeof value === 'string' && value.trim()) return option(value.trim());
  if (property.type === 'multi_select' && typeof value === 'string') {
    const options = property.settings?.options ?? [];
    const known = (name: string) => options.some((o) => o.id === name || o.name.toLowerCase() === name.toLowerCase());
    const picked = joinKnown(value.split(','), known).map((name) => option(name.trim()));
    return picked.length ? picked : null;
  }
  // Text from an agent is read strictly: a number that could mean two things is refused, not guessed.
  const parsed = typeof value === 'string' ? strictCell(value, property) : (value as CellValue);
  if (property.type === 'person' && Array.isArray(parsed)) return parsed.map(member);
  if (['select', 'status'].includes(property.type) && typeof parsed === 'string') return option(parsed);
  if (property.type === 'multi_select' && Array.isArray(parsed)) return parsed.map(option);
  return parsed;
}
/** Refuses a second key for a property, by its name and its ID say: one value would quietly replace the other. */
function once(values: Values, property: Property, key: string) {
  if (property.id in values) fail('bad_request', `${key} names ${property.name}, which has a value already in this row; give it once`);
}
function valuesFor(properties: Property[], input: unknown, members: Doc<'members'>[]): Values {
  const values: Values = {};
  for (const [name, value] of Object.entries(object(input))) {
    const property = propertyFor(properties, name);
    once(values, property, name);
    if (automatic(property.type)) fail('bad_request', 'Automatic properties cannot be written');
    values[property.id] = valueFor(property, value, members);
  }
  return validateValues(properties, values);
}
/** A template's presets from {propertyName: value}, read as row values are. @today, @now and @me stay as written, for
 *  the template to fill in when it is used, in the shape the app's template editor saves them. */
function presetsFor(properties: Property[], input: unknown, members: Doc<'members'>[], hasToken: (text: string) => boolean): Values {
  const values: Values = {};
  for (const [name, value] of Object.entries(object(input))) {
    const property = propertyFor(properties, name);
    once(values, property, name);
    if (automatic(property.type)) fail('bad_request', 'Automatic properties cannot be preset');
    if (typeof value === 'string' && hasToken(value))
      values[property.id] =
        property.type === 'date' ? { start: value.trim() } : property.type === 'person' && value.trim() === '@me' ? ['@me'] : value;
    else values[property.id] = valueFor(property, value, members);
  }
  return values;
}
function choiceFor(property: Property, entry: unknown, members: Doc<'members'>[]): string {
  const name = text(entry, 'Filter value').trim();
  if (['person', 'created_by', 'edited_by'].includes(property.type))
    return personRef(members, name) ?? fail('bad_request', `No person ${name}`);
  if (['select', 'status', 'multi_select'].includes(property.type))
    return optionRef(property, name) ?? fail('bad_request', `No option ${name} in ${property.name}`);
  return name;
}
function filterFor(properties: Property[], raw: unknown, members: Doc<'members'>[], depth = 0): Filter {
  if (depth > 8) fail('bad_request', 'Too many filter groups');
  const filter = object(raw);
  // A misspelt or unknown condition is refused: left out, it widened what a view shows and an update reaches.
  if (filter.op === 'and' || filter.op === 'or') {
    onlyKnown(filter, 'A filter group', ['op', 'filters']);
    if (!Array.isArray(filter.filters) || filter.filters.length > 100) fail('bad_request', 'Invalid filter group');
    return { op: filter.op, filters: filter.filters.map((f) => filterFor(properties, f, members, depth + 1)) };
  }
  onlyKnown(filter, 'A filter', ['property', 'propertyId', 'op', 'value']);
  const property = selectedProperty(properties, filter, 'A filter');
  const op = text(filter.op, 'Filter condition') as Exclude<Filter, { filters: Filter[] }>['op'];
  if (op === 'any_of' || op === 'none_of') {
    // Each entry is an option or person, named by id or label. An unknown one is refused: it would match
    // nothing, so none_of would match every row, and an update could reach the whole table.
    const raw: unknown[] = Array.isArray(filter.value)
      ? filter.value
      : typeof filter.value === 'string'
        ? filter.value.split(',')
        : fail('bad_request', `${op} needs a list of values`);
    return { propertyId: property.id, op, value: raw.map((entry) => choiceFor(property, entry, members)) };
  }
  // An option is resolved once, to its ID: read again, an ID could be another option's name.
  const options = ['select', 'status', 'multi_select'].includes(property.type);
  let value =
    ['empty', 'not_empty'].includes(op)
      ? undefined
      : options && property.type !== 'multi_select' && typeof filter.value === 'string'
        ? choiceFor(property, filter.value, members)
        : valueFor(property, filter.value, members);
  if (op.includes('contains') && Array.isArray(value)) value = value[0] ?? '';
  if (property.type === 'multi_select' && typeof value === 'string' && !property.settings?.options?.some((o) => o.id === value))
    fail('bad_request', `No option ${value} in ${property.name}`);
  return { propertyId: property.id, op, ...(value !== undefined ? { value } : {}) };
}
function requestFor(properties: Property[], a: Args, members: Doc<'members'>[]): ViewRequest {
  const sorts =
    a.sorts === undefined
      ? undefined
      : (Array.isArray(a.sorts) && a.sorts.length <= 10 ? a.sorts : fail('bad_request', 'Use at most ten sorts')).map(
          (s) => {
            const sort = onlyKnown(s, 'A sort', ['property', 'propertyId', 'direction']);
            return {
              propertyId: selectedProperty(properties, sort, 'A sort').id,
              direction: text(sort.direction, 'Sort direction') as 'asc' | 'desc',
            };
          },
        );
  const totals =
    a.totals === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(object(a.totals)).map(([name, op]) => [propertyFor(properties, name).id, op]),
        );
  return {
    filters: a.filters === undefined ? undefined : filterFor(properties, a.filters, members),
    sorts,
    totals: totals as ViewRequest['totals'],
    groupBy: a.group_by === undefined ? undefined : propertyFor(properties, a.group_by).id,
    search: a.search === undefined ? undefined : text(a.search, 'Search'),
    cursor:
      a.cursor === undefined
        ? undefined
        : typeof a.cursor === 'string' && a.cursor.length <= 2_000_000
          ? a.cursor
          : fail('bad_request', 'Invalid cursor'),
    limit: a.limit === undefined ? 100 : Number(a.limit),
  };
}
const VIEW_TYPES = ['table', 'board', 'list', 'gallery', 'calendar', 'timeline'] as const;
/** Settings that name a property. An agent names it, or gives its ID. */
const PROPERTY_SETTINGS = ['swimlane', 'dateProperty', 'coverProperty', 'endDateProperty'];
const VIEW_SETTINGS = [...PROPERTY_SETTINGS, 'cardSize', 'calendarMode', 'timelineZoom', 'timelineTable', 'showEmptyGroups'];
/** What a choice option has. A misspelt one (`gruop`) is refused, so an option never lands in the wrong group. */
const OPTION_KEYS = ['id', 'name', 'color', 'group'];
type Option = NonNullable<NonNullable<Property['settings']>['options']>[number];
/** What a property's settings hold (Property in shared/databases.ts), with the keys of the ones that are objects.
 *  `pinned` is the record page's (src/databases/presentation.ts). A misspelt key (`minn`) is refused, never saved unread. */
const SETTINGS_WITHIN = {
  formula: ['expression', 'resultType', 'bindings', 'relatedBindings'],
  rollup: ['relationId', 'propertyId', 'operation'],
  relation: ['databaseId', 'pairedPropertyId', 'twoWay'],
} as const;
const SETTING_KEYS = [...Object.keys(SETTINGS_WITHIN), 'format', 'currency', 'min', 'max', 'prefix', 'relative', 'hideWhenEmpty', 'options', 'pinned'];
function settingsInput(value: unknown) {
  const settings = onlyKnown(value, 'settings', SETTING_KEYS);
  for (const [key, known] of Object.entries(SETTINGS_WITHIN))
    if (settings[key] != null) onlyKnown(settings[key], `settings.${key}`, known);
  return settings;
}
/** A saved view's settings from an agent's call, laid over the ones it has. Properties go by name or ID, filters and
 *  sorts as db_query takes them, and null clears a setting. */
function viewConfigFor(properties: Property[], a: Args, members: Doc<'members'>[], base: ViewConfig): ViewConfig {
  const given = (key: string) => a[key] !== undefined && a[key] !== null;
  const request = requestFor(
    properties,
    { filters: a.filters ?? undefined, sorts: a.sorts ?? undefined, totals: a.totals ?? undefined, group_by: a.group_by ?? undefined },
    members,
  );
  const config: ViewConfig = { ...base };
  // These two are merged, setting by setting, so null on the whole would clear nothing. It is refused, not ignored.
  for (const merged of ['settings', 'widths'])
    if (a[merged] === null) fail('bad_request', `${merged} takes the ones to change; set one to null to clear it`);
  const set = <K extends keyof ViewConfig>(arg: string, key: K, value: () => ViewConfig[K]) => {
    if (a[arg] === null) delete config[key];
    else if (given(arg)) config[key] = value();
  };
  set('filters', 'filters', () => request.filters);
  set('sorts', 'sorts', () => request.sorts);
  set('totals', 'totals', () => request.totals);
  set('group_by', 'groupBy', () => request.groupBy);
  set('properties', 'visibleProperties', () =>
    (Array.isArray(a.properties) ? a.properties : fail('bad_request', 'properties must be a list')).map(
      (ref) => propertyFor(properties, ref).id,
    ),
  );
  set('frozen', 'frozen', () => (typeof a.frozen === 'number' ? a.frozen : fail('bad_request', 'frozen must be a number')));
  // Widths are merged into the view's, by property name; null on one goes back to its default width.
  set('widths', 'widths', () => {
    const widths = { ...base.widths };
    for (const [ref, width] of Object.entries(object(a.widths))) {
      const id = propertyFor(properties, ref).id;
      if (width === null) delete widths[id];
      else widths[id] = typeof width === 'number' ? width : fail('bad_request', 'A column width is a number of pixels');
    }
    return widths;
  });
  if (given('settings')) {
    const settings: Record<string, unknown> = { ...base.settings };
    for (const [key, value] of Object.entries(onlyKnown(a.settings, 'settings', VIEW_SETTINGS)))
      if (value === null) delete settings[key];
      else settings[key] = PROPERTY_SETTINGS.includes(key) ? propertyFor(properties, value).id : value;
    config.settings = settings;
  }
  return config;
}
/** The app keeps the first 100 characters of a view's name. An agent is told instead. */
function viewName(value: unknown) {
  const name = words(value, 'View name');
  return name.length > 100 ? fail('bad_request', `A view name is at most 100 characters; this one is ${name.length}`) : name;
}
/** A form as an agent reads it: questions by property name. Publishing one is a person's to do. */
const formShown = (database: Doc<'databases'>, f: Doc<'databaseForms'>) => ({
  id: f._id,
  name: f.name,
  public: f.enabled,
  questions: f.fields.map((field) => ({
    property: database.properties.find((p) => p.id === field.propertyId)?.name,
    label: field.label,
    help: field.help,
    required: field.required,
  })),
  defaults: Object.fromEntries(
    Object.entries(f.defaults ?? {}).map(([id, value]) => {
      const property = database.properties.find((p) => p.id === id);
      return [property?.name ?? id, property ? shown(property, value as CellValue) : value];
    }),
  ),
  thankYou: f.thankYou,
  redirect: f.redirect,
  dailyLimit: f.dailyLimit,
});
const viewShown = (view: Doc<'databaseViews'>) => ({
  id: view._id,
  name: view.name,
  type: view.type,
  config: view.config,
  visibility: view.visibility ?? 'shared',
});
function propertyInput(raw: unknown): Property {
  const p = onlyKnown(raw, 'A property', ['id', 'name', 'type', 'settings']);
  const settings = p.settings === undefined ? undefined : settingsInput(p.settings);
  const options = settings?.options;
  return {
    id: p.id === undefined ? `p_${crypto.randomUUID().replace(/-/g, '')}` : text(p.id, 'Property ID'),
    name: text(p.name, 'Property name'),
    type: text(p.type, 'Property type') as Property['type'],
    ...(settings
      ? {
          settings: {
            ...settings,
            ...(Array.isArray(options)
              ? {
                  options: options.map((o, i) =>
                    typeof o === 'string'
                      ? { id: `o${i}`, name: o, color: '#3b82f6', ...(p.type === 'status' ? { group: 'todo' } : {}) }
                      : (onlyKnown(o, 'An option', OPTION_KEYS) as Option),
                  ),
                }
              : {}),
          },
        }
      : {}),
  };
}
/** A property with an agent's changes: a new name, or settings merged over its own. An option given by name, or by
 *  id to rename it, keeps the id it has, so rows that chose it still do; an option left out is cleared from every row. */
function changedProperty(p: Property, a: Args): Property {
  if (a.type !== undefined && a.type !== p.type)
    fail('bad_request', 'A property’s type is changed with db_property_convert, which converts its values');
  if (a.name === undefined && a.settings === undefined) fail('bad_request', 'Give a new name or settings');
  const settings = a.settings === undefined ? undefined : settingsInput(a.settings);
  const options = settings?.options;
  if (options !== undefined && !Array.isArray(options)) fail('bad_request', 'options must be a list');
  const had = p.settings?.options ?? [];
  return {
    ...p,
    ...(a.name === undefined ? {} : { name: text(a.name, 'Property name') }),
    ...(settings
      ? {
          settings: {
            ...p.settings,
            ...settings,
            ...(options
              ? {
                  options: options.map((o) => {
                    const given = typeof o === 'string' ? { name: o } : onlyKnown(o, 'An option', OPTION_KEYS);
                    const name = text(given.name, 'Option name');
                    const id = given.id === undefined ? undefined : text(given.id, 'Option ID');
                    const alike = had.filter((x) => x.name.toLowerCase() === name.toLowerCase());
                    // Two options with this name: picking one would clear the rows that hold the other.
                    const same =
                      (id === undefined ? undefined : had.find((x) => x.id === id)) ??
                      (alike.length > 1
                        ? fail('bad_request', `${alike.length} options of ${p.name} are called ${name}. Give each as {id, name}, with its ID from db_schema.`)
                        : alike[0]);
                    // An id that names no option, on a name another option has, is a mistake, not a rename.
                    if (id !== undefined && same && same.id !== id)
                      fail('bad_request', `The option ${same.name} has the id ${same.id}, not ${id}`);
                    return {
                      ...(same ?? {
                        id: `o_${crypto.randomUUID().replace(/-/g, '')}`,
                        color: '#3b82f6',
                        ...(p.type === 'status' ? { group: 'todo' } : {}),
                      }),
                      ...given,
                      name,
                      ...(same ? { id: same.id } : {}),
                    };
                  }),
                }
              : {}),
          },
        }
      : {}),
  };
}
/** A cell as an agent reads it: options by label, everything else as stored. */
function shown(property: Property | undefined, value: CellValue | undefined): CellValue {
  if (!property) return value ?? null;
  const label = (id: string) => property.settings?.options?.find((o) => o.id === id)?.name ?? id;
  if (['select', 'status'].includes(property.type) && typeof value === 'string') return label(value);
  if (property.type === 'multi_select' && Array.isArray(value)) return value.map(label);
  return value ?? null;
}
function rowSnapshot(row: Doc<'databaseRows'>) {
  return sha256(
    stableSerialize({
      values: row.values,
      order: row.order,
      editedAt: row.editedAt,
      archived: row.archived,
      pageId: row.pageId,
    }),
  );
}
/** A row as a confirmation binds it. An edit that reaches its sub-items (archiving or reordering it) binds
 *  them too, so a row added under it, or one changed, after the preview makes the confirmation fail. */
async function targetSnapshot(row: Doc<'databaseRows'>, reachesSubitems: boolean) {
  if (!reachesSubitems) return rowSnapshot(row);
  const below = (await databaseDescendants(row.databaseId, row._id)) as Doc<'databaseRows'>[];
  return sha256(
    stableSerialize({
      row: await rowSnapshot(row),
      parentId: row.parentId ?? null,
      below: await Promise.all(
        below
          .sort((x, y) => (x._id < y._id ? -1 : 1))
          .map(async (r) => [r._id, r.parentId ?? null, await rowSnapshot(r)]),
      ),
    }),
  );
}

/** The most databases db_list reads, archived and hidden ones included. */
const LIST_READ = 5000;

export async function databaseAction(ctx: MutationCtx, me: Doc<'members'>, action: string, a: Args): Promise<unknown> {
  if (action === 'db_list') {
    const ac = access(ctx, me);
    const { rows, truncated } = await takeVisible(
      a.projectId
        ? ctx.db
            .query('databases')
            .withIndex('by_workspaceId_and_projectId', (q) =>
              q.eq('workspaceId', me.workspaceId).eq('projectId', a.projectId as Id<'projects'>),
            )
        : ctx.db.query('databases').withIndex('by_workspaceId', (q) => q.eq('workspaceId', me.workspaceId)),
      1000,
      async (d) => !d.archived && (await ac.can(d, 'docs', 'view')),
      LIST_READ,
    );
    // Archived and hidden databases are read too, so a long-lived workspace could make a list as slow as it likes.
    // A list that stops short, at 1000 or at what it reads, says so: one left out is never taken as missing.
    if (truncated)
      fail('bad_request', 'There are too many databases here to list them all at once. Give a project to list its own.');
    return rows.map((d) => ({ id: d._id, name: d.name, rowCount: d.rowCount, projectId: d.projectId, folderId: d.folderId }));
  }
  if (action === 'db_create') {
    const properties =
      a.properties === undefined
        ? undefined
        : Array.isArray(a.properties)
          ? a.properties.map(propertyInput)
          : fail('bad_request', 'Properties must be a list');
    return {
      id: await createFor(ctx, me, {
        name: text(a.name, 'Name'),
        projectId: a.projectId as Id<'projects'> | undefined,
        folderId: a.folderId as Id<'folders'> | undefined,
        properties,
      }),
    };
  }
  const write =
    ['db_update', 'db_rows_add', 'db_rows_duplicate', 'db_rows_update', 'db_row_move', 'db_property_add', 'db_property_update', 'db_properties_update', 'db_property_remove', 'db_properties_order', 'db_property_convert', 'db_property_convert_cancel', 'db_form_save', 'db_form_delete', 'db_template_save', 'db_template_duplicate', 'db_template_delete', 'db_templates_set'].includes(action) ||
    (action === 'db_row_page' && (a.markdown !== undefined || a.blocks !== undefined)) ||
    // Making a row's page needs only view access, as in the app; attaching files needs edit.
    (action === 'db_row_files' && a.files !== undefined);
  const { database, members } = await context(ctx, me, a, write);
  if (action === 'db_templates') {
    const { listTemplatesFor } = await import('./databaseTemplates');
    const hidden = await restrictedRelations(ctx, me, database.properties);
    const named = (id: string) => database.properties.find((p) => p.id === id)?.name ?? id;
    return (await listTemplatesFor(ctx, me, database._id)).map((t) => ({
      id: t._id,
      name: t.name,
      default: database.defaultTemplateId === t._id,
      pageId: t.pageId,
      presets: Object.fromEntries(Object.entries(visibleRelationValues((t.values ?? {}) as Values, hidden)).map(([id, value]) => [named(id), value])),
    }));
  }
  if (['db_template_save', 'db_template_duplicate', 'db_template_delete', 'db_templates_set'].includes(action)) {
    const templates = await import('./databaseTemplates');
    const rows = await templates.listTemplatesFor(ctx, me, database._id);
    // By `template`, its name or ID, or by `template_id`, its ID alone, which reaches one whose name is another's ID.
    const pick = (ref: unknown) => {
      if (a.template_id === undefined)
        return byRef(rows, text(ref, 'Template'), (t) => t._id, 'template', 'db_templates', ' Or name it by template_id.');
      if (a.template !== undefined) fail('bad_request', 'Give template or template_id, not both');
      const id = text(a.template_id, 'template_id');
      return rows.find((t) => t._id === id) ?? fail('not_found', `No template with the ID ${id}`);
    };
    if (action === 'db_template_save') {
      const existing = a.template === undefined && a.template_id === undefined ? undefined : pick(a.template);
      const values =
        a.values === undefined
          ? ((existing?.values ?? {}) as Values)
          : presetsFor(database.properties, a.values, members, templates.hasToken);
      const name = a.name === undefined ? (existing?.name ?? fail('bad_request', 'Give the template a name')) : words(a.name, 'Name');
      return { id: await templates.saveTemplateFor(ctx, me, database, { templateId: existing?._id, name, values }) };
    }
    if (action === 'db_template_duplicate') {
      const id = await templates.duplicateTemplateFor(ctx, me, database, pick(a.template)._id);
      const copy = (await ctx.db.get('databaseTemplates', id))!;
      return { id, name: copy.name, pageId: copy.pageId };
    }
    if (action === 'db_template_delete') {
      await templates.removeTemplateFor(ctx, me, database, pick(a.template)._id);
      return { ok: true };
    }
    const defaultId = a.default === undefined ? undefined : a.default === null ? null : pick(a.default)._id;
    if (a.order !== undefined && !Array.isArray(a.order)) fail('bad_request', 'order must be a list of template names');
    const order = a.order?.map((ref) => pick(ref)._id);
    if (defaultId === undefined && !order) fail('bad_request', 'Give default or order');
    await templates.configureTemplatesFor(ctx, me, database, { defaultId, order });
    return { ok: true };
  }
  if (action === 'db_forms') {
    const { listFormsFor } = await import('./databaseForms');
    const hidden = await restrictedRelations(ctx, me, database.properties);
    return (await listFormsFor(ctx, me, database._id)).map((f) => formShown(database, { ...f, defaults: visibleRelationValues(f.defaults, hidden) }));
  }
  if (action === 'db_form_save' || action === 'db_form_delete') {
    const forms = await import('./databaseForms');
    const all = await forms.listFormsFor(ctx, me, database._id);
    const ref = a.form === undefined ? undefined : text(a.form, 'Form');
    const form = ref === undefined ? undefined : named(all, ref, 'form', 'db_forms');
    if (action === 'db_form_delete') {
      if (!form) fail('bad_request', 'Name the form to delete');
      await forms.removeFormFor(ctx, me, database, form._id);
      return { ok: true };
    }
    const hidden = await restrictedRelations(ctx, me, database.properties);
    const properties = relationProperties(database.properties, hidden);
    if (!form && a.questions === undefined) fail('bad_request', 'Give a new form its questions');
    const fields =
      a.questions === undefined
        ? form!.fields
        : (Array.isArray(a.questions) ? a.questions : fail('bad_request', 'questions must be a list')).map((q) => {
            const question = typeof q === 'string' ? { property: q } : onlyKnown(q, 'A question', ['property', 'label', 'help', 'required']);
            const property = propertyFor(properties, question.property);
            return {
              propertyId: property.id,
              label: question.label === undefined ? property.name : words(question.label, 'Question label'),
              help: question.help === undefined ? '' : words(question.help, 'Question help'),
              required: question.required === undefined ? false : yesNo(question.required, 'required'),
            };
          });
    const id = await forms.saveFormFor(ctx, me, database, {
      formId: form?._id,
      name: a.name === undefined ? (form?.name ?? fail('bad_request', 'Give the form a name')) : words(a.name, 'Form name'),
      fields,
      defaults: a.defaults === undefined ? (form?.defaults ?? {}) : valuesFor(properties, a.defaults, members),
      thankYou: a.thank_you === undefined ? (form?.thankYou ?? '') : words(a.thank_you, 'Thank-you message'),
      redirect: a.redirect === undefined ? form?.redirect : a.redirect === null ? undefined : words(a.redirect, 'Redirect'),
      // Left out, saveFormFor keeps the limit the form has.
      dailyLimit:
        a.daily_limit === undefined || typeof a.daily_limit === 'number'
          ? a.daily_limit
          : fail('bad_request', 'daily_limit must be a number of responses a day'),
    });
    const saved = (await ctx.db.get('databaseForms', id))!;
    return formShown(database, { ...saved, defaults: visibleRelationValues(saved.defaults, hidden) });
  }
  if (action === 'db_schema') {
    const views = await viewsOf(ctx, database._id);
    const { database: { properties }, hidden } = await projectDatabase(ctx, me, database);
    return {
      id: database._id,
      name: database.name,
      properties,
      rowCount: database.rowCount,
      views: views.filter((view) => visibleView(view, me)).map((view) => viewShown({ ...view, config: visibleRelationQuery(view.config, hidden) })),
      // A type change part way through: db_property_convert carries it on, or db_property_convert_cancel stops it.
      conversion: database.conversion && {
        property: properties.find((p) => p.id === database.conversion!.propertyId)?.name,
        type: database.conversion.target.type,
        batch_id: database.conversion.batchId,
        cursor: database.conversion.cursor,
      },
    };
  }
  if (action === 'db_query') {
    const hidden = await restrictedRelations(ctx, me, database.properties);
    const properties = relationProperties(database.properties, hidden);
    const request = visibleRelationQuery(requestFor(properties, a, members), hidden);
    // A formula or rollup is filtered, sorted, grouped or totalled on in SQL, so its values are stored first, as
    // the app's prepareView does. That writes, so it runs only when asked for, on the write path.
    if (a.prepare !== undefined && yesNo(a.prepare, 'prepare')) await prepareLocalComputed(ctx, me, database, request);
    else {
      const unstored = computedReferences(database.properties, request).filter((id) => !database.storedComputed?.includes(id));
      if (unstored.length)
        fail(
          'bad_request',
          `${unstored.map((id) => database.properties.find((p) => p.id === id)!.name).join(', ')} must be stored before a query can use it. ${
            // Remote MCP acts as a person and cannot store them (agentApi.ts, remoteMember); a device's agent can.
            me.kind === 'human'
              ? 'Open a view with this filter in KRNL OS once, which stores them.'
              : 'Call db_query again with prepare: true.'
          }`,
        );
    }
    const result = await queryFor(ctx, me, database._id, request);
    return {
      ...result,
      aggregates: Object.fromEntries(
        Object.entries(result.aggregates).map(([id, value]) => [
          properties.find((p) => p.id === id)!.name,
          value,
        ]),
      ),
      // Groups read like the rows do: an option by its label, never its id (o2).
      groups: result.groups.map((group) => ({
        ...group,
        value: shown(properties.find((p) => p.id === request.groupBy), group.value),
      })),
      rows: result.rows.map((row) => ({
        id: row._id,
        values: Object.fromEntries(properties.filter((p) => !hidden.has(p.id)).map((p: Property) => [p.name, shown(p, row.values[p.id])])),
        relations: Object.fromEntries(
          Object.entries(row.relations ?? {}).map(([id, value]) => [
            properties.find((p) => p.id === id)!.name,
            value,
          ]),
        ),
        errors: Object.fromEntries(
          Object.entries(row.computedErrors ?? {}).map(([id, value]) => [
            properties.find((p) => p.id === id)!.name,
            value,
          ]),
        ),
        pageId: row.pageId,
        editedAt: row.editedAt,
      })),
    };
  }
  if (action === 'db_rows_add') {
    if (!Array.isArray(a.rows) || a.rows.length > 500) fail('bad_request', 'Add up to 500 rows');
    const parent = a.parent === undefined ? undefined : rowIn(ctx, text(a.parent, 'Parent'));
    // A template by name or ID, as db_template_delete finds one; empty text adds a blank row past the default.
    const ref = a.template === undefined ? undefined : text(a.template, 'Template');
    const { listTemplatesFor } = await import('./databaseTemplates');
    const template = ref ? named(await listTemplatesFor(ctx, me, database._id), ref, 'template', 'db_templates').name : ref;
    const added = await addFor(
      ctx,
      me,
      database._id,
      a.rows.map((r) => valuesFor(database.properties, r, members)),
      a.key_property === undefined ? undefined : propertyFor(database.properties, a.key_property).id,
      a.batch_id === undefined ? undefined : text(a.batch_id, 'Batch ID'),
      template,
    );
    // Under a row, as a sub-item is added in the app, in the same undo batch.
    if (parent) for (const id of added.ids) await setParentFor(ctx, me, database._id, id, parent, added.batchId);
    return added;
  }
  if (action === 'db_row_move') {
    const batchId = crypto.randomUUID();
    const parent = a.parent === null ? null : rowIn(ctx, text(a.parent, 'Parent'));
    await setParentFor(ctx, me, database._id, rowIn(ctx, text(a.row, 'Row')), parent, batchId);
    return { batchId };
  }
  if (action === 'db_update') {
    // updateDatabase holds the name, icon and description limits the app has, after trimming the name as the app does.
    const optional = (key: string, label: string) => {
      const value = a[key];
      if (value === undefined) return undefined;
      return typeof value === 'string' ? value : fail('bad_request', `${label} must be text`);
    };
    await updateDatabase(ctx, me, database, {
      name: optional('name', 'Name'),
      icon: optional('icon', 'Icon'),
      description: optional('description', 'Description'),
    });
    const after = (await ctx.db.get('databases', database._id))!;
    return { id: after._id, name: after.name, icon: after.icon ?? null, description: after.description };
  }
  if (action === 'db_row_files') {
    const rowId = ctx.db.normalizeId('databaseRows', text(a.row, 'Row')) ?? fail('not_found', 'No such row');
    // Without files it makes the row's page, the one place a row's files are uploaded to. A property given then is
    // checked first, so nothing is uploaded for a call that would be refused after.
    if (a.files === undefined) {
      if (a.property !== undefined && propertyFor(database.properties, a.property).type !== 'files')
        fail('bad_request', 'Choose a files property');
      return { pageId: await ensurePageFor(ctx, me, database._id, rowId) };
    }
    const property = propertyFor(database.properties, a.property);
    if (!Array.isArray(a.files)) fail('bad_request', 'files must be a list of storage IDs');
    return appendFilesFor(ctx, me, database, {
      rowId,
      propertyId: property.id,
      storageIds: a.files.map((id) => text(id, 'Storage ID')),
    });
  }
  if (action === 'db_property_convert') {
    const going = database.conversion;
    /** The property as this call asks for it to be. Asked again of a conversion that is going, it is laid over the
     *  target that conversion has, so the options it named keep the ids they were given then. */
    const asked = (going?: Property) => {
      const old = propertyFor(database.properties, a.property);
      const type = text(a.type, 'Property type') as Property['type'];
      if (type === old.type) fail('bad_request', `${old.name} is a ${type} property already`);
      const typed = going?.id === old.id && going.type === type ? going : { ...old, type };
      return a.name === undefined && a.settings === undefined ? typed : changedProperty(typed, { ...a, type: undefined });
    };
    let target: Property;
    let batchId: string;
    if (a.cursor !== undefined) {
      if (!going || going.batchId !== a.batch_id) fail('conflict', 'No such conversion is going; start it again');
      target = going.target;
      batchId = going.batchId;
      // It carries on as it started. A call that asks for something else is refused, not quietly read as the same.
      if (
        [a.property, a.type, a.name, a.settings].some((x) => x !== undefined) &&
        (a.property === undefined || a.type === undefined || stableSerialize(asked(target)) !== stableSerialize(target))
      )
        fail('conflict', `This conversion makes ${target.name} a ${target.type} property. Carry it on with only its cursor and batch_id, or cancel it first.`);
    } else {
      if (a.batch_id !== undefined)
        fail('bad_request', 'batch_id carries on a conversion with its cursor. Leave both out to start one.');
      target = asked();
      batchId = crypto.randomUUID();
    }
    const page = await convertPropertyFor(ctx, me, database, {
      property: target,
      cursor: a.cursor === undefined ? undefined : text(a.cursor, 'Cursor'),
      batchId,
    });
    return { done: page.cursor === null, cursor: page.cursor, batch_id: batchId, cleared: page.cleared };
  }
  if (action === 'db_property_convert_cancel') {
    if (!database.conversion) return { ok: true, cancelled: false };
    await cancelConversionFor(ctx, database);
    return { ok: true, cancelled: true };
  }
  if (action === 'db_view_save' || action === 'db_view_delete') {
    const views = (await viewsOf(ctx, database._id)).filter((view) => visibleView(view, me));
    const ref = a.view === undefined ? undefined : text(a.view, 'View');
    const view = ref === undefined ? undefined : named(views, ref, 'view', 'db_schema');
    if (action === 'db_view_delete') {
      if (!view) fail('bad_request', 'Name the view to delete');
      await deleteViewFor(ctx, me, database, view._id);
      return { ok: true };
    }
    const type = a.type === undefined ? (view?.type ?? 'table') : text(a.type, 'View type');
    if (!VIEW_TYPES.includes(type as (typeof VIEW_TYPES)[number]))
      fail('bad_request', `A view is one of ${VIEW_TYPES.join(', ')}`);
    if (a.visibility !== undefined && a.visibility !== 'shared' && a.visibility !== 'personal')
      fail('bad_request', 'visibility is shared or personal');
    const id = await saveViewFor(ctx, me, database, {
      viewId: view?._id,
      name: a.name === undefined ? (view?.name ?? type) : viewName(a.name),
      type: type as (typeof VIEW_TYPES)[number],
      config: viewConfigFor(database.properties, a, members, (view?.config ?? {}) as ViewConfig),
      visibility: a.visibility,
    });
    return viewShown((await ctx.db.get('databaseViews', id))!);
  }
  if (action === 'db_property_update' || action === 'db_property_remove' || action === 'db_properties_order') {
    const all = database.properties;
    let next: Property[];
    if (action === 'db_properties_order') {
      if (!Array.isArray(a.order)) fail('bad_request', 'order must be a list of property names');
      next = a.order.map((ref) => propertyFor(all, ref));
      if (next.length !== all.length || new Set(next.map((p) => p.id)).size !== all.length)
        fail('bad_request', 'Order every property once');
    } else {
      const target = targetFor(all, a);
      if (action === 'db_property_remove') {
        if (target.type === 'title') fail('bad_request', 'Keep the title property');
        next = all.filter((p) => p.id !== target.id);
      } else next = all.map((p) => (p.id === target.id ? changedProperty(p, a) : p));
    }
    await propertiesFor(ctx, me, database._id, next);
    return currentProperties(ctx, me, database._id);
  }
  if (action === 'db_properties_update') {
    // Every change is read against the properties as they are now, and saved in one step: two can swap names, which
    // one at a time would refuse halfway (KOB-136).
    if (!Array.isArray(a.changes) || !a.changes.length) fail('bad_request', 'changes must be a list of property changes');
    if (a.changes.length > 200) fail('bad_request', `changes has ${a.changes.length} items; the limit is 200`);
    const all = database.properties;
    const next = new Map(all.map((p) => [p.id, p]));
    for (const [i, raw] of (a.changes as unknown[]).entries()) {
      const change = onlyKnown(raw, `changes[${i}]`, PROPERTY_CHANGE_KEYS);
      const target = targetFor(all, change);
      if (next.get(target.id) !== target) fail('bad_request', `changes[${i}]: ${target.name} is changed twice. Give each property once.`);
      next.set(target.id, changedProperty(target, change));
    }
    await propertiesFor(ctx, me, database._id, all.map((p) => next.get(p.id)!));
    return currentProperties(ctx, me, database._id);
  }
  if (action === 'db_property_add') {
    const property = propertyInput(a.property);
    await propertiesFor(ctx, me, database._id, [...database.properties, property]);
    return (await currentProperties(ctx, me, database._id)).find((p) => p.id === property.id)!;
  }
  if (action === 'db_row_page') {
    const rowId = ctx.db.normalizeId('databaseRows', text(a.row, 'Row'));
    const row = rowId ? await ctx.db.get('databaseRows', rowId) : null;
    if (!row || row.archived || row.databaseId !== database._id) fail('not_found', 'No such row');
    if (!write) {
      if (!row.pageId) return { pageId: null, revision: 0, baseVersion: 0, markdown: '', blocks: [] };
      // Typing on the page is recorded first, so the revision read covers it.
      await settleEdits(ctx, row.pageId);
      const doc = (await ctx.db.get('docs', row.pageId))!;
      if (!doc || doc.databaseRowId !== row._id) fail('not_found', 'No such row page');
      const live = await liveDocument(ctx, row.pageId);
      return {
        pageId: row.pageId,
        revision: doc.revision ?? 0,
        baseVersion: live.version,
        markdown: documentMarkdown(live.doc),
        blocks: documentBlocks(live.doc),
      };
    }
    if (a.mode !== undefined && a.mode !== 'append' && a.mode !== 'replace')
      fail('bad_request', 'Use append or replace');
    if ((a.markdown === undefined) === (a.blocks === undefined)) fail('bad_request', 'Provide markdown or blocks');
    if (a.markdown !== undefined && (typeof a.markdown !== 'string' || a.markdown.length > 900_000))
      fail('bad_request', 'Invalid page body');
    if (a.blocks !== undefined && !Array.isArray(a.blocks)) fail('bad_request', 'Blocks must be a list');
    if (a.mode !== 'append' && a.expectedRevision === undefined && a.baseVersion === undefined)
      fail('bad_request', 'Read the page first and supply expectedRevision or baseVersion');
    const pageId = await ensurePageFor(ctx, me, database._id, row._id);
    await settleEdits(ctx, pageId);
    const doc = (await ctx.db.get('docs', pageId))!;
    const live = await liveDocument(ctx, pageId);
    const incoming = blocksNode((a.blocks as unknown[] | undefined) ?? markdownToBlocks(a.markdown as string));
    const transform = new Transform(live.doc);
    const end = 1 + live.doc.firstChild!.content.size;
    if (a.mode === 'append') transform.insert(end, incoming.firstChild!.content);
    else transform.replaceWith(1, end, incoming.firstChild!.content);
    const revision = a.expectedRevision === undefined ? undefined : Number(a.expectedRevision);
    const version = a.baseVersion === undefined ? undefined : Number(a.baseVersion);
    const result = await commitPreparedDocument(ctx, me, {
      docId: pageId,
      content: JSON.stringify(transform.doc.toJSON()),
      expectedRevision: !row.pageId && revision === 0 ? doc.revision : (revision ?? doc.revision),
      baseVersion: !row.pageId && version === 0 ? live.version : version,
      reason: 'database agent edit',
    });
    return { pageId, ...result };
  }
  if (action === 'db_rows_duplicate') {
    if (!Array.isArray(a.rows) || !a.rows.every((r) => typeof r === 'string')) fail('bad_request', 'rows must be a list of row IDs');
    const ids = a.rows.map((r) => ctx.db.normalizeId('databaseRows', r) ?? fail('not_found', `No such row ${r}`));
    const { duplicateRowsFor } = await import('./databaseRowCopies');
    const r = await duplicateRowsFor(ctx, me, database._id, ids);
    return { duplicated: r.done, ids: r.ids, skipped: r.skipped, batch_id: r.batchId };
  }
  if (action !== 'db_rows_update') fail('bad_request', 'Unknown database action');
  const dryRun = a.dry_run !== undefined && yesNo(a.dry_run, 'dry_run');
  if (dryRun && a.confirmation !== undefined) fail('bad_request', 'dry_run previews and confirmation applies; give one of them');
  // One way of choosing rows: a filter given beside row IDs used to be dropped, and the named rows changed anyway.
  const ways = (['edits', 'row_ids', 'filters'] as const).filter((k) => a[k] !== undefined);
  if (ways.length > 1) fail('bad_request', `Choose rows with one of edits, row_ids or filters; not ${ways.join(' and ')}`);
  // The rest of a query only narrows or pages a filter's rows. Beside named rows it was ignored, as a filter was.
  const narrowing = (['search', 'sorts', 'cursor', 'limit', 'group_by', 'totals'] as const).filter((k) => a[k] !== undefined);
  if (a.filters === undefined && narrowing.length)
    fail('bad_request', `${narrowing.join(' and ')} ${narrowing.length > 1 ? 'go' : 'goes'} with filters; rows named by edits or row_ids are those rows`);
  if (a.edits !== undefined && a.values !== undefined) fail('bad_request', 'Each edit has its own values; give values only with row_ids or filters');
  const perRow =
    a.edits === undefined
      ? undefined
      : (Array.isArray(a.edits) && a.edits.length <= 500 ? a.edits : fail('bad_request', 'Edit up to 500 rows')).map(
          (e) => {
            const edit = onlyKnown(e, 'An edit', ['id', 'values', 'order', 'archived', 'archive_children']);
            const id = ctx.db.normalizeId('databaseRows', text(edit.id, 'Row ID'));
            if (!id) fail('bad_request', 'Invalid row ID');
            const order = edit.order === undefined ? undefined : typeof edit.order === 'number' ? edit.order : fail('bad_request', 'order must be a number');
            const archived = edit.archived === undefined ? undefined : yesNo(edit.archived, 'archived');
            // Restoring brings back only the row, as it does in the app; its sub-items are restored by their IDs.
            if (edit.archive_children !== undefined && archived !== true)
              fail('bad_request', 'archive_children goes with archived: true. Restore each sub-item by its ID.');
            return {
              id,
              values: edit.values === undefined ? {} : valuesFor(database.properties, edit.values, members),
              order,
              archived,
              archiveChildren: edit.archive_children === undefined ? undefined : yesNo(edit.archive_children, 'archive_children'),
            };
          },
        );
  if (perRow)
    for (const edit of perRow) edit.values = await resolveRelations(ctx, me, database.properties, edit.values);
  const common = perRow
    ? undefined
    : await resolveRelations(ctx, me, database.properties, valuesFor(database.properties, a.values, members));
  const ids =
    perRow?.map((e) => e.id) ??
    (a.row_ids === undefined
      ? undefined
      : (Array.isArray(a.row_ids) && a.row_ids.length <= 500
          ? a.row_ids
          : fail('bad_request', 'Use up to 500 row IDs')
        ).map(
          (raw) => ctx.db.normalizeId('databaseRows', text(raw, 'Row ID')) ?? fail('bad_request', 'Invalid row ID'),
        ));
  if (ids && new Set(ids).size !== ids.length) fail('bad_request', 'Use each row once');
  // A restore names archived rows; updateFor refuses any other change to one.
  const withArchived = perRow?.some((e) => e.archived === false);
  const edit = (rowId: string) => perRow?.find((e) => e.id === rowId);
  const reachesSubitems = (rowId: string) => {
    const e = edit(rowId);
    return e?.archived === true || e?.order !== undefined;
  };
  // Rows named by ID change in the order given, as one by one in the app: archiving a child, then its parent, is not
  // the same as the other way round. Rows found by filters change in the query's order.
  const position = new Map<string, number>(ids?.map((id, i) => [id, i]));
  /** Makes the change to each row, and lists the sub-items an archive took with it so they can be restored by ID. */
  const apply = async (found: { _id: string }[], batchId: string) => {
    const rows = ids ? [...found].sort((x, y) => position.get(x._id)! - position.get(y._id)!) : found;
    const archivedSubitems: string[] = [];
    for (const row of rows) {
      const e = edit(row._id);
      if (e?.archived && e.archiveChildren)
        archivedSubitems.push(
          ...(await databaseDescendants(database._id, row._id)).filter((r) => !r.archived).map((r) => r._id),
        );
      await updateFor(ctx, me, database, row._id as Id<'databaseRows'>, e?.values ?? common!, batchId, e?.order, e?.archived, e?.archiveChildren);
    }
    return archivedSubitems.length ? { archivedSubitems } : {};
  };
  if (!ids && a.filters === undefined) fail('bad_request', 'Choose row_ids, edits, or filters');
  // A filter page is 500 rows, or the fewer that limit asks for.
  const request = ids ? undefined : { ...requestFor(database.properties, a, members), ...(a.limit === undefined ? { limit: 500 } : {}) };
  const signature = await sha256(
    stableSerialize({
      databaseId: database._id,
      properties: database.properties,
      ids,
      request,
      common,
      perRow,
      batchId: a.batch_id,
    }),
  );
  if (a.confirmation !== undefined) {
    const id = ctx.db.normalizeId('databaseConfirmations', text(a.confirmation, 'Confirmation'));
    const approval = id ? await ctx.db.get('databaseConfirmations', id) : null;
    if (
      !approval ||
      approval.by !== me._id ||
      approval.databaseId !== database._id ||
      approval.signature !== signature ||
      approval.expiresAt < Date.now()
    )
      fail('conflict', 'Preview this exact update again');
    const current = (await databaseRowsFor(database._id, database.properties, {
      rowIds: approval.targets.map((r) => r.rowId),
      withArchived,
    })) as Doc<'databaseRows'>[];
    const snapshots = new Map(
      await Promise.all(
        current.map(async (row) => [row._id, await targetSnapshot(row, reachesSubitems(row._id))] as const),
      ),
    );
    if (
      current.length !== approval.targets.length ||
      approval.targets.some((t) => snapshots.get(t.rowId) !== t.snapshot)
    )
      fail('conflict', 'Rows changed after the preview; preview again');
    const subitems = await apply(current, approval.batchId);
    await ctx.db.delete('databaseConfirmations', approval._id);
    return {
      updated: current.length,
      batchId: approval.batchId,
      cursor: approval.cursor,
      totalMatched: approval.totalMatched,
      ...subitems,
    };
  }
  if (request) await prepareLocalComputed(ctx, me, database, request);
  const page = ids
    ? {
        rows: (await databaseRowsFor(database._id, database.properties, { rowIds: ids, withArchived })) as Doc<'databaseRows'>[],
        cursor: null,
        total: ids.length,
      }
    : await queryFor(ctx, me, database._id, request!);
  if (ids && page.rows.length !== ids.length) fail('not_found', 'A row is unavailable in this database');
  // Later pages are found by sort position. An update that moves rows along the sort would make the
  // next page revisit or skip rows, so a multi-page selection cannot change its own sort property: one it
  // sets, or one every update changes by itself (edited time and by), or a formula or rollup that may read either.
  // A two-way relation within the database changes its pair on the rows it links to, which may be on this page.
  const paired = new Set(
    Object.keys(common ?? {}).flatMap((id) => {
      const r = database.properties.find((p) => p.id === id && p.type === 'relation')?.settings?.relation;
      return r?.databaseId === database._id && r.pairedPropertyId ? [r.pairedPropertyId] : [];
    }),
  );
  const moves = (id: string) =>
    id in (common ?? {}) ||
    paired.has(id) ||
    ['edited_time', 'edited_by', 'formula', 'rollup'].includes(database.properties.find((p) => p.id === id)?.type ?? '');
  if (request && page.cursor !== null && request.sorts?.some((s) => moves(s.propertyId)))
    fail('bad_request', 'This update changes the sort of more rows than one page holds. Sort by another property or update fewer rows.');
  const batchId = a.batch_id === undefined ? crypto.randomUUID() : text(a.batch_id, 'Batch ID');
  if (dryRun || page.rows.length > 50) {
    const expiresAt = Date.now() + 15 * 60_000;
    // Snapshot the stored rows, as confirmation reads them. Page rows carry computed values that are not stored.
    const stored = new Map(
      (
        (await databaseRowsFor(database._id, database.properties, {
          rowIds: page.rows.map((row) => row._id),
          withArchived,
        })) as Doc<'databaseRows'>[]
      ).map((row) => [row._id, row]),
    );
    const confirmation = await ctx.db.insert('databaseConfirmations', {
      workspaceId: me.workspaceId,
      databaseId: database._id,
      by: me._id,
      signature,
      targets: await Promise.all(
        page.rows.map(async (row) => {
          const raw = stored.get(row._id as Id<'databaseRows'>);
          if (!raw) fail('not_found', 'A row is unavailable in this database');
          return { rowId: row._id as Id<'databaseRows'>, snapshot: await targetSnapshot(raw, reachesSubitems(row._id)) };
        }),
      ),
      totalMatched: page.total,
      cursor: page.cursor,
      batchId,
      expiresAt,
    });
    await ctx.scheduler.runAfter(15 * 60_000, internal.databaseAgent.expire, { confirmation });
    return {
      dryRun: true,
      count: page.rows.length,
      totalMatched: page.total,
      cursor: page.cursor,
      confirmation,
      expiresAt,
    };
  }
  const subitems = await apply(page.rows, batchId);
  return { updated: page.rows.length, totalMatched: page.total, cursor: page.cursor, batchId, ...subitems };
}

export const expire = internalMutation({
  args: { confirmation: v.id('databaseConfirmations') },
  returns: v.null(),
  handler: async (ctx, a) => {
    const row = await ctx.db.get('databaseConfirmations', a.confirmation);
    if (row && row.expiresAt <= Date.now()) await ctx.db.delete('databaseConfirmations', a.confirmation);
    return null;
  },
});
