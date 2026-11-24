// A stand-in krnl-serve: the /api/agent actions the sidecar uses, with krnl-serve's own contract
// (krnl/crates/krnl-api/src/functions/agent_api, checked live by live-krnl-serve.test.ts): the
// { result } / { error: { code, message } } envelope, typed schemas, key_property upserts, unknown
// properties refused, `post` without any idempotency key, channels that must exist.
//
// Two shapes of workspace:
// - by default, a burn tracker already squared with the connectors (three databases whose title
//   is "Name", a #burn-alerts channel), so most tests read rows by the names connectors write;
// - `template: 'burn-tracker@v1'`, exactly what krnl-serve's built-in template makes: Expenses
//   (title "Item") and Subscriptions (title "Service") only, no Metered, no Sync key, no channel.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { alertRef } from '../../src/runtime/sinks.js';

/** The alert keys among `candidates` that `messages` carry (by their reference), sorted. */
export const alertKeysIn = (messages: readonly MockMessage[], candidates: readonly string[]): string[] =>
  candidates.filter((k) => messages.some((m) => m.ref === alertRef(k))).sort();
/** The message carrying alert `key`, if one does. */
export const messageFor = (messages: readonly MockMessage[], key: string): MockMessage | undefined => messages.find((m) => m.ref === alertRef(key));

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
  /** The alert reference the text carries (`alert <16 hex>`), for tests to count alerts by. */
  ref?: string;
}

export interface MockProperty {
  id: string;
  name: string;
  type: string;
}

export interface MockDatabase {
  name: string;
  project?: string;
  properties: MockProperty[];
  rows: MockRow[];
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
  close(): Promise<void>;
}

export const DB_IDS = { expenses: 'db_expenses', metered: 'db_metered', subscriptions: 'db_subscriptions' } as const;

/** Database names per target, as the sinks look them up. */
const TARGET_NAMES: Record<Target, string[]> = { expenses: ['expenses', 'ledger', 'expense ledger'], metered: ['metered', 'metered infra'], subscriptions: ['subscriptions', 'fixed subscriptions'] };

