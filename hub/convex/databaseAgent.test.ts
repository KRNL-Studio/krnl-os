import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';
import { createTools } from '../public/agent/atlas-tools.mjs';
import type { Property } from '../shared/databases';

const properties: Property[] = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'amount', name: 'Amount', type: 'number' },
  { id: 'notes', name: 'Notes', type: 'text' },
  {
    id: 'status',
    name: 'Status',
    type: 'select',
    settings: {
      options: [
        { id: 'new', name: 'New', color: 'blue' },
        { id: 'done', name: 'Done', color: 'green' },
      ],
    },
  },
];
afterEach(() => vi.unstubAllEnvs());
async function fixture() {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (action: string, args: Record<string, unknown> = {}, agent = 'codex@test') =>
    t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  await call('checkin');
  const database = (await call('db_create', { name: 'Leads', properties })).id;
  const read = async (action: string, args: Record<string, unknown> = {}) =>
    (await t.query(internal.agentApi.read, { tokenHash, agent: 'codex@test', action, args })).result as any;
  return { t, owner, workspaceId, database, call, read, tokenHash };
}
test('agent HTTP and catalog expose typed databases, compact paging and guarded live rich row pages', async () => {
  const { t, owner, database, call, read } = await fixture();
  expect(
    createTools()
      .filter((tool) => tool.name.startsWith('db_'))
      .map((tool) => tool.name),
  ).toHaveLength(32);
  expect(createTools().find((tool) => tool.name === 'db_row_page')!.readOnly).toBe(false);
  const templateId = await owner.mutation(api.databaseTemplates.save, {
    databaseId: database,
    name: 'Agent lead',
    values: { notes: 'From template', amount: 30 },
  });
  const formId = await owner.mutation(api.databaseForms.save, {
    databaseId: database,
    name: 'Website',
    fields: [{ propertyId: 'title', label: 'Name', help: '', required: true }],
    defaults: {},
    thankYou: 'Thanks',
  });
  expect((await read('db_templates', { database }))[0]).toMatchObject({
    id: templateId,
    name: 'Agent lead',
    default: false,
  });
  expect((await read('db_forms', { database }))[0]).toMatchObject({ id: formId, name: 'Website', public: false });
  await expect(call('db_form_publish', { database, form: formId, enabled: true })).rejects.toThrow();
  expect((await read('db_list'))[0]).toMatchObject({ id: database, rowCount: 0 });
  const { ids } = await call('db_rows_add', {
    database,
    rows: [
      { Name: 'Acme', Amount: '25', Status: 'New', Notes: 'quoted' },
      { Name: 'Bee', Amount: 100, Status: 'Done' },
    ],
  });
  const request = { database, sorts: [{ property: 'Amount', direction: 'asc' }], totals: { Amount: 'sum' }, limit: 1 };
  const first = await read('db_query', request);
  expect(first.rows[0]).toMatchObject({ id: ids[0], values: { Name: 'Acme', Amount: 25, Status: 'New' } });
  expect(first.aggregates.Amount).toBe(125);
  expect((await read('db_query', { ...request, cursor: first.cursor })).rows[0].values.Name).toBe('Bee');
  expect(
    (await read('db_query', { database, filters: { property: 'Status', op: 'equals', value: 'New' } })).total,
  ).toBe(1);
  await expect(call('db_rows_add', { database, rows: [{ Amount: 'bad' }] })).rejects.toThrow();
  const page = await read('db_row_page', { database, row: ids[0] });
  expect(page).toMatchObject({ pageId: null, revision: 0 });
  await expect(read('db_row_page', { database, row: ids[0], markdown: 'read cannot write' })).rejects.toThrow(
    /not a read/,
  );
  await expect(call('db_row_page', { database, row: ids[0], markdown: 'unguarded' })).rejects.toThrow(/Read the page/);
  const result = await call('db_row_page', {
    database,
    row: ids[0],
    markdown: '## Call\n\nAn exact quote.',
    expectedRevision: 0,
  });
  expect(result.revision).toBeGreaterThan(0);
  const live = await read('db_row_page', { database, row: ids[0] });
  expect(live.markdown).toContain('An exact quote.');
  expect(live.blocks[0].type).toBe('heading');
  await expect(
    call('db_row_page', { database, row: ids[0], markdown: 'stale', expectedRevision: 0 }),
  ).rejects.toThrow();
  await call('db_row_page', {
    database,
    row: ids[0],
    blocks: [{ id: 'rich', type: 'paragraph', content: [{ type: 'text', text: 'Bold note', styles: { bold: true } }] }],
    mode: 'append',
  });
  expect(JSON.stringify((await read('db_row_page', { database, row: ids[0] })).blocks)).toContain('"bold":true');
  const added = await call('db_property_add', { database, property: { name: 'Email', type: 'email' } });
  expect((await read('db_schema', { database })).properties.some((p: Property) => p.id === added.id)).toBe(true);
  const key = await owner.mutation(api.keys.create, {
    workspaceId: (await t.run((ctx) => ctx.db.get('databases', database)))!.workspaceId,
    label: 'HTTP fixture',
  });
  const reply = await t.fetch('/api/agent', {
    method: 'POST',
    headers: { 'authorization': `Bearer ${key.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      agent: 'http@test',
      action: 'db_row_page',
      args: { database, row: ids[1], markdown: 'HTTP append', mode: 'append' },
    }),
  });
  expect(reply.status).toBe(200);
  expect((await read('db_row_page', { database, row: ids[1] })).markdown).toContain('HTTP append');
});
test('bulk previews bind exact values, schema, caller and row state, expire, consume once and undo as one batch', async () => {
  const { t, owner, database, call, read } = await fixture();
  const { ids } = await call('db_rows_add', {
    database,
    rows: Array.from({ length: 60 }, (_, i) => ({ Name: `Lead ${i}`, Amount: i })),
  });
  const update = { database, filters: { property: 'Amount', op: 'gte', value: 0 }, values: { Status: 'Done' } };
  const preview = await call('db_rows_update', update);
  expect(preview).toMatchObject({ dryRun: true, count: 60, totalMatched: 60 });
  expect(
    (await read('db_query', { database, filters: { property: 'Status', op: 'equals', value: 'Done' } })).total,
  ).toBe(0);
  await expect(
    call('db_rows_update', { ...update, confirmation: preview.confirmation, values: { Amount: 500 } }),
  ).rejects.toThrow(/exact update/);
  await call('checkin', {}, 'claude-code@test');
  await expect(call('db_rows_update', { ...update, confirmation: preview.confirmation }, 'claude-code@test')).rejects.toThrow(
    /exact update/,
  );
  await owner.mutation(api.databases.rowsUpdate, {
    databaseId: database,
    edits: [{ rowId: ids[0], values: { notes: 'Later edit' } }],
  });
  await expect(call('db_rows_update', { ...update, confirmation: preview.confirmation })).rejects.toThrow(
    /Rows changed/,
  );
  const fresh = await call('db_rows_update', update);
  const applied = await call('db_rows_update', { ...update, confirmation: fresh.confirmation });
  expect(applied.updated).toBe(60);
  await expect(call('db_rows_update', { ...update, confirmation: fresh.confirmation })).rejects.toThrow();
  expect(
    (await owner.mutation(api.databases.undo, { databaseId: database, batchId: applied.batchId, undoId: 'agent-undo' }))
      .restored,
  ).toBe(60);
  const expiring = await call('db_rows_update', update);
  await t.run((ctx) => ctx.db.patch('databaseConfirmations', expiring.confirmation, { expiresAt: 0 }));
  await expect(call('db_rows_update', { ...update, confirmation: expiring.confirmation })).rejects.toThrow();
  const other = (await call('db_create', { name: 'Other', properties })).id;
  await expect(
    call('db_rows_update', { database: other, row_ids: [ids[0]], values: { Name: 'Stolen' } }),
  ).rejects.toThrow(/unavailable/);
  const current = await call('db_rows_update', update);
  await call('db_property_add', { database, property: { name: 'Phone', type: 'phone' } });
  await expect(call('db_rows_update', { ...update, confirmation: current.confirmation })).rejects.toThrow(
    /exact update/,
  );
});
test('row title, text and page body search use canonical row routes and current private-folder access', async () => {
  const { owner, workspaceId, database, call } = await fixture();
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Sales' });
  const privateFolder = await owner.mutation(api.folders.create, { projectId, name: 'Private' });
  const privateDb = await owner.mutation(api.databases.create, {
    workspaceId,
    projectId,
    folderId: privateFolder,
    name: 'Private leads',
    properties,
  });
  const { ids: hidden } = await owner.mutation(api.databases.rowsAdd, {
    databaseId: privateDb,
    rows: [{ title: 'Cobalt secret', notes: 'quoted invoice' }],
  });
  const { ids } = await call('db_rows_add', { database, rows: [{ Name: 'Cobalt public', Notes: 'quoted invoice' }] });
  await call('db_row_page', { database, row: ids[0], markdown: 'Riverboat quote in the page body', mode: 'append' });
  const search = (q: string, project?: string) =>
    owner.query(api.knowledge.search, {
      workspaceId,
      q,
      ...(project ? { projectId: project as never } : { workspace: true }),
      type: 'row',
      paginationOpts: { numItems: 30, cursor: null },
    });
  expect((await search('cobalt quot')).page.map((h: any) => h.id).sort()).toEqual([...ids, ...hidden].sort());
  const hit = (await search('river')).page[0];
  expect(hit).toMatchObject({ type: 'row', id: ids[0] });
  expect(hit.url).toBe(`/w/${workspaceId}/databases/${database}/rows/${ids[0]}`);
  expect((await owner.query(api.search.all, { workspaceId, q: 'river' })).find((h) => h.kind === 'row')!.url).toBe(
    hit.url,
  );
  expect((await search('cobalt', projectId)).page.map((h: any) => h.id)).toEqual(hidden);
  const all = await call('knowledge_search', { query: 'river' });
  expect(all.results.filter((h: any) => h.id === ids[0])).toHaveLength(1);
  expect((await call('knowledge_fetch', { id: `row:${ids[0]}` })).text).toContain('Riverboat quote');
  const agent = (await owner.query(api.members.list, { workspaceId })).find(
    (m) => m.member.name === 'codex@test',
  )!.member;
  await owner.mutation(api.folders.setAccess, { folderId: privateFolder, members: [] });
  await expect(call('db_schema', { database: privateDb })).rejects.toThrow();
  expect((await call('knowledge_search', { query: 'cobalt' })).results.map((h: any) => h.id)).toEqual(ids);
  await owner.mutation(api.members.remove, { memberId: agent._id });
  await expect(call('db_query', { database })).rejects.toThrow();
});

test('agents and CSV maps resolve relation titles, return computed values and preserve archive links', async () => {
  const { t, owner, database, call, read, tokenHash } = await fixture();
  const dispatch = async (action: string, args: Record<string, unknown>) => {
    const reply = await t.action(internal.agentDispatch.dispatch, { tokenHash, agent: 'codex@test', action, args });
    if ('error' in reply) throw new Error(reply.error.message);
    return reply.result as any;
  };
  const target = (
    await call('db_create', {
      name: 'Invoices',
      properties: [
        { id: 'title', name: 'Name', type: 'title' },
        { id: 'amount', name: 'Amount', type: 'number' },
      ],
    })
  ).id;
  const invoices = await call('db_rows_add', {
    database: target,
    rows: [
      { Name: 'Invoice A', Amount: 4 },
      { Name: 'Invoice B', Amount: 6 },
    ],
  });
  const relation = await call('db_property_add', {
    database,
    property: { id: 'rel', name: 'Invoices', type: 'relation', settings: { relation: { databaseId: target } } },
  });
  expect(relation.settings.relation.pairedPropertyId).toBeTruthy();
  await call('db_property_add', {
    database,
    property: {
      id: 'total',
      name: 'Total',
      type: 'rollup',
      settings: { rollup: { relationId: 'rel', propertyId: 'amount', operation: 'sum' } },
    },
  });
  await call('db_property_add', {
    database,
    property: {
      id: 'score',
      name: 'Score',
      type: 'formula',
      settings: { formula: { expression: 'prop("Total") * 2', resultType: 'number' } },
    },
  });
  const { csvValues } = await import('../shared/databaseCsv');
  const csv = csvValues(['CSV lead', 'Invoice A, Invoice B'], [{ id: 'title', name: 'Name', type: 'title' }, relation]);
  const imported = await owner.mutation(api.databases.rowsAdd, { databaseId: database, rows: [csv] });
  const result = await read('db_query', {
    database,
    filters: { property: 'Invoices', op: 'contains', value: 'Invoice A' },
  });
  expect(result.rows[0].values).toMatchObject({ Invoices: invoices.ids, Total: 10, Score: 20 });
  expect(result.rows[0].relations.Invoices.rows.map((r: any) => r.title)).toEqual(['Invoice A', 'Invoice B']);
  expect((await dispatch('db_query', { database })).rows[0].values).toMatchObject({ Total: 10, Score: 20 });
  expect(
    (await dispatch('db_rows_update', { database, row_ids: imported.ids, values: { Invoices: ['Invoice B'] } }))
      .updated,
  ).toBe(1);
  expect((await read('db_query', { database })).rows[0].values.Total).toBe(6);
  expect(
    (
      await dispatch('db_row_page', {
        database,
        row: imported.ids[0],
        markdown: 'Shared dispatch append',
        mode: 'append',
      })
    ).pageId,
  ).toBeTruthy();
  expect((await dispatch('db_row_page', { database, row: imported.ids[0] })).markdown).toContain(
    'Shared dispatch append',
  );
  const sourceArchive = await owner.query(api.databaseExport.archivePage, { databaseId: database });
  const targetArchive = await owner.query(api.databaseExport.archivePage, { databaseId: target });
  expect(sourceArchive.rows[0].values.rel).toEqual([invoices.ids[1]]);
  expect(
    targetArchive.rows.find((r: any) => r._id === invoices.ids[1])!.values[relation.settings.relation.pairedPropertyId],
  ).toEqual(imported.ids);
  expect(sourceArchive.database!.properties.find((p: Property) => p.id === 'rel')!.settings!.relation!.databaseId).toBe(
    targetArchive.database!._id,
  );
  await expect(call('db_rows_add', { database, rows: [{ Name: 'Bad', Total: 99 }] })).rejects.toThrow();
});

test('bulk confirmations bind resolved relation ids even if a title later refers to a different row', async () => {
  const { owner, database, call, read } = await fixture();
  const target = (await call('db_create', { name: 'Companies' })).id;
  const original = await call('db_rows_add', { database: target, rows: [{ Name: 'Acme' }] });
  await call('db_property_add', {
    database,
    property: { id: 'company', name: 'Company', type: 'relation', settings: { relation: { databaseId: target } } },
  });
  const sources = await call('db_rows_add', {
    database,
    rows: Array.from({ length: 60 }, (_, i) => ({ Name: `Lead ${i}` })),
  });
  const request = { database, row_ids: sources.ids, values: { Company: ['Acme'] } };
  const preview = await call('db_rows_update', request);
  expect(preview.count).toBe(60);
  await owner.mutation(api.databases.rowsUpdate, {
    databaseId: target,
    edits: [{ rowId: original.ids[0], values: { title: 'Renamed' } }],
  });
  await call('db_rows_add', { database: target, rows: [{ Name: 'Acme' }] });
  await expect(call('db_rows_update', { ...request, confirmation: preview.confirmation })).rejects.toThrow(
    'Preview this exact update',
  );
  expect((await read('db_query', { database })).rows.every((row: any) => row.values.Company === null)).toBe(true);
});
test('agent template creation uses defaults, explicit overrides and the same ACL; remote catalog lists templates/forms as reads', async () => {
  const { owner, database, call, read } = await fixture();
  const templateId = await owner.mutation(api.databaseTemplates.save, {
    databaseId: database,
    name: 'Inbound',
    values: { status: 'new', amount: 20 },
  });
  await owner.mutation(api.databaseTemplates.configure, { databaseId: database, defaultId: templateId });
  const { ids } = await call('db_rows_add', {
    database,
    template: 'Inbound',
    rows: [{ Name: 'Agent lead', Amount: 40 }],
  });
  expect((await read('db_query', { database })).rows[0]).toMatchObject({
    id: ids[0],
    values: { Name: 'Agent lead', Amount: 40, Status: 'New' },
  });
  await expect(call('db_rows_add', { database, template: 'Missing', rows: [{}] })).rejects.toThrow();
  for (const name of ['db_templates', 'db_forms'])
    expect(createTools().find((t) => t.name === name)!.readOnly).toBe(true);
});
test('a large filtered update confirms when the rows are unchanged, even with a read-time formula', async () => {
  const { database, call } = await fixture();
  await call('db_rows_add', {
    database,
    rows: Array.from({ length: 60 }, (_, i) => ({ Name: `Lead ${i}`, Amount: i })),
  });
  await call('db_property_add', {
    database,
    property: {
      id: 'double',
      name: 'Double',
      type: 'formula',
      settings: { formula: { expression: 'prop("Amount") * 2', resultType: 'number' } },
    },
  });
  const update = { database, filters: { property: 'Amount', op: 'gte', value: 0 }, values: { Status: 'Done' } };
  const preview = await call('db_rows_update', update);
  expect(preview).toMatchObject({ dryRun: true, count: 60 });
  const applied = await call('db_rows_update', { ...update, confirmation: preview.confirmation });
  expect(applied.updated).toBe(60);
});
test('a filtered bulk update over several pages cannot change its own sort property', async () => {
  const { database, call } = await fixture();
  await call('db_rows_add', {
    database,
    rows: Array.from({ length: 500 }, (_, i) => ({ Name: `Lead ${i + 1}`, Amount: i + 1 })),
  });
  await call('db_rows_add', { database, rows: [{ Name: 'Lead 501', Amount: 501 }] });
  const sorted = { database, filters: { property: 'Amount', op: 'gte', value: 0 }, sorts: [{ property: 'Amount', direction: 'asc' }] };
  await expect(call('db_rows_update', { ...sorted, values: { Amount: 1000 } })).rejects.toThrow(/sort of more rows/);
  const byStatus = await call('db_rows_update', { ...sorted, values: { Status: 'Done' } });
  expect(byStatus.totalMatched).toBe(501);
  expect(byStatus.cursor).not.toBeNull();
});

test('a CSV export of titles and options that hold commas imports back whole', async () => {
  const { owner, database, call } = await fixture();
  const target = (await call('db_create', { name: 'People', properties: [{ id: 'title', name: 'Name', type: 'title' }] })).id;
  const people = await call('db_rows_add', {
    database: target,
    rows: [{ Name: 'Smith, John' }, { Name: 'Asha' }, { Name: 'Smith' }],
  });
  const relation = await call('db_property_add', {
    database,
    property: { id: 'rel', name: 'Contacts', type: 'relation', settings: { relation: { databaseId: target } } },
  });
  const tags: Property = {
    id: 'tags',
    name: 'Tags',
    type: 'multi_select',
    settings: {
      options: [
        { id: 'big', name: 'Big, urgent', color: 'red' },
        { id: 'new', name: 'New', color: 'blue' },
      ],
    },
  };
  await call('db_property_add', { database, property: tags });
  const { csvCell, csvValues } = await import('../shared/databaseCsv');
  const mapping: Property[] = [{ id: 'title', name: 'Name', type: 'title' }, relation, tags];
  // As the export writes them: titles and option names joined with ", ".
  const cells = ['Lead', 'Smith, John, Asha', csvCell(['big', 'new'], tags, [])];
  expect(cells[2]).toBe('Big, urgent, New');
  const values = csvValues(cells, mapping);
  expect(values.tags).toEqual(['big', 'new']);
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId: database, rows: [values] });
  const archive = await owner.query(api.databaseExport.archivePage, { databaseId: database });
  expect(archive.rows.find((r: any) => r._id === ids[0])!.values.rel).toEqual([people.ids[0], people.ids[1]]);
  // A list where every piece is a title on its own keeps its pieces.
  const pieces = csvValues(['Two', 'Smith, Asha'], mapping.slice(0, 2));
  const two = await owner.mutation(api.databases.rowsAdd, { databaseId: database, rows: [pieces] });
  const again = await owner.query(api.databaseExport.archivePage, { databaseId: database });
  expect(again.rows.find((r: any) => r._id === two.ids[0])!.values.rel).toEqual([people.ids[2], people.ids[1]]);
});
test('agents write plain numbers; ones that read two ways are refused, not guessed (KOB-34)', async () => {
  const { database, call, read } = await fixture();
  const fine = ['25', '1.5', '-3', '.5', '7000', '₹1500.50', '1e3', ' 42 ', '50%'];
  const { ids } = await call('db_rows_add', {
    database,
    rows: fine.map((Amount, i) => ({ Name: `Fine ${i}`, Amount })),
  });
  const stored = (await read('db_query', { database, sorts: [{ property: 'Name', direction: 'asc' }] })).rows.map(
    (row: any) => row.values.Amount,
  );
  expect(stored).toEqual([25, 1.5, -3, 0.5, 7000, 1500.5, 1000, 42, 0.5]);
  expect(ids).toHaveLength(fine.length);
  for (const Amount of ['1,5', '7 000', '1,000', '1,25,000', '1 000.5', '1.2.3', 'abc'])
    await expect(call('db_rows_add', { database, rows: [{ Name: 'Ambiguous', Amount }] }), Amount).rejects.toThrow(
      /plain number/,
    );
  // The refusal says what to write instead, and nothing was stored.
  await expect(call('db_rows_add', { database, rows: [{ Name: 'Ambiguous', Amount: '1,5' }] })).rejects.toThrow(
    /1\.5 or 7000/,
  );
  expect((await read('db_query', { database })).total).toBe(fine.length);
  // Updates and filters read text the same way.
  await expect(call('db_rows_update', { database, row_ids: [ids[0]], values: { Amount: '7 000' } })).rejects.toThrow(
    /plain number/,
  );
  await expect(
    read('db_query', { database, filters: { property: 'Amount', op: 'gt', value: '1,5' } }),
  ).rejects.toThrow(/plain number/);
});

test('agents cannot write a blank title (KOB-34)', async () => {
  const { database, call, read } = await fixture();
  const { ids } = await call('db_rows_add', { database, rows: [{ Name: 'Keep me' }] });
  for (const Name of ['', '   ', '\n'])
    await expect(call('db_rows_add', { database, rows: [{ Name, Amount: 1 }] }), JSON.stringify(Name)).rejects.toThrow(
      /Name is required/,
    );
  await expect(call('db_rows_add', { database, rows: [{ Name: null }] })).rejects.toThrow(/required/);
  await expect(call('db_rows_update', { database, row_ids: [ids[0]], values: { Name: '  ' } })).rejects.toThrow(
    /Name is required/,
  );
  const rows = (await read('db_query', { database })).rows;
  expect(rows.map((row: any) => row.values.Name)).toEqual(['Keep me']);
});

test('db_query groups carry option labels, as the rows do (KOB-34)', async () => {
  const { database, call, read } = await fixture();
  await call('db_rows_add', {
    database,
    rows: [{ Name: 'A', Status: 'New' }, { Name: 'B', Status: 'New' }, { Name: 'C', Status: 'Done' }, { Name: 'D' }],
  });
  const result = await read('db_query', { database, group_by: 'Status' });
  const groups = Object.fromEntries(result.groups.map((g: any) => [String(g.value), g.count]));
  expect(groups).toEqual({ New: 2, Done: 1, null: 1 });
  expect(result.rows.find((row: any) => row.values.Name === 'A').values.Status).toBe('New');
});
