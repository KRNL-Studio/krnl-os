import { afterEach, expect, test, vi } from 'vitest';
import Papa from 'papaparse';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { sha256 } from './keys';
import { displayValue, type CellValue, type Property, type Values } from '../shared/databases';
import { csvCell, csvValues, readCsv } from '../shared/databaseCsv';
import { boardMove } from '../shared/databaseViews';

afterEach(() => vi.restoreAllMocks());

async function fixture(properties: Property[], name = 'Leads') {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name, properties });
  const view = async (request: Record<string, unknown>) =>
    owner.query(api.databases.view, { databaseId, request }) as Promise<{
      rows: { _id: string; values: Values; searchText: string }[];
      total: number;
      cursor: string | null;
    }>;
  const titles = async (request: Record<string, unknown>) => (await view(request)).rows.map((r) => r.values.title);
  return { t, owner, workspaceId, databaseId, view, titles };
}

// DB-6: a template or form default that links to a row that was later deleted must not block every row add.
test('a relation preset to a deleted row is dropped, so rows still add and upsert', async () => {
  const { owner, workspaceId, databaseId } = await fixture([{ id: 'title', name: 'Name', type: 'title' }], 'Companies');
  const acme = (await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Acme' }] })).ids[0];
  const leads = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Leads',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'company', name: 'Company', type: 'relation', settings: { relation: { databaseId, twoWay: false } } },
    ],
  });
  const templateId = await owner.mutation(api.databaseTemplates.save, {
    databaseId: leads,
    name: 'Acme lead',
    values: { company: [acme] },
  });
  await owner.mutation(api.databaseTemplates.configure, { databaseId: leads, defaultId: templateId });
  await owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: acme, values: {}, archived: true }] });

  const added = await owner.mutation(api.databases.rowsAdd, { databaseId: leads, rows: [{ title: 'Ravi' }] });
  const row = await owner.query(api.databases.row, { databaseId: leads, rowId: added.ids[0] });
  expect(row!.values.company ?? []).toEqual([]);
  const upsert = await owner.mutation(api.databases.rowsAdd, {
    databaseId: leads,
    keyProperty: 'title',
    rows: [{ title: 'Ravi' }, { title: 'Meera' }],
  });
  expect(upsert).toMatchObject({ added: 1, updated: 1 });
});

