// A stand-in krnl-serve: the /api/agent actions the sidecar uses, with krnl-serve's own contract
// (krnl/crates/krnl-api/src/functions/agent_api, checked live by live-krnl-serve.test.ts): the
// { result } / { error: { code, message } } envelope, typed schemas, key_property upserts, unknown
// properties refused, `post` deduplicated by `dedupe_key` (one message per workspace and key),
// `db_rows_update` edits refused whole with `conflict` when an `expect` no longer holds, channels
// that must exist.
//
// Two shapes of workspace:
// - by default, a burn tracker already squared with the connectors (three databases whose title
//   is "Name", text day columns, a #burn-alerts channel), so most tests read back what was written;
// - `fresh: true`, a workspace with nothing installed and no #burn-alerts channel. `template_install`
//   then makes what krnl-serve's built-in templates make: burn-tracker@v2 to v5 read from the
//   templates krnl-serve itself ships (Expenses, Fixed Subscriptions and Metered Infra with typed
//   columns), burn-tracker@v1 as it first shipped (Expenses "Item" and Subscriptions "Service"
//   only), and a later version over an earlier one in place (ids and a person's names kept).
//
// Writes take `by_id: true` (keys are property ids only, never names), `db_schema` answers a
// `schemaHash` that `db_rows_update` checks as `schema_hash`, and `ui_page_list` tells an install's
// surviving databases on its page (`template`), as krnl-serve does.
//
// `post` dedupes per caller, channel and key: krnl-serve's target contract, narrower than what it
// shipped in ad98eced (per workspace and key), so the sidecar is never shown more dedupe than it gets.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** The alert keys among `candidates` that `messages` were posted under (their `dedupe_key`), sorted. */
export const alertKeysIn = (messages: readonly MockMessage[], candidates: readonly string[]): string[] =>
  candidates.filter((k) => messages.some((m) => m.key === k)).sort();
/** The message posted under alert `key`, if one was. */
export const messageFor = (messages: readonly MockMessage[], key: string): MockMessage | undefined => messages.find((m) => m.key === key);

/** Where a `dedupe_key` holds: per caller, channel (`project/#name`, no project: `/#name`) and key. */
export const dedupeScope = (agent: string, project: string, channel: string, key: string): string => `${agent}\0${project}/#${channel}\0${key}`;

export interface MockRow {
  id: string;
  values: Record<string, unknown>;
}

export interface MockMessage {
  id: string;
  text: string;
  channel?: string;
  project?: string;
  to?: string;
  kind?: string;
  by: string;
  /** The `dedupe_key` it was posted under, for tests to count alerts by. */
  key?: string;
}

export interface MockProperty {
  id: string;
  name: string;
  type: string;
  /** A select's choices, as krnl-serve keeps them. */
  settings?: { options?: Array<{ id: string; name: string; color?: string }> };
}

export interface MockDatabase {
  name: string;
  /** The template ref it was made for, if a template made it. */
  ref?: string;
  /** The immutable install key of the template install that created this database, if any. */
  templateInstallKey?: string;
  project?: string;
  properties: MockProperty[];
  rows: MockRow[];
  /** Template property id → the database's own property an upgrade found for it (same name and type). */
  adopted?: Record<string, string>;
}

export type Target = 'expenses' | 'metered' | 'subscriptions';

export interface MockKrnl {
  url: string;
  server: Server;
  workspaceKey: string;
  databases: Map<string, MockDatabase>;
  /** Channels by `project/#name` (no project: `/#name`). */
  channels: Set<string>;
  projects: Set<string>;
  messages: MockMessage[];
  /** `dedupeScope(...)` → the message posted under it (krnl-serve's alertKeys). */
  alertKeys: Map<string, string>;
  checkins: string[];
  calls: Array<{ action: string; args: Record<string, unknown> }>;
  /** Every raw request body received, verbatim. */
  bodies: string[];
  /** Return a reply to answer instead of the normal handler (e.g. a 429). */
  intercept?: (action: string, args: Record<string, unknown>) => { status: number; body: unknown; headers?: Record<string, string> } | undefined;
  /** The database bound to a target (by name), once there is one. */
  idOf(target: Target): string | undefined;
  rows(target: Target): MockRow[];
  /** A row as a person adds it; a column it names that the database lacks is added first (as text, or number for numbers). */
  seed(target: Target, values: Record<string, unknown>): MockRow;
  /** A person renames a property (by id): its cells go with it, as krnl-serve keeps cells by id. */
  rename(target: Target, propertyId: string, name: string): void;
  close(): Promise<void>;
}

export const DB_IDS = { expenses: 'db_expenses', metered: 'db_metered', subscriptions: 'db_subscriptions' } as const;

