import { createHash } from 'node:crypto';
import { Params, tsQuery, databaseSearchExpr } from './sql';
import { validateConfig } from '../../convex/lib/databaseValues';
import { fail } from '../../convex/lib/access';
import {
  groupLimit,
  groupTextLimit,
  instantMs,
  stableSerialize,
  resultType,
  dayFilterOps,
  type Filter,
  type Property,
  type ViewRequest,
} from '../../shared/databases';

/**
 * The epoch milliseconds of a date or datetime text, computed the way shared instantMs does: an offset
 * is honoured, and a date or floating datetime is UTC. Date sorts and comparisons use this number, so
 * two spellings of one instant compare equal and the order is chronological.
 */
function instantSql(text: string) {
  return `floor(extract(epoch from case when ${text} ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' then (${text})::timestamptz else (${text})::timestamp at time zone 'UTC' end) * 1000)::double precision`;
}

/** The group key SQL of a grouped value, as shared groupKey: text, and each text in a list, cut to groupTextLimit. */
function groupKeySql(e: string) {
  return `case jsonb_typeof(${e})
    when 'string' then to_jsonb(left(${e} #>> '{}', ${groupTextLimit}))
    when 'array' then (select coalesce(jsonb_agg(to_jsonb(left(item.value #>> '{}', ${groupTextLimit})) order by item.position), '[]'::jsonb) from jsonb_array_elements(${e}) with ordinality item(value, position))
    else ${e} end`;
}