// DB-6: a public form whose question uses a deleted property is still served, without that question.
test('a form keeps working after one of its questions loses its property', async () => {
  const { t, owner, databaseId, view } = await fixture([
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'email', name: 'Email', type: 'email' },
    { id: 'company', name: 'Company', type: 'text' },
  ]);
  const formId = await owner.mutation(api.databaseForms.save, {
    databaseId,
    name: 'Contact',
    fields: [
      { propertyId: 'title', label: 'Your name', help: '', required: true },
      { propertyId: 'company', label: 'Company', help: '', required: true },
    ],
    defaults: {},
    thankYou: 'Thanks',
  });
  await owner.mutation(api.databaseForms.publish, { databaseId, formId, enabled: true });
  const token = (await owner.query(api.databaseForms.list, { databaseId }))[0].token!;
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'email', name: 'Email', type: 'email' },
    ],
  });
  const page = await t.fetch(`/api/forms/${token}`);
  expect(page.status).toBe(200);
  expect(await page.text()).not.toContain('Company');
  const sent = await t.withClient('192.0.2.50').fetch(`/api/forms/${token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Asha' }),
  });
  expect(sent.status).toBe(200);
  expect((await view({})).rows.map((r) => r.values.title)).toEqual(['Asha']);
  expect((await owner.query(api.databaseForms.list, { databaseId }))[0].fields.map((f) => f.propertyId)).toEqual([
    'title',
  ]);
});

test('deleting a property removes its values from search and export', async () => {
  const { t, owner, databaseId } = await fixture([
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'notes', name: 'Notes', type: 'text' },
  ]);
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Acme', notes: 'confidential pricing' }],
  });
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: [{ id: 'title', name: 'Name', type: 'title' }],
  });
  const stored = await t.run((ctx) => ctx.db.get('databaseRows', ids[0]));
  expect(stored!.values).not.toHaveProperty('notes');
  expect(stored!.searchText).not.toContain('confidential');
  const archive = await owner.query(api.databaseExport.archivePage, { databaseId });
  expect(JSON.stringify(archive.rows)).not.toContain('confidential');
});

test('a filter on a formula that uses now() follows the clock', async () => {
  const { t, owner, databaseId, view } = await fixture([
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'due', name: 'Due', type: 'date' },
    {
      id: 'overdue',
      name: 'Overdue',
      type: 'formula',
      settings: { formula: { expression: 'dateBetween(now(), prop("Due"), "hours") > 0', resultType: 'checkbox' } },
    },
  ]);
  const start = Date.now();
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Call back', due: { start: new Date(start + 60 * 60_000).toISOString() } }],
  });
  const filters = { propertyId: 'overdue', op: 'equals', value: true };
  await owner.mutation(api.databases.saveView, { databaseId, name: 'Overdue', type: 'table', config: { filters } });
  expect((await view({ filters })).total).toBe(0);

  vi.spyOn(Date, 'now').mockReturnValue(start + 2 * 60 * 60_000);
  const jobs = await t.run((ctx) => ctx.db.system.query('_scheduled_functions').collect());
  const refresh = jobs.filter((job) => job.name.includes('refreshTimeFormulas') && job.state.kind === 'pending');
  expect(refresh).toHaveLength(1);
  await t.mutation(internal.databases.refreshTimeFormulas, refresh[0].args[0] as { databaseId: Id<'databases'>; at: number });
  expect((await view({ filters })).total).toBe(1);
});

test('a rollup of a now() formula in another database follows the clock too', async () => {
  const { t, owner, workspaceId, databaseId: tasks } = await fixture(
    [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'due', name: 'Due', type: 'date' },
      {
        id: 'overdue',
        name: 'Overdue',
        type: 'formula',
        settings: { formula: { expression: 'dateBetween(now(), prop("Due"), "hours") > 0', resultType: 'checkbox' } },
      },
    ],
    'Tasks',
  );
  const start = Date.now();
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId: tasks,
    rows: [{ title: 'Call back', due: { start: new Date(start + 60 * 60_000).toISOString() } }],
  });
  const projects = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Projects',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'tasks', name: 'Tasks', type: 'relation', settings: { relation: { databaseId: tasks, twoWay: false } } },
      {
        id: 'late',
        name: 'Late',
        type: 'rollup',
        settings: { rollup: { relationId: 'tasks', propertyId: 'overdue', operation: 'percent_checked' } },
      },
    ],
  });
  await owner.mutation(api.databases.rowsAdd, { databaseId: projects, rows: [{ title: 'Launch', tasks: ids }] });
  const filters = { propertyId: 'late', op: 'gt', value: 0 };
  await owner.mutation(api.databases.saveView, { databaseId: projects, name: 'Late', type: 'table', config: { filters } });
  const late = async () => (await owner.query(api.databases.view, { databaseId: projects, request: { filters } })).total;
  expect(await late()).toBe(0);

  vi.spyOn(Date, 'now').mockReturnValue(start + 2 * 60 * 60_000);
  const jobs = await t.run((ctx) => ctx.db.system.query('_scheduled_functions').collect());
  const refresh = jobs.filter(
    (job) => job.name.includes('refreshTimeFormulas') && job.state.kind === 'pending' && job.args[0].databaseId === projects,
  );
  expect(refresh).toHaveLength(1);
  await t.mutation(internal.databases.refreshTimeFormulas, refresh[0].args[0] as { databaseId: Id<'databases'>; at: number });
  expect(await late()).toBe(1);
});

test('select, status and person columns sort by label, not by id, across pages', async () => {
  const { t, owner, workspaceId, databaseId, titles } = await fixture([
    { id: 'title', name: 'Name', type: 'title' },
    {
      id: 'stage',
      name: 'Stage',
      type: 'select',
      settings: {
        options: [
          { id: 'o_z', name: 'apple', color: 'blue' },
          { id: 'o_a', name: 'Zebra', color: 'green' },
          { id: 'o_m', name: 'Mango', color: 'red' },
        ],
      },
    },
    { id: 'owner', name: 'Owner', type: 'person' },
    {
      id: 'tags',
      name: 'Tags',
      type: 'multi_select',
      settings: {
        options: [
          { id: 't_z', name: 'Alpha', color: 'blue' },
          { id: 't_a', name: 'Omega', color: 'blue' },
        ],
      },
    },
  ]);
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
  for (const name of ['Zara', 'Bea', 'Mo']) {
    const person = await signIn(t, name);
    await person.mutation(api.rooms.enter, { code: display });
  }
  const members = (await owner.query(api.members.list, { workspaceId })) as { member: { _id: string; name: string } }[];
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      { title: 'Z', stage: 'o_a', owner: [id('Zara')], tags: ['t_a'] },
      { title: 'A', stage: 'o_z', owner: [id('Bea')], tags: ['t_z'] },
      { title: 'M', stage: 'o_m', owner: [id('Mo')], tags: [] },
    ],
  });
  expect(await titles({ sorts: [{ propertyId: 'stage', direction: 'asc' }] })).toEqual(['A', 'M', 'Z']);
  expect(await titles({ sorts: [{ propertyId: 'stage', direction: 'desc' }] })).toEqual(['Z', 'M', 'A']);
  expect(await titles({ sorts: [{ propertyId: 'owner', direction: 'asc' }] })).toEqual(['A', 'M', 'Z']);
  expect(await titles({ sorts: [{ propertyId: 'tags', direction: 'asc' }] })).toEqual(['M', 'A', 'Z']);
  const paged: CellValue[] = [];
  let cursor: string | null = null;
  do {
    const page = (await owner.query(api.databases.view, {
      databaseId,
      request: { sorts: [{ propertyId: 'stage', direction: 'asc' }], limit: 1, cursor },
    })) as { rows: { values: Values }[]; cursor: string | null };
    paged.push(...page.rows.map((r) => r.values.title));
    cursor = page.cursor;
  } while (cursor);
  expect(paged).toEqual(['A', 'M', 'Z']);
});

test('date filters compare whole days in the viewer time zone', async () => {
  const { titles, owner, databaseId } = await fixture([
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'when', name: 'When', type: 'date' },
  ]);
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      // 01:30 on 11 October in India.
      { title: 'Late UTC', when: { start: '2026-10-10T20:00:00Z' } },
      { title: 'Morning IST', when: { start: '2026-10-10T10:00:00+05:30' } },
      { title: 'All day', when: { start: '2026-10-10' } },
    ],
  });
  const zone = { timeZone: 'Asia/Kolkata', sorts: [{ propertyId: 'title', direction: 'asc' }] };
  const on = (op: string, start: string) => titles({ ...zone, filters: { propertyId: 'when', op, value: { start } } });
  expect(await on('equals', '2026-10-10')).toEqual(['All day', 'Morning IST']);
  expect(await on('not_equals', '2026-10-10')).toEqual(['Late UTC']);
  expect(await on('gt', '2026-10-10')).toEqual(['Late UTC']);
  expect(await on('lte', '2026-10-10')).toEqual(['All day', 'Morning IST']);
  expect(await titles({ ...zone, today: '2026-10-11', filters: { propertyId: 'when', op: 'is_today' } })).toEqual([
    'Late UTC',
  ]);
  // A filter with a time still compares instants.
  expect(await on('gt', '2026-10-10T12:00:00Z')).toEqual(['Late UTC']);
});

test('agent any_of and none_of filters accept option labels and refuse unknown ones', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@test', action, args }) as Promise<any>;
  const read = async (action: string, args: Record<string, unknown> = {}) =>
    (await t.query(internal.agentApi.read, { tokenHash, agent: 'codex@test', action, args })).result as any;
  await call('checkin');
  const database = (
    await call('db_create', {
      name: 'Leads',
      properties: [
        { id: 'title', name: 'Name', type: 'title' },
        {
          id: 'status',
          name: 'Status',
          type: 'select',
          settings: {
            options: [
              { id: 'new', name: 'New', color: 'blue' },
              { id: 'won', name: 'Won', color: 'green' },
            ],
          },
        },
        {
          id: 'tags',
          name: 'Tags',
          type: 'multi_select',
          settings: { options: [{ id: 'hot', name: 'Hot', color: 'red' }] },
        },
      ],
    })
  ).id;
  await call('db_rows_add', {
    database,
    rows: [
      { Name: 'A', Status: 'New', Tags: ['Hot'] },
      { Name: 'B', Status: 'New' },
      { Name: 'C', Status: 'Won' },
    ],
  });
  const total = async (filters: unknown) => (await read('db_query', { database, filters })).total;
  expect(await total({ property: 'Status', op: 'any_of', value: ['Won'] })).toBe(1);
  expect(await total({ property: 'Status', op: 'none_of', value: ['won'] })).toBe(2);
  expect(await total({ property: 'Status', op: 'any_of', value: 'New' })).toBe(2);
  expect(await total({ property: 'Tags', op: 'any_of', value: ['Hot'] })).toBe(1);
  await expect(total({ property: 'Status', op: 'none_of', value: ['Lost'] })).rejects.toThrow(/No option Lost/);
  await expect(total({ property: 'Status', op: 'not_equals', value: 'Lost' })).rejects.toThrow(/No option Lost/);
  expect(await total({ property: 'Status', op: 'not_equals', value: 'won' })).toBe(2);
  expect(await total({ property: 'Tags', op: 'contains', value: 'hot' })).toBe(1);
  await expect(
    call('db_rows_update', {
      database,
      filters: { property: 'Status', op: 'none_of', value: ['Lost'] },
      values: { Status: 'Won' },
    }),
  ).rejects.toThrow(/No option Lost/);
});

test('a paused conversion can be cancelled, which unlocks the database and keeps every value', async () => {
  const { t, owner, databaseId } = await fixture([
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'amount', name: 'Amount', type: 'text' },
  ]);
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: Array.from({ length: 150 }, (_, i) => ({ title: `Row ${i}`, amount: String(i) })),
  });
  const first = await owner.mutation(api.databases.convertProperty, {
    databaseId,
    property: { id: 'amount', name: 'Amount', type: 'number' },
    batchId: 'conversion-1',
  });
  expect(first.cursor).not.toBeNull();
  await expect(owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Blocked' }] })).rejects.toThrow(
    /being converted/,
  );
  await owner.mutation(api.databases.cancelConversion, { databaseId });
  await t.finishAllScheduledFunctions(() => {});
  const { database } = await owner.query(api.databases.get, { databaseId });
  expect(database.conversion).toBeUndefined();
  expect(database.properties.find((p: Property) => p.id === 'amount')!.type).toBe('text');
  await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Unlocked' }] });
  const rows = await t.run((ctx) =>
    ctx.db
      .query('databaseRows')
      .withIndex('by_databaseId', (q) => q.eq('databaseId', databaseId))
      .collect(),
  );
  expect(rows.filter((r) => r.pendingConversion)).toHaveLength(0);
  expect(rows.find((r) => r.values.title === 'Row 7')!.values.amount).toBe('7');
  const pending = await t.run((ctx) =>
    ctx.db
      .query('databaseChanges')
      .withIndex('by_databaseId_and_batchId', (q) => q.eq('databaseId', databaseId).eq('batchId', 'conversion-1'))
      .collect(),
  );
  expect(pending).toHaveLength(0);
  // A new conversion runs to the end after the cancelled one.
  let cursor: string | undefined;
  do {
    const page = await owner.mutation(api.databases.convertProperty, {
      databaseId,
      property: { id: 'amount', name: 'Amount', type: 'number' },
      batchId: 'conversion-2',
      cursor,
    });
    cursor = page.cursor ?? undefined;
  } while (cursor);
  const row7 = (
    await t.run((ctx) =>
      ctx.db
        .query('databaseRows')
        .withIndex('by_databaseId', (q) => q.eq('databaseId', databaseId))
        .collect(),
    )
  ).find((r) => r.values.title === 'Row 7');
  expect(row7!.values.amount).toBe(7);
});

test('public form limits use the address the transport reports, not a header the caller sets', async () => {
  const { t, owner, databaseId } = await fixture([
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'email', name: 'Email', type: 'email' },
  ]);
  const formId = await owner.mutation(api.databaseForms.save, {
    databaseId,
    name: 'Contact',
    fields: [{ propertyId: 'title', label: 'Your name', help: '', required: true }],
    defaults: {},
    thankYou: 'Thanks',
  });
  await owner.mutation(api.databaseForms.publish, { databaseId, formId, enabled: true });
  const token = (await owner.query(api.databaseForms.list, { databaseId }))[0].token!;
  const post = (forged: string, address = '198.51.100.7') =>
    t.withClient(address).fetch(`/api/forms/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-vercel-forwarded-for': forged },
      body: JSON.stringify({ title: 'Spam' }),
    });
  // The address's bucket refills a turn every six seconds: hold the clock still while it is used up.
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  for (let i = 0; i < 10; i++) expect((await post(`203.0.113.${i}`)).status).toBe(200);
  expect((await post('203.0.113.99')).status).toBe(429);
  expect((await post('203.0.113.99', '198.51.100.8')).status).toBe(200);
});

