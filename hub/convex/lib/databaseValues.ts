import {
  automatic,
  computed,
  displayValue,
  instantMs,
  resultType,
  rollupOperations,
  dayFilterOps,
  filterOps,
  propertyTypes,
  valuelessFilterOps,
  validDate,
  type CellValue,
  type Filter,
  type Property,
  type Values,
  type ViewConfig,
} from '../../shared/databases';
import { parseFormula, formulaDependencies } from '../../shared/databaseFormula';
import { fail } from './access';

const key = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

// An email address as people write one: dotted words before the @ (any letter or digit, and the
// punctuation RFC 5322 allows), then two or more dotted labels of letters, digits and hyphens. Markup,
// quotes, spaces and commas are refused. The length is checked first, so the pattern never sees a long input.
const ATOM = "[\\p{L}\\p{N}!#$%&'*+/=?^_`{|}~-]+";
const LABEL = '[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]{0,61}[\\p{L}\\p{N}])?';
const EMAIL = new RegExp(`^${ATOM}(?:\\.${ATOM})*@${LABEL}(?:\\.${LABEL})+$`, 'u');
export const validEmail = (value: string) => value.length <= 254 && EMAIL.test(value);

/** A formula's bindings: names to property ids, every one text. */
const textIds = (x: unknown) =>
  x == null || (typeof x === 'object' && !Array.isArray(x) && Object.values(x).every((id) => typeof id === 'string'));

/** The same JSON value, whatever order its keys are in. */
const canonical = (x: unknown): unknown =>
  Array.isArray(x)
    ? x.map(canonical)
    : x && typeof x === 'object'
      ? Object.fromEntries(
          Object.entries(x)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, v]) => [k, canonical(v)]),
        )
      : x;
const sameSettings = (a: Property | undefined, b: Property) =>
  !!a && a.type === b.type && JSON.stringify(canonical(a.settings ?? null)) === JSON.stringify(canonical(b.settings ?? null));

/** Settings checked since KOB-9, each naming its field. Only a property whose settings change is checked: one saved
 *  before them stays as it is, so changing another property never fails on it. */
function checkSettingTypes(p: Property) {
  const s = p.settings;
  // A flag that is not true or false can read as the opposite of what it says: the text "false" is true.
  for (const flag of ['relative', 'hideWhenEmpty', 'pinned']) {
    const value = (s as Record<string, unknown> | undefined)?.[flag];
    if (value != null && typeof value !== 'boolean') fail('bad_request', `${p.name}: ${flag} is true or false`);
  }
  if (s?.prefix != null && typeof s.prefix !== 'string') fail('bad_request', `${p.name}: an ID prefix is text`);
  // Null too: left out, a relation is two-way, so null would read as true.
  if (s?.relation?.twoWay !== undefined && typeof s.relation.twoWay !== 'boolean')
    fail('bad_request', `${p.name}: relation.twoWay is true or false`);
  if (s?.relation?.pairedPropertyId != null && typeof s.relation.pairedPropertyId !== 'string')
    fail('bad_request', `${p.name}: relation.pairedPropertyId is a property ID, as text`);
  if (s?.rollup?.propertyId != null && typeof s.rollup.propertyId !== 'string')
    fail('bad_request', `${p.name}: rollup.propertyId is a property ID, as text`);
  if (s?.formula && typeof s.formula.expression !== 'string') fail('bad_request', `${p.name}: formula.expression is text`);
  for (const field of ['bindings', 'relatedBindings'] as const)
    if (s?.formula && !textIds(s.formula[field]))
      fail('bad_request', `${p.name}: formula.${field} maps names to property IDs, each as text`);
}

/** Checks a whole schema. `before` is the schema it replaces, so settings it already had are not checked again by
 *  rules newer than they are. */
