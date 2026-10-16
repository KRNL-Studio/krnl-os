import {
  parseFormula,
  evaluateFormula,
  formulaInput,
  formulaResult,
  formulaDependencies,
  type FormulaValue,
} from '../../shared/databaseFormula';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { internal } from '../_generated/api';
import { access, fail } from './access';
import {
  computed,
  displayValue,
  instantMs,
  resultType,
  stableSerialize,
  type CellValue,
  type DatabaseRow,
  type Filter,
  type Property,
  type ViewRequest,
} from '../../shared/databases';
import {
  databaseRowsFor,
  replaceDocuments,
  databaseDependents,
  announceDatabaseRows,
  announceRelationSources,
  clearDatabaseComputed,
} from '../../server/engine/runtime';

type Ctx = QueryCtx | MutationCtx;
const list = (v: unknown): string[] => (Array.isArray(v) ? v : []);
export function computedRelations(properties: Property[]) {
  const ids = new Set<string>();
  for (const p of properties) {
    if (p.type === 'rollup' && p.settings?.rollup) ids.add(p.settings.rollup.relationId);
    if (p.type === 'formula' && p.settings?.formula)
      for (const name of formulaDependencies(parseFormula(p.settings.formula.expression)).properties) {
        const relation = properties.find(
          (q) => (q.name === name || q.id === p.settings?.formula?.bindings?.[name]) && q.type === 'relation',
        );
        if (relation) ids.add(relation.id);
      }
  }
  return [...ids];
}
export function computedReferences(properties: Property[], request: ViewRequest) {
  const ids = new Set((request.sorts ?? []).map((s) => s.propertyId));
  function filter(f: Filter) {
    if ('filters' in f) f.filters.forEach(filter);
    else ids.add(f.propertyId);
  }
  if (request.filters) filter(request.filters);
  if (request.groupBy) ids.add(request.groupBy);
  Object.keys(request.totals ?? {}).forEach((id) => ids.add(id));
  return properties.filter((p) => computed(p.type) && ids.has(p.id)).map((p) => p.id);
}

export function rollupValue(property: Property, values: CellValue[], count: number): CellValue {
  const operation = property.settings?.rollup?.operation;
  const present = values.filter((v) => v !== null && v !== '' && !(Array.isArray(v) && !v.length));
  if (operation === 'count') return count;
  if (operation === 'count_values') return present.length;
  if (operation === 'percent_checked')
    return values.length ? values.filter((v) => v === true).length / values.length : 0;
  if (operation === 'earliest' || operation === 'latest') {
    const dates = present.map((v) =>
      typeof v === 'object' && !Array.isArray(v)
        ? v!.start
        : typeof v === 'number'
          ? new Date(v).toISOString()
          : String(v),
    );
    if (!dates.length) return null;
    dates.sort((a, b) => instantMs(a) - instantMs(b));
    return { start: operation === 'earliest' ? dates[0] : dates[dates.length - 1] };
  }
  const numbers = present.filter((v): v is number => typeof v === 'number');
  if (numbers.length !== present.length) throw new Error('Rollup needs numeric values');
  if (operation === 'sum') return numbers.reduce((a, b) => a + b, 0);
  if (!numbers.length) return null;
  if (operation === 'average') return numbers.reduce((a, b) => a + b, 0) / numbers.length;
  if (operation === 'min') return Math.min(...numbers);
  if (operation === 'max') return Math.max(...numbers);
  throw new Error('Unknown rollup operation');
}