test('a schema save that changes nothing a formula reads leaves the rows alone', async () => {
  const properties: Property[] = [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'notes', name: 'Notes', type: 'text' },
    {
      id: 'shout',
      name: 'Shout',
      type: 'formula',
      settings: { formula: { expression: 'upper(prop("Name"))', resultType: 'text' } },
    },
  ];
  const { t, owner, databaseId } = await fixture(properties);
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: Array.from({ length: 20 }, (_, i) => ({ title: `Row ${i}` })),
  });
  const { database } = await owner.query(api.databases.get, { databaseId });
  t.notices.length = 0;
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: database.properties.map((p: Property) =>
      p.id === 'notes' ? { ...p, settings: { ...p.settings, hideWhenEmpty: false } } : p,
    ),
  });
  expect(t.notices.some((n) => ids.some((id: string) => n.tables.includes(`databaseRow:${id}`)))).toBe(false);
  // A change a formula reads still refreshes it.
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: database.properties.map((p: Property) =>
      p.id === 'shout' ? { ...p, settings: { formula: { expression: 'lower(prop("Name"))', resultType: 'text' } } } : p,
    ),
  });
  expect((await owner.query(api.databases.row, { databaseId, rowId: ids[0] }))!.values.shout).toBe('row 0');
});

test('percent values show without float noise', () => {
  const percent: Property = { id: 'p', name: 'Rate', type: 'number', settings: { format: 'percent' } };
  expect(displayValue(0.29, percent)).toBe('29%');
  expect(displayValue(0.07, percent)).toBe('7%');
  expect(displayValue(0.125, percent)).toBe('12.5%');
  expect(displayValue(0.1 + 0.2, percent)).toBe('30%');
});

