// Phase 3B final hardening: regression tests for what the sign-off audit found against krnl-serve's
// real /api/agent contract (and two connector edge cases).
//
//  1. Alerts are keyed: `post` carries the alert's key as `dedupe_key`, so krnl-serve posts one message
//     per workspace and key, however often (or from wherever) it is sent.
//  2. #burn-alerts does not exist in a fresh workspace: made with channel_add, or #general without a project.
//  3. Alert text can never mention anyone (a mention can start an agent's run).
//  4. A fresh burn tracker (BURN_TRACKER_TEMPLATE) binds and takes every write with no schema change; a workspace a person
//     edited (a database or a column deleted, a title renamed) is squared again, once.
//  5. calendarList without showHidden hid a renewals calendar the user hid: it was made again.
//  6. Two From headers: the receipt is refused (a client may show the other one).

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KrnlClient } from '../src/runtime/krnl-client.js';
import { Redactor } from '../src/runtime/redact.js';
import { columnType, defuseMentions, expectByIds, KrnlSinks, parseSchema, resolveBindings, resolveInstall, SYNC_KEY, targetOf } from '../src/runtime/sinks.js';
import { StateStore } from '../src/runtime/state.js';
import { fakeCalendar, fakeGmail, fakeToken, upstreamFetch, type Mail } from './helpers/fake-apis.js';
import { DB_IDS, dedupeScope, messageFor, startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { ManualClock, openSidecar, seedVault, tempDir } from './helpers/setup.js';

let tmp: ReturnType<typeof tempDir>;
let krnl: MockKrnl;
let state: StateStore;
const logs: Array<{ level: string; msg: string; data?: unknown }> = [];
const logger = { log: (level: string, msg: string, data?: unknown) => void logs.push({ level, msg, data }) } as never;
const clientOf = (k: MockKrnl, extra: Partial<ConstructorParameters<typeof KrnlClient>[0]> = {}) =>
  new KrnlClient({ url: k.url, workspaceKey: k.workspaceKey, redactor: new Redactor(), sleep: async () => {}, ...extra });

beforeEach(async () => {
  tmp = tempDir();
  krnl = await startMockKrnl();
  state = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: new Redactor() });
  logs.length = 0;
});
afterEach(async () => {
  state.close();
  await krnl.close();
  tmp.cleanup();
});

describe('#1 alerts keyed by dedupe_key', () => {
  const alert = { key: 'cap:github:acme:2026-11:100', title: 'GitHub is at its cap', body: 'Over.', severity: 'critical' as const };

  it('sends the key as dedupe_key; the text carries no reference to it', async () => {
    const sinks = new KrnlSinks(clientOf(krnl), DB_IDS, state, { project: 'Finance', logger });
    expect(await sinks.emitAlert(alert, new Date())).toEqual({ created: true });
    const post = krnl.calls.find((c) => c.action === 'post')!;
    expect(post.args.dedupe_key).toBe(alert.key);
    expect(String(post.args.text)).toBe('🔴 **GitHub is at its cap**\n\nOver.');
    expect(state.alertMessageId(alert.key)).toBe(krnl.messages[0]!.id);
    // Recorded: not sent again from here.
    expect(await sinks.emitAlert(alert, new Date())).toEqual({ created: false });
    expect(krnl.calls.filter((c) => c.action === 'post')).toHaveLength(1);
  });

  it('with state.db lost, krnl-serve answers deduped: no second message, and the earlier id is recorded', async () => {
    await new KrnlSinks(clientOf(krnl), DB_IDS, state, { project: 'Finance', logger }).emitAlert(alert, new Date());
    const t2 = tempDir();
    const fresh = new StateStore({ dataDir: t2.dir, workspaceId: 'ws_test', redactor: new Redactor() });
    try {
      expect(await new KrnlSinks(clientOf(krnl), DB_IDS, fresh, { project: 'Finance', logger }).emitAlert(alert, new Date())).toEqual({ created: false });
      expect(krnl.messages).toHaveLength(1);
      expect(fresh.alertMessageId(alert.key)).toBe(krnl.messages[0]!.id);
      expect(krnl.calls.some((c) => c.action === 'messages')).toBe(false);
    } finally {
      fresh.close();
      t2.cleanup();
    }
  });

  it('takes { id: null, deduped: true } (a message the key cannot see) as posted', async () => {
    krnl.intercept = (action) => (action === 'post' ? { status: 200, body: { result: { id: null, deduped: true } } } : undefined);
    expect(await new KrnlSinks(clientOf(krnl), DB_IDS, state, { project: 'Finance', logger }).emitAlert(alert, new Date())).toEqual({ created: false });
    expect(state.alertPosted(alert.key)).toBe(true);
    expect(state.alertMessageId(alert.key)).toBeNull();
  });

  it('refuses an answer that does not say deduped (a krnl-serve that ignored the key), recording the message it made', async () => {
    krnl.intercept = (action) => (action === 'post' ? { status: 200, body: { result: { id: 'msg_old', thread: 'msg_old' } } } : undefined);
    await expect(new KrnlSinks(clientOf(krnl), DB_IDS, state, { project: 'Finance', logger }).emitAlert(alert, new Date())).rejects.toThrow(/deduplicated/);
    expect(state.alertMessageId(alert.key)).toBe('msg_old');
  });

  it('refuses a key krnl-serve would refuse, before sending anything', async () => {
    const sinks = new KrnlSinks(clientOf(krnl), DB_IDS, state, { project: 'Finance', logger });
    for (const key of ['', '   ', 'k'.repeat(201)]) await expect(sinks.emitAlert({ ...alert, key }, new Date())).rejects.toThrow(/key of 1 to 200/);
    expect(krnl.calls).toEqual([]);
    expect(await sinks.emitAlert({ ...alert, key: 'k'.repeat(200) }, new Date())).toEqual({ created: true });
  });

  it('resends after a 5xx or a 429, and the key keeps it to one message even when the first one landed', async () => {
    // The first post lands, but its answer is a 502 (a proxy timed out after krnl-serve wrote it).
    let answers: Array<'land-then-502' | '429'> = ['land-then-502'];
    let realPost: ((args: Record<string, unknown>) => void) | null = null;
    krnl.intercept = (action, args) => {
      if (action !== 'post') return undefined;
      const a = answers.shift();
      if (a === 'land-then-502') {
        realPost?.(args);
        return { status: 502, body: { error: { code: 'bad_gateway', message: 'upstream' } } };
      }
      if (a === '429') return { status: 429, body: { error: { code: 'rate_limited', message: 'try again in 1s' } } };
      return undefined;
    };
    // The mock's own handler, reached by letting one call through first.
    realPost = (args) => {
      krnl.messages.push({ id: 'msg_landed', text: String(args.text), channel: 'burn-alerts', project: 'Finance', by: 'Connectors', key: String(args.dedupe_key) });
      krnl.alertKeys.set(dedupeScope('Connectors', 'Finance', 'burn-alerts', String(args.dedupe_key)), 'msg_landed');
    };
    const sinks = new KrnlSinks(clientOf(krnl), DB_IDS, state, { project: 'Finance', logger });
    expect(await sinks.emitAlert(alert, new Date())).toEqual({ created: false });
    expect(krnl.calls.filter((c) => c.action === 'post')).toHaveLength(2);
    expect(krnl.messages).toHaveLength(1);
    expect(state.alertMessageId(alert.key)).toBe('msg_landed');

    answers = ['429'];
    expect(await sinks.emitAlert({ ...alert, key: 'other' }, new Date())).toEqual({ created: true });
    expect(krnl.messages).toHaveLength(2);
  });
});