export function validateProperties(properties: Property[], before?: Property[]) {
  if (
    !Array.isArray(properties) ||
    properties.length > 100 ||
    properties.filter((p) => p.type === 'title').length !== 1
  )
    fail('bad_request', 'Use one title property and at most 100 properties');
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const p of properties) {
    if (
      !key.test(p.id) ||
      ids.has(p.id) ||
      !p.name.trim() ||
      p.name.length > 100 ||
      names.has(p.name.toLowerCase()) ||
      !propertyTypes.includes(p.type)
    )
      fail('bad_request', 'Invalid or duplicate property');
    ids.add(p.id);
    names.add(p.name.toLowerCase());
    // A name that is another property's ID could be read as either by an agent naming one. Only a new or changed name
    // is checked, so a database saved before this rule still saves.
    const was = before?.find((b) => b.id === p.id);
    const taken = was?.name === p.name ? undefined : properties.find((q) => q !== p && q.id === p.name);
    if (taken) fail('bad_request', `${p.name} is the ID of the property ${taken.name}. Give this property another name.`);
    const s = p.settings;
    if (!sameSettings(before?.find((b) => b.id === p.id), p)) checkSettingTypes(p);
    if (p.type === 'formula') {
      if (!s?.formula || !['number', 'text', 'date', 'checkbox'].includes(s.formula.resultType))
        fail('bad_request', 'Choose a formula result type');
      let dependencies: ReturnType<typeof formulaDependencies>;
      try {
        dependencies = formulaDependencies(parseFormula(s.formula.expression));
      } catch (e) {
        fail('bad_request', e instanceof Error ? e.message : 'Invalid formula');
      }
      // Outside the try, so this message is sent once and not wrapped in a second one.
      if (
        dependencies.properties.some(
          (name) => !properties.some((q) => q.name === name || q.id === s.formula?.bindings?.[name]),
        )
      )
        fail('bad_request', 'Formula refers to an unknown property');
    }
    if (
      p.type === 'rollup' &&
      (!s?.rollup ||
        !rollupOperations.includes(s.rollup.operation) ||
        !properties.some((q) => q.id === s.rollup?.relationId && q.type === 'relation'))
    )
      fail('bad_request', 'Choose a relation and rollup operation');
    if (p.type === 'relation' && (!s?.relation || typeof s.relation.databaseId !== 'string'))
      fail('bad_request', 'Choose a relation database');
    if (s?.format && !['plain', 'comma', 'currency', 'percent'].includes(s.format))
      fail('bad_request', 'Invalid number format');
    if (s?.currency && !['₹', '$'].includes(s.currency)) fail('bad_request', 'Invalid currency');
    if (
      (s?.min != null && !Number.isFinite(s.min)) ||
      (s?.max != null && !Number.isFinite(s.max)) ||
      (s?.min != null && s.max != null && s.min > s.max)
    )
      fail('bad_request', 'Invalid number bounds');
    if (s?.prefix && s.prefix.length > 30) fail('bad_request', 'ID prefix is too long');
    if (s?.options) {
      if (
        !Array.isArray(s.options) ||
        s.options.length > 200 ||
        new Set(s.options.map((o) => o.id)).size !== s.options.length
      )
        fail('bad_request', 'Invalid options');
      for (const o of s.options)
        if (
          !key.test(o.id) ||
          !o.name.trim() ||
          o.name.length > 100 ||
          !/^(#[0-9a-fA-F]{6}|gray|red|orange|yellow|green|blue|purple|pink)$/.test(o.color) ||
          (o.group && !['todo', 'in_progress', 'done'].includes(o.group))
        )
          fail('bad_request', 'Invalid option');
      for (const o of s.options) {
        if (was?.settings?.options?.some((w) => w.id === o.id && w.name === o.name)) continue;
        const other = s.options.find((x) => x !== o && x.id === o.name);
        if (other) fail('bad_request', `${o.name} is the ID of the option ${other.name} in ${p.name}. Give this option another name.`);
      }
    }
  }
}

export function validateCell(p: Property, value: unknown): CellValue {
  if (computed(p.type)) return validateCell({ ...p, type: resultType(p) }, value);
  if (value === null) {
    if (p.type === 'title') fail('bad_request', 'Title is required');
    return null;
  }
  if (p.type === 'number') {
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      (p.settings?.min != null && value < p.settings.min) ||
      (p.settings?.max != null && value > p.settings.max)
    )
      fail('bad_request', `${p.name} needs a number within its bounds`);
    return value === 0 ? 0 : value;
  } else if (p.type === 'checkbox') {
    if (typeof value !== 'boolean') fail('bad_request', `${p.name} needs yes or no`);
  } else if (p.type === 'date') {
    const d = value as { start?: string; end?: string; timeZone?: string };
    if (
      !d ||
      typeof d !== 'object' ||
      Array.isArray(d) ||
      Object.keys(d).some((k) => !['start', 'end', 'timeZone'].includes(k)) ||
      !validDate(d.start) ||
      (d.end !== undefined && (!validDate(d.end) || instantMs(d.end) < instantMs(d.start!)))
    )
      fail('bad_request', `${p.name} needs a valid date or range`);
    if (d.timeZone) {
      try {
        new Intl.DateTimeFormat('en', { timeZone: d.timeZone });
      } catch {
        fail('bad_request', 'Invalid time zone');
      }
    }
  } else if (['multi_select', 'person', 'files', 'relation'].includes(p.type)) {
    if (
      !Array.isArray(value) ||
      value.length > 200 ||
      value.some((v) => typeof v !== 'string' || v.length > 200) ||
      new Set(value).size !== value.length
    )
      fail('bad_request', `${p.name} needs a list`);
    if (p.type === 'multi_select' && value.some((v) => !p.settings?.options?.some((o) => o.id === v)))
      fail('bad_request', 'Unknown option');
  } else {
    if (
      typeof value !== 'string' ||
      value.length > (p.type === 'text' ? 100_000 : 2000) ||
      (p.type === 'title' && !value.trim())
    )
      fail('bad_request', `${p.name} needs text`);
    if (['select', 'status'].includes(p.type) && !p.settings?.options?.some((o) => o.id === value))
      fail('bad_request', 'Unknown option');
    if (p.type === 'email' && !validEmail(value)) fail('bad_request', 'Invalid email');
    if (p.type === 'phone' && !/^\+?[0-9() .-]{5,30}$/.test(value)) fail('bad_request', 'Invalid phone');
    if (p.type === 'url') {
      try {
        if (!['https:', 'http:'].includes(new URL(value).protocol)) throw new Error();
      } catch {
        fail('bad_request', 'Use an http or https URL');
      }
    }
  }
  return value as CellValue;
}