/** Database names per target, as the sinks look them up. */
const TARGET_NAMES: Record<Target, string[]> = { expenses: ['expenses', 'ledger', 'expense ledger'], metered: ['metered', 'metered infra'], subscriptions: ['subscriptions', 'fixed subscriptions'] };

const p = (id: string, name: string, type: string): MockProperty => ({ id, name, type });

interface TemplateDb {
  ref: string;
  id: string;
  name: string;
  properties: MockProperty[];
}
const TEMPLATE_IDS: Record<string, string> = { db_burn_expenses: 'db_expenses', db_burn_subscriptions: 'db_subscriptions', db_burn_metered: 'db_metered' };
const REF_OF: Record<Target, string> = { expenses: 'db_burn_expenses', subscriptions: 'db_burn_subscriptions', metered: 'db_burn_metered' };

/** A three-database burn tracker as krnl-serve ships it, from its ui_templates. */
function load(file: string): TemplateDb[] {
  const dir = new URL('../../../../krnl/crates/krnl-api/src/functions/ui_templates/', import.meta.url);
  const t = JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as { databases: Array<{ ref: string; name: string; properties: MockProperty[] }> };
  if (!t.databases.some((d) => d.ref === 'db_burn_metered')) throw new Error(`mock-krnl: ${file} is not the three-database burn tracker`);
  return t.databases.map((d) => ({ ref: d.ref, id: TEMPLATE_IDS[d.ref] ?? d.ref, name: d.name, properties: d.properties.map((x) => ({ id: x.id, name: x.name, type: x.type, ...(x.settings ? { settings: x.settings } : {}) })) }));
}
/** v2 to v5 share the same database layout. */
const BURN_TRACKER_V2 = load('burn_tracker_v2.json');
const BURN_TRACKER_V3 = load('burn_tracker_v3.json');
const BURN_TRACKER_V4 = load('burn_tracker_v4.json');
const BURN_TRACKER_V5 = load('burn_tracker_v5.json');
/** burn-tracker@v1 as it first shipped (and is restored): Expenses ("Item") and Subscriptions ("Service") only. */
const BURN_TRACKER_V1: TemplateDb[] = [
  {
    ref: 'db_burn_expenses',
    id: TEMPLATE_IDS.db_burn_expenses!,
    name: 'Expenses',
    properties: [p('p_item', 'Item', 'title'), p('p_vendor', 'Vendor', 'text'), p('p_category', 'Category', 'select'), p('p_date', 'Date', 'date'), p('p_amount', 'Amount', 'number'), p('p_recurring', 'Recurring', 'checkbox')],
  },
  {
    ref: 'db_burn_subscriptions',
    id: TEMPLATE_IDS.db_burn_subscriptions!,
    name: 'Subscriptions',
    properties: [p('s_service', 'Service', 'title'), p('s_status', 'Status', 'select'), p('s_owner', 'Owner', 'text'), p('s_renews', 'Renews on', 'date'), p('s_cost', 'Monthly cost', 'number')],
  },
];
const TEMPLATES: Record<string, TemplateDb[]> = {
  'burn-tracker@v1': BURN_TRACKER_V1,
  'burn-tracker@v2': BURN_TRACKER_V2,
  'burn-tracker@v3': BURN_TRACKER_V3,
  'burn-tracker@v4': BURN_TRACKER_V4,
  'burn-tracker@v5': BURN_TRACKER_V5,
};

const slug = (name: string) => `prop_${name.toLowerCase().replace(/\W+/g, '_')}`;
const text = (...names: string[]) => names.map((n) => p(slug(n), n, 'text'));
const nums = (...names: string[]) => names.map((n) => p(slug(n), n, 'number'));

/**
 * The default, squared-up burn tracker: every column a connector writes, and the user-owned ones.
 * Its day columns are text, so tests read back what was written; the burn-tracker@v1 mode keeps
 * krnl-serve's typed dates (`{ start }`).
 */
function squaredDatabases(): Map<string, MockDatabase> {
  const owned = [...text('Owner', 'Decision'), ...nums('Hard cap')];
  return new Map<string, MockDatabase>([
    [
      DB_IDS.expenses,
      {
        name: 'Expenses',
        ref: 'db_burn_expenses',
        project: 'Finance',
        properties: [p('title', 'Name', 'title'), ...text('Sync key', 'Provider', 'Account', 'Product', 'Currency', 'Source', 'Invoice'), ...text('Date'), ...nums('Amount', 'Amount (USD)'), ...owned],
        rows: [],
      },
    ],
    [
      DB_IDS.metered,
      {
        name: 'Metered Infra',
        ref: 'db_burn_metered',
        project: 'Finance',
        properties: [p('title', 'Name', 'title'), ...text('Sync key', 'Provider', 'Account', 'Month', 'Currency', 'Last synced'), ...nums('MTD spend', 'EOM projection', 'Provider cap'), ...owned],
        rows: [],
      },
    ],
    [
      DB_IDS.subscriptions,
      {
        name: 'Fixed Subscriptions',
        ref: 'db_burn_subscriptions',
        project: 'Finance',
        properties: [p('title', 'Name', 'title'), ...text('Sync key', 'Status', 'Currency', 'Billing', 'Vendor', 'Provider'), ...text('Renews on', 'Last charged'), ...nums('Amount'), ...owned],
        rows: [],
      },
    ],
  ]);
}