/** The calendar day `days` after (or before, when negative) a YYYY-MM-DD day. */
function addDays(day: string, days: number) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function compileDatabaseView(
  databaseId: string,
  properties: Property[],
  request: ViewRequest,
  documents: string,
) {
  validateConfig(properties, request);
  properties = properties.map((p) => ({ ...p, type: resultType(p) }));
  const today = request.today ?? new Date().toISOString().slice(0, 10);
  const p = new Params();
  let zoneParam: string | undefined;
  const zone = () => (zoneParam ??= `${p.add(request.timeZone ?? 'UTC')}::text`);
  // The calendar day a value falls on for the viewer. A date is that day wherever you are, and so is a
  // datetime without an offset; a datetime with an offset, or a created or edited time, is moved into
  // the viewer's zone first.
  const dayOf = (text: string, epoch: boolean) =>
    epoch
      ? `to_char(to_timestamp(${text}::double precision / 1000) at time zone ${zone()}, 'YYYY-MM-DD')`
      : `(case when ${text} ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' then to_char((${text})::timestamptz at time zone ${zone()}, 'YYYY-MM-DD') else left(${text}, 10) end)`;
  let filtered = false;
  let sorting = false;
  const metadataIds = [
    ...new Set([...(request.groupBy ? [request.groupBy] : []), ...Object.keys(request.totals ?? {})]),
  ];
  const metadataColumns = new Map(metadataIds.map((id, i) => [id, `cell_${i}`]));
  const path = (id: string) =>
    filtered && !sorting
      ? metadataColumns.get(id)!
      : `(${filtered && sorting && request.nested ? 'root_doc' : 'doc'} #> array['values', ${p.add(id)}::text])`;
  const expression = (id: string) => {
    const prop = properties.find((v) => v.id === id)!;
    const value = `nullif(${path(id)}, 'null'::jsonb)`;
    return prop.type === 'date' ? `(${value})->'start'` : value;
  };
  const empty = (e: string) => `(${e} is null or ${e} = 'null'::jsonb or ${e} = '""'::jsonb or ${e} = '[]'::jsonb)`;
  const predicate = (f: Filter): string => {
    if (f.op === 'and' || f.op === 'or')
      return f.filters.length
        ? `(${f.filters.map(predicate).join(f.op === 'and' ? ' and ' : ' or ')})`
        : f.op === 'and'
          ? 'true'
          : 'false';
    const leaf = f as Exclude<Filter, { filters: Filter[] }>;
    const e = expression(leaf.propertyId);
    if (leaf.op === 'empty') return empty(e);
    if (leaf.op === 'not_empty') return `not ${empty(e)}`;
    const prop = properties.find((v) => v.id === leaf.propertyId)!;
    if (leaf.op === 'any_of' || leaf.op === 'none_of') {
      // Arrays (multi-select, people, files, relations) hold the id; a single option is compared as text.
      const hits = (leaf.value as string[]).map((id) =>
        ['multi_select', 'person', 'files', 'relation'].includes(prop.type)
          ? `coalesce(${e} @> ${p.add(JSON.stringify([id]))}::text::jsonb, false)`
          : `coalesce((${e} #>> '{}') = ${p.add(id)}::text, false)`,
      );
      const any = `(${hits.join(' or ')})`;
      return leaf.op === 'any_of' ? any : `not ${any}`;
    }
    if (dayFilterOps.includes(leaf.op)) {
      // Days compare as YYYY-MM-DD text, so the bounds are plain strings computed here.
      const day = dayOf(`(${e} #>> '{}')`, prop.type !== 'date');
      const between = (low: string, high: string) =>
        `coalesce(${day} >= ${p.add(low)}::text and ${day} <= ${p.add(high)}::text, false)`;
      const days = Number(leaf.value);
      switch (leaf.op) {
        case 'within_past':
          return between(addDays(today, -days), today);
        case 'within_next':
          return between(today, addDays(today, days));
        case 'before_today':
          return `coalesce(${day} < ${p.add(today)}::text, false)`;
        case 'after_today':
          return `coalesce(${day} > ${p.add(today)}::text, false)`;
        default:
          return between(today, today);
      }
    }
    if (leaf.op === 'contains' || leaf.op === 'not_contains') {
      const prop = properties.find((v) => v.id === leaf.propertyId)!;
      const expr = ['multi_select', 'person', 'files', 'relation'].includes(prop.type)
        ? `coalesce(${e} @> ${p.add(JSON.stringify([leaf.value]))}::text::jsonb, false)`
        : `coalesce(position(lower(${p.add(leaf.value)}::text) in lower(${e} #>> '{}')) > 0, false)`;
      return leaf.op === 'contains' ? expr : `not (${expr})`;
    }
    const ops: Record<string, string> = {
      equals: 'is not distinct from',
      not_equals: 'is distinct from',
      gt: '>',
      gte: '>=',
      lt: '<',
      lte: '<=',
    };
    if (prop.type === 'date' && ['equals', 'not_equals', 'gt', 'gte', 'lt', 'lte'].includes(leaf.op)) {
      const start = leaf.value && typeof leaf.value === 'object' && !Array.isArray(leaf.value) ? leaf.value.start : leaf.value;
      // A day compares with the day each value falls on, so 10 October matches 10:00 that day. A filter
      // with a time compares instants.
      if (typeof start === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(start))
        return `${dayOf(`(${e} #>> '{}')`, false)} ${ops[leaf.op]} ${p.add(start)}::text`;
      if (typeof start === 'string')
        return `${instantSql(`(${e} #>> '{}')`)} ${ops[leaf.op]} ${p.add(instantMs(start))}::double precision`;
    }
    const value =
      properties.find((v) => v.id === leaf.propertyId)?.type === 'date' &&
      leaf.value &&
      typeof leaf.value === 'object' &&
      !Array.isArray(leaf.value)
        ? leaf.value.start
        : leaf.value;
    return `${e} ${ops[leaf.op]} ${p.add(value === null ? null : JSON.stringify(value))}::text::jsonb`;
  };
  const search = request.search && tsQuery(request.search);
  // The scoped vector already enforces database membership. A redundant scalar
  // scope predicate can make the planner scan the order index and rebuild every
  // matching row's vector instead of using the existing scoped GIN index.
  const where = [
    `tbl = 'databaseRows'`,
    ...(!search ? [`doc->>'databaseId' = ${p.add(databaseId)}`] : []),
    `doc->'archived' = 'false'::jsonb`,
  ];
  if (request.filters) where.push(predicate(request.filters));
  if (request.dateRange) {
    const range = request.dateRange;
    if (
      !properties.some((prop) => prop.id === range.propertyId && prop.type === 'date') ||
      (range.endPropertyId !== undefined &&
        !properties.some((prop) => prop.id === range.endPropertyId && prop.type === 'date')) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(range.start) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(range.end) ||
      range.start > range.end
    )
      fail('bad_request', 'Invalid calendar range');
    const value = path(range.propertyId);
    const end = range.endPropertyId ? `${path(range.endPropertyId)}->>'start'` : `${value}->>'end'`;
    where.push(
      `left(${value}->>'start', 10) <= ${p.add(range.end)}::text and left(coalesce(${end}, ${value}->>'start'), 10) >= ${p.add(range.start)}::text`,
    );
  }
  if (search)
    where.push(
      `${databaseSearchExpr()} @@ (to_tsquery('simple', ${p.add(search)}) && ${p.add(`'~database:${databaseId.replace(/'/g, "''")}'`)}::tsquery)`,
    );
  filtered = true;
  sorting = true;
  // Choice and person sorts order by name, case-insensitively, not by the ids the rows store.
  const labelled = (id: string, value: string) =>
    `lower(coalesce(${p.add(JSON.stringify(request.labels?.[id] ?? {}))}::text::jsonb ->> ${value}, ${value}))`;
  const sorts = (request.sorts ?? []).map((s) => {
    const property = properties.find((prop) => prop.id === s.propertyId)!;
    if (['select', 'status', 'created_by', 'edited_by'].includes(property.type))
      return { e: `(${labelled(s.propertyId, `(${path(s.propertyId)} #>> '{}')`)}) collate "C"`, direction: s.direction, type: 'text' };
    if (['person', 'multi_select'].includes(property.type)) {
      const list = path(s.propertyId);
      return {
        e: `(select string_agg(${labelled(s.propertyId, 'item.value')}, ', ' order by item.position) from jsonb_array_elements_text(case when jsonb_typeof(${list}) = 'array' then ${list} else '[]'::jsonb end) with ordinality item(value, position)) collate "C"`,
        direction: s.direction,
        type: 'text',
      };
    }
    const type = ['number', 'created_time', 'edited_time', 'date'].includes(property.type)
      ? 'double precision'
      : property.type === 'checkbox'
        ? 'boolean'
        : ['person', 'multi_select', 'files', 'relation'].includes(property.type)
          ? 'jsonb'
          : 'text';
    const e =
      property.type === 'date'
        ? instantSql(`(${path(s.propertyId)}->>'start')`)
        : type === 'jsonb'
          ? expression(s.propertyId)
          : type === 'text'
            ? `(${path(s.propertyId)} #>> '{}') collate "C"`
            : `(${path(s.propertyId)} #>> '{}')::${type}`;
    return { e, direction: s.direction, type };
  });
  if (request.nested)
    sorts.push({
      e: "case when doc->'hierarchyOrder' is null then array[(doc->>'order')::double precision] else translate((doc->'hierarchyOrder')::text, '[]', '{}')::double precision[] end",
      direction: 'asc',
      type: 'double precision[]',
    });
  if (!sorts.length) sorts.push({ e: "(doc->>'order')::double precision", direction: 'asc', type: 'double precision' });
  sorts.push({ e: 'id collate "C"', direction: 'asc', type: 'text' });
  const sortColumns = sorts.map((s, i) => ({
    raw: s.e,
    alias: `sort_${i}`,
  }));
  sorts.forEach((s, i) => {
    s.e = sortColumns[i].alias;
  });
  const fingerprint = createHash('sha256')
    .update(
      stableSerialize({
        databaseId,
        filters: request.filters,
        sorts: request.sorts,
        search: request.search,
        timeZone: request.timeZone,
        dateRange: request.dateRange,
        nested: request.nested,
      }),
    )
    .digest('hex')
    .slice(0, 20);
  let after = 'true';
  if (request.cursor) {
    try {
      const cursor = JSON.parse(Buffer.from(request.cursor, 'base64url').toString()) as {
        fingerprint: string;
        keys: unknown[];
      };
      if (cursor.fingerprint !== fingerprint || cursor.keys.length !== sorts.length) throw new Error();
      const keys = cursor.keys.map((v, i) => {
        // A cursor from before a sort's key type changed (dates were text) is refused, not sent to SQL.
        if (v !== null && sorts[i].type === 'double precision' && typeof v !== 'number') throw new Error();
        if (v !== null && sorts[i].type === 'text' && typeof v !== 'string') throw new Error();
        return sorts[i].type === 'jsonb'
          ? `${p.add(v === null ? null : JSON.stringify(v))}::text::jsonb`
          : `${p.add(v)}::${sorts[i].type}${sorts[i].type === 'text' ? ' collate "C"' : ''}`;
      });
      after = `(${sorts
        .map((s, i) => {
          const equal = sorts.slice(0, i).map((prev, j) => `${prev.e} is not distinct from ${keys[j]}`);
          const comparison =
            cursor.keys[i] === null ? `${s.e} is not null` : `(${s.e} ${s.direction === 'asc' ? '>' : '<'} ${keys[i]})`;
          return `(${[...equal, comparison].join(' and ')})`;
        })
        .join(' or ')})`;
    } catch {
      fail('bad_request', 'Invalid view cursor');
    }
  }
  if (request.rowIds) {
    if (
      !Array.isArray(request.rowIds) ||
      request.rowIds.length > 500 ||
      request.rowIds.some((id) => typeof id !== 'string' || !/^[a-z0-9]{31,37}$/.test(id))
    )
      fail('bad_request', 'Invalid changed rows');
    after = `id = any(${p.add(request.rowIds)}::text[])`;
  }
  const limit = request.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) fail('bad_request', 'Page size must be 1–500');
  sorting = false;
  const totals = Object.entries(request.totals ?? {}).map(([id, op]) => {
    const e = path(id);
    const aggregate =
      op === 'count'
        ? `count(*) filter (where not ${empty(e)})`
        : `${op === 'average' ? 'avg' : op}((${e} #>> '{}')::double precision)`;
    return `${p.add(id)}::text, ${aggregate}`;
  });
  const group = request.groupBy ? path(request.groupBy) : null;
  // Group metadata: the largest groupLimit groups, and how many groups there are in all.
  const groupCte = group
    ? `, grouped as materialized (select key as value, count(*)::int as n from (select ${groupKeySql(group)} as key from filtered) keyed group by key)`
    : '';
  const projected = metadataIds.map(
    (id) => `(doc #> array['values', ${p.add(id)}::text]) as ${metadataColumns.get(id)}`,
  );
  const pageOrder = sorts
    .map((s, i) => `page.sort_${i}${s.type === 'text' ? ' collate "C"' : ''} ${s.direction} nulls first`)
    .join(', ');
  // Spool only metadata and native typed keys. Build cursor JSON and join row bodies after the limit.
  const source =
    request.nested && request.sorts?.length
      ? `(select child.tbl, child.id, child.doc, coalesce(root.doc, child.doc) as root_doc from ${documents} child left join ${documents} root on root.tbl = 'databaseRows' and root.id = child.doc->'ancestors'->>0 where child.tbl = 'databaseRows') nested`
      : documents;
  const text = `with filtered as materialized (
    select ${['id', ...projected, ...sortColumns.map((s) => `${s.raw} as ${s.alias}`)].join(', ')} from ${source} where ${where.join(' and ')}
  ), page as materialized (
    select selected.*, jsonb_build_array(${sorts.map((s) => `selected.${s.e}`).join(', ')}) as keys from (
    select id, ${sorts.map((s) => s.e).join(', ')}
    from filtered where ${after} order by ${sorts.map((s) => `${s.e} ${s.direction} nulls first`).join(', ')} limit ${p.add(limit + 1)}
    ) selected
  )${groupCte} select
    coalesce((select jsonb_agg(jsonb_build_object('_id', d.id, '_creationTime', d.creation_time) || d.doc || jsonb_build_object('__keys', page.keys${request.nested ? '' : ", 'sortKeys', page.keys"}) order by ${pageOrder}) from page join ${documents} d on d.tbl = 'databaseRows' and d.id = page.id), '[]'::jsonb) as rows,
    (select count(*)::int from filtered) as total,
    ${group ? `(select coalesce(jsonb_agg(jsonb_build_object('value', top.value, 'count', top.n) order by top.n desc, top.value), '[]'::jsonb) from (select value, n from grouped order by n desc, value limit ${groupLimit}) top)` : `'[]'::jsonb`} as groups,
    ${group ? `(select count(*)::int from grouped)` : '0'} as "groupsTotal",
    ${totals.length ? `(select jsonb_build_object(${totals.join(', ')}) from filtered)` : `'{}'::jsonb`} as aggregates`;
  return { text, values: p.values, limit, fingerprint };
}