export function validateValues(properties: Property[], values: Values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) fail('bad_request', 'Invalid values');
  const out: Values = {};
  for (const [id, value] of Object.entries(values)) {
    const p = properties.find((p) => p.id === id);
    if (!p || automatic(p.type)) fail('bad_request', 'Unknown or automatic property');
    out[id] = validateCell(p, value);
  }
  return out;
}
export function searchText(properties: Property[], values: Values) {
  return properties
    .filter((p) => ['title', 'text', 'email', 'url', 'phone'].includes(p.type))
    .map((p) => displayValue(values[p.id]))
    .join(' ')
    .slice(0, 100_000);
}

/** The option-valued types that "is any of" and "is none of" can test. */
const choiceFilterTypes = ['select', 'status', 'multi_select', 'person', 'created_by', 'edited_by'];
/** The date-valued result types the relative day conditions can test: dates and the automatic times. */
const dayFilterTypes = ['date', 'created_time', 'edited_time'];
/** An IANA zone name such as Asia/Kolkata, as the browser reports it. */
export function validTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || zone.length > 64 || !/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(zone))
    return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
const maxFilterList = 100;
const maxFilterDays = 3650;

export function validateConfig(properties: Property[], config: ViewConfig & { today?: unknown; timeZone?: unknown }) {
  const property = (id: string) => {
    const p = properties.find((p) => p.id === id);
    if (!p) fail('bad_request', 'Unknown view property');
    return p;
  };
  let nodes = 0;
  function filter(f: Filter, depth = 0) {
    if (++nodes > 100 || depth > 8 || !f || typeof f !== 'object') fail('bad_request', 'Filter is too complex');
    if (f.op === 'and' || f.op === 'or') {
      if (!Array.isArray(f.filters)) fail('bad_request', 'Invalid filter group');
      f.filters.forEach((x) => filter(x, depth + 1));
    } else {
      const leaf = f as Exclude<Filter, { filters: Filter[] }>;
      const p = property(leaf.propertyId);
      if (!filterOps.includes(leaf.op)) fail('bad_request', 'Unknown filter operator');
      if (leaf.op === 'any_of' || leaf.op === 'none_of') {
        const list = leaf.value;
        if (
          !choiceFilterTypes.includes(resultType(p)) ||
          !Array.isArray(list) ||
          list.length < 1 ||
          list.length > maxFilterList ||
          !list.every((id) => typeof id === 'string' && id !== '')
        )
          fail('bad_request', 'Invalid choice filter');
      } else if (dayFilterOps.includes(leaf.op)) {
        if (!dayFilterTypes.includes(resultType(p))) fail('bad_request', 'Invalid date filter');
        if (
          !valuelessFilterOps.includes(leaf.op) &&
          (!Number.isInteger(leaf.value) || (leaf.value as number) < 1 || (leaf.value as number) > maxFilterDays)
        )
          fail('bad_request', 'Invalid date filter');
      } else if (!valuelessFilterOps.includes(leaf.op)) {
        if (leaf.value === undefined) fail('bad_request', 'Missing filter value');
        if (['contains', 'not_contains'].includes(leaf.op)) {
          // Formulas and rollups filter by their result type, so a text formula can use contains.
          if (
            ![
              'title',
              'text',
              'url',
              'email',
              'phone',
              'unique_id',
              'multi_select',
              'person',
              'files',
              'relation',
            ].includes(resultType(p)) ||
            typeof leaf.value !== 'string'
          )
            fail('bad_request', 'Invalid contains filter');
        } else if (automatic(p.type) && !computed(p.type)) {
          if (
            ['created_time', 'edited_time'].includes(p.type)
              ? typeof leaf.value !== 'number'
              : typeof leaf.value !== 'string'
          )
            fail('bad_request', 'Invalid automatic filter');
        } else validateCell(p, leaf.value);
      }
    }
  }
  if (config.filters) filter(config.filters);
  if (config.today !== undefined && (typeof config.today !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(config.today) || !validDate(config.today)))
    fail('bad_request', 'Invalid day');
  if (config.timeZone !== undefined && !validTimeZone(config.timeZone)) fail('bad_request', 'Invalid time zone');
  if (config.sorts && (!Array.isArray(config.sorts) || config.sorts.length > 10))
    fail('bad_request', 'Use at most 10 sorts');
  for (const s of config.sorts ?? []) {
    property(s.propertyId);
    if (!['asc', 'desc'].includes(s.direction)) fail('bad_request', 'Invalid sort');
  }
  if (config.groupBy) property(config.groupBy);
  if (config.visibleProperties) {
    if (new Set(config.visibleProperties).size !== config.visibleProperties.length)
      fail('bad_request', 'Duplicate visible property');
    config.visibleProperties.forEach(property);
  }
  for (const [id, width] of Object.entries(config.widths ?? {})) {
    property(id);
    if (!Number.isFinite(width) || width < 60 || width > 1000) fail('bad_request', 'Invalid column width');
  }
  if (
    config.frozen != null &&
    (!Number.isInteger(config.frozen) || config.frozen < 0 || config.frozen > properties.length)
  )
    fail('bad_request', 'Invalid frozen columns');
  for (const [id, op] of Object.entries(config.totals ?? {})) {
    const p = property(id);
    if (!['count', 'sum', 'average', 'min', 'max'].includes(op) || (op !== 'count' && resultType(p) !== 'number'))
      fail('bad_request', 'Invalid total');
  }
  for (const id of [config.settings?.swimlane, config.settings?.dateProperty, config.settings?.endDateProperty, config.settings?.coverProperty])
    if (id) property(id);
  for (const id of [config.settings?.dateProperty, config.settings?.endDateProperty])
    if (id && property(id).type !== 'date') fail('bad_request', 'Choose a date property');
  if (config.settings?.dateProperty && config.settings.dateProperty === config.settings.endDateProperty)
    fail('bad_request', 'Choose different start and end properties');
  // Null is a setting left unset, as the app reads it, so a view saved with one still saves. Anything else,
  // false or an empty text included, is checked: a timeline zoomed to false drew at NaN.
  if (config.settings?.timelineZoom != null && !['day', 'week', 'month', 'quarter'].includes(config.settings.timelineZoom))
    fail('bad_request', 'Invalid timeline zoom');
  if (config.settings?.timelineTable != null && typeof config.settings.timelineTable !== 'boolean')
    fail('bad_request', 'Invalid timeline table');
  // A gallery with another card size worked out its columns as NaN.
  if (config.settings?.cardSize != null && !['small', 'medium', 'large'].includes(config.settings.cardSize))
    fail('bad_request', 'Invalid card size');
  if (config.settings?.calendarMode != null && !['month', 'week'].includes(config.settings.calendarMode))
    fail('bad_request', 'Invalid calendar mode');
  const showEmpty = (config.settings as { showEmptyGroups?: unknown } | undefined)?.showEmptyGroups;
  if (showEmpty != null && typeof showEmpty !== 'boolean') fail('bad_request', 'Invalid empty group setting');
}