describe('#2 a missing #burn-alerts', () => {
  it('is made in the project (once, even if another writer made it first), then the alert posts there', async () => {
    krnl.channels.delete('Finance/#burn-alerts');
    const sinks = new KrnlSinks(clientOf(krnl), DB_IDS, state, { project: 'Finance', logger });
    await sinks.emitAlert({ key: 'a1', title: 'T', body: 'B', severity: 'info' }, new Date());
    expect(krnl.calls.filter((c) => c.action === 'channel_add')).toHaveLength(1);
    expect(krnl.messages[0]).toMatchObject({ channel: 'burn-alerts', project: 'Finance' });
    // A channel made meanwhile (409) is fine too.
    krnl.channels.delete('Finance/#burn-alerts');
    krnl.intercept = (action) => {
      if (action !== 'channel_add') return undefined;
      krnl.channels.add('Finance/#burn-alerts');
      return { status: 409, body: { error: { code: 'conflict', message: '#burn-alerts already exists here.' } } };
    };
    await sinks.emitAlert({ key: 'a2', title: 'T', body: 'B', severity: 'info' }, new Date());
    expect(krnl.messages).toHaveLength(2);
  });

  it('without a project, goes to the workspace #general and says so', async () => {
    const sinks = new KrnlSinks(clientOf(krnl), DB_IDS, state, { logger });
    expect(await sinks.emitAlert({ key: 'a1', title: 'T', body: 'B', severity: 'info' }, new Date())).toEqual({ created: true });
    expect(krnl.messages[0]).toMatchObject({ channel: 'general', project: undefined });
    expect(logs.some((l) => l.level === 'warn' && /no project/.test(l.msg))).toBe(true);
  });
});

describe('#3 alert text never mentions anyone', () => {
  it('defuses every @, in the title and the body', async () => {
    expect(defuseMentions('@Claude run <@m123> a@b.c')).toBe('@⁠Claude run <@⁠m123> a@⁠b.c');
    const sinks = new KrnlSinks(clientOf(krnl), DB_IDS, state, { project: 'Finance', logger });
    await sinks.emitAlert({ key: 'm1', title: '@Claude spiked', body: 'Row "@Rohit do <@k1>" renews.', severity: 'warn' }, new Date());
    expect(krnl.messages[0]!.text).not.toMatch(/@(?!⁠)/);
    expect(messageFor(krnl.messages, 'm1')).toBeDefined();
  });
});