const p = (id: string, name: string, type: string): MockProperty => ({ id, name, type });
const BURN_TRACKER_V1: Array<{ ref: string; id: string; name: string; properties: MockProperty[] }> = [
  {
    ref: 'db_burn_expenses',
    id: DB_IDS.expenses,
    name: 'Expenses',
    properties: [p('p_item', 'Item', 'title'), p('p_vendor', 'Vendor', 'text'), p('p_category', 'Category', 'select'), p('p_date', 'Date', 'date'), p('p_amount', 'Amount', 'number'), p('p_recurring', 'Recurring', 'checkbox')],
  },
  {
    ref: 'db_burn_subscriptions',
    id: DB_IDS.subscriptions,
    name: 'Subscriptions',
    properties: [p('s_service', 'Service', 'title'), p('s_status', 'Status', 'select'), p('s_owner', 'Owner', 'text'), p('s_renews', 'Renews on', 'date'), p('s_cost', 'Monthly cost', 'number')],
  },
];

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
        project: 'Finance',
        properties: [p('title', 'Name', 'title'), ...text('Sync key', 'Provider', 'Account', 'Product', 'Currency', 'Source', 'Invoice'), ...text('Date'), ...nums('Amount', 'Amount (USD)'), ...owned],
        rows: [],
      },
    ],
    [
      DB_IDS.metered,
      {
        name: 'Metered Infra',
        project: 'Finance',
        properties: [p('title', 'Name', 'title'), ...text('Sync key', 'Provider', 'Account', 'Month', 'Currency', 'Last synced'), ...nums('MTD spend', 'EOM projection', 'Provider cap'), ...owned],
        rows: [],
      },
    ],
    [
      DB_IDS.subscriptions,
      {
        name: 'Fixed Subscriptions',
        project: 'Finance',
        properties: [p('title', 'Name', 'title'), ...text('Sync key', 'Status', 'Currency', 'Billing', 'Vendor', 'Provider'), ...text('Renews on', 'Last charged'), ...nums('Amount'), ...owned],
        rows: [],
      },
    ],
  ]);
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export async function startMockKrnl(opts: { workspaceKey?: string; template?: 'burn-tracker@v1'; agent?: string } = {}): Promise<MockKrnl> {
  const workspaceKey = opts.workspaceKey ?? 'wk_test_workspace_key_0001';
  const fresh = opts.template === 'burn-tracker@v1';
  let seq = 0;
  let installed = !fresh;
  const databases = fresh ? new Map<string, MockDatabase>() : squaredDatabases();
  const projects = new Set<string>(['Finance']);
  const channels = new Set<string>(fresh ? ['/#general', 'Finance/#general'] : ['/#general', 'Finance/#general', 'Finance/#burn-alerts']);
  const idOf = (t: Target) => [...databases.entries()].find(([, d]) => TARGET_NAMES[t].includes(d.name.toLowerCase()))?.[0];

  const addProperty = (db: MockDatabase, name: string, type: string): MockProperty | null => {
    if (!name.trim() || db.properties.some((x) => x.name.toLowerCase() === name.toLowerCase())) return null;
    const prop = p(`p_${++seq}`, name, type);
    db.properties.push(prop);
    return prop;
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
    close: () => new Promise((r) => mock.server.close(() => r())),
  };

  const ok = (result: unknown) => ({ status: 200, body: { result } });
  const fail = (status: number, code: string, message: string) => ({ status, body: { error: { code, message } } });
  const only = (action: string, a: Record<string, unknown>, known: string[]) => {
    const extra = Object.keys(a).find((k) => !known.includes(k));
    return extra ? fail(400, 'bad_request', `${action} does not take "${extra}". It takes: ${known.join(', ')}.`) : null;
  };
  const projectOk = (a: Record<string, unknown>) => a.project === undefined || projects.has(String(a.project));

  const handle = (action: string, a: Record<string, unknown>): { status: number; body: unknown; headers?: Record<string, string> } => {
    const db = typeof a.database === 'string' ? databases.get(a.database) : undefined;
    const needDb = () => (typeof a.database !== 'string' ? fail(400, 'bad_request', 'Database must be text') : fail(404, 'not_found', 'No such database'));
    switch (action) {
      case 'db_schema': {
        if (!db) return needDb();
        return ok({ id: a.database, name: db.name, properties: db.properties.map((x) => ({ ...x })), rowCount: db.rows.length, views: [] });
      }
      case 'template_install': {
        if (!projectOk(a)) return fail(404, 'not_found', `No project "${String(a.project)}". The projects tool lists them.`);
        const was = installed;
        if (!installed) {
          for (const d of BURN_TRACKER_V1) databases.set(d.id, { name: d.name, project: a.project as string | undefined, properties: d.properties.map((x) => ({ ...x })), rows: [] });
          installed = true;
        }
        const listed = fresh
          ? BURN_TRACKER_V1.map((d) => ({ ref: d.ref, id: d.id, name: d.name, properties: databases.get(d.id)!.properties }))
          : [...databases.entries()].map(([id, d]) => ({ ref: `db_${id}`, id, name: d.name, properties: d.properties }));
        return ok({ installed: !was, template: 'burn-tracker@v1', source: 'built-in', pages: [], databases: listed, widgets: [] });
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
        return ok([...databases.entries()].filter(([, d]) => a.project === undefined || d.project === a.project).map(([id, d]) => ({ id, name: d.name, rowCount: d.rows.length })));
      }
      case 'db_create': {
        if (!projectOk(a)) return fail(404, 'not_found', `No project "${String(a.project)}"`);
        const id = `db_made_${++seq}`;
        const props = Array.isArray(a.properties) ? (a.properties as Array<{ name: string; type: string }>) : [{ name: 'Name', type: 'title' }];
        databases.set(id, { name: String(a.name), project: a.project as string | undefined, properties: props.map((x, i) => p(i === 0 ? 'title' : `p_${++seq}`, x.name, x.type)), rows: [] });
        return ok({ id });
      }
      case 'db_property_add': {
        if (!db) return needDb();
        const prop = a.property as { name?: unknown; type?: unknown } | undefined;
        if (!prop || typeof prop.name !== 'string' || typeof prop.type !== 'string') return fail(400, 'bad_request', 'Invalid or duplicate property');
        const made = addProperty(db, prop.name, prop.type);
        if (!made) return fail(400, 'bad_request', 'Invalid or duplicate property');
        return ok({ ...made });
      }
      case 'db_rows_add': {
        if (!db) return needDb();
        const rows = a.rows as Record<string, unknown>[];
        if (!Array.isArray(rows) || rows.length > 500) return fail(400, 'bad_request', 'Add up to 500 rows');
        const byName = (n: string) => db.properties.find((x) => x.name === n || x.id === n);
        for (const values of rows) for (const n of Object.keys(values)) if (!byName(n)) return fail(404, 'not_found', `No property ${n}`);
        const keyProp = a.key_property === undefined ? undefined : byName(String(a.key_property));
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
        const edits = a.edits as Array<{ id: string; values: Record<string, unknown> }>;
        if (!Array.isArray(edits) || edits.length === 0 || edits.length > 500) return fail(400, 'bad_request', 'Edit 1 to 500 rows');
        const rows = edits.map((e) => db.rows.find((r) => r.id === e.id));
        if (rows.some((r) => !r)) return fail(404, 'not_found', 'A row is unavailable in this database');
        for (const e of edits) for (const n of Object.keys(e.values ?? {})) if (!db.properties.some((x) => x.name === n)) return fail(404, 'not_found', `No property ${n}`);
        edits.forEach((e, i) => {
          for (const [n, v] of Object.entries(e.values ?? {})) rows[i]!.values[n] = stored(db.properties.find((x) => x.name === n)!, v);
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
        const bad = only('post', a, ['text', 'reply_to', 'project', 'channel', 'to', 'kind', 'needs_reply', 'issue']);
        if (bad) return bad;
        if (typeof a.text !== 'string' || !a.text) return fail(400, 'bad_request', 'text is required');
        const project = a.project === undefined ? '' : String(a.project);
        if (project) projects.add(project); // "A new name creates the project."
        const channel = a.channel === undefined ? 'general' : String(a.channel).replace(/^#/, '');
        if (!channels.has(`${project}/#${channel}`)) {
          if (channel !== 'general') return fail(404, 'not_found', `No channel #${channel} here`);
          channels.add(`${project}/#general`);
        }
        const ref = /`alert ([0-9a-f]{16})`/.exec(a.text)?.[1];
        const m: MockMessage = { id: `msg_${++seq}`, text: a.text, channel, project: project || undefined, to: a.to as string, kind: a.kind as string, by: opts.agent ?? 'Connectors', ref };
        mock.messages.push(m);
        return ok({ id: m.id, thread: m.id });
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
      const r = mock.intercept?.(action, args) ?? handle(action, args);
      reply(r.status, r.body, r.headers);
    });
  });
  await new Promise<void>((r) => mock.server.listen(0, '127.0.0.1', () => r()));
  mock.url = `http://127.0.0.1:${(mock.server.address() as AddressInfo).port}`;
  return mock;
}