export function cleanConfig(properties: Property[], config: ViewConfig): ViewConfig {
  const ids = new Set(properties.map((p) => p.id));
  const filter = (f: Filter): Filter | undefined => {
    if (f.op === 'and' || f.op === 'or')
      return { ...f, filters: f.filters.map(filter).filter((v): v is Filter => !!v) };
    try {
      validateConfig(properties, { filters: f });
      return f;
    } catch {
      return undefined;
    }
  };
  const settings = { ...config.settings };
  for (const k of ['swimlane', 'dateProperty', 'endDateProperty', 'coverProperty'] as const)
    if (settings[k] && (!ids.has(settings[k]) || (['dateProperty', 'endDateProperty'].includes(k) && properties.find((p) => p.id === settings[k])?.type !== 'date'))) delete settings[k];
  return {
    ...config,
    filters: config.filters ? filter(config.filters) : undefined,
    sorts: config.sorts?.filter((s) => ids.has(s.propertyId)),
    groupBy: config.groupBy && ids.has(config.groupBy) ? config.groupBy : undefined,
    visibleProperties: config.visibleProperties?.filter((id) => ids.has(id)),
    widths: Object.fromEntries(Object.entries(config.widths ?? {}).filter(([id]) => ids.has(id))),
    totals: Object.fromEntries(
      Object.entries(config.totals ?? {}).filter(
        ([id, op]) => ids.has(id) && (op === 'count' || resultType(properties.find((p) => p.id === id)!) === 'number'),
      ),
    ),
    settings,
    frozen: config.frozen === undefined ? undefined : Math.min(config.frozen, properties.length),
  };
}