test('CSV export then import gives back the same values', () => {
  const properties: Property[] = [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'amount', name: 'Amount', type: 'number' },
    { id: 'rate', name: 'Rate', type: 'number', settings: { format: 'percent' } },
    { id: 'fee', name: 'Fee', type: 'number', settings: { format: 'currency', currency: '₹' } },
    { id: 'big', name: 'Big', type: 'number', settings: { format: 'comma' } },
    { id: 'done', name: 'Done', type: 'checkbox' },
    { id: 'when', name: 'When', type: 'date' },
    { id: 'phone', name: 'Phone', type: 'phone' },
    { id: 'notes', name: 'Notes', type: 'text' },
    {
      id: 'stage',
      name: 'Stage',
      type: 'select',
      settings: { options: [{ id: 'o1', name: 'Won', color: 'green' }] },
    },
    {
      id: 'tags',
      name: 'Tags',
      type: 'multi_select',
      settings: {
        options: [
          { id: 't1', name: 'Hot', color: 'red' },
          { id: 't2', name: 'Big deal', color: 'red' },
        ],
      },
    },
    { id: 'owner', name: 'Owner', type: 'person' },
  ];
  const members = [
    { id: 'm1', name: 'Asha Rao' },
    { id: 'm2', name: 'Ben' },
  ];
  const rows: Values[] = [
    {
      title: 'Acme',
      amount: -5,
      rate: 0.29,
      fee: -1234.5,
      big: 1234567,
      done: true,
      when: { start: '2026-10-10', end: '2026-10-12' },
      phone: '+91 98765 43210',
      notes: '=SUM(A1)',
      stage: 'o1',
      tags: ['t1', 't2'],
      owner: ['m1', 'm2'],
    },
    {
      title: 'Blank',
      amount: null,
      rate: null,
      fee: null,
      big: null,
      done: false,
      when: null,
      phone: null,
      notes: null,
      stage: null,
      tags: [],
      owner: [],
    },
  ];
  const text = Papa.unparse(
    {
      fields: properties.map((p) => p.name),
      data: rows.map((row) => properties.map((p) => csvCell(row[p.id], p, members))),
    },
    { escapeFormulae: true },
  );
  const parsed = readCsv(text);
  const back = parsed.records.map((record) => csvValues(record, properties, members));
  const normal = (values: Values) =>
    Object.fromEntries(
      Object.entries(values).map(([k, v]) => [k, Array.isArray(v) && !v.length ? null : v === false ? null : v]),
    );
  expect(back.map(normal)).toEqual(rows.map(normal));
});

test('moving a card on a person board keeps the other assignees', () => {
  const owner: Property = { id: 'owner', name: 'Owner', type: 'person' };
  const row = (id: string, people: string[], order: number) => ({ _id: id, order, values: { owner: people } }) as never;
  const card = row('r1', ['asha', 'ben'], 1024);
  const peers = [card, row('r2', ['asha'], 2048)];
  expect(boardMove(card, peers[1], peers, owner, 'asha').values.owner).toEqual(['asha', 'ben']);
  expect(boardMove(card, undefined, [], owner, 'chen').values.owner).toEqual(['chen', 'ben']);
  expect(boardMove(card, undefined, [], owner, 'ben').values.owner).toEqual(['ben']);
  expect(boardMove(card, undefined, [], owner, null).values.owner).toEqual([]);
});