// Bounds on preloading related rows for one computed page: relation hops and rows fetched in total.
const PRELOAD_HOPS = 3;
const PRELOAD_ROWS = 20_000;
class Computation {
  databases = new Map<string, Doc<'databases'> | null>();
  rows = new Map<string, DatabaseRow>();
  results = new Map<string, CellValue>();
  visiting = new Set<string>();
  steps = 0;
  expressions = new Map<string, ReturnType<typeof parseFormula>>();
  now = Date.now();
  constructor(
    private ctx: Ctx,
    private me: Doc<'members'> | null,
  ) {}
  async database(id: string) {
    if (!this.databases.has(id)) {
      const databaseId = this.ctx.db.normalizeId('databases', id);
      const db = databaseId && (await this.ctx.db.get('databases', databaseId));
      if (
        !db ||
        db.archived ||
        (this.me &&
          (db.workspaceId !== this.me.workspaceId || !(await access(this.ctx, this.me).can(db, 'docs', 'view'))))
      )
        throw new Error('Related database is restricted');
      this.databases.set(id, db);
    }
    return this.databases.get(id)!;
  }
  /**
   * Loads the rows that formulas and rollups can reach through relations, one hop at a time: each hop
   * fetches every linked row of the previous hop in batches of 500. Traversal stops after PRELOAD_HOPS
   * or PRELOAD_ROWS; a row beyond either limit is still read on demand by `related`.
   */
  async preload(database: Doc<'databases'>, rows: DatabaseRow[]) {
    this.databases.set(database._id, database);
    rows.forEach((r) => this.rows.set(r._id, r));
    let frontier = [{ database, rows }];
    let loaded = 0;
    for (let hop = 0; hop < PRELOAD_HOPS && frontier.length && loaded < PRELOAD_ROWS; hop++) {
      const next: { database: Doc<'databases'>; rows: DatabaseRow[] }[] = [];
      for (const level of frontier)
        for (const p of level.database.properties.filter((p) => p.type === 'relation')) {
          try {
            const target = await this.database(p.settings!.relation!.databaseId);
            if (!target) continue;
            const ids = [...new Set(level.rows.flatMap((r) => list(r.values[p.id])))].filter((id) => !this.rows.has(id));
            const linkedRows: DatabaseRow[] = [];
            for (let offset = 0; offset < ids.length && loaded < PRELOAD_ROWS; offset += 500) {
              const linked = (await databaseRowsFor(target._id, target.properties, {
                rowIds: ids.slice(offset, offset + 500),
              })) as DatabaseRow[];
              for (const r of linked) this.rows.set(r._id, r);
              linkedRows.push(...linked);
              loaded += linked.length;
            }
            if (linkedRows.length) next.push({ database: target, rows: linkedRows });
          } catch {
            /* The error is reported only by a property that uses this relation. */
          }
        }
      frontier = next;
    }
  }
  labels(database: Doc<'databases'>, row: DatabaseRow) {
    const relations: NonNullable<DatabaseRow['relations']> = {};
    for (const p of database.properties.filter((p) => p.type === 'relation')) {
      const target = this.databases.get(p.settings!.relation!.databaseId);
      const title = target?.properties.find((p) => p.type === 'title');
      const refs = list(row.values[p.id]);
      const rows = refs.flatMap((id) => {
        const linked = this.rows.get(id);
        if (!target || !title || !linked || linked.archived || linked.databaseId !== target._id) return [];
        return [
          {
            id,
            title: displayValue(linked.values[title.id]) || 'Untitled',
            href: `/w/${target.workspaceId}${target.projectId ? `/p/${target.projectId}` : ''}/databases/${target._id}/rows/${id}`,
          },
        ];
      });
      relations[p.id] = { rows, hidden: refs.length - rows.length, available: !!target };
    }
    return relations;
  }
  async related(
    database: Doc<'databases'>,
    row: DatabaseRow,
    relationName: string,
    propertyName: string,
    depth: number,
  ): Promise<FormulaValue[]> {
    const relation = database.properties.find(
      (p) => (p.name === relationName || p.id === relationName) && p.type === 'relation',
    );
    if (!relation) throw new Error('Related values need a relation property');
    const target = await this.database(relation.settings!.relation!.databaseId);
    const property = target?.properties.find((p) => p.name === propertyName || p.id === propertyName);
    if (!target || !property) throw new Error('Related property is missing');
    const values: FormulaValue[] = [];
    for (const id of list(row.values[relation.id])) {
      if (!this.rows.has(id)) {
        const rowId = this.ctx.db.normalizeId('databaseRows', id);
        const linked = rowId && (await this.ctx.db.get('databaseRows', rowId));
        if (linked) this.rows.set(id, linked);
      }
      const linked = this.rows.get(id);
      if (linked && !linked.archived && linked.databaseId === target._id)
        values.push(formulaInput(property, await this.value(target, linked, property, depth + 1)));
    }
    return values;
  }
  async value(database: Doc<'databases'>, row: DatabaseRow, property: Property, depth = 0): Promise<CellValue> {
    if (++this.steps > 1_000_000 || depth > 24) throw new Error('Computed dependency limit reached');
    if (!computed(property.type)) return row.values[property.id] ?? null;
    const key = `${row._id}:${property.id}`;
    if (this.results.has(key)) return this.results.get(key)!;
    if (this.visiting.has(key)) throw new Error('Circular computed dependency');
    this.visiting.add(key);
    try {
      if (property.type === 'formula') {
        const config = property.settings?.formula;
        if (!config) throw new Error('Formula is missing');
        if (!this.expressions.has(config.expression))
          this.expressions.set(config.expression, parseFormula(config.expression));
        const result = formulaResult(
          await evaluateFormula(this.expressions.get(config.expression)!, {
            now: this.now,
            prop: async (name) => {
              const p = database.properties.find((p) => p.name === name || p.id === config.bindings?.[name]);
              if (!p) throw new Error(`Unknown property ${name}`);
              return formulaInput(p, await this.value(database, row, p, depth + 1));
            },
            related: (relation, name) =>
              this.related(
                database,
                row,
                config.bindings?.[relation] ?? relation,
                config.relatedBindings?.[`${relation}:${name}`] ?? name,
                depth + 1,
              ),
          }),
          config.resultType,
        );
        this.results.set(key, result);
        return result;
      }
      const config = property.settings?.rollup;
      const relation = database.properties.find((p) => p.id === config?.relationId && p.type === 'relation');
      if (!config || !relation) throw new Error('Rollup relation is missing');
      const target = await this.database(relation.settings!.relation!.databaseId);
      if (!target) throw new Error('Related database is missing');
      const targetProperty = target.properties.find((p) => p.id === config.propertyId);
      if (config.operation !== 'count' && !targetProperty) throw new Error('Rollup property is missing');
      const values: CellValue[] = [];
      for (const id of list(row.values[relation.id])) {
        if (!this.rows.has(id)) {
          const rowId = this.ctx.db.normalizeId('databaseRows', id);
          const linked = rowId && (await this.ctx.db.get('databaseRows', rowId));
          if (linked) this.rows.set(id, linked);
        }
        const linked = this.rows.get(id);
        if (linked && !linked.archived && linked.databaseId === target._id)
          values.push(targetProperty ? await this.value(target, linked, targetProperty, depth + 1) : null);
      }
      const result = rollupValue(property, values, values.length);
      this.results.set(key, result);
      return result;
    } finally {
      this.visiting.delete(key);
    }
  }
}