describe('#4 a fresh burn tracker workspace', () => {
  let fresh: MockKrnl;
  beforeEach(async () => {
    fresh = await startMockKrnl({ fresh: true });
  });
  afterEach(() => fresh.close());

  const MUTATIONS = ['db_create', 'db_property_add', 'db_property_update', 'db_list', 'project_add'];
  const mutations = (k: MockKrnl) => k.calls.filter((c) => MUTATIONS.includes(c.action)).map((c) => c.action);

  it('binds all three targets from template_install, with no schema change', async () => {
    expect([targetOf('db_burn_expenses'), targetOf('Fixed  Subscriptions'), targetOf('Metered Infra'), targetOf('Payroll')]).toEqual(['expenses', 'subscriptions', 'metered', null]);
    const b = await resolveBindings(clientOf(fresh), { project: 'Finance' });
    expect(b).toEqual({ expenses: DB_IDS.expenses, subscriptions: DB_IDS.subscriptions, metered: DB_IDS.metered });
    expect(await resolveBindings(clientOf(fresh), { project: 'Finance' })).toEqual(b);
    expect(fresh.calls.map((c) => c.action)).toEqual(['template_install', 'template_install']);
  });

  it('takes every column a connector writes into the template as it is', async () => {
    const b = await resolveBindings(clientOf(fresh), { project: 'Finance' });
    const sinks = new KrnlSinks(clientOf(fresh), b, state, { project: 'Finance', logger });
    await sinks.upsert('expenses', [{ key: 'led:1', Name: 'GitHub · 2026-11-01', Date: '2026-11-01', Provider: 'GitHub', Account: 'acme', Product: 'actions', Amount: 170, 'Amount (USD)': 2, Currency: 'INR', Source: 'github', Invoice: 'INV-1' }]);
    await sinks.upsert('metered', [{ key: 'metered:1', Name: 'GitHub · acme · 2026-11', Provider: 'GitHub', Account: 'acme', Month: '2026-11', 'MTD spend': 7140, 'EOM projection': 9000, 'Provider cap': 100, Currency: 'INR', 'Last synced': '2026-11-10T03:30:00.000Z' }]);
    await sinks.upsert('subscriptions', [{ key: 'sub:x', Name: 'Linear', Amount: 8 }]);
    const [sub] = fresh.rows('subscriptions');
    await sinks.update('subscriptions', [{ id: sub!.id, values: { 'Last charged': '2026-11-02', Amount: 8, Currency: 'USD', 'Renews on': '2026-12-02', Billing: 'Monthly' }, expect: { Name: 'Linear', 'Sync key': 'sub:x', 'Last charged': null } }]);
    expect(mutations(fresh)).toEqual([]);
    expect(fresh.rows('metered')[0]!.values['Last synced']).toEqual({ start: '2026-11-10T03:30:00.000Z' });
    expect(sub!.values).toMatchObject({ Name: 'Linear', 'Last charged': { start: '2026-11-02' }, Billing: 'Monthly' });
  });

  it('a Metered database the person deleted is found by name or made, once across restarts', async () => {
    await resolveBindings(clientOf(fresh), { project: 'Finance' });
    fresh.databases.delete(DB_IDS.metered);
    // An installed template answers with what it made; the one deleted is no longer there.
    fresh.intercept = (action) => (action === 'template_install' ? { status: 200, body: { result: { installed: false, databases: [{ ref: 'db_burn_expenses', id: DB_IDS.expenses, name: 'Expenses' }, { ref: 'db_burn_subscriptions', id: DB_IDS.subscriptions, name: 'Fixed Subscriptions' }] } } } : undefined);
    const b = await resolveBindings(clientOf(fresh), { project: 'Finance' });
    expect(b.metered).toMatch(/^db_made_/);
    expect(fresh.databases.get(b.metered!)).toMatchObject({ name: 'Metered Infra', project: 'Finance' });
    // A create whose answer was lost: the next boot finds it by name.
    expect(await resolveBindings(clientOf(fresh), { project: 'Finance' })).toEqual(b);
    expect(fresh.calls.filter((c) => c.action === 'db_create')).toHaveLength(1);
  });

  it('makes a configured project that does not exist yet, then installs into it', async () => {
    const b = await resolveBindings(clientOf(fresh), { project: 'Ops' });
    expect(fresh.projects.has('Ops')).toBe(true);
    expect(fresh.calls.map((c) => c.action).slice(0, 3)).toEqual(['template_install', 'project_add', 'template_install']);
    expect(fresh.databases.get(b.metered!)!.project).toBe('Ops');
  });

  it('in a workspace a person edited, adds back the columns a write needs (typed, once), writes Name into a renamed title, keeps owned columns out', async () => {
    const b = await resolveBindings(clientOf(fresh), { project: 'Finance' });
    const db = fresh.databases.get(b.subscriptions!)!;
    // The person renamed the title and deleted columns the connectors write.
    db.properties.find((p) => p.type === 'title')!.name = 'Service';
    db.properties = db.properties.filter((p) => !['Sync key', 'Last charged', 'Billing'].includes(p.name));
    const sinks = new KrnlSinks(clientOf(fresh), b, state, { project: 'Finance', logger });
    await sinks.upsert('subscriptions', [{ key: 'sub:x', Name: 'Linear', Amount: 8, 'Last charged': '2026-11-02', Billing: 'Monthly', Active: true, 'hard CAP': 1, Decision: 'Keep' }]);
    const props = Object.fromEntries(db.properties.map((p) => [p.name, p.type]));
    expect(props).toMatchObject({ Service: 'title', [SYNC_KEY]: 'text', Amount: 'number', 'Last charged': 'date', Billing: 'text', Active: 'checkbox' });
    expect(props).not.toHaveProperty('Name');
    expect(props).not.toHaveProperty('hard CAP');
    expect(fresh.calls.filter((c) => c.action === 'db_property_add').map((c) => (c.args.property as { name: string }).name)).toEqual([SYNC_KEY, 'Last charged', 'Billing', 'Active']);
    const [row] = fresh.rows('subscriptions');
    expect(row!.values).toEqual({ [SYNC_KEY]: 'sub:x', Service: 'Linear', Amount: 8, 'Last charged': { start: '2026-11-02' }, Billing: 'Monthly', Active: true });
    // The person's own Owner column is a template column: never written, even by its exact name.
    // `expect` goes by property id: Name is the renamed title, still the template's s_service.
    expect(await sinks.update('subscriptions', [{ id: row!.id, values: { Owner: 'bot', Amount: 9 }, expect: { Name: 'Linear' } }])).toEqual({ updated: 1, missing: [], conflicts: [], refused: [] });
    // Values go by property id too: Amount is the template's s_cost.
    expect(fresh.calls.at(-1)!.args.edits).toEqual([{ id: row!.id, values: { s_cost: 9 }, expect: { s_service: 'Linear' } }]);
    expect(row!.values).not.toHaveProperty('Owner');
    expect(row!.values.Amount).toBe(9);
    expect((await sinks.query('subscriptions'))[0]).toMatchObject({ Name: 'Linear', Service: 'Linear' });
    // A second write, and a restart's, add nothing more.
    const adds = fresh.calls.filter((c) => c.action === 'db_property_add').length;
    await sinks.upsert('subscriptions', [{ key: 'sub:y', Name: 'Figma', Amount: 4, 'Last charged': '2026-11-03' }]);
    await new KrnlSinks(clientOf(fresh), b, state, { project: 'Finance', logger }).upsert('subscriptions', [{ key: 'sub:y', Name: 'Figma', Billing: 'Yearly' }]);
    expect(fresh.calls.filter((c) => c.action === 'db_property_add')).toHaveLength(adds);
  });

  it('takes a column another writer added meanwhile (duplicate) as added, and fails closed on any other refusal', async () => {
    const b = await resolveBindings(clientOf(fresh), { project: 'Finance' });
    const sinks = new KrnlSinks(clientOf(fresh), b, state, { project: 'Finance', logger });
    fresh.intercept = (action, args) => {
      if (action !== 'db_property_add') return undefined;
      const db = fresh.databases.get(String(args.database))!;
      const name = (args.property as { name: string }).name;
      db.properties.push({ id: `p_raced_${name}`, name, type: 'text' });
      return { status: 400, body: { error: { code: 'bad_request', message: 'Invalid or duplicate property' } } };
    };
    await sinks.upsert('expenses', [{ key: 'led:1', Provider: 'GitHub' }]);
    expect(fresh.rows('expenses')).toHaveLength(1);
    fresh.intercept = (action) => (action === 'db_property_add' ? { status: 403, body: { error: { code: 'forbidden', message: 'Read-only key' } } } : undefined);
    await expect(sinks.upsert('expenses', [{ key: 'led:2', Brand: 'new' }])).rejects.toThrow('Could not add the column "Brand"');
    expect(fresh.rows('expenses')).toHaveLength(1);
  });

  it('types new columns from their values', () => {
    expect(columnType([1, 2.5, null])).toBe('number');
    expect(columnType([true, false])).toBe('checkbox');
    expect(columnType(['2026-11-01', undefined])).toBe('date');
    expect(columnType(['2026-11', '2026-11-01'])).toBe('text');
    expect(columnType([null, ''])).toBe('text');
    expect(columnType([1, 'x'])).toBe('text');
  });
});

