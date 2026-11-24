// Phase 3B final hardening: regression tests for what the sign-off audit found against krnl-serve's
// real /api/agent contract (and two connector edge cases).
//
//  1. `post` takes no dedupe_key (krnl-serve refuses it): alerts carry a reference, are looked for
//     in the channel first, and a post is never resent once it may have landed.
//  2. #burn-alerts does not exist in a fresh workspace: made with channel_add, or #general without a project.
//  3. Alert text can never mention anyone (a mention can start an agent's run).
//  4. burn-tracker@v1 has no Metered database, no Sync key and none of the connectors' columns, and
//     titles "Item" / "Service": Metered is found or made, columns are added, Name is the title.
//  5. calendarList without showHidden hid a renewals calendar the user hid: it was made again.
//  6. Two From headers: the receipt is refused (a client may show the other one).

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KrnlClient, KrnlError } from '../src/runtime/krnl-client.js';
import { Redactor } from '../src/runtime/redact.js';
import { alertRef, columnType, defuseMentions, KrnlSinks, resolveBindings, SYNC_KEY, targetOf } from '../src/runtime/sinks.js';
import { StateStore } from '../src/runtime/state.js';
import { fakeCalendar, fakeGmail, fakeToken, upstreamFetch, type Mail } from './helpers/fake-apis.js';
import { DB_IDS, messageFor, startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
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

describe('#1 alerts without an idempotency key', () => {
  const alert = { key: 'cap:github:acme:2026-11:100', title: 'GitHub is at its cap', body: 'Over.', severity: 'critical' as const };

  it('sends no dedupe_key; the text carries the reference, never the key', async () => {
    const sinks = new KrnlSinks(clientOf(krnl), DB_IDS, state, { project: 'Finance', logger });
    expect(await sinks.emitAlert(alert, new Date())).toEqual({ created: true });
    const post = krnl.calls.find((c) => c.action === 'post')!;
    expect(post.args).not.toHaveProperty('dedupe_key');
    expect(String(post.args.text)).toContain(`\`alert ${alertRef(alert.key)}\``);
    expect(String(post.args.text)).not.toContain(alert.key);
    expect(alertRef(alert.key)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('with state.db lost, finds its own message in the channel and does not post again', async () => {
    await new KrnlSinks(clientOf(krnl), DB_IDS, state, { project: 'Finance', logger }).emitAlert(alert, new Date());
    const t2 = tempDir();
    const fresh = new StateStore({ dataDir: t2.dir, workspaceId: 'ws_test', redactor: new Redactor() });
    try {
      expect(await new KrnlSinks(clientOf(krnl), DB_IDS, fresh, { project: 'Finance', logger }).emitAlert(alert, new Date())).toEqual({ created: false });
      expect(krnl.messages).toHaveLength(1);
      expect(fresh.alertMessageId(alert.key)).toBe(krnl.messages[0]!.id);
    } finally {
      fresh.close();
      t2.cleanup();
    }
  });

  it("does not take another agent's message carrying the same reference for its own", async () => {
    krnl.messages.push({ id: 'msg_other', text: `copied \`alert ${alertRef(alert.key)}\``, channel: 'burn-alerts', project: 'Finance', by: 'Someone else' });
    expect(await new KrnlSinks(clientOf(krnl), DB_IDS, state, { project: 'Finance', logger }).emitAlert(alert, new Date())).toEqual({ created: true });
  });

  it('never resends a post that may have landed (5xx, network), but waits out a 429', async () => {
    let answers = [{ status: 502, body: { error: { code: 'bad_gateway', message: 'upstream' } } }];
    krnl.intercept = (action) => (action === 'post' ? answers.shift() : undefined);
    const sinks = new KrnlSinks(clientOf(krnl), DB_IDS, state, { project: 'Finance', logger });
    await expect(sinks.emitAlert(alert, new Date())).rejects.toBeInstanceOf(KrnlError);
    expect(krnl.calls.filter((c) => c.action === 'post')).toHaveLength(1);
    expect(state.alertPosted(alert.key)).toBe(false);

    answers = [{ status: 429, body: { error: { code: 'rate_limited', message: 'try again in 1s' } } }];
    expect(await sinks.emitAlert(alert, new Date())).toEqual({ created: true });
    expect(krnl.calls.filter((c) => c.action === 'post')).toHaveLength(3);
    // Other actions still retry a 5xx.
    let fails = 1;
    krnl.intercept = (action) => (action === 'checkin' && fails-- > 0 ? { status: 503, body: { error: { code: 'unavailable', message: 'x' } } } : undefined);
    await sinks.checkin('ok');
    expect(krnl.checkins).toEqual(['ok']);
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

describe('#4 a fresh burn-tracker@v1 workspace', () => {
  let fresh: MockKrnl;
  beforeEach(async () => {
    fresh = await startMockKrnl({ template: 'burn-tracker@v1' });
  });
  afterEach(() => fresh.close());

  it('binds by template ref and name, and finds or makes Metered beside it (made once across restarts)', async () => {
    expect([targetOf('db_burn_expenses'), targetOf('Fixed  Subscriptions'), targetOf('Metered Infra'), targetOf('Payroll')]).toEqual(['expenses', 'subscriptions', 'metered', null]);
    const b = await resolveBindings(clientOf(fresh), { project: 'Finance' });
    expect(b).toMatchObject({ expenses: DB_IDS.expenses, subscriptions: DB_IDS.subscriptions, metered: expect.stringMatching(/^db_made_/) });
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

  it('adds the columns a write needs (typed), writes Name into the title, keeps owned columns out, and reads Name back', async () => {
    const b = await resolveBindings(clientOf(fresh), { project: 'Finance' });
    const sinks = new KrnlSinks(clientOf(fresh), b, state, { project: 'Finance', logger });
    await sinks.upsert('subscriptions', [{ key: 'sub:x', Name: 'Linear', Amount: 8, 'Last charged': '2026-11-02', Billing: 'Monthly', Active: true, 'hard CAP': 1, Decision: 'Keep' }]);
    const props = Object.fromEntries(fresh.databases.get(b.subscriptions!)!.properties.map((p) => [p.name, p.type]));
    expect(props).toMatchObject({ Service: 'title', [SYNC_KEY]: 'text', Amount: 'number', 'Last charged': 'date', Billing: 'text', Active: 'checkbox' });
    expect(props).not.toHaveProperty('Name');
    expect(props).not.toHaveProperty('hard CAP');
    expect(props).not.toHaveProperty('Decision');
    const [row] = fresh.rows('subscriptions');
    expect(row!.values).toEqual({ [SYNC_KEY]: 'sub:x', Service: 'Linear', Amount: 8, 'Last charged': { start: '2026-11-02' }, Billing: 'Monthly', Active: true });
    // The person's own Owner column is a template column: never written, even by its exact name.
    await sinks.update('subscriptions', [{ id: row!.id, values: { Owner: 'bot', Amount: 9 } }]);
    expect(row!.values).not.toHaveProperty('Owner');
    expect(row!.values.Amount).toBe(9);
    expect((await sinks.query('subscriptions'))[0]).toMatchObject({ Name: 'Linear', Service: 'Linear' });
    // A second write adds nothing more.
    const adds = fresh.calls.filter((c) => c.action === 'db_property_add').length;
    await sinks.upsert('subscriptions', [{ key: 'sub:y', Name: 'Figma', Amount: 4 }]);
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