export async function computeRows(
  ctx: Ctx,
  me: Doc<'members'> | null,
  database: Doc<'databases'>,
  rows: DatabaseRow[],
) {
  if (!database.properties.some((p) => computed(p.type))) return rows;
  const engine = new Computation(ctx, me);
  await engine.preload(database, rows);
  const out: DatabaseRow[] = [];
  for (const row of rows) {
    const values = { ...row.values };
    const computedErrors: Record<string, string> = {};
    for (const property of database.properties.filter((p) => computed(p.type))) {
      try {
        values[property.id] = await engine.value(database, row, property);
      } catch (error) {
        values[property.id] = null;
        computedErrors[property.id] = error instanceof Error ? error.message : 'Could not compute value';
      }
    }
    out.push({ ...row, values, computedErrors, relations: engine.labels(database, row) });
  }
  return out;
}

export async function validateComputed(ctx: Ctx, me: Doc<'members'>, database: Doc<'databases'>) {
  for (const property of database.properties.filter((p) => p.type === 'rollup')) {
    const config = property.settings!.rollup!;
    const relation = database.properties.find((p) => p.id === config.relationId)!;
    const targetId = ctx.db.normalizeId('databases', relation.settings?.relation?.databaseId ?? '');
    const target = targetId && (await ctx.db.get('databases', targetId));
    if (!target || target.workspaceId !== database.workspaceId || !(await access(ctx, me).can(target, 'docs', 'view')))
      fail('forbidden', 'Related database unavailable');
    const input = target.properties.find((p) => p.id === config.propertyId);
    if (config.operation === 'count') continue;
    if (!input) fail('bad_request', 'Choose a related property');
    if (['sum', 'average', 'min', 'max'].includes(config.operation) && resultType(input) !== 'number')
      fail('bad_request', 'This rollup needs a numeric property');
    if (
      ['earliest', 'latest'].includes(config.operation) &&
      !['date', 'created_time', 'edited_time'].includes(resultType(input))
    )
      fail('bad_request', 'This rollup needs a date property');
    if (config.operation === 'percent_checked' && resultType(input) !== 'checkbox')
      fail('bad_request', 'Percent checked needs a checkbox');
  }
  for (const property of database.properties.filter((p) => p.type === 'formula')) {
    const config = property.settings!.formula!;
    const dependencies = formulaDependencies(parseFormula(config.expression));
    config.bindings = { ...config.bindings };
    for (const name of dependencies.properties) {
      const input = database.properties.find((p) => p.name === name || p.id === config.bindings?.[name]);
      if (!input) fail('bad_request', 'Formula property is missing');
      config.bindings[name] = input.id;
    }
  }
  const visiting = new Set<string>();
  const done = new Set<string>();
  function visit(property: Property) {
    if (done.has(property.id) || property.type !== 'formula') return;
    if (visiting.has(property.id)) fail('bad_request', 'Circular formula dependency');
    visiting.add(property.id);
    for (const name of formulaDependencies(parseFormula(property.settings!.formula!.expression)).properties) {
      const dependency = database.properties.find(
        (p) => p.name === name || p.id === property.settings?.formula?.bindings?.[name],
      );
      if (dependency) visit(dependency);
    }
    visiting.delete(property.id);
    done.add(property.id);
  }
  database.properties.forEach(visit);
  for (const formula of database.properties.filter((p) => p.type === 'formula')) {
    for (const dependency of formulaDependencies(parseFormula(formula.settings!.formula!.expression)).related) {
      const relation = database.properties.find(
        (p) =>
          (p.name === dependency.relation || p.id === formula.settings?.formula?.bindings?.[dependency.relation]) &&
          p.type === 'relation',
      );
      if (!relation) fail('bad_request', 'Related formula values need a relation');
      const id = ctx.db.normalizeId('databases', relation.settings!.relation!.databaseId);
      const target = id && (await ctx.db.get('databases', id));
      if (!target || !(await access(ctx, me).can(target, 'docs', 'view')))
        fail('forbidden', 'Related database unavailable');
      const config = formula.settings!.formula!;
      const key = `${dependency.relation}:${dependency.property}`;
      const input = target.properties.find(
        (p) => p.name === dependency.property || p.id === config.relatedBindings?.[key],
      );
      if (!input) fail('bad_request', 'Related formula property is missing');
      config.relatedBindings = { ...config.relatedBindings, [key]: input.id };
    }
  }
}