/** A day, or a time on one, as krnl-serve's date properties take it (js.rs `date_parse`). */
const DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** Two cells as the same for an `expect`, as krnl-serve's `same_cell` has them: empty is null or blank text, text is trimmed. */
function sameCell(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown =>
    typeof v === 'string'
      ? v.trim() === ''
        ? null
        : v.trim()
      : Array.isArray(v)
        ? v.map(norm)
        : v && typeof v === 'object'
          ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, x]) => [k, norm(x)]))
          : (v ?? null);
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/**
 * `fresh`: a workspace with nothing installed yet, as krnl-serve makes one (else the squared-up
 * burn tracker, already installed as burn-tracker@v5).
 */
export async function startMockKrnl(opts: { workspaceKey?: string; fresh?: boolean } = {}): Promise<MockKrnl> {
  const workspaceKey = opts.workspaceKey ?? 'wk_test_workspace_key_0001';
  const fresh = opts.fresh === true;
  let seq = 0;
  /** Where the burn tracker's install (its page) is, and the template its record names now. */
  let install: { project?: string; template: string } | null = fresh ? null : { project: 'Finance', template: 'burn-tracker@v5' };
  const databases = fresh ? new Map<string, MockDatabase>() : squaredDatabases();
  const projects = new Set<string>(['Finance']);
  const channels = new Set<string>(fresh ? ['/#general', 'Finance/#general'] : ['/#general', 'Finance/#general', 'Finance/#burn-alerts']);
  const live = () => [...databases.entries()];
  const idOf = (t: Target) => live().find(([, d]) => d.ref === REF_OF[t])?.[0] ?? live().find(([, d]) => TARGET_NAMES[t].includes(d.name.toLowerCase()))?.[0];
  /** krnl-serve's `property_for`: by id first, else by name (any case). */
  const propertyIn = (db: MockDatabase, n: string) => db.properties.find((x) => x.id === n) ?? db.properties.find((x) => x.name.toLowerCase() === n.toLowerCase());
  /** With `by_id: true`, krnl-serve's `by_exact_id`: the property of that id, never one of that name. */
  const propertyBy = (db: MockDatabase, n: string, byId: boolean) => (byId ? db.properties.find((x) => x.id === n) : propertyIn(db, n));
  /** krnl-serve's `schema_hash`: any property added, removed or changed changes it. */
  const schemaHash = (db: MockDatabase) => createHash('sha256').update(JSON.stringify(db.properties)).digest('hex');
  /** What template_install answers of `template`'s databases still here, as krnl-serve's `template_view`. */
  const surviving = (template: TemplateDb[]) =>
    template.flatMap((d) => {
      const have = live().find(([, x]) => x.ref === d.ref);
      if (!have) return [];
      const adopted = Object.fromEntries(Object.entries(have[1].adopted ?? {}).filter(([, id]) => have[1].properties.some((x) => x.id === id)));
      return [{ ref: d.ref, id: have[0], name: have[1].name, properties: have[1].properties.map((x) => ({ id: x.id, name: x.name, type: x.type })), ...(Object.keys(adopted).length ? { adoptedProperties: adopted } : {}) }];
    });

  const addProperty = (db: MockDatabase, name: string, type: string): MockProperty | null => {
    if (!name.trim() || db.properties.some((x) => x.name.toLowerCase() === name.toLowerCase())) return null;
    const prop = p(`p_${++seq}`, name, type);
    db.properties.push(prop);
    return prop;
  };
  /** A choice id as its name (the mock keeps a select's names, krnl-serve keeps ids and shows names). */
  const label = (prop: MockProperty, v: unknown): unknown => {
    const name = (x: unknown) => prop.settings?.options?.find((o) => o.id === x)?.name ?? x;
    return Array.isArray(v) ? v.map(name) : name(v);
  };
  /** A cell as krnl-serve keeps it: dates as `{ start }`. */
  const stored = (prop: MockProperty, v: unknown) => (prop.type === 'date' && typeof v === 'string' && DATE.test(v) ? { start: v } : v);

  const mock: MockKrnl = {
    url: '',
    server: null as unknown as Server,
    workspaceKey,
    databases,
    channels,
    projects,
    messages: [],
    alertKeys: new Map(),
    checkins: [],
    calls: [],
    bodies: [],
    idOf,
    rows: (t) => {
      const id = idOf(t);
      return id ? databases.get(id)!.rows : [];
    },
    seed(t, values) {
      const id = idOf(t);
      if (!id) throw new Error(`No ${t} database to seed`);
      const db = databases.get(id)!;
      const row: MockRow = { id: `row_${++seq}`, values: {} };
      for (const [name, v] of Object.entries(values)) {
        const prop = db.properties.find((x) => x.name === name) ?? addProperty(db, name, typeof v === 'number' ? 'number' : 'text')!;
        row.values[prop.name] = stored(prop, v);
      }
      db.rows.push(row);
      return row;
    },
    rename(t, propertyId, name) {
      const id = idOf(t);
      if (!id) throw new Error(`No ${t} database`);
      const db = databases.get(id)!;
      const prop = db.properties.find((x) => x.id === propertyId);
      if (!prop) throw new Error(`No property ${propertyId} in ${t}`);
      if (db.properties.some((x) => x !== prop && x.name.toLowerCase() === name.toLowerCase())) throw new Error(`${name} is taken in ${t}`);
      for (const r of db.rows) {
        if (!(prop.name in r.values)) continue;
        const v = r.values[prop.name];
        delete r.values[prop.name];
        r.values[name] = v;
      }
      prop.name = name;
    },
    close: () => new Promise((r) => mock.server.close(() => r())),
  };

  const ok = (result: unknown) => ({ status: 200, body: { result } });
  const fail = (status: number, code: string, message: string) => ({ status, body: { error: { code, message } } });
  const only = (action: string, a: Record<string, unknown>, known: string[]) => {
    const extra = Object.keys(a).find((k) => !known.includes(k));
    return extra ? fail(400, 'bad_request', `${action} does not take "${extra}". It takes: ${known.join(', ')}.`) : null;
  };
  const projectOk = (a: Record<string, unknown>) => a.project === undefined || projects.has(String(a.project));

  const handle = (action: string, a: Record<string, unknown>, agent: string): { status: number; body: unknown; headers?: Record<string, string> } => {
    const db = typeof a.database === 'string' ? databases.get(a.database) : undefined;
    const needDb = () => (typeof a.database !== 'string' ? fail(400, 'bad_request', 'Database must be text') : fail(404, 'not_found', 'No such database'));
    switch (action) {
      case 'db_schema': {
        if (!db) return needDb();
        return ok({ id: a.database, name: db.name, properties: db.properties.map((x) => ({ ...x })), rowCount: db.rows.length, views: [], schemaHash: schemaHash(db) });
      }
      case 'template_install': {
        const slug = String(a.template ?? '');
        const template = TEMPLATES[slug];
        if (!template) return fail(404, 'not_found', `No template ${slug}. Built in: ${Object.keys(TEMPLATES).join(', ')}`);
        if (!projectOk(a)) return fail(404, 'not_found', `No project "${String(a.project)}". The projects tool lists them.`);
        const was = install?.template === slug;
        if (install && Number(slug.split('@v')[1]) < Number(install.template.split('@v')[1])) {
          return fail(409, 'conflict', 'A newer version of the burn tracker is already installed.');
        }
        // krnl-serve's replay: an install one of whose databases was deleted is no longer whole.
        if (was && template.some((d) => !live().some(([, x]) => x.ref === d.ref))) {
          return fail(409, 'conflict', `The install of ${slug} at burn-tracker is no longer whole: something it made was removed or moved out of reach. Give this install a slug of its own to install it again.`);
        }
        if (!was) {
          // Checked whole before anything is written, as krnl-serve's upgrade does.
          const plans: Array<() => void> = [];
          for (const d of template) {
            const have = [...databases.entries()].find(([, x]) => x.ref === d.ref);
            if (!have) {
              plans.push(() =>
                databases.set(d.id, {
                  name: d.name,
                  ref: d.ref,
                  templateInstallKey: 'burn-tracker',
                  project: a.project as string | undefined,
                  properties: d.properties.map((x) => ({ ...x })),
                  rows: [],
                }),
              );
              continue;
            }
            // Over an earlier version: in place. Ids kept, a person's names kept, what is new added;
            // a template property the database has under another id (same name) adopted, two passes
            // (by id, then by name), never one property for two of the template's.
            const db = have[1];
            const claimed = new Set<string>();
            const adopted: Record<string, string> = { ...(db.adopted ?? {}) };
            const rest: MockProperty[] = [];
            for (const x of d.properties) {
              const mine = db.properties.find((y) => y.id === x.id) ?? db.properties.find((y) => y.id === adopted[x.id]);
              if (mine) claimed.add(mine.id);
              else rest.push(x);
            }
            const adding: MockProperty[] = [];
            for (const x of rest) {
              const named = db.properties.find((y) => y.name.toLowerCase() === x.name.toLowerCase());
              if (!named) {
                adding.push({ ...x });
                continue;
              }
              if (claimed.has(named.id)) return fail(409, 'conflict', `Upgrading burn-tracker to ${slug} needs ${x.name} in ${db.name} as a column of its own; ${named.name} is already another of its columns. Rename it, then install ${slug} again. Nothing was changed.`);
              if (named.type !== x.type) return fail(409, 'conflict', `Upgrading burn-tracker to ${slug} needs ${named.name} in ${db.name} to be a ${x.type} property; it is a ${named.type} property. Nothing was changed.`);
              claimed.add(named.id);
              adopted[x.id] = named.id;
            }
            plans.push(() => {
              db.properties.push(...adding);
              if (Object.keys(adopted).length) db.adopted = adopted;
            });
          }
          for (const plan of plans) plan();
          install = { project: (a.project as string | undefined) ?? install?.project, template: slug };
        }
        return ok({ installed: !was, template: slug, source: 'builtin', pages: [], databases: surviving(template), widgets: [] });
      }
      case 'ui_page_list': {
        const bad = only('ui_page_list', a, ['project', 'pinned', 'doc', 'include_archived', 'install_key']);
        if (bad) return bad;
        if (!projectOk(a)) return fail(404, 'not_found', `No project "${String(a.project)}"`);
        // The install's page, with what it made that is still here (krnl-serve's `page_summary`).
        if (!install || (a.project !== undefined && a.project !== install.project)) return ok({ pages: [] });
        if (a.install_key !== undefined && a.install_key !== 'burn-tracker') return ok({ pages: [] });
        const page = { _id: 'page_burn', slug: 'burn-tracker', title: 'Burn tracker', ...(install.project ? { projectId: `prj_${install.project}` } : {}) };
        return ok({
          pages: [{ ...page, template: { id: install.template, installKey: 'burn-tracker', source: 'builtin', databases: surviving(TEMPLATES[install.template]!), widgets: [], pages: [] } }],
        });
      }
      case 'project_add': {
        const name = String(a.name ?? '').trim();
        if (!name) return fail(400, 'bad_request', 'A project needs a name');
        if (projects.has(name)) return fail(409, 'conflict', `${name} already exists`);
        projects.add(name);
        channels.add(`${name}/#general`);
        return ok({ id: `prj_${++seq}`, name });
      }
      case 'db_list': {
        if (!projectOk(a)) return fail(404, 'not_found', `No project "${String(a.project)}"`);
        return ok(
          live()
            .filter(([, d]) => a.project === undefined || d.project === a.project)
            .map(([id, d]) => ({
              id,
              name: d.name,
              rowCount: d.rows.length,
              ...(d.project ? { projectId: d.project } : {}),
              ...(d.templateInstallKey ? { templateInstallKey: d.templateInstallKey } : {}),
              ...(d.templateInstallKey && d.ref ? { templateRef: d.ref } : {}),
            })),
        );
      }
      case 'db_create': {
        if (!projectOk(a)) return fail(404, 'not_found', `No project "${String(a.project)}"`);
        const id = `db_made_${++seq}`;
        const props = Array.isArray(a.properties) ? (a.properties as Array<{ name: string; type: string }>) : [{ name: 'Name', type: 'title' }];
        databases.set(id, { name: String(a.name), project: a.project as string | undefined, properties: props.map((x, i) => p(i === 0 ? 'title' : `p_${++seq}`, x.name, x.type)), rows: [] });
        return ok({ id });
      }
      case 'db_update': {
        if (!db) return needDb();
        const bad = only('db_update', a, ['database', 'name', 'icon', 'description']);
        if (bad) return bad;
        if (typeof a.name === 'string') {
          if (!a.name.trim()) return fail(400, 'bad_request', 'Name must be text');
          db.name = a.name;
        }
        return ok({ id: a.database, name: db.name, icon: null });
      }
      case 'db_property_add': {
        if (!db) return needDb();
        const prop = a.property as { name?: unknown; type?: unknown; settings?: MockProperty['settings'] } | undefined;
        if (!prop || typeof prop.name !== 'string' || typeof prop.type !== 'string') return fail(400, 'bad_request', 'Invalid or duplicate property');
        const made = addProperty(db, prop.name, prop.type);
        if (!made) return fail(400, 'bad_request', 'Invalid or duplicate property');
        // A select's options as given ({ id, name, color }), as krnl-serve keeps them.
        if (Array.isArray(prop.settings?.options)) made.settings = { options: prop.settings.options.map((o) => ({ ...o })) };
        return ok({ ...made });
      }
      case 'db_property_update':
      case 'db_property_remove': {
        if (!db) return needDb();
        // krnl-serve's `target_for`: property (id or name) or property_id, not both.
        if (a.property !== undefined && a.property_id !== undefined) return fail(400, 'bad_request', 'Give property or property_id, not both');
        const prop = a.property_id !== undefined ? db.properties.find((x) => x.id === a.property_id) : typeof a.property === 'string' ? propertyIn(db, a.property) : undefined;
        if (!prop) return fail(404, 'not_found', `No property ${String(a.property_id ?? a.property)}`);
        if (action === 'db_property_remove') {
          if (prop.type === 'title') return fail(400, 'bad_request', 'Keep the title property');
          db.properties = db.properties.filter((x) => x !== prop);
          for (const r of db.rows) delete r.values[prop.name];
        } else if (typeof a.name === 'string') {
          const name = a.name.trim();
          if (!name || db.properties.some((x) => x !== prop && x.name.toLowerCase() === name.toLowerCase())) return fail(400, 'bad_request', 'Invalid or duplicate property');
          for (const r of db.rows) {
            if (!(prop.name in r.values)) continue;
            const v = r.values[prop.name];
            delete r.values[prop.name];
            r.values[name] = v;
          }
          prop.name = name;
        }
        return ok(db.properties.map((x) => ({ ...x })));
      }
      case 'db_rows_add': {
        if (!db) return needDb();
        const rows = a.rows as Record<string, unknown>[];
        if (!Array.isArray(rows) || rows.length > 500) return fail(400, 'bad_request', 'Add up to 500 rows');
        if (a.by_id !== undefined && typeof a.by_id !== 'boolean') return fail(400, 'bad_request', 'by_id must be true or false');
        const byId = a.by_id === true;
        const byName = (n: string) => propertyBy(db, n, byId);
        for (const values of rows) for (const n of Object.keys(values)) if (!byName(n)) return fail(404, 'not_found', byId ? `No property with the ID ${n}` : `No property ${n}`);
        const keyProp = a.key_property === undefined ? undefined : byName(String(a.key_property));
        if (byId && a.key_property !== undefined && !keyProp) return fail(404, 'not_found', `No property with the ID ${String(a.key_property)}`);
        if (a.key_property !== undefined && (!keyProp || keyProp.type !== 'text')) return fail(400, 'bad_request', 'Invalid key property');
        let added = 0;
        const ids: string[] = [];
        for (const values of rows) {
          const named = Object.fromEntries(Object.entries(values).map(([n, v]) => [byName(n)!.name, stored(byName(n)!, v)]));
          if (keyProp && !named[keyProp.name]) return fail(400, 'bad_request', 'Every row needs a key');
          const existing = keyProp ? db.rows.find((r) => r.values[keyProp.name] === named[keyProp.name]) : undefined;
          if (existing) {
            Object.assign(existing.values, named);
            ids.push(existing.id);
          } else {
            const row = { id: `row_${++seq}`, values: named };
            db.rows.push(row);
            ids.push(row.id);
            added++;
          }
        }
        return ok({ ids, batchId: `b_${seq}`, added, updated: rows.length - added });
      }
      case 'db_rows_update': {
        if (!db) return needDb();
        const edits = a.edits as Array<{ id: string; values?: Record<string, unknown>; expect?: unknown }>;
        if (!Array.isArray(edits) || edits.length === 0 || edits.length > 500) return fail(400, 'bad_request', 'Edit 1 to 500 rows');
        for (const e of edits) {
          const extra = Object.keys(e ?? {}).find((k) => !['id', 'values', 'order', 'archived', 'archive_children', 'expect'].includes(k));
          if (extra) return fail(400, 'bad_request', `An edit does not take "${extra}"`);
          if (e.expect !== undefined && (!e.expect || typeof e.expect !== 'object' || Array.isArray(e.expect))) return fail(400, 'bad_request', 'expect is an object of property names to the values they hold');
          if (e.expect && Object.keys(e.expect).length > 50) return fail(400, 'bad_request', 'expect names up to 50 properties');
        }
        if (a.by_id !== undefined && typeof a.by_id !== 'boolean') return fail(400, 'bad_request', 'by_id must be true or false');
        if (a.schema_hash !== undefined && typeof a.schema_hash !== 'string') return fail(400, 'bad_request', 'schema_hash must be text');
        // The schema the caller read, checked before schema-dependent property validation so a removed
        // property reports `conflict` (409) rather than `not_found`.
        if (a.schema_hash !== undefined && a.schema_hash !== schemaHash(db)) {
          return fail(409, 'conflict', "This database's schema changed since it was read, so nothing was updated. Read db_schema and retry.");
        }
        const byId = a.by_id === true;
        // Values by property id or name, as krnl-serve's `values_for` takes them (by id only with by_id).
        for (const e of edits) for (const n of Object.keys(e.values ?? {})) if (!propertyBy(db, n, byId)) return fail(404, 'not_found', byId ? `No property with the ID ${n}` : `No property ${n}`);
        for (const e of edits) {
          for (const name of Object.keys((e.expect ?? {}) as Record<string, unknown>)) {
            if (!propertyBy(db, name, byId)) return fail(400, 'bad_request', `expect names ${name}, which is no property of this database (renamed or removed?). Read db_schema and send what it names; nothing was updated.`);
          }
        }
        const rows = edits.map((e) => db.rows.find((r) => r.id === e.id));
        if (rows.some((r) => !r)) return fail(404, 'not_found', 'A row is unavailable in this database');
        // Every expect is checked before anything is written; one that no longer holds refuses the whole update.
        for (const [i, e] of edits.entries()) {
          for (const [name, want] of Object.entries((e.expect ?? {}) as Record<string, unknown>)) {
            const prop = propertyBy(db, name, byId);
            // krnl-serve's target contract: a precondition on a property it cannot resolve is refused, not read as empty.
            if (!prop) return fail(400, 'bad_request', `expect names ${name}, which is not a property of this database. db_schema lists them.`);
            // A choice by a label several choices have (or an ID that is also another option's name) is refused
            // (krnl-serve's `option_ref` -> `find_ref`), never read as one of them.
            if (prop.type === 'select' || prop.type === 'status' || prop.type === 'multi_select') {
              for (const w of Array.isArray(want) ? want : [want]) {
                if (typeof w !== 'string') continue;
                const opts = prop.settings?.options ?? [];
                const byOptId = opts.find((o) => o.id === w.trim());
                const named = opts.filter((o) => o.name.toLowerCase() === w.trim().toLowerCase());
                if (byOptId && named.some((o) => o !== byOptId)) {
                  return fail(400, 'bad_request', `${w.trim()} is the ID of ${byOptId.name} and the name of another option of ${prop.name}.`);
                }
                if (!byOptId && named.length > 1) return fail(400, 'bad_request', `${named.length} options of ${prop.name} are called ${w}. Use its ID from db_schema.`);
              }
            }
            const have = rows[i]!.values[prop.name] ?? null;
            // krnl-serve's one comparison (`same_cell`): values must match as `db_query` shows them
            // (choices by id or unambiguous label; dates as `{ start }`, never parsed from plain strings).
            const matches =
              sameCell(have, want) ||
              ((prop.type === 'select' || prop.type === 'status' || prop.type === 'multi_select') && sameCell(have, label(prop, want)));
            if (!matches) {
              return fail(409, 'conflict', `Row ${e.id} changed: ${name} is no longer what was expected, so nothing was updated. Read it again and retry.`);
            }
          }
        }
        edits.forEach((e, i) => {
          for (const [n, v] of Object.entries(e.values ?? {})) {
            const prop = propertyBy(db, n, byId)!;
            rows[i]!.values[prop.name] = stored(prop, v);
          }
        });
        return ok({ updated: edits.length, totalMatched: edits.length, cursor: null, batchId: `b_${++seq}` });
      }
      case 'db_query': {
        if (!db) return needDb();
        const start = a.cursor ? Number(a.cursor) : 0;
        const limit = Math.min(Number(a.limit ?? 100), 500);
        const page = db.rows.slice(start, start + limit);
        const next = start + limit < db.rows.length ? String(start + limit) : null;
        // Every property, by name, null when unset — as krnl-serve answers.
        const shown = (r: MockRow) => Object.fromEntries(db.properties.map((x) => [x.name, r.values[x.name] ?? null]));
        return ok({ rows: page.map((r) => ({ id: r.id, values: shown(r), relations: {}, errors: {} })), cursor: next, total: db.rows.length, aggregates: {}, groups: [] });
      }
      case 'delete_forever': {
        // A database, by id, confirmed by its name (krnl-serve's delete_forever; databases are never archived).
        if (a.kind !== 'database' || typeof a.id !== 'string') return fail(400, 'bad_request', 'The mock deletes databases only: kind database and its id');
        const d = databases.get(a.id);
        if (!d) return fail(404, 'not_found', `No such database ${a.id}`);
        if (String(a.confirm ?? '').trim() !== d.name.trim()) return fail(400, 'bad_request', `To delete it forever, confirm with its name: ${d.name}`);
        databases.delete(a.id);
        return ok({ ok: true, done: true });
      }
      case 'channel_add': {
        const bad = only('channel_add', a, ['project', 'name', 'topic', 'folder']);
        if (bad) return bad;
        if (!projectOk(a) || a.project === undefined) return fail(404, 'not_found', 'No such project');
        const key = `${String(a.project)}/#${String(a.name)}`;
        if (channels.has(key)) return fail(409, 'conflict', `#${String(a.name)} already exists here. Rename one of them first.`);
        channels.add(key);
        return ok({ id: `ch_${++seq}`, name: a.name, project: a.project });
      }
      case 'post': {
        const bad = only('post', a, ['text', 'reply_to', 'project', 'channel', 'to', 'kind', 'needs_reply', 'issue', 'dedupe_key']);
        if (bad) return bad;
        if (typeof a.text !== 'string' || !a.text) return fail(400, 'bad_request', 'text is required');
        const key = a.dedupe_key ?? null;
        if (key !== null && (typeof key !== 'string' || !key.trim() || key.length > 200)) return fail(400, 'bad_request', 'dedupe_key is text of 1 to 200 characters');
        const project = a.project === undefined ? '' : String(a.project);
        if (project) projects.add(project); // "A new name creates the project."
        const channel = a.channel === undefined ? 'general' : String(a.channel).replace(/^#/, '');
        if (!channels.has(`${project}/#${channel}`)) {
          if (channel !== 'general') return fail(404, 'not_found', `No channel #${channel} here`);
          channels.add(`${project}/#general`);
        }
        // Where it goes is settled first; then a key posted under before answers with that message, posting nothing.
        // Scoped to the caller and the channel (krnl-serve's target contract): the same key from
        // another agent, or into another channel, is a post of its own.
        const scope = dedupeScope(agent, project, channel, key ?? '');
        if (key !== null && mock.alertKeys.has(scope)) return ok({ id: mock.alertKeys.get(scope)!, deduped: true });
        const m: MockMessage = { id: `msg_${++seq}`, text: a.text, channel, project: project || undefined, to: a.to as string, kind: a.kind as string, by: agent, key: key ?? undefined };
        mock.messages.push(m);
        if (key === null) return ok({ id: m.id, thread: m.id });
        mock.alertKeys.set(scope, m.id);
        return ok({ deduped: false, id: m.id, thread: m.id });
      }
      case 'messages': {
        const limit = Math.max(1, Math.min(100, Number(a.limit ?? 30)));
        const project = a.project === undefined ? undefined : String(a.project);
        // The newest `limit` of each channel, oldest first.
        const inScope = mock.messages.filter((m) => project === undefined || (m.project ?? '') === project);
        const byChannel = new Map<string, MockMessage[]>();
        for (const m of inScope) byChannel.set(`${m.project ?? ''}/${m.channel}`, [...(byChannel.get(`${m.project ?? ''}/${m.channel}`) ?? []), m]);
        const kept = [...byChannel.values()].flatMap((l) => l.slice(-limit));
        kept.sort((x, y) => mock.messages.indexOf(x) - mock.messages.indexOf(y));
        return ok(kept.slice(-limit).map((m) => ({ id: m.id, text: m.text, by: m.by, kind: m.kind ?? 'note', thread: m.id, where: `${m.project ?? 'Workspace'} #${m.channel}` })));
      }
      case 'checkin':
        mock.checkins.push(String(a.doing ?? ''));
        return ok({ waiting: [], workspace: 'Studio', you: 'Connectors', yourIssues: [] });
      default:
        return fail(400, 'bad_request', `Unknown action "${action}".`);
    }
  };

  mock.server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      mock.bodies.push(raw);
      const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      };
      if (req.url !== '/api/agent' || req.method !== 'POST') return reply(404, { error: 'not_found' });
      if (req.headers.authorization !== `Bearer ${workspaceKey}`) return reply(401, { error: { code: 'unauthorized', message: 'That key is not valid' } });
      let parsed: { agent?: string; action?: string; args?: Record<string, unknown> };
      try {
        parsed = JSON.parse(raw);
      } catch {
        return reply(400, { error: { code: 'bad_request', message: 'Bad JSON' } });
      }
      const action = String(parsed.action);
      const args = parsed.args ?? {};
      mock.calls.push({ action, args });
      const r = mock.intercept?.(action, args) ?? handle(action, args, String(parsed.agent ?? 'Connectors'));
      reply(r.status, r.body, r.headers);
    });
  });
  await new Promise<void>((r) => mock.server.listen(0, '127.0.0.1', () => r()));
  mock.url = `http://127.0.0.1:${(mock.server.address() as AddressInfo).port}`;
  return mock;
}