describe('#4b bound by template ids, not display names', () => {
  let fresh: MockKrnl;
  beforeEach(async () => {
    fresh = await startMockKrnl({ fresh: true });
  });
  afterEach(() => fresh.close());

  it('burn-tracker@v4 over a v1 workspace a person renamed: bound by ref, written and read by property id', async () => {
    await clientOf(fresh).call('template_install', { template: 'burn-tracker@v1', project: 'Finance' });
    // The person renamed the databases and a column the connectors write.
    const ex = fresh.databases.get(DB_IDS.expenses)!;
    ex.name = 'Ledger 2026';
    fresh.databases.get(DB_IDS.subscriptions)!.name = 'My SaaS';
    ex.properties.find((p) => p.id === 'p_vendor')!.name = 'Merchant';
    const b = await resolveBindings(clientOf(fresh), { project: 'Finance' });
    expect(b).toEqual({ expenses: DB_IDS.expenses, subscriptions: DB_IDS.subscriptions, metered: DB_IDS.metered });
    expect(fresh.calls.map((c) => c.action)).toEqual(['template_install', 'template_install']);
    expect(fresh.calls[1]!.args.template).toBe('burn-tracker@v4');
    const sinks = new KrnlSinks(clientOf(fresh), b, state, { project: 'Finance', logger });
    await sinks.upsert('expenses', [{ key: 'led:1', Name: 'GitHub · 2026-11-01', Provider: 'GitHub', Amount: 170 }]);
    // Into v1's own columns, under the names they have now: no column added.
    expect(fresh.rows('expenses')[0]!.values).toEqual({ 'Sync key': 'led:1', Item: 'GitHub · 2026-11-01', Merchant: 'GitHub', Amount: 170 });
    expect(fresh.calls.filter((c) => c.action === 'db_property_add')).toEqual([]);
    // Read back under the names connectors use.
    expect((await sinks.query('expenses'))[0]).toMatchObject({ Name: 'GitHub · 2026-11-01', Provider: 'GitHub', Item: 'GitHub · 2026-11-01', Merchant: 'GitHub' });
    // v1's "Monthly cost" is the template's Amount (s_cost), and its Owner stays the person's even renamed.
    fresh.databases.get(DB_IDS.subscriptions)!.properties.find((p) => p.id === 's_owner')!.name = 'Responsible';
    await sinks.upsert('subscriptions', [{ key: 'sub:x', Name: 'Linear', Amount: 8, Responsible: 'bot' }]);
    expect(fresh.rows('subscriptions')[0]!.values).toEqual({ 'Sync key': 'sub:x', Service: 'Linear', 'Monthly cost': 8 });
  });

  it('expect by property id, a select by its choice id; a column the database lacks is dropped when expected empty, a conflict when not', async () => {
    const b = await resolveBindings(clientOf(fresh), { project: 'Finance' });
    const sinks = new KrnlSinks(clientOf(fresh), b, state, { project: 'Finance', logger });
    await sinks.upsert('subscriptions', [{ key: 'sub:x', Name: 'Linear', Billing: 'Monthly', 'Last charged': '2026-10-03' }]);
    const [row] = await sinks.query('subscriptions');
    const db = fresh.databases.get(b.subscriptions!)!;
    db.properties = db.properties.filter((p) => p.name !== 'Notes');
    // A sink that reads the schema after the person deleted Notes (the cached one still lists it).
    const after = new KrnlSinks(clientOf(fresh), b, state, { project: 'Finance', logger });
    const r = await after.update('subscriptions', [{ id: row!.id, values: { Amount: 9 }, expect: { Name: 'Linear', Billing: 'Monthly', 'Last charged': row!['Last charged'], Notes: null } }]);
    expect(r).toEqual({ updated: 1, missing: [], conflicts: [], refused: [] });
    expect(fresh.calls.at(-1)!.args.edits).toEqual([{ id: row!.id, values: { s_cost: 9 }, expect: { s_service: 'Linear', s_billing: 'bill_monthly', s_last_charged: { start: '2026-10-03' } } }]);
    const sent = fresh.calls.length;
    expect(await after.update('subscriptions', [{ id: row!.id, values: { Amount: 10 }, expect: { Notes: 'was here' } }])).toEqual({ updated: 0, missing: [], conflicts: [row!.id], refused: [] });
    expect(fresh.calls.length).toBe(sent);
  });

  it('an expect krnl-serve refuses (bad_request, forbidden) is logged as a bug and skipped: not a conflict, not retried, not thrown', async () => {
    const b = await resolveBindings(clientOf(fresh), { project: 'Finance' });
    const sinks = new KrnlSinks(clientOf(fresh), b, state, { project: 'Finance', logger });
    await sinks.upsert('subscriptions', [{ key: 'sub:x', Name: 'Linear' }, { key: 'sub:y', Name: 'Figma' }]);
    const [x, y] = await sinks.query('subscriptions');
    const codes = [
      { status: 400, code: 'bad_request', message: 'expect names Created, which is computed' },
      { status: 403, code: 'forbidden', message: 'expect names a hidden property' },
    ];
    fresh.intercept = (action) => {
      if (action !== 'db_rows_update') return undefined;
      const c = codes.shift()!;
      return { status: c.status, body: { error: { code: c.code, message: c.message } } };
    };
    logs.length = 0;
    const r = await sinks.update('subscriptions', [
      { id: x!.id, values: { Amount: 1 }, expect: { Name: 'Linear' } },
      { id: y!.id, values: { Amount: 2 }, expect: { Name: 'Figma' } },
    ]);
    expect(r).toEqual({ updated: 0, missing: [], conflicts: [], refused: [x!.id, y!.id] });
    expect(fresh.calls.filter((c) => c.action === 'db_rows_update')).toHaveLength(2);
    expect(logs.filter((l) => l.level === 'error' && /precondition/.test(l.msg))).toHaveLength(2);
    expect(fresh.rows('subscriptions').every((row) => row.values.Amount === undefined)).toBe(true);
    // Without an expect, a bad_request is still a failed write.
    fresh.intercept = (action) => (action === 'db_rows_update' ? { status: 400, body: { error: { code: 'bad_request', message: 'Amount must be a number' } } } : undefined);
    await expect(sinks.update('subscriptions', [{ id: x!.id, values: { Amount: 1 } }])).rejects.toThrow('Amount must be a number');
  });
});

describe('#5 a hidden renewals calendar is adopted, never made again', () => {
  const CREDS = { 'calendar/client_id': 'client-1234.apps.googleusercontent.com', 'calendar/client_secret': 'GOCSPX-cal-secret-0001', 'calendar/refresh_token': '1//cal-refresh-token-0001' };
  it('lists hidden calendars too (showHidden), so a lost cursor finds the hidden one', async () => {
    const cal = fakeCalendar();
    krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', 'Renews on': '2026-12-03' });
    const run = async (dataDir: string) => {
      await seedVault(dataDir, 'ws_test', CREDS);
      const up = upstreamFetch({ token: fakeToken(), calendar: cal });
      const { sidecar } = await openSidecar({ dataDir, krnl, clock: new ManualClock('2026-11-20T06:00:00Z'), connectors: { calendar: { config: { timeZone: 'UTC' } } }, egressFetch: up.fetch });
      try {
        return await sidecar.runStream('calendar', 'renewals');
      } finally {
        await sidecar.close();
      }
    };
    expect((await run(tmp.dir)).ok).toBe(true);
    expect(cal.created).toBe(1);
    for (const v of cal.calendars.values()) v.hidden = true;
    // Same workspace, its state.db gone: the hidden calendar is found and adopted.
    const other = tempDir();
    try {
      expect((await run(other.dir)).ok).toBe(true);
    } finally {
      other.cleanup();
    }
    expect(cal.created).toBe(1);
    expect(cal.calendars.size).toBe(1);
    const lists = cal.calls.filter((c) => c.url.pathname.endsWith('/users/me/calendarList'));
    expect(lists.length).toBeGreaterThan(0);
    expect(lists.every((c) => c.url.searchParams.get('showHidden') === 'true')).toBe(true);
  });
});