/** How often stored values of formulas that read now() are computed again, so filters and sorts follow the clock. */
export const TIME_REFRESH_MS = 15 * 60_000;
/**
 * Whether a stored value can go stale with time alone: a formula in the database calls now(), or a stored
 * rollup or formula reads one through a relation (a few hops at most).
 */
export async function readsClock(ctx: QueryCtx | MutationCtx, database: Doc<'databases'>) {
  const seen = new Set<string>();
  // Walks inputs as assertComputedVisible does, without the access checks: this runs as the system.
  async function visit(db: Doc<'databases'>, property: Property): Promise<boolean> {
    const key = `${db._id}:${property.id}`;
    if (seen.has(key) || seen.size > 50) return false;
    seen.add(key);
    async function related(relationId: string, propertyRef?: string) {
      const relation = db.properties.find((p) => p.id === relationId);
      const id = ctx.db.normalizeId('databases', relation?.settings?.relation?.databaseId ?? '');
      const target = id && (await ctx.db.get('databases', id));
      if (!target || target.archived || target.workspaceId !== db.workspaceId) return false;
      const input = target.properties.find((p) => p.id === propertyRef || p.name === propertyRef);
      return !!input && computed(input.type) && (await visit(target, input));
    }
    if (property.type === 'rollup') return related(property.settings!.rollup!.relationId, property.settings!.rollup!.propertyId);
    if (property.type !== 'formula') return false;
    const config = property.settings!.formula!;
    if (/\bnow\s*\(/.test(config.expression)) return true;
    const deps = formulaDependencies(parseFormula(config.expression));
    for (const name of deps.properties) {
      const input = db.properties.find((p) => p.name === name || p.id === config.bindings?.[name]);
      if (input && computed(input.type) && (await visit(db, input))) return true;
    }
    for (const dep of deps.related) {
      const relation = db.properties.find((p) => p.name === dep.relation || p.id === config.bindings?.[dep.relation]);
      if (relation && (await related(relation.id, config.relatedBindings?.[`${dep.relation}:${dep.property}`] ?? dep.property)))
        return true;
    }
    return false;
  }
  for (const id of database.storedComputed ?? []) {
    const property = database.properties.find((p) => p.id === id);
    if (property && (await visit(database, property))) return true;
  }
  return false;
}
/** Starts the refresh rounds for a database whose stored values read the clock, unless a round is already due. */
export async function scheduleTimeRefresh(ctx: MutationCtx, database: Doc<'databases'>) {
  if (!(await readsClock(ctx, database))) return;
  // A round that is more than one period overdue has stopped, so a new one starts.
  if (database.timeRefreshAt && database.timeRefreshAt > Date.now() - TIME_REFRESH_MS) return;
  const at = Date.now() + TIME_REFRESH_MS;
  await ctx.db.patch('databases', database._id, { timeRefreshAt: at });
  await ctx.scheduler.runAt(at, internal.databases.refreshTimeFormulas, { databaseId: database._id, at });
}
/** Computes one page of rows again and writes the stored values that changed. */
export async function storeComputedRows(ctx: MutationCtx, database: Doc<'databases'>, rows: DatabaseRow[]) {
  await storeRows(ctx, database, rows);
}

async function storeRows(ctx: MutationCtx, database: Doc<'databases'>, rows: DatabaseRow[]) {
  const ids = database.storedComputed ?? [];
  if (!ids.length) return;
  const results = await computeRows(ctx, null, database, rows);
  const changes = results.flatMap((result, i) => {
    const original = rows[i];
    const values = { ...original.values };
    const errors = { ...original.computedErrors };
    for (const id of ids) {
      values[id] = result.values[id] ?? null;
      if (result.computedErrors?.[id]) errors[id] = result.computedErrors[id];
      else delete errors[id];
    }
    return stableSerialize(values) === stableSerialize(original.values) &&
      stableSerialize(errors) === stableSerialize(original.computedErrors ?? {})
      ? []
      : [{ ...original, values, computedErrors: errors }];
  });
  if (changes.length) await replaceDocuments('databaseRows', changes);
}

export async function storeComputed(ctx: MutationCtx, database: Doc<'databases'>, requested: string[]) {
  const ids = [...new Set([...(database.storedComputed ?? []), ...requested])].filter((id) =>
    database.properties.some((p) => p.id === id && computed(p.type)),
  );
  if (!ids.length || ids.every((id) => database.storedComputed?.includes(id))) {
    await scheduleTimeRefresh(ctx, database);
    return;
  }
  await ctx.db.patch('databases', database._id, { storedComputed: ids });
  database = { ...database, storedComputed: ids };
  await scheduleTimeRefresh(ctx, database);
  let after = -1;
  while (true) {
    const rows = await ctx.db
      .query('databaseRows')
      .withIndex('by_databaseId', (q) => q.eq('databaseId', database._id).gt('_creationTime', after))
      .take(100);
    if (!rows.length) break;
    await storeRows(ctx, database, rows);
    after = rows[rows.length - 1]._creationTime;
  }
}

/** New rows without relations cannot have incoming edges. Materialize only
 *  their own SQL formula keys; existing/upserted targets still traverse dependents. */
export async function refreshInsertedComputed(ctx: MutationCtx, database: Doc<'databases'>, rows: DatabaseRow[]) {
  if (!database.storedComputed?.length) return;
  for (let offset = 0; offset < rows.length; offset += 100)
    await storeRows(ctx, database, rows.slice(offset, offset + 100));
}

export async function refreshComputed(ctx: MutationCtx, rowIds: Id<'databaseRows'>[]) {
  await announceRelationSources(rowIds);
  const byDatabase = new Map<string, DatabaseRow[]>();
  for (const row of await databaseDependents(rowIds)) {
    const rows = byDatabase.get(row.databaseId) ?? [];
    rows.push(row);
    byDatabase.set(row.databaseId, rows);
  }
  for (const [id, rows] of byDatabase) {
    const database = await ctx.db.get('databases', id as Id<'databases'>);
    if (database?.properties.some((p) => computed(p.type))) await announceDatabaseRows(rows);
    if (database?.storedComputed?.length)
      for (let offset = 0; offset < rows.length; offset += 100)
        await storeRows(ctx, database, rows.slice(offset, offset + 100));
  }
}

export async function assertComputedVisible(
  ctx: Ctx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  ids: string[],
  requireStored = true,
) {
  if (!ids.length) return;
  const visited = new Set<string>();
  async function visit(db: Doc<'databases'>, property: Property): Promise<void> {
    const key = `${db._id}:${property.id}`;
    if (visited.has(key)) return;
    visited.add(key);
    async function related(relationId: string, propertyRef?: string) {
      const relation = db.properties.find((p) => p.id === relationId);
      const id = ctx.db.normalizeId('databases', relation?.settings?.relation?.databaseId ?? '');
      const target = id && (await ctx.db.get('databases', id));
      if (
        !target ||
        target.archived ||
        target.workspaceId !== me.workspaceId ||
        !(await access(ctx, me).can(target, 'docs', 'view'))
      )
        fail('forbidden', 'Computed filter uses a restricted database');
      const input = target.properties.find((p) => p.id === propertyRef || p.name === propertyRef);
      if (input && computed(input.type)) await visit(target, input);
    }
    if (property.type === 'rollup') {
      const config = property.settings!.rollup!;
      await related(config.relationId, config.propertyId);
    }
    if (property.type === 'formula') {
      const config = property.settings!.formula!;
      const deps = formulaDependencies(parseFormula(config.expression));
      for (const name of deps.properties) {
        const input = db.properties.find((p) => p.name === name || p.id === config.bindings?.[name]);
        if (input && computed(input.type)) await visit(db, input);
      }
      for (const dep of deps.related) {
        const relation = db.properties.find((p) => p.name === dep.relation || p.id === config.bindings?.[dep.relation]);
        if (relation)
          await related(relation.id, config.relatedBindings?.[`${dep.relation}:${dep.property}`] ?? dep.property);
      }
    }
  }
  for (const id of ids) {
    const property = database.properties.find((p) => p.id === id);
    if (property) await visit(database, property);
  }
  if (requireStored && ids.some((id) => !database.storedComputed?.includes(id)))
    fail('bad_request', 'Save a view with this computed filter or sort first');
}

// Local/session settings need SQL keys without becoming shared view settings. Leases
// are bounded by the property count, refreshed on use and pruned when views change.
export async function prepareLocalComputed(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  request: ViewRequest,
) {
  const ids = computedReferences(database.properties, request);
  await assertComputedVisible(ctx, me, database, ids, false);
  if (!ids.length) return;
  const now = Date.now();
  const expiresAt = now + 24 * 60 * 60 * 1000;
  const leases = new Map(
    (database.computedLeases ?? [])
      .filter(
        (lease) =>
          lease.expiresAt > now && database.properties.some((p) => p.id === lease.propertyId && computed(p.type)),
      )
      .map((lease) => [lease.propertyId, lease.expiresAt]),
  );
  ids.forEach((id) => leases.set(id, expiresAt));
  await ctx.db.patch('databases', database._id, {
    computedLeases: [...leases].map(([propertyId, expiresAt]) => ({ propertyId, expiresAt })),
  });
  await storeComputed(ctx, database, ids);
}

export async function refreshDatabaseComputed(ctx: MutationCtx, databaseId: Id<'databases'>) {
  let after = -1;
  while (true) {
    const rows = await ctx.db
      .query('databaseRows')
      .withIndex('by_databaseId', (q) => q.eq('databaseId', databaseId).gt('_creationTime', after))
      .take(100);
    if (!rows.length) break;
    await refreshComputed(
      ctx,
      rows.map((row) => row._id),
    );
    after = rows[rows.length - 1]._creationTime;
  }
}

export async function syncStoredComputed(ctx: MutationCtx, databaseId: Id<'databases'>) {
  const database = await ctx.db.get('databases', databaseId);
  if (!database) return;
  const views = await ctx.db
    .query('databaseViews')
    .withIndex('by_databaseId', (q) => q.eq('databaseId', databaseId))
    .take(50);
  const leases = (database.computedLeases ?? []).filter(
    (lease) =>
      lease.expiresAt > Date.now() && database.properties.some((p) => p.id === lease.propertyId && computed(p.type)),
  );
  const ids = [
    ...new Set([
      ...views.flatMap((view) => computedReferences(database.properties, view.config)),
      ...leases.map((lease) => lease.propertyId),
    ]),
  ];
  if (leases.length !== (database.computedLeases?.length ?? 0))
    await ctx.db.patch('databases', databaseId, { computedLeases: leases });
  await storeComputed(ctx, database, ids);
  const removed = (database.storedComputed ?? []).filter((id) => !ids.includes(id));
  if (removed.length) {
    await clearDatabaseComputed(databaseId, removed);
    await ctx.db.patch('databases', databaseId, { storedComputed: ids });
  }
}
