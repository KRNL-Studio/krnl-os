// krnl-serve ↔ @krnl/connectors, end to end.
//
// - "contract parity" always runs: the stand-in (helpers/mock-krnl.ts, `fresh`) must answer as
//   krnl-serve's /api/agent does (krnl/crates/krnl-api/src/functions/agent_api), and the full
//   scenario must pass against it.
// - "live krnl-serve" runs only with KRNL_SERVE_BIN pointing at a built krnl-serve
//   (`cargo build -p krnl-api --bin krnl-serve`): it starts one on a temporary database and a free
//   loopback port, signs in, makes a workspace, a Finance project and a workspace key, runs the same
//   cases and scenario, then checks that no canary secret reached its database or its logs.
//
//   KRNL_SERVE_BIN=/path/to/target/debug/krnl-serve npx vitest run test/live-krnl-serve.test.ts
//
// The cases are written against krnl-serve's target contract: burn-tracker@v5 (three databases,
// every connector column, stable ids; installed over v1 to v4 in place), `dedupe_key` per caller and
// channel, and `expect` by property id that refuses a property it cannot resolve. Cases marked
// "[target]" need the krnl-serve that ships it. KRNL_LIVE_TEMPLATE names another template slug to
// install (a krnl-serve from before burn-tracker@v2, whose v1 has the three databases).

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { KrnlClient, KrnlError } from '../src/runtime/krnl-client.js';
import { Redactor } from '../src/runtime/redact.js';
import { BURN_TRACKER_TEMPLATE, KrnlSinks, checkPostAck, checkRowsAck, parseSchema, resolveBindings, resolveInstall, SYNC_KEY, TEMPLATE_PROPERTY_IDS, TEMPLATE_REFS } from '../src/runtime/sinks.js';
import { StateStore } from '../src/runtime/state.js';
import { CANARIES, runBurnScenario, type Backend, type ScenarioResult } from './helpers/burn-scenario.js';
import { startMockKrnl } from './helpers/mock-krnl.js';
import { tempDir } from './helpers/setup.js';

const BIN = process.env.KRNL_SERVE_BIN;
/** The template the live cases install; the stand-in always installs BURN_TRACKER_TEMPLATE. */
const LIVE_TEMPLATE = process.env.KRNL_LIVE_TEMPLATE || BURN_TRACKER_TEMPLATE;
const silent = { log: () => {} };
/** What a sidecar may never do to a fresh burn tracker: change its schema. */
const SCHEMA_CHANGES = ['db_create', 'db_property_add', 'db_property_update', 'db_property_delete', 'db_list', 'project_add'];
const actionsIn = (bodies: readonly string[]) => bodies.map((b) => (JSON.parse(b) as { action: string }).action);

/** What every backend must make of the scenario. */
function expectScenario(r: ScenarioResult) {
  expect(r.errors).toEqual([]);
  const [one, two, three] = r.snapshots;
  // Three replays change nothing: not a row, not an alert.
  expect(two).toEqual(one);
  expect(three).toEqual(one);
  // 8 days × 2 products + the day-9 spike from GitHub, and the Vercel receipt from Gmail.
  expect(one!.expenses).toBe(18);
  // GitHub November and October, and the webhook's cloud account.
  expect(one!.metered).toBe(3);
  expect(one!.subscriptions).toBe(1);
  // The spike and the cap, once each. No renewal: the Vercel receipt moved "Renews on" to Dec 3.
  expect(one!.alerts).toHaveLength(2);
  expect(one!.alerts).toEqual([expect.stringMatching(/at its cap for 2026-11$/), expect.stringMatching(/spend spiked on 2026-11-09$/)]);
  // The person's columns survived every write.
  expect(r.meteredGithub).toMatchObject({ 'Hard cap': 5000, Owner: 'rohan', 'MTD spend': 7140 });
  expect(r.vercel).toMatchObject({ Owner: 'rohan', Amount: 20, Currency: 'USD' });
  expect(JSON.stringify(r.vercel['Last charged'])).toContain('2026-11-03');
  expect(JSON.stringify(r.vercel['Renews on'])).toContain('2026-12-03');
  expect(r.columns.expenses).toEqual(expect.arrayContaining(['Name', SYNC_KEY, 'Provider', 'Amount', 'Date']));
  expect(r.columns.subscriptions).toEqual(expect.arrayContaining(['Name', SYNC_KEY, 'Last charged']));
  expect(r.columns.metered).toEqual(expect.arrayContaining(['Name', SYNC_KEY, 'MTD spend', 'Hard cap']));
  // A fresh install binds and takes every write as it is: the sidecar changed no schema.
  const actions = actionsIn(r.bodies);
  expect(actions.filter((a) => SCHEMA_CHANGES.includes(a))).toEqual([]);
  expect(actions.filter((a) => a === 'template_install')).toHaveLength(1);
  // Nothing the sidecar sent krnl-serve, nor anything it logged, carries a secret.
  const sent = r.bodies.join('\n') + r.logs.join('\n');
  for (const c of Object.values(CANARIES)) expect(sent).not.toContain(c);
  // Every alert was keyed.
  const posts = r.bodies.map((b) => JSON.parse(b) as { action: string; args: Record<string, unknown> }).filter((b) => b.action === 'post');
  expect(posts.length).toBeGreaterThan(0);
  expect(posts.every((b) => typeof b.args.dedupe_key === 'string')).toBe(true);
}

/** A client whose every request body is kept, to see what the sidecar asked of krnl-serve. */
function recording(b: Backend): { client: KrnlClient; bodies: string[] } {
  const bodies: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (typeof init?.body === 'string') bodies.push(init.body);
    return fetch(input, init);
  }) as typeof fetch;
  return { client: new KrnlClient({ url: b.url, workspaceKey: b.workspaceKey, agent: 'Connectors', redactor: new Redactor(), sleep: async () => {}, fetchImpl }), bodies };
}

type Installed = { installed: boolean; databases: Array<{ ref: string; id: string; name: string; properties: Array<{ id: string; name: string; type: string }> }> };

// ---------------------------------------------------------------------------------------------
interface ContractBackend extends Backend {
  close(): Promise<void>;
  approveOnce?(requestId: string): Promise<void>;
}

/**
 * The /api/agent contract the sinks rely on, as krnl-serve answers it. Run against the stand-in
 * always, and against a real krnl-serve (a fresh workspace for each case) with KRNL_SERVE_BIN.
 */