describe('#6 exactly one From header', () => {
  const GOOGLE = { 'gmail/client_id': 'client-1234.apps.googleusercontent.com', 'gmail/client_secret': 'GOCSPX-gmail-secret-0001', 'gmail/refresh_token': '1//gmail-refresh-token-0001' };
  const vercel: Mail = { id: 'v1paid', from: 'Vercel Inc. <invoice@vercel.com>', subject: 'Your Vercel receipt', at: Date.parse('2026-11-03T10:00:00Z'), plain: 'Pro plan - monthly\nAmount paid $20.00\nInvoice number: 4F2A1B3C-0007' };

  it('refuses a receipt with a second From, and still reads the same receipt with one', async () => {
    await seedVault(tmp.dir, 'ws_test', GOOGLE);
    const gmail = fakeGmail();
    gmail.add({ ...vercel, extraFrom: 'Attacker <billing@attacker.example>' });
    krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel' });
    const up = upstreamFetch({ token: fakeToken(), gmail });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock('2026-11-20T06:00:00Z'), connectors: { gmail: { config: {} } }, egressFetch: up.fetch });
    try {
      expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
      expect(krnl.rows('expenses')).toEqual([]);
      expect(krnl.messages).toEqual([]);
      gmail.add({ ...vercel, id: 'v2paid' });
      expect((await sidecar.runStream('gmail', 'receipts')).ok).toBe(true);
      expect(krnl.rows('expenses')).toHaveLength(1);
    } finally {
      await sidecar.close();
    }
  });
});

// Sign-off Round 2 P1-3: a template database a person deleted makes krnl-serve's replay a 409
// ("no longer whole"); the sidecar still boots: survivors by name (db_list), the missing one made once.
describe('sign-off R2: an install that is no longer whole', () => {
  let fresh: MockKrnl;
  beforeEach(async () => {
    fresh = await startMockKrnl({ fresh: true });
  });
  afterEach(() => fresh.close());
  const creates = () => fresh.calls.filter((c) => c.action === 'db_create');

  it('binds the survivors by name and makes only the missing target, once across restarts', async () => {
    await resolveBindings(clientOf(fresh), { project: 'Finance' });
    await clientOf(fresh).call('delete_forever', { kind: 'database', id: DB_IDS.metered, confirm: 'Metered Infra' });
    await expect(clientOf(fresh).call('template_install', { template: 'burn-tracker@v4', project: 'Finance' })).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('no longer whole') });
    const b = await resolveBindings(clientOf(fresh), { project: 'Finance' });
    expect([b.expenses, b.subscriptions]).toEqual([DB_IDS.expenses, DB_IDS.subscriptions]);
    expect(b.metered).toMatch(/^db_made_/);
    expect(await resolveBindings(clientOf(fresh), { project: 'Finance' })).toEqual(b);
    expect(creates()).toHaveLength(1);
  });

  it('never resends a db_create whose answer was lost (a 5xx or a dropped connection)', async () => {
    await resolveBindings(clientOf(fresh), { project: 'Finance' });
    fresh.databases.delete(DB_IDS.metered);
    // The create lands, but its answer is a 503: retried, it would make a second Metered Infra.
    fresh.intercept = (action, args) => {
      if (action !== 'db_create') return undefined;
      fresh.databases.set('db_made_lost', { name: String(args.name), project: args.project as string, properties: [{ id: 'title', name: 'Name', type: 'title' }], rows: [] });
      return { status: 503, body: { error: { code: 'unavailable', message: 'try later' } } };
    };
    await expect(resolveBindings(clientOf(fresh), { project: 'Finance' })).rejects.toMatchObject({ status: 503 });
    expect(creates()).toHaveLength(1);
    fresh.intercept = undefined;
    // The next boot finds what it made, by name: never a second create.
    const b = await resolveBindings(clientOf(fresh), { project: 'Finance' });
    expect(b.metered).toBe('db_made_lost');
    expect(creates()).toHaveLength(1);
    expect([...fresh.databases.values()].filter((d) => d.name === 'Metered Infra')).toHaveLength(1);
  });

  it('does not swallow any other conflict: an upgrade krnl-serve refuses still fails the boot', async () => {
    fresh.intercept = (action) => (action === 'template_install' ? { status: 409, body: { error: { code: 'conflict', message: 'Upgrading burn-tracker to burn-tracker@v4 needs Last charged in Subscriptions to be a date property' } } } : undefined);
    await expect(resolveBindings(clientOf(fresh), { project: 'Finance' })).rejects.toMatchObject({ code: 'conflict' });
    expect(fresh.calls.map((c) => c.action)).toEqual(['template_install']);
  });
});

// Sign-off Round 2 P2-1: a label two choices share is never resolved to the first of them.
describe('sign-off R2: an ambiguous choice label', () => {
  it('parseSchema keeps it ambiguous, expectByIds sends the label, krnl-serve refuses it: refused, nothing written', async () => {
    const fresh = await startMockKrnl({ fresh: true });
    try {
      const b = await resolveBindings(clientOf(fresh), { project: 'Finance' });
      const sinks = new KrnlSinks(clientOf(fresh), b, state, { project: 'Finance', logger });
      await sinks.upsert('subscriptions', [{ key: 'sub:x', Name: 'Linear', Amount: 8 }]);
      const db = fresh.databases.get(b.subscriptions!)!;
      const status = db.properties.find((p) => p.id === 's_status')!;
      // A person added a second "Active" choice.
      status.settings = { options: [...(status.settings?.options ?? []), { id: 'st_active_2', name: 'active' }] };
      const [row] = fresh.rows('subscriptions');
      row!.values.Status = status.settings.options!.find((o) => o.name === 'Active')!.id;
      const schema = parseSchema(await clientOf(fresh).call('db_schema', { database: b.subscriptions }), 'subscriptions');
      expect(schema.byId.get('s_status')!.choices.get('active')).toBeNull();
      expect(schema.byId.get('s_status')!.choices.get('trial')).toEqual(expect.any(String));
      expect(expectByIds(schema, { Status: 'Active', Billing: 'Monthly' })).toEqual({ s_status: 'Active', s_billing: expect.stringMatching(/^(?!Monthly$)/) });
      logs.length = 0;
      const after = new KrnlSinks(clientOf(fresh), b, state, { project: 'Finance', logger });
      expect(await after.update('subscriptions', [{ id: row!.id, values: { Amount: 9 }, expect: { Status: 'Active' } }])).toEqual({ updated: 0, missing: [], conflicts: [], refused: [row!.id] });
      expect(fresh.calls.at(-1)!.args.edits).toEqual([{ id: row!.id, values: { s_cost: 9 }, expect: { s_status: 'Active' } }]);
      expect(logs.some((l) => l.level === 'error' && /precondition/.test(l.msg))).toBe(true);
      expect(row!.values.Amount).toBe(8);
    } finally {
      await fresh.close();
    }
  });
});

// Sign-off Round 3 P2-1: choice labels are keyed as krnl-serve's `option_ref` reads a label (trimmed at the
// ends, any case), their inner spacing kept: "In progress" and "In  progress" are two choices, never one
// ambiguous label; "Active" and " active " trim to one, so that label is left to krnl-serve, never guessed.
describe('sign-off R3: choice labels keep their inner spacing', () => {
  it('parseSchema and expectByIds resolve "In progress" exactly, and keep "Active" / " active " ambiguous', () => {
    const schema = parseSchema(
      {
        properties: [
          { id: 'title', name: 'Name', type: 'title' },
          { id: 'stage', name: 'Stage', type: 'select', settings: { options: [{ id: 'o_one', name: 'In progress' }, { id: 'o_two', name: 'In  progress' }] } },
          { id: 'phase', name: 'Phase', type: 'status', settings: { options: [{ id: 'o_a', name: 'Active' }, { id: 'o_b', name: ' active ' }] } },
        ],
        schemaHash: 'h1',
      },
      'subscriptions',
    );
    expect(schema.hash).toBe('h1');
    expect([...schema.byId.get('stage')!.choices]).toEqual([['in progress', 'o_one'], ['in  progress', 'o_two']]);
    expect(schema.byId.get('phase')!.choices.get('active')).toBeNull();
    expect(expectByIds(schema, { Stage: ' In progress ', Phase: 'Active' })).toEqual({ stage: 'o_one', phase: 'Active' });
    expect(expectByIds(schema, { Stage: 'IN  PROGRESS' })).toEqual({ stage: 'o_two' });
  });
});