function contractCases(fresh: () => Promise<ContractBackend>, TEMPLATE: string) {
  let backend: ContractBackend;
  let client: KrnlClient;
  let tmp: ReturnType<typeof tempDir>;
  let state: StateStore;
  beforeEach(async () => {
    backend = await fresh();
    client = new KrnlClient({ url: backend.url, workspaceKey: backend.workspaceKey, agent: 'Connectors', redactor: new Redactor(), sleep: async () => {} });
    tmp = tempDir();
    state = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_contract', redactor: new Redactor() });
  }, 90_000);
  afterEach(async () => {
    state.close();
    tmp.cleanup();
    await backend.close();
  }, 30_000);
  const install = () => client.call<Installed>('template_install', { template: TEMPLATE, project: 'Finance' });

  // The stand-in applies the change directly. A fresh key on the real core asks the
  // workspace owner first. Finish that one request before testing the changed schema.
  async function remove(action: 'db_property_remove' | 'delete_forever', args: Record<string, unknown>) {
    const result = await client.call<{ status: string; request: string }>(action, args);
    if (backend.approveOnce) {
      expect(result).toMatchObject({ status: 'waiting', request: expect.any(String) });
      // The key alone must leave the database and the requested property in place.
      const schema = parseSchema(await client.call('db_schema', { database: args.database ?? args.id }));
      if (action === 'db_property_remove') expect(schema.byId.has(String(args.property_id))).toBe(true);
      await backend.approveOnce(result.request);
    }
  }

  it(`template_install ${TEMPLATE}: Expenses, Fixed Subscriptions and Metered Infra with refs, every connector column by its template id; again, installed false`, async () => {
    const first = await install();
    expect(first.installed).toBe(true);
    expect(first.databases.map((d) => [d.ref, d.name])).toEqual([
      [TEMPLATE_REFS.expenses, 'Expenses'],
      [TEMPLATE_REFS.subscriptions, 'Fixed Subscriptions'],
      [TEMPLATE_REFS.metered, 'Metered Infra'],
    ]);
    for (const [target, cols] of Object.entries(TEMPLATE_PROPERTY_IDS)) {
      const props = first.databases.find((d) => d.ref === TEMPLATE_REFS[target])!.properties;
      for (const [name, id] of Object.entries(cols)) expect(props).toContainEqual(expect.objectContaining({ id, name }));
      expect(props.find((p) => p.id === cols.Name)!.type).toBe('title');
      expect(props.find((p) => p.id === cols[SYNC_KEY])!.type).toBe('text');
    }
    expect((await install()).installed).toBe(false);
    await expect(client.call('template_install', { template: TEMPLATE, project: 'Nowhere' })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(client.call('template_install', { template: 'burn-tracker@v0', project: 'Finance' })).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  it('[target] the sidecar upgrades v4 to v5 and binds the same databases after a picker install', async () => {
    const v4 = await client.call<Installed>('template_install', { template: 'burn-tracker@v4', project: 'Finance' });
    const bindings = await resolveBindings(client, { project: 'Finance' });
    for (const [target, ref] of Object.entries(TEMPLATE_REFS)) {
      expect(bindings[target]).toBe(v4.databases.find((d) => d.ref === ref)!.id);
    }
    const picker = await client.call<Installed>('template_install', { template: 'burn-tracker@v5', project: 'Finance' });
    expect(picker.installed).toBe(false);
    expect(await resolveBindings(client, { project: 'Finance' })).toEqual(bindings);
    await expect(client.call('template_install', { template: 'burn-tracker@v4', project: 'Finance' })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('[target] burn-tracker@v2 over a burn-tracker@v1 workspace upgrades it in place (ids kept), and the sinks bind and write by those ids', async () => {
    const v1 = await client.call<Installed>('template_install', { template: 'burn-tracker@v1', project: 'Finance' });
    expect(v1.databases.map((d) => d.ref)).toEqual([TEMPLATE_REFS.expenses, TEMPLATE_REFS.subscriptions]);
    const ex = v1.databases[0]!;
    expect(ex.properties.find((p) => p.id === TEMPLATE_PROPERTY_IDS.expenses!.Name)!.name).toBe('Item');
    const b = await resolveBindings(client, { project: 'Finance', template: 'burn-tracker@v2' });
    expect(b.expenses).toBe(ex.id);
    expect(b.subscriptions).toBe(v1.databases[1]!.id);
    const schema = parseSchema(await client.call('db_schema', { database: b.subscriptions }), 'subscriptions');
    for (const id of Object.values(TEMPLATE_PROPERTY_IDS.subscriptions!)) expect(schema.byId.has(id)).toBe(true);
    // Name is the template's title by its id, whatever the upgrade calls it now.
    const sinks = new KrnlSinks(client, b, state, { project: 'Finance', logger: silent as never });
    await sinks.upsert('expenses', [{ key: 'led:1', Name: 'GitHub · 2026-11-01', Provider: 'GitHub' }]);
    const title = parseSchema(await client.call('db_schema', { database: b.expenses }), 'expenses').byId.get(TEMPLATE_PROPERTY_IDS.expenses!.Name!)!.name;
    const [row] = (await client.call<{ rows: Array<{ values: Record<string, unknown> }> }>('db_query', { database: b.expenses, limit: 10 })).rows;
    expect(row!.values[title]).toBe('GitHub · 2026-11-01');
    expect((await sinks.query('expenses'))[0]).toMatchObject({ Name: 'GitHub · 2026-11-01', Provider: 'GitHub' });
  });

  it('db_schema / db_rows_add / db_query / db_rows_update shapes and error codes', async () => {
    const { databases } = await install();
    const ex = databases.find((d) => d.ref === TEMPLATE_REFS.expenses)!.id;
    const schema = parseSchema(await client.call('db_schema', { database: ex }), 'expenses');
    expect(schema.title).toBe('Name');
    await expect(client.call('db_schema', { database: 'nope' })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    // An unknown property is refused, whole: krnl-serve never drops a column silently.
    await expect(client.call('db_rows_add', { database: ex, rows: [{ Nope: 'x' }] })).rejects.toMatchObject({ code: 'not_found', message: expect.stringContaining('No property') });
    await expect(client.call('db_property_add', { database: ex, property: { name: SYNC_KEY, type: 'text' } })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('Invalid or duplicate property') });
    const add = (item: string) => client.call('db_rows_add', { database: ex, rows: [{ [SYNC_KEY]: 'k1', Name: item, Date: '2026-11-02', Amount: 13 }], key_property: SYNC_KEY });
    expect(checkRowsAck(await add('X'), 1)).toEqual({ added: 1, updated: 0 });
    expect(checkRowsAck(await add('Y'), 1)).toEqual({ added: 0, updated: 1 });
    const q = await client.call<{ rows: Array<{ id: string; values: Record<string, unknown> }>; cursor: string | null; total: number }>('db_query', { database: ex, limit: 200 });
    expect(q).toMatchObject({ cursor: null, total: 1 });
    // Every property by name, unset ones null; a date as { start }.
    expect(q.rows[0]!.values).toMatchObject({ Name: 'Y', Provider: null, Date: { start: '2026-11-02' }, Amount: 13, [SYNC_KEY]: 'k1' });
    expect(await client.call('db_rows_update', { database: ex, edits: [{ id: q.rows[0]!.id, values: { Name: 'Z' } }] })).toMatchObject({ updated: 1, cursor: null, totalMatched: 1 });
    // A well-formed id of a row that is not there (one character changed).
    const id = q.rows[0]!.id;
    const gone = id.slice(0, -1) + (id.endsWith('z') ? 'y' : 'z');
    await expect(client.call('db_rows_update', { database: ex, edits: [{ id: gone, values: { Name: 'Z' } }] })).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  it('db_rows_update expect: by property id and choice id; a changed row is refused whole (409 conflict), nothing written', async () => {
    const { databases } = await install();
    const subs = databases.find((d) => d.ref === TEMPLATE_REFS.subscriptions)!.id;
    const S = TEMPLATE_PROPERTY_IDS.subscriptions!;
    await client.call('db_rows_add', { database: subs, rows: [{ [SYNC_KEY]: 'sub:v', Name: 'Vercel', 'Last charged': '2026-10-03', Billing: 'Monthly', Amount: 20 }], key_property: SYNC_KEY });
    const row = (await client.call<{ rows: Array<{ id: string; values: Record<string, unknown> }> }>('db_query', { database: subs, limit: 200 })).rows[0]!;
    expect(row.values).toMatchObject({ Billing: 'Monthly', 'Last charged': { start: '2026-10-03' } });
    const billing = parseSchema(await client.call('db_schema', { database: subs }), 'subscriptions').byId.get(S.Billing!)!;
    const monthly = billing.choices.get('monthly')!;
    expect(monthly).toEqual(expect.any(String));
    const update = (values: Record<string, unknown>, expect: Record<string, unknown>) => client.call('db_rows_update', { database: subs, edits: [{ id: row.id, values, expect }] });
    // Values must match as db_query read them (dates as { start }, not parsed from a plain day); a select by its choice id.
    expect(await update({ Amount: 21 }, { [S.Name!]: 'Vercel', [S[SYNC_KEY]!]: 'sub:v', [S['Last charged']!]: row.values['Last charged'], [S.Billing!]: monthly, [S.Notes!]: null })).toMatchObject({ updated: 1 });
    expect(await update({ Amount: 22 }, { [S['Last charged']!]: { start: '2026-10-03' } })).toMatchObject({ updated: 1 });
    await expect(update({ Amount: 23 }, { [S['Last charged']!]: '2026-10-03' })).rejects.toMatchObject({ code: 'conflict', status: 409 });
    await expect(update({ Amount: 23 }, { [S['Last charged']!]: { start: '2026-10-04' } })).rejects.toMatchObject({ code: 'conflict', status: 409 });
    const other = [...billing.choices.values()].find((c) => c !== monthly)!;
    await expect(update({ Amount: 24 }, { [S.Billing!]: other })).rejects.toMatchObject({ code: 'conflict', status: 409 });
    await expect(update({ Amount: 25 }, ['x'] as never)).rejects.toMatchObject({ code: 'bad_request' });
    const after = (await client.call<{ rows: Array<{ values: Record<string, unknown> }> }>('db_query', { database: subs, limit: 200 })).rows[0]!.values;
    expect(after.Amount).toBe(22);
  });

  it('[target] db_rows_update expect naming no property is refused (bad_request or forbidden), not a conflict', async () => {
    const { databases } = await install();
    const subs = databases.find((d) => d.ref === TEMPLATE_REFS.subscriptions)!.id;
    await client.call('db_rows_add', { database: subs, rows: [{ [SYNC_KEY]: 'sub:v', Name: 'Vercel' }], key_property: SYNC_KEY });
    const row = (await client.call<{ rows: Array<{ id: string }> }>('db_query', { database: subs, limit: 200 })).rows[0]!;
    const refused = await client.call('db_rows_update', { database: subs, edits: [{ id: row.id, values: { Amount: 1 }, expect: { no_such_property: 'x' } }] }).then(
      () => null,
      (e: KrnlError) => e,
    );
    expect(refused).toBeInstanceOf(KrnlError);
    expect(['bad_request', 'forbidden']).toContain(refused!.code);
  });

  it('post: dedupe_key answers the same message for a repeat into the same channel; bad keys refused; channel_add, messages, checkin, bad workspace keys', async () => {
    // Where it goes is settled before the key: a missing channel is not_found, even with a key.
    await expect(client.call('post', { channel: 'burn-alerts', project: 'Finance', text: 'x', dedupe_key: 'k1' })).rejects.toMatchObject({ code: 'not_found', message: expect.stringContaining('No channel #burn-alerts here') });
    expect(await client.call('channel_add', { project: 'Finance', name: 'burn-alerts' })).toMatchObject({ name: 'burn-alerts', project: 'Finance' });
    await expect(client.call('channel_add', { project: 'Finance', name: 'burn-alerts' })).rejects.toMatchObject({ code: 'conflict', status: 409 });
    const where = { channel: 'burn-alerts', project: 'Finance', kind: 'status' };
    const first = await client.call<{ id: string }>('post', { ...where, text: 'hi', dedupe_key: 'k1' });
    expect(checkPostAck(first)).toEqual({ id: expect.any(String), deduped: false });
    expect(await client.call('post', { ...where, text: 'hi again', dedupe_key: 'k1' })).toEqual({ id: first.id, deduped: true });
    // Without a key, every post is its own, answered as before.
    expect(await client.call('post', { ...where, text: 'no key' })).toEqual({ id: expect.any(String), thread: expect.any(String) });
    for (const bad of ['', '   ', 'k'.repeat(201), 7]) {
      await expect(client.call('post', { ...where, text: 'x', dedupe_key: bad })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('dedupe_key') });
    }
    expect(await client.call('post', { ...where, text: 'long', dedupe_key: '😀'.repeat(100) })).toMatchObject({ deduped: false });
    const listed = await client.call<Array<Record<string, unknown>>>('messages', { project: 'Finance', limit: 10 });
    expect(listed.map((m) => m.text)).toEqual(['hi', 'no key', 'long']);
    expect(listed[0]).toMatchObject({ id: first.id, by: 'Connectors', kind: 'status', where: 'Finance #burn-alerts' });
    expect(await client.call('checkin', { doing: 'x' })).toMatchObject({ you: 'Connectors' });
    const bad = new KrnlClient({ url: backend.url, workspaceKey: 'atlas_bad', redactor: new Redactor() });
    await expect(bad.call('checkin', {})).rejects.toMatchObject({ code: 'unauthorized', status: 401, message: expect.stringContaining('That key is not valid') });
    await expect(client.call('no_such_action', {})).rejects.toBeInstanceOf(KrnlError);
  });

  it('[target] post: a dedupe_key holds per channel, so the same key into another channel is a post of its own', async () => {
    const first = await client.call<{ id: string }>('post', { channel: 'general', project: 'Finance', text: 'one', dedupe_key: 'k1' });
    const there = await client.call<{ id: string; deduped: boolean }>('post', { channel: 'general', text: 'two', dedupe_key: 'k1' });
    expect(there.deduped).toBe(false);
    expect(there.id).not.toBe(first.id);
  });

  it('the sinks bind a fresh install and write every connector column with no schema change', async () => {
    const { client: rec, bodies } = recording(backend);
    const b = await resolveBindings(rec, { project: 'Finance', template: TEMPLATE });
    expect(Object.keys(b).sort()).toEqual(['expenses', 'metered', 'subscriptions']);
    const sinks = new KrnlSinks(rec, b, state, { project: 'Finance', logger: silent as never });
    await sinks.upsert('expenses', [{ key: 'led:1', Name: 'GitHub · 2026-11-01', Date: '2026-11-01', Provider: 'GitHub', Account: 'acme', Product: 'actions', Amount: 170, 'Amount (USD)': 2, Currency: 'INR', Source: 'github', Invoice: 'INV-1', Owner: 'not mine' }]);
    await sinks.upsert('metered', [{ key: 'metered:1', Name: 'GitHub · acme · 2026-11', Provider: 'GitHub', Account: 'acme', Month: '2026-11', 'MTD spend': 7140, 'EOM projection': 9000, 'Provider cap': 100, Currency: 'INR', 'Last synced': '2026-11-10T03:30:00.000Z', 'Hard cap': 1 }]);
    await sinks.upsert('subscriptions', [{ key: 'sub:v', Name: 'Vercel', Amount: 20, 'Renews on': '2026-11-12' }]);
    const [sub] = await sinks.query('subscriptions');
    expect(await sinks.update('subscriptions', [{ id: sub!.id, values: { 'Last charged': '2026-11-03', Currency: 'USD', 'Renews on': '2026-12-03', Billing: 'Monthly' }, expect: { Name: sub!.Name, 'Sync key': sub!['Sync key'], 'Last charged': sub!['Last charged'], Billing: null } }])).toEqual({ updated: 1, missing: [], conflicts: [], refused: [] });
    expect(actionsIn(bodies).filter((a) => SCHEMA_CHANGES.includes(a))).toEqual([]);
    const [row] = await sinks.query('expenses');
    expect(row).toMatchObject({ Name: 'GitHub · 2026-11-01', Provider: 'GitHub', Invoice: 'INV-1' });
    // Expenses has no Owner: the one the write named was dropped, never added.
    expect(row).not.toHaveProperty('Owner');
    expect((await sinks.query('metered'))[0]).toMatchObject({ 'Hard cap': null, 'Last synced': { start: '2026-11-10T03:30:00.000Z' } });
    expect((await sinks.query('subscriptions'))[0]).toMatchObject({ Billing: 'Monthly', 'Last charged': { start: '2026-11-03' } });
  });

  it('the same alert twice, even with state.db lost in between, is one message', async () => {
    const b = await resolveBindings(client, { project: 'Finance', template: TEMPLATE });
    const alert = { key: 'spike:github:acme:2026-11-09', title: 'GitHub spend spiked on 2026-11-09', body: 'Twice the usual @everyone.', severity: 'warn' as const };
    expect(await new KrnlSinks(client, b, state, { project: 'Finance', logger: silent as never }).emitAlert(alert, new Date())).toEqual({ created: true });
    const t2 = tempDir();
    const lost = new StateStore({ dataDir: t2.dir, workspaceId: 'ws_contract', redactor: new Redactor() });
    try {
      expect(await new KrnlSinks(client, b, lost, { project: 'Finance', logger: silent as never }).emitAlert(alert, new Date())).toEqual({ created: false });
      expect(lost.alertMessageId(alert.key)).toBe(state.alertMessageId(alert.key));
    } finally {
      lost.close();
      t2.cleanup();
    }
    const listed = await client.call<Array<{ text: string; where: string }>>('messages', { project: 'Finance', limit: 100 });
    const alerts = listed.filter((m) => m.where === 'Finance #burn-alerts');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.text).not.toMatch(/@(?!⁠)/);
  });

  it('a concurrent Last charged change is a conflict: nothing written, then read again and written', async () => {
    const b = await resolveBindings(client, { project: 'Finance', template: TEMPLATE });
    const sinks = new KrnlSinks(client, b, state, { project: 'Finance', logger: silent as never });
    await sinks.upsert('subscriptions', [{ key: 'sub:v', Name: 'Vercel', Amount: 20, Billing: 'Monthly', 'Last charged': '2026-10-03' }]);
    const [read] = await sinks.query('subscriptions');
    const precondition = (r: typeof read) => ({ Name: r!.Name, 'Sync key': r!['Sync key'], 'Last charged': r!['Last charged'], Billing: r!.Billing });
    // A person sets a newer Last charged between the sidecar's read and its write.
    await client.call('db_rows_update', { database: b.subscriptions, edits: [{ id: read!.id, values: { 'Last charged': '2026-11-10' } }] });
    expect(await sinks.update('subscriptions', [{ id: read!.id, values: { 'Last charged': '2026-11-03', Amount: 21 }, expect: precondition(read) }])).toEqual({ updated: 0, missing: [], conflicts: [read!.id], refused: [] });
    const [now] = await sinks.query('subscriptions');
    expect(now).toMatchObject({ Amount: 20, 'Last charged': { start: '2026-11-10' } });
    // Read again, the precondition holds.
    expect(await sinks.update('subscriptions', [{ id: now!.id, values: { Amount: 21 }, expect: precondition(now) }])).toEqual({ updated: 1, missing: [], conflicts: [], refused: [] });
    expect((await sinks.query('subscriptions'))[0]).toMatchObject({ Amount: 21, 'Last charged': { start: '2026-11-10' } });
  });

  // Round 2 P1-1: columns go by property id, so a rename while the schema is cached never redirects a write.
  it('[target] renames while the schema is cached: a write lands in the column it means, never in a user-owned one renamed to its name', async () => {
    const b = await resolveBindings(client, { project: 'Finance', template: TEMPLATE });
    const M = TEMPLATE_PROPERTY_IDS.metered!;
    const sinks = new KrnlSinks(client, b, state, { project: 'Finance', logger: silent as never, schemaTtlMs: 3_600_000 });
    await sinks.upsert('metered', [{ key: 'metered:1', Name: 'GitHub · acme · 2026-11', Provider: 'GitHub', 'MTD spend': 1 }]);
    const [row] = await sinks.query('metered');
    // The person owns Owner.
    await client.call('db_rows_update', { database: b.metered, edits: [{ id: row!.id, values: { [M.Owner!]: 'rohan' } }] });
    // Then renames Provider to Merchant, and Owner to Provider — while the sinks' schema is still warm.
    await client.call('db_property_update', { database: b.metered, property_id: M.Provider, name: 'Merchant' });
    await client.call('db_property_update', { database: b.metered, property_id: M.Owner, name: 'Provider' });
    await sinks.upsert('metered', [{ key: 'metered:1', Name: 'GitHub · acme · 2026-11', Provider: 'AWS', 'MTD spend': 2 }]);
    const raw = async () => (await client.call<{ rows: Array<{ id: string; values: Record<string, unknown> }> }>('db_query', { database: b.metered, limit: 10 })).rows;
    expect((await raw()).map((r) => r.values)).toEqual([expect.objectContaining({ Merchant: 'AWS', Provider: 'rohan', 'MTD spend': 2 })]);
    expect(await sinks.update('metered', [{ id: row!.id, values: { Provider: 'GCP', 'MTD spend': 3 } }])).toEqual({ updated: 1, missing: [], conflicts: [], refused: [] });
    expect((await raw())[0]!.values).toMatchObject({ Merchant: 'GCP', Provider: 'rohan', 'MTD spend': 3 });
  });

  it('[target] a property not_found from db_rows_update is not a missing row: the write fails and the schema is read again', async () => {
    const b = await resolveBindings(client, { project: 'Finance', template: TEMPLATE });
    const { client: rec, bodies } = recording(backend);
    const sinks = new KrnlSinks(rec, b, state, { project: 'Finance', logger: silent as never, schemaTtlMs: 3_600_000 });
    await sinks.upsert('metered', [{ key: 'metered:1', Name: 'GitHub', Account: 'acme' }]);
    const [row] = await sinks.query('metered');
    // The person removes Account while the sinks' schema still lists it.
    await remove('db_property_remove', { database: b.metered, property_id: TEMPLATE_PROPERTY_IDS.metered!.Account });
    const reads = () => actionsIn(bodies).filter((a) => a === 'db_schema').length;
    const before = reads();
    await expect(sinks.update('metered', [{ id: row!.id, values: { Account: 'other' } }])).rejects.toMatchObject({ code: 'not_found', message: expect.stringMatching(/no property/i) });
    // Read again on the next write, which puts the column back and lands.
    expect(await sinks.update('metered', [{ id: row!.id, values: { Account: 'other' } }])).toEqual({ updated: 1, missing: [], conflicts: [], refused: [] });
    expect(reads()).toBe(before + 1);
    expect((await sinks.query('metered'))[0]).toMatchObject({ Account: 'other' });
  });

  // Round 2 P1-2: Gmail expects Status and Decision as it read them: a cancellation after its read refuses the write.
  it('an expect on Status (a select, by its label as read) is a conflict once a person cancels the row', async () => {
    const b = await resolveBindings(client, { project: 'Finance', template: TEMPLATE });
    const sinks = new KrnlSinks(client, b, state, { project: 'Finance', logger: silent as never });
    await sinks.upsert('subscriptions', [{ key: 'sub:v', Name: 'Vercel', Amount: 20, Status: 'Active' }]);
    const [read] = await sinks.query('subscriptions');
    expect(read).toMatchObject({ Status: 'Active', Decision: null });
    await client.call('db_rows_update', { database: b.subscriptions, edits: [{ id: read!.id, values: { Status: 'Cancelled' } }] });
    const expectation = { Name: read!.Name as string, 'Sync key': read!['Sync key'] as string, Status: read!.Status as string, Decision: null };
    expect(await sinks.update('subscriptions', [{ id: read!.id, values: { Amount: 21 }, expect: expectation }])).toEqual({ updated: 0, missing: [], conflicts: [read!.id], refused: [] });
    expect((await sinks.query('subscriptions'))[0]).toMatchObject({ Amount: 20, Status: 'Cancelled' });
    // The same with Decision, a person's text column.
    await client.call('db_rows_update', { database: b.subscriptions, edits: [{ id: read!.id, values: { Status: 'Active', Decision: 'Cancel' } }] });
    expect(await sinks.update('subscriptions', [{ id: read!.id, values: { Amount: 22 }, expect: expectation }])).toEqual({ updated: 0, missing: [], conflicts: [read!.id], refused: [] });
    expect((await sinks.query('subscriptions'))[0]).toMatchObject({ Amount: 20, Decision: 'Cancel' });
  });

  // Round 2 P1-3: a template database a person deleted makes the install no longer whole (409): the sidecar still boots.
  it('[target] a deleted template database: the install conflicts as no longer whole, survivors bind by name, the missing one is made once and never re-sent', async () => {
    const first = await install();
    const id = (ref: string) => first.databases.find((d) => d.ref === ref)!.id;
    await remove('delete_forever', { kind: 'database', id: id(TEMPLATE_REFS.metered!), confirm: 'Metered Infra' });
    await expect(install()).rejects.toMatchObject({ code: 'conflict', status: 409, message: expect.stringMatching(/no longer whole/i) });
    const { client: rec, bodies } = recording(backend);
    const b = await resolveBindings(rec, { project: 'Finance', template: TEMPLATE });
    expect([b.expenses, b.subscriptions]).toEqual([id(TEMPLATE_REFS.expenses!), id(TEMPLATE_REFS.subscriptions!)]);
    expect(b.metered).not.toBe(id(TEMPLATE_REFS.metered!));
    expect(await resolveBindings(rec, { project: 'Finance', template: TEMPLATE })).toEqual(b);
    expect(actionsIn(bodies).filter((a) => a === 'db_create')).toHaveLength(1);
    // The made one deleted too, and the answer to its replacement's create lost: never sent twice.
    await remove('delete_forever', { kind: 'database', id: b.metered, confirm: 'Metered Infra' });
    const sent: string[] = [];
    const lossy = new KrnlClient({
      url: backend.url,
      workspaceKey: backend.workspaceKey,
      agent: 'Connectors',
      redactor: new Redactor(),
      sleep: async () => {},
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const action = typeof init?.body === 'string' ? (JSON.parse(init.body) as { action: string }).action : '';
        sent.push(action);
        const res = await fetch(input, init);
        if (action === 'db_create') {
          await res.arrayBuffer();
          throw new TypeError('fetch failed: connection reset');
        }
        return res;
      }) as typeof fetch,
    });
    await expect(resolveBindings(lossy, { project: 'Finance', template: TEMPLATE })).rejects.toMatchObject({ code: 'network' });
    expect(sent.filter((a) => a === 'db_create')).toHaveLength(1);
    // The next boot finds what that create made, by name: one Metered Infra, never two.
    const again = await resolveBindings(rec, { project: 'Finance', template: TEMPLATE });
    expect(actionsIn(bodies).filter((a) => a === 'db_create')).toHaveLength(1);
    const listed = await client.call<Array<{ id: string; name: string }>>('db_list', { project: 'Finance' });
    expect(listed.filter((d) => d.name === 'Metered Infra').map((d) => d.id)).toEqual([again.metered]);
  });

  // Round 2 P1-4: a column an upgrade adopted by name (a Sync key a person added to v1) is found by its id after a rename.
  it('[target] an adopted Sync key renamed after the v1 → v2 upgrade still keys the upsert: no duplicate rows', async () => {
    const v1 = await client.call<Installed>('template_install', { template: 'burn-tracker@v1', project: 'Finance' });
    const subs = v1.databases.find((d) => d.ref === TEMPLATE_REFS.subscriptions)!.id;
    const own = await client.call<{ id: string }>('db_property_add', { database: subs, property: { name: SYNC_KEY, type: 'text' } });
    const { bindings, adoptedProperties } = await resolveInstall(client, { project: 'Finance', template: 'burn-tracker@v2' });
    expect(adoptedProperties).toEqual({ subscriptions: { [TEMPLATE_PROPERTY_IDS.subscriptions![SYNC_KEY]!]: own.id } });
    const sinks = () => new KrnlSinks(client, bindings, state, { project: 'Finance', logger: silent as never, adoptedProperties });
    expect(await sinks().upsert('subscriptions', [{ key: 'sub:figma', Name: 'Figma', Amount: 3800 }])).toEqual({ created: 1, updated: 0 });
    await client.call('db_property_update', { database: subs, property_id: own.id, name: 'Key' });
    // A replay of the install still answers what it adopted.
    expect((await resolveInstall(client, { project: 'Finance', template: 'burn-tracker@v2' })).adoptedProperties).toEqual(adoptedProperties);
    expect(await sinks().upsert('subscriptions', [{ key: 'sub:figma', Name: 'Figma', Amount: 3900 }])).toEqual({ created: 0, updated: 1 });
    const rows = (await client.call<{ rows: Array<{ values: Record<string, unknown> }> }>('db_query', { database: subs, limit: 10 })).rows;
    expect(rows.map((r) => [r.values.Key, r.values['Monthly cost']])).toEqual([['sub:figma', 3900]]);
    const schema = parseSchema(await client.call('db_schema', { database: subs }), 'subscriptions');
    expect([...schema.byId.values()].filter((p) => p.type === 'text' && /sync key|^key$/i.test(p.name)).map((p) => p.name)).toEqual(['Key']);
  });

  type Raw = { rows: Array<{ id: string; values: Record<string, unknown> }> };
  const rawRows = async (database: string) => (await client.call<Raw>('db_query', { database, limit: 50 })).rows;

  // Round 3 P1-1: writes name columns by id only (`by_id`), so a property deleted and a user-owned one renamed
  // to its id while the schema is cached is not found — never the column written in its place.
  it('[target] a user-owned column renamed to a deleted property id while the schema is cached: not_found, never written', async () => {
    const b = await resolveBindings(client, { project: 'Finance', template: TEMPLATE });
    const M = TEMPLATE_PROPERTY_IDS.metered!;
    const { client: rec, bodies } = recording(backend);
    const sinks = new KrnlSinks(rec, b, state, { project: 'Finance', logger: silent as never, schemaTtlMs: 3_600_000 });
    await sinks.upsert('metered', [{ key: 'metered:1', Name: 'GitHub · acme · 2026-11', Provider: 'GitHub', 'MTD spend': 1 }]);
    const [row] = await sinks.query('metered');
    // A second sidecar's sinks, as warm: each write is tried on a stale schema.
    const other = new KrnlSinks(rec, b, state, { project: 'Finance', logger: silent as never, schemaTtlMs: 3_600_000 });
    await other.query('metered');
    await client.call('db_rows_update', { database: b.metered, edits: [{ id: row!.id, values: { [M.Owner!]: 'rohan' } }] });
    // The person deletes Provider, and renames Owner to Provider's old id — while the sinks' schema is warm.
    await remove('db_property_remove', { database: b.metered, property_id: M.Provider });
    await client.call('db_property_update', { database: b.metered, property_id: M.Owner, name: M.Provider });
    const gone = { code: 'not_found', message: expect.stringContaining(`No property with the ID ${M.Provider}`) };
    const reads = () => actionsIn(bodies).filter((a) => a === 'db_schema').length;
    await expect(sinks.upsert('metered', [{ key: 'metered:1', Name: 'GitHub · acme · 2026-11', Provider: 'AWS', 'MTD spend': 2 }])).rejects.toMatchObject(gone);
    await expect(other.update('metered', [{ id: row!.id, values: { Provider: 'GCP', 'MTD spend': 3 } }])).rejects.toMatchObject(gone);
    expect((await rawRows(b.metered)).map((r) => r.values)).toEqual([expect.objectContaining({ [M.Provider!]: 'rohan', 'MTD spend': 1 })]);
    const sent = bodies.map((x) => JSON.parse(x) as { action: string; args: Record<string, unknown> }).filter((x) => x.action === 'db_rows_add' || x.action === 'db_rows_update');
    expect(sent.every((x) => x.args.by_id === true)).toBe(true);
    // The cache was dropped: the next write reads the schema again, adds Provider afresh and lands there.
    const before = reads();
    expect(await sinks.upsert('metered', [{ key: 'metered:1', Name: 'GitHub · acme · 2026-11', Provider: 'AWS', 'MTD spend': 4 }])).toEqual({ created: 0, updated: 1 });
    expect(reads()).toBe(before + 1);
    expect((await rawRows(b.metered))[0]!.values).toMatchObject({ [M.Provider!]: 'rohan', Provider: 'AWS', 'MTD spend': 4 });
  });

  // Round 3 P1-2: a column the cached schema lacks, whose add finds it there already (a user-owned column renamed
  // to its name), is shaped again on a schema read afresh: owned, so dropped — never written by name.
  it('[target] adding a column finds a user-owned one renamed to its name: the schema is read again and the column dropped', async () => {
    const b = await resolveBindings(client, { project: 'Finance', template: TEMPLATE });
    const M = TEMPLATE_PROPERTY_IDS.metered!;
    await remove('db_property_remove', { database: b.metered, property_id: M.Provider });
    const { client: rec, bodies } = recording(backend);
    const logs: Array<[string, string]> = [];
    const sinks = new KrnlSinks(rec, b, state, { project: 'Finance', logger: { log: (level: string, msg: string) => logs.push([level, msg]) } as never, schemaTtlMs: 3_600_000 });
    // The sinks read the schema without Provider.
    await sinks.upsert('metered', [{ key: 'metered:1', Name: 'GitHub · acme · 2026-11', 'MTD spend': 1 }]);
    const [row] = await sinks.query('metered');
    await client.call('db_rows_update', { database: b.metered, edits: [{ id: row!.id, values: { [M.Owner!]: 'rohan' } }] });
    await client.call('db_property_update', { database: b.metered, property_id: M.Owner, name: 'Provider' });
    const reads = () => actionsIn(bodies).filter((a) => a === 'db_schema').length;
    const before = reads();
    expect(await sinks.upsert('metered', [{ key: 'metered:1', Name: 'GitHub · acme · 2026-11', Provider: 'AWS', 'MTD spend': 2 }])).toEqual({ created: 0, updated: 1 });
    expect(await sinks.update('metered', [{ id: row!.id, values: { Provider: 'GCP' } }])).toEqual({ updated: 0, missing: [], conflicts: [], refused: [] });
    expect(actionsIn(bodies).filter((a) => a === 'db_property_add')).toHaveLength(1);
    expect(reads()).toBe(before + 1);
    expect(logs.filter(([l, m]) => l === 'warn' && /user-owned/.test(m)).length).toBeGreaterThanOrEqual(2);
    expect((await rawRows(b.metered))[0]!.values).toMatchObject({ Provider: 'rohan', 'MTD spend': 2 });
  });

  // Round 3 P1-3: an expect on a column the schema lacks (Decision, expected empty) holds only while the schema
  // is as read: krnl-serve checks schema_hash, so Decision added and set to Cancel meanwhile refuses the update.
  it('[target] Decision added and set to Cancel after the read: schema_hash refuses the update (409), nothing written, read again', async () => {
    const b = await resolveBindings(client, { project: 'Finance', template: TEMPLATE });
    const S = TEMPLATE_PROPERTY_IDS.subscriptions!;
    await remove('db_property_remove', { database: b.subscriptions, property_id: S.Decision });
    const { client: rec, bodies } = recording(backend);
    const sinks = new KrnlSinks(rec, b, state, { project: 'Finance', logger: silent as never, schemaTtlMs: 3_600_000 });
    await sinks.upsert('subscriptions', [{ key: 'sub:v', Name: 'Vercel', Amount: 20, 'Last charged': '2026-10-03' }]);
    const [read] = await sinks.query('subscriptions');
    expect(read).not.toHaveProperty('Decision');
    // A person adds Decision back and cancels, between the sidecar's read and its write.
    await client.call('db_property_add', { database: b.subscriptions, property: { name: 'Decision', type: 'text' } });
    await client.call('db_rows_update', { database: b.subscriptions, edits: [{ id: read!.id, values: { Decision: 'Cancel' } }] });
    const expectation = { Name: read!.Name as string, 'Sync key': read!['Sync key'] as string, Decision: null };
    expect(await sinks.update('subscriptions', [{ id: read!.id, values: { Amount: 21, 'Last charged': '2026-11-03' }, expect: expectation }])).toEqual({ updated: 0, missing: [], conflicts: [read!.id], refused: [] });
    const update = bodies.map((x) => JSON.parse(x) as { action: string; args: Record<string, unknown> }).filter((x) => x.action === 'db_rows_update').at(-1)!;
    expect(update.args).toMatchObject({ by_id: true, schema_hash: expect.stringMatching(/\S/) });
    expect((await rawRows(b.subscriptions))[0]!.values).toMatchObject({ Amount: 20, Decision: 'Cancel', 'Last charged': { start: '2026-10-03' } });
    // Read again (the schema too): Decision is there, cancelled.
    expect((await sinks.query('subscriptions'))[0]).toMatchObject({ Decision: 'Cancel' });
  });

  // Round 3 P1-4: an install no longer whole keeps what survives as its pages tell it — a renamed database by
  // its ref and id, with what the upgrade adopted — and makes only what is gone, once.
  it('[target] not whole after an upgrade: a renamed survivor keeps its id and adopted Sync key; only the deleted database is made', async () => {
    const v1 = await client.call<Installed>('template_install', { template: 'burn-tracker@v1', project: 'Finance' });
    const subs = v1.databases.find((d) => d.ref === TEMPLATE_REFS.subscriptions)!.id;
    const expenses = v1.databases.find((d) => d.ref === TEMPLATE_REFS.expenses)!.id;
    const own = await client.call<{ id: string }>('db_property_add', { database: subs, property: { name: SYNC_KEY, type: 'text' } });
    const up = await resolveInstall(client, { project: 'Finance', template: 'burn-tracker@v2' });
    const adopted = { subscriptions: { [TEMPLATE_PROPERTY_IDS.subscriptions![SYNC_KEY]!]: own.id } };
    expect(up.adoptedProperties).toEqual(adopted);
    const sinks = (r: typeof up) => new KrnlSinks(client, r.bindings, state, { project: 'Finance', logger: silent as never, adoptedProperties: r.adoptedProperties });
    expect(await sinks(up).upsert('subscriptions', [{ key: 'sub:figma', Name: 'Figma', Amount: 3800 }])).toEqual({ created: 1, updated: 0 });
    // The person renames Fixed Subscriptions and its Sync key, and deletes Metered Infra.
    await client.call('db_update', { database: subs, name: 'Recurring Bills' });
    await client.call('db_property_update', { database: subs, property_id: own.id, name: 'Key' });
    await remove('delete_forever', { kind: 'database', id: up.bindings.metered, confirm: 'Metered Infra' });
    const { client: rec, bodies } = recording(backend);
    const again = await resolveInstall(rec, { project: 'Finance', template: 'burn-tracker@v2' });
    expect(again.bindings).toMatchObject({ expenses, subscriptions: subs });
    expect(again.bindings.metered).not.toBe(up.bindings.metered);
    expect(again.adoptedProperties).toEqual(adopted);
    const creates = bodies.map((x) => JSON.parse(x) as { action: string; args: Record<string, unknown> }).filter((x) => x.action === 'db_create');
    expect(creates.map((x) => x.args.name)).toEqual(['Metered Infra']);
    // Keyed by the adopted Sync key, renamed Key: the same row, never a second.
    expect(await sinks(again).upsert('subscriptions', [{ key: 'sub:figma', Name: 'Figma', Amount: 3900 }])).toEqual({ created: 0, updated: 1 });
    expect((await rawRows(subs)).map((r) => r.values.Key)).toEqual(['sub:figma']);
    // Booting again binds the same, making nothing.
    expect((await resolveInstall(rec, { project: 'Finance', template: 'burn-tracker@v2' })).bindings).toEqual(again.bindings);
    expect(actionsIn(bodies).filter((a) => a === 'db_create')).toHaveLength(1);
    const listed = await client.call<Array<{ id: string; name: string }>>('db_list', { project: 'Finance' });
    expect(listed.map((d) => d.name).sort()).toEqual(['Expenses', 'Metered Infra', 'Recurring Bills']);
  });

  // Round 3 P1-5: only krnl-serve's own "no longer whole" answer is recovered from; an upgrade's refusal that
  // names a database called "No Longer Whole" is a conflict, thrown, with nothing listed or made.
  it('[target] an upgrade conflict naming a database "No Longer Whole" is thrown, never taken for an incomplete install', async () => {
    const v1 = await client.call<Installed>('template_install', { template: 'burn-tracker@v1', project: 'Finance' });
    const subs = v1.databases.find((d) => d.ref === TEMPLATE_REFS.subscriptions)!.id;
    await client.call('db_update', { database: subs, name: 'No Longer Whole' });
    await client.call('db_property_add', { database: subs, property: { name: 'Currency', type: 'number' } });
    const { client: rec, bodies } = recording(backend);
    await expect(resolveInstall(rec, { project: 'Finance', template: 'burn-tracker@v2' })).rejects.toMatchObject({ code: 'conflict', status: 409, message: expect.stringMatching(/^template_install: Upgrading .*No Longer Whole/) });
    expect(actionsIn(bodies)).toEqual(['template_install']);
  });

  // Round 3 P2-1: choice labels are matched as krnl-serve matches them: trimmed, any case, inner spacing kept.
  it('[target] "In progress" and "In  progress" are two choices; a label two choices share is refused', async () => {
    const b = await resolveBindings(client, { project: 'Finance', template: TEMPLATE });
    const option = (id: string, name: string) => ({ id, name, color: '#3b82f6' });
    await client.call('db_property_add', { database: b.subscriptions, property: { name: 'Stage', type: 'select', settings: { options: [option('o_one', 'In progress'), option('o_two', 'In  progress')] } } });
    await client.call('db_property_add', { database: b.subscriptions, property: { name: 'Phase', type: 'select', settings: { options: [option('o_a', 'Active'), option('o_b', 'ACTIVE')] } } });
    const sinks = new KrnlSinks(client, b, state, { project: 'Finance', logger: silent as never });
    await sinks.upsert('subscriptions', [{ key: 'sub:v', Name: 'Vercel', Amount: 20 }]);
    const [row] = await sinks.query('subscriptions');
    await client.call('db_rows_update', { database: b.subscriptions, edits: [{ id: row!.id, values: { Stage: 'o_one', Phase: 'o_a' } }] });
    expect(await sinks.update('subscriptions', [{ id: row!.id, values: { Amount: 21 }, expect: { Stage: 'In progress' } }])).toEqual({ updated: 1, missing: [], conflicts: [], refused: [] });
    expect(await sinks.update('subscriptions', [{ id: row!.id, values: { Amount: 22 }, expect: { Stage: 'In  progress' } }])).toEqual({ updated: 0, missing: [], conflicts: [row!.id], refused: [] });
    expect(await sinks.update('subscriptions', [{ id: row!.id, values: { Amount: 23 }, expect: { Phase: 'Active' } }])).toEqual({ updated: 0, missing: [], conflicts: [], refused: [row!.id] });
    expect((await rawRows(b.subscriptions))[0]!.values).toMatchObject({ Amount: 21 });
  });

  it('[target] workspace-root recovery ignores project databases when recreating a missing database', async () => {
    // Round 22 P1-3: when the connector runs at workspace root (no `project`) and the root install
    // loses Expenses, an unrelated project's standalone `Expenses` database must never be bound or
    // written to; recovery must create a fresh workspace-root Expenses database instead.
    const first = await resolveInstall(client, { template: TEMPLATE });
    const projDb = await client.call<{ id: string }>('db_create', {
      name: 'Expenses',
      project: 'Finance',
      properties: [{ name: 'Item', type: 'title' }, { name: 'Amount', type: 'number' }],
    });
    await remove('delete_forever', { kind: 'database', id: first.bindings.expenses, confirm: 'Expenses' });
    const second = await resolveInstall(client, { template: TEMPLATE });
    expect(second.bindings.expenses).not.toBe(projDb.id);
    expect(second.bindings.expenses).not.toBe(first.bindings.expenses);
    expect(second.bindings.subscriptions).toBe(first.bindings.subscriptions);
    expect(second.bindings.metered).toBe(first.bindings.metered);
    const allDbs = await client.call<Array<{ id: string; projectId?: string | null }>>('db_list', {});
    const recreated = allDbs.find((d: { id: string; projectId?: string | null }) => d.id === second.bindings.expenses);
    expect(recreated?.projectId ?? null).toBeNull();
  });
}

describe('contract parity: the stand-in answers as krnl-serve does', () => {
  contractCases(async () => {
    const m = await startMockKrnl({ fresh: true });
    return { url: m.url, workspaceKey: m.workspaceKey, close: () => m.close() };
  }, BURN_TRACKER_TEMPLATE);

  it('runs the whole scenario against a fresh burn tracker workspace', async () => {
    const krnl = await startMockKrnl({ fresh: true });
    const t = tempDir();
    try {
      expectScenario(await runBurnScenario({ url: krnl.url, workspaceKey: krnl.workspaceKey }, t.dir));
    } finally {
      t.cleanup();
      await krnl.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
interface LiveServer extends ContractBackend {
  dir: string;
  child: ChildProcess;
  stderr: () => string;
  stop(): Promise<void>;
}

async function startKrnlServe(bin: string): Promise<LiveServer> {
  const dir = mkdtempSync(join(tmpdir(), 'krnl-live-'));
  const child = spawn(bin, ['--db', join(dir, 'krnl.db'), '--key-hex', randomBytes(32).toString('hex'), '--port', '0', '--name', 'Live Test', '--email', 'live@example.test'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, RUST_LOG: 'info', NO_COLOR: '1' },
  });
  let err = '';
  child.stderr!.on('data', (c) => (err += c));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  };
  const info = await new Promise<{ url: string; token: string }>((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`krnl-serve did not listen in time:\n${err.slice(-2000)}`)), 60_000);
    child.stdout!.on('data', (c) => {
      out += c;
      const line = out.split('\n').find((l) => l.startsWith('{'));
      if (!line) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(line));
      } catch {
        reject(new Error(`krnl-serve printed something other than its address: ${line}`));
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`krnl-serve exited (${code}) before it listened:\n${err.slice(-2000)}`));
    });
  }).catch(async (e) => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
    throw e;
  });
  // The launch token signs in the one person; a workspace, a project and a workspace key follow.
  const rpc = async <T>(kind: 'query' | 'mutation' | 'action', path: string, args: Record<string, unknown>): Promise<T> => {
    const res = await fetch(`${info.url}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${info.token}` }, body: JSON.stringify({ calls: [{ kind, path, args }] }) });
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    const r = ((await res.json()) as { results: Array<{ status: string; value?: unknown; errorMessage?: string }> }).results[0]!;
    if (r.status !== 'success') throw new Error(`${path}: ${JSON.stringify(r).slice(0, 300)}`);
    return r.value as T;
  };
  await rpc('mutation', 'users:ensure', { name: 'Live Test', email: 'live@example.test' });
  const workspaceId = await rpc<string>('mutation', 'workspaces:create', { name: 'Live Studio' });
  await rpc('mutation', 'projects:create', { workspaceId, name: 'Finance' });
  const { key } = await rpc<{ key: string }>('mutation', 'keys:create', { workspaceId, label: 'Connectors live test' });
  return {
    url: info.url, workspaceKey: key, dir, child, stderr: () => err, stop,
    async approveOnce(requestId) {
      expect(await rpc('action', 'approvals:decide', { requestId, decision: 'once' })).toMatchObject({ status: 'done' });
    },
    async close() {
      await stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe.skipIf(!BIN)(`live krnl-serve${BIN ? '' : ' (skipped: set KRNL_SERVE_BIN to a built krnl-serve to run it)'}`, { timeout: 120_000 }, () => {
  // The canary check stops its own core to read the database. A check-in may run after it.
  async function freshServer() {
    if (!existsSync(BIN!)) throw new Error(`KRNL_SERVE_BIN does not exist: ${BIN}`);
    return startKrnlServe(BIN!);
  }

  describe('answers the contract the stand-in mirrors', () => {
    contractCases(freshServer, LIVE_TEMPLATE);
  });

  it('answers a check-in, refuses unknown databases and bad keys', async () => {
    const server = await freshServer();
    onTestFinished(() => server.close());
    const client = new KrnlClient({ url: server.url, workspaceKey: server.workspaceKey, agent: 'Connectors', redactor: new Redactor(), sleep: async () => {} });
    expect(await client.call('checkin', { doing: 'contract check' })).toMatchObject({ you: 'Connectors' });
    await expect(client.call('db_schema', { database: 'nope' })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    const bad = new KrnlClient({ url: server.url, workspaceKey: 'atlas_not_a_key', redactor: new Redactor() });
    await expect(bad.call('checkin', {})).rejects.toMatchObject({ code: 'unauthorized', status: 401 });
  }, 60_000);

  it('syncs GitHub, a webhook, burn alerts and Gmail into a fresh workspace; three replays change nothing; no secret reaches krnl-serve', async () => {
    const server = await freshServer();
    onTestFinished(() => server.close());
    const t = tempDir();
    try {
      const r = await runBurnScenario({ url: server.url, workspaceKey: server.workspaceKey }, t.dir, { template: LIVE_TEMPLATE });
      expectScenario(r);
    } finally {
      t.cleanup();
    }
    // The database (and its WAL) and krnl-serve's own log hold no canary — in any common encoding.
    await server.stop();
    const files = readdirSync(server.dir).map((f) => readFileSync(join(server.dir, f)));
    const haystacks = [...files.map((b) => b.toString('latin1')), server.stderr()];
    for (const c of Object.values(CANARIES)) {
      for (const needle of [c, Buffer.from(c).toString('base64'), Buffer.from(c).toString('hex'), encodeURIComponent(c)]) {
        for (const h of haystacks) expect(h.includes(needle)).toBe(false);
      }
    }
  }, 180_000);
});