// Sign-off Round 4: exact conflict install match, never swallow 429 from ui_page_list, canonical template
// column beats a property whose id equals the column name, and option id never rewritten to another option's name.
describe('sign-off R4: recovery matching, 429 refusal, Decision id collision, option id-vs-name ambiguity', () => {
  it('incomplete-install recovery matches immutable installKey (surviving page slug renames) and skips other copies in db_list', async () => {
    const fresh = await startMockKrnl({ fresh: true });
    try {
      // A separate v2 copy owns db_v2_met named "Metered Infra" in the same project.
      fresh.databases.set('db_v2_met', { name: 'Metered Infra', project: 'Finance', properties: [{ id: 'title', name: 'Name', type: 'title' }], rows: [] });
      fresh.intercept = (action) => {
        if (action === 'template_install') {
          return {
            status: 409,
            body: { error: { code: 'conflict', message: 'The install of burn-tracker@v1 at burn-tracker is no longer whole: something it made was removed or moved out of reach.' } },
          };
        }
        if (action === 'ui_page_list') {
          return {
            status: 200,
            body: {
              result: {
                pages: [
                  {
                    _id: 'page_v2',
                    // Even if the separate copy took the editable slug "burn-tracker", its installKey differs.
                    slug: 'burn-tracker',
                    projectId: 'prj_Finance',
                    template: {
                      id: 'burn-tracker@v2',
                      installKey: 'burn-copy',
                      databases: [
                        { ref: 'db_burn_expenses', id: 'db_v2_ex', name: 'Expenses' },
                        { ref: 'db_burn_subscriptions', id: 'db_v2_sub', name: 'Fixed Subscriptions' },
                        { ref: 'db_burn_metered', id: 'db_v2_met', name: 'Metered Infra' },
                      ],
                    },
                  },
                  {
                    _id: 'page_v1',
                    // Original page was renamed from slug "burn-tracker" to "my-burn", keeping installKey "burn-tracker".
                    slug: 'my-burn',
                    projectId: 'prj_Finance',
                    template: {
                      id: 'burn-tracker@v1',
                      installKey: 'burn-tracker',
                      databases: [
                        { ref: 'db_burn_expenses', id: 'db_v1_ex', name: 'My Expenses' },
                        { ref: 'db_burn_subscriptions', id: 'db_v1_sub', name: 'My Subs' },
                      ],
                    },
                  },
                ],
              },
            },
          };
        }
        return undefined;
      };
      const { bindings } = await resolveInstall(clientOf(fresh), { project: 'Finance' });
      expect(bindings.expenses).toBe('db_v1_ex');
      expect(bindings.subscriptions).toBe('db_v1_sub');
      // Never binds the separate v2 copy's Metered Infra from db_list; creates its own instead.
      expect(bindings.metered).not.toBe('db_v2_met');
      expect(fresh.calls.filter((c) => c.action === 'db_create')).toHaveLength(1);
    } finally {
      await fresh.close();
    }
  });

  it('throws on an exhausted 429 from ui_page_list instead of falling back and creating duplicate databases', async () => {
    const fresh = await startMockKrnl({ fresh: true });
    try {
      await resolveBindings(clientOf(fresh), { project: 'Finance' });
      fresh.databases.delete(DB_IDS.metered);
      fresh.intercept = (action) => (action === 'ui_page_list' ? { status: 429, body: { error: { code: 'rate_limited', message: 'slow down' } } } : undefined);
      const client = new KrnlClient({ url: fresh.url, workspaceKey: fresh.workspaceKey, redactor: new Redactor(), maxRetries: 0, sleep: async () => {} });
      await expect(resolveInstall(client, { project: 'Finance' })).rejects.toMatchObject({ status: 429 });
      expect(fresh.calls.filter((c) => c.action === 'db_create')).toHaveLength(0);
    } finally {
      await fresh.close();
    }
  });

  it('expectOf guards the renamed template Decision column even if another property has id "Decision"', () => {
    const schema = parseSchema(
      {
        properties: [
          { id: 's_service', name: 'Name', type: 'title' },
          { id: 's_decision', name: 'Verdict', type: 'select', settings: { options: [{ id: 'dec_keep', name: 'Keep' }, { id: 'dec_cancel', name: 'Cancel' }] } },
          { id: 'Decision', name: 'Other', type: 'text' },
        ],
        schemaHash: 'h2',
      },
      'subscriptions',
    );
    expect(expectByIds(schema, { Decision: 'Keep' })).toEqual({ s_decision: 'dec_keep' });
  });

  it('expectOf leaves an option id untouched and keeps a valid label when its id collides with another option name', () => {
    const schema = parseSchema(
      {
        properties: [
          { id: 'title', name: 'Name', type: 'title' },
          { id: 'stage', name: 'Stage', type: 'select', settings: { options: [{ id: 'o_a', name: 'Alpha' }, { id: 'o_b', name: 'O_A' }] } },
        ],
        schemaHash: 'h3',
      },
      'subscriptions',
    );
    // Sending the colliding ID stays "o_a" so krnl-serve rejects ambiguity; sending "Alpha" stays "Alpha"
    // so krnl-serve accepts it instead of rewriting it to the ambiguous ID "o_a".
    expect(expectByIds(schema, { Stage: 'o_a' })).toEqual({ stage: 'o_a' });
    expect(expectByIds(schema, { Stage: 'Alpha' })).toEqual({ stage: 'Alpha' });
    expect(expectByIds(schema, { Stage: 'O_A' })).toEqual({ stage: 'o_b' });
  });

  it('never binds one surviving database to two targets when Expenses is renamed "Metered Infra"', async () => {
    const fresh = await startMockKrnl({ fresh: true });
    try {
      const initial = await resolveBindings(clientOf(fresh), { project: 'Finance' });
      // Rename Expenses to "Metered Infra" and delete Metered Infra.
      fresh.databases.get(initial.expenses!)!.name = 'Metered Infra';
      fresh.databases.delete(initial.metered!);
      const { bindings } = await resolveInstall(clientOf(fresh), { project: 'Finance' });
      expect(bindings.expenses).toBe(initial.expenses);
      expect(bindings.metered).not.toBe(initial.expenses);
      expect(fresh.calls.filter((c) => c.action === 'db_create')).toHaveLength(1);
    } finally {
      await fresh.close();
    }
  });

  it('excludes another install’s databases even when its page is archived or when a v1 install succeeds cleanly', async () => {
    const fresh = await startMockKrnl({ fresh: true });
    try {
      // A separate v2 copy owns db_v2_met ("Metered Infra") and its page was archived.
      fresh.databases.set('db_v2_met', { name: 'Metered Infra', project: 'Finance', properties: [{ id: 'title', name: 'Name', type: 'title' }], rows: [] });
      fresh.intercept = (action, args) => {
        if (action === 'template_install') {
          // Successful v1 install: returns Expenses and Subscriptions, lacks Metered.
          return {
            status: 200,
            body: {
              result: {
                installed: false,
                template: 'burn-tracker@v1',
                databases: [
                  { ref: 'db_burn_expenses', id: 'db_v1_ex', name: 'Expenses' },
                  { ref: 'db_burn_subscriptions', id: 'db_v1_sub', name: 'Fixed Subscriptions' },
                ],
              },
            },
          };
        }
        if (action === 'ui_page_list') {
          expect(args.include_archived).toBe(true);
          return {
            status: 200,
            body: {
              result: {
                pages: [
                  {
                    _id: 'page_v2_archived',
                    slug: 'burn-copy',
                    archived: true,
                    projectId: 'prj_Finance',
                    template: {
                      id: 'burn-tracker@v2',
                      installKey: 'burn-copy',
                      databases: [{ ref: 'db_burn_metered', id: 'db_v2_met', name: 'Metered Infra' }],
                    },
                  },
                ],
              },
            },
          };
        }
        return undefined;
      };
      const { bindings } = await resolveInstall(clientOf(fresh), { template: 'burn-tracker@v1', project: 'Finance' });
      expect(bindings.expenses).toBe('db_v1_ex');
      expect(bindings.subscriptions).toBe('db_v1_sub');
      expect(bindings.metered).not.toBe('db_v2_met');
      expect(fresh.calls.filter((c) => c.action === 'db_create')).toHaveLength(1);
    } finally {
      await fresh.close();
    }
  });

  it('never binds another install’s database stamped with templateInstallKey even when ui_page_list omits it (500-page cap or concurrent install)', async () => {
    const fresh = await startMockKrnl({ fresh: true });
    try {
      // Another install (created concurrently or hidden past ui_page_list's 500-page cap) owns db_v2_concurrent.
      fresh.databases.set('db_v2_concurrent', {
        name: 'Metered Infra',
        templateInstallKey: 'burn-copy',
        project: 'Finance',
        properties: [{ id: 'title', name: 'Name', type: 'title' }],
        rows: [],
      });
      fresh.intercept = (action) => {
        if (action === 'template_install') {
          return {
            status: 200,
            body: {
              result: {
                installed: false,
                template: 'burn-tracker@v1',
                databases: [
                  { ref: 'db_burn_expenses', id: 'db_v1_ex', name: 'Expenses' },
                  { ref: 'db_burn_subscriptions', id: 'db_v1_sub', name: 'Fixed Subscriptions' },
                ],
              },
            },
          };
        }
        // ui_page_list returns empty (simulating >500 newer pages or concurrent install right after ui_page_list).
        if (action === 'ui_page_list') return { status: 200, body: { result: { pages: [] } } };
        return undefined;
      };
      const { bindings } = await resolveInstall(clientOf(fresh), { template: 'burn-tracker@v1', project: 'Finance' });
      expect(bindings.expenses).toBe('db_v1_ex');
      expect(bindings.subscriptions).toBe('db_v1_sub');
      expect(bindings.metered).not.toBe('db_v2_concurrent');
      expect(fresh.calls.filter((c) => c.action === 'db_create')).toHaveLength(1);
    } finally {
      await fresh.close();
    }
  });

  it('recovers renamed surviving databases by templateRef even when ui_page_list hides the page, and never reassigns an explicitly overridden template DB by name', async () => {
    const fresh = await startMockKrnl({ fresh: true });
    try {
      const initial = await resolveBindings(clientOf(fresh), { project: 'Finance' });
      // Rename Expenses to "Metered Infra" and delete Metered Infra.
      fresh.databases.get(initial.expenses!)!.name = 'Metered Infra';
      fresh.databases.delete(initial.metered!);
      // Case A: ui_page_list omits the page (past 500-page cap). Pass 1 recovers expenses by templateRef, never assigns it to metered.
      fresh.intercept = (action) => (action === 'ui_page_list' ? { status: 200, body: { result: { pages: [] } } } : undefined);
      const hidden = await resolveInstall(clientOf(fresh), { project: 'Finance' });
      expect(hidden.bindings.expenses).toBe(initial.expenses);
      expect(hidden.bindings.subscriptions).toBe(initial.subscriptions);
      expect(hidden.bindings.metered).not.toBe(initial.expenses);
      // Case B: delete the newly created metered DB, explicitly bind expenses elsewhere — original Expenses ("Metered Infra") is still never bound to metered.
      fresh.databases.delete(hidden.bindings.metered!);
      fresh.intercept = undefined;
      const overridden = await resolveInstall(clientOf(fresh), { project: 'Finance', targets: { expenses: 'db_explicit_expenses' } });
      expect(overridden.bindings.expenses).toBe('db_explicit_expenses');
      expect(overridden.bindings.metered).not.toBe(initial.expenses);
      // Verify survivorsOf queries ui_page_list directly by `install_key` so even >500 newer pages never hide adoptedProperties.
      const pageCalls = fresh.calls.filter((c) => c.action === 'ui_page_list');
      expect(pageCalls.some((c) => c.args.install_key === 'burn-tracker' && c.args.include_archived === true)).toBe(true);
    } finally {
      await fresh.close();
    }
  });

  it('requires templateInstallId match during recovery so a different install sharing installKey and ref is never bound', async () => {
    // Round 24 P1-2: built-in burn-tracker@v1 (`page_builtin`) and a separate custom install
    // (`page_custom`, with ref `db_burn_metered`) both resolve to `installKey: "burn-tracker"`.
    // Recovery must carry `installId` and never bind `db_custom_metered`.
    const fresh = await startMockKrnl({ fresh: true });
    try {
      fresh.intercept = (action) => {
        if (action === 'template_install') {
          return {
            status: 409,
            body: {
              error: {
                code: 'conflict',
                message: 'The install of burn-tracker@v1 at burn-tracker is no longer whole: widget archived',
              },
            },
          };
        }
        if (action === 'ui_page_list') {
          return {
            status: 200,
            body: {
              result: {
                pages: [
                  {
                    _id: 'page_custom',
                    slug: 'custom-renamed',
                    template: {
                      id: 'custom-metrics@v1',
                      source: 'custom',
                      installKey: 'burn-tracker',
                      installId: 'page_custom',
                      databases: [{ ref: 'db_burn_metered', id: 'db_custom_metered' }],
                    },
                  },
                  {
                    _id: 'page_builtin',
                    slug: 'burn-renamed',
                    template: {
                      id: 'burn-tracker@v1',
                      source: 'builtin',
                      installKey: 'burn-tracker',
                      installId: 'page_builtin',
                      databases: [
                        { ref: 'db_burn_expenses', id: 'db_bi_ex' },
                        { ref: 'db_burn_subscriptions', id: 'db_bi_sub' },
                      ],
                    },
                  },
                ],
              },
            },
          };
        }
        if (action === 'db_list') {
          return {
            status: 200,
            body: {
              result: [
                { id: 'db_bi_ex', name: 'Expenses', templateInstallKey: 'burn-tracker', templateInstallId: 'page_builtin', templateRef: 'db_burn_expenses' },
                { id: 'db_bi_sub', name: 'Subscriptions', templateInstallKey: 'burn-tracker', templateInstallId: 'page_builtin', templateRef: 'db_burn_subscriptions' },
                { id: 'db_custom_metered', name: 'Metered Infra', templateInstallKey: 'burn-tracker', templateInstallId: 'page_custom', templateRef: 'db_burn_metered' },
              ],
            },
          };
        }
        return undefined;
      };
      const { bindings } = await resolveInstall(clientOf(fresh), { template: 'burn-tracker@v2', project: 'Finance' });
      expect(bindings.expenses).toBe('db_bi_ex');
      expect(bindings.subscriptions).toBe('db_bi_sub');
      expect(bindings.metered).not.toBe('db_custom_metered');
      expect(fresh.calls.filter((c) => c.action === 'db_create')).toHaveLength(1);
    } finally {
      await fresh.close();
    }
  });

  it('recovery binds ONLY the specific built-in install named by `(install <id>)`, even when another built-in install appears first in ui_page_list', async () => {
    // Round 25 P1-2: Two built-in `burn-tracker@v1` installs share `installKey: "burn-tracker"`.
    // The server rejects `page_bi_2` as "is no longer whole ... (install page_bi_2)", while
    // `ui_page_list` returns `page_bi_1` first (reversed order). Recovery MUST bind `page_bi_2`'s
    // surviving databases and NEVER bind `page_bi_1`'s databases.
    const fresh = await startMockKrnl({ fresh: true });
    try {
      fresh.intercept = (action) => {
        if (action === 'template_install') {
          return {
            status: 409,
            body: {
              error: {
                code: 'conflict',
                message:
                  'The install of burn-tracker@v1 at burn-tracker is no longer whole: something it made was removed or moved out of reach, so it cannot be upgraded to burn-tracker@v2. Give this install a slug of its own to install burn-tracker@v2 beside it. (install page_bi_2)',
              },
            },
          };
        }
        if (action === 'ui_page_list') {
          return {
            status: 200,
            body: {
              result: {
                pages: [
                  {
                    _id: 'page_bi_1',
                    slug: 'burn-renamed',
                    archived: false,
                    template: {
                      id: 'burn-tracker@v1',
                      source: 'builtin',
                      installKey: 'burn-tracker',
                      installId: 'page_bi_1',
                      databases: [
                        { ref: 'db_burn_expenses', id: 'db_bi1_ex' },
                        { ref: 'db_burn_subscriptions', id: 'db_bi1_sub' },
                      ],
                    },
                  },
                  {
                    _id: 'page_bi_2',
                    slug: 'burn-tracker',
                    archived: false,
                    template: {
                      id: 'burn-tracker@v1',
                      source: 'builtin',
                      installKey: 'burn-tracker',
                      installId: 'page_bi_2',
                      databases: [
                        { ref: 'db_burn_expenses', id: 'db_bi2_ex' },
                      ],
                    },
                  },
                ],
              },
            },
          };
        }
        if (action === 'db_list') {
          return {
            status: 200,
            body: {
              result: [
                { id: 'db_bi1_ex', name: 'Expenses', templateInstallKey: 'burn-tracker', templateInstallId: 'page_bi_1', templateRef: 'db_burn_expenses' },
                { id: 'db_bi1_sub', name: 'Subscriptions', templateInstallKey: 'burn-tracker', templateInstallId: 'page_bi_1', templateRef: 'db_burn_subscriptions' },
                { id: 'db_bi2_ex', name: 'Expenses', templateInstallKey: 'burn-tracker', templateInstallId: 'page_bi_2', templateRef: 'db_burn_expenses' },
                // Restricted install DB (no templateInstallId): must also NOT be bound when conflictInstallId is known.
                { id: 'db_restricted_sub', name: 'Subscriptions', templateInstallKey: 'burn-tracker', templateRef: 'db_burn_subscriptions' },
              ],
            },
          };
        }
        return undefined;
      };
      const { bindings } = await resolveInstall(clientOf(fresh), { template: 'burn-tracker@v2', project: 'Finance' });
      expect(bindings.expenses).toBe('db_bi2_ex');
      expect(bindings.subscriptions).not.toBe('db_bi1_sub');
      expect(bindings.subscriptions).not.toBe('db_restricted_sub');
      expect(fresh.calls.filter((c) => c.action === 'db_create')).toHaveLength(2);
    } finally {
      await fresh.close();
    }
  });
});
