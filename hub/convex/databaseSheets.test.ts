import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';
import { createTools } from '../public/agent/atlas-tools.mjs';
import { PRIVATE_SHEET } from '../server/googleSheets';
import type { Property } from '../shared/databases';

const link = 'https://docs.google.com/spreadsheets/d/test_sheet/edit#gid=7';
const properties: Property[] = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'amount', name: 'Amount', type: 'number' },
];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
async function fixture() {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Sheets' });
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Leads', properties });
  const { id: keyId, key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Device' });
  const tokenHash = await sha256(key);
  let csv = 'Name,Amount,Unknown\nAcme,25,a@example.com\nBee,40,b@example.com';
  const fetcher = vi
    .fn()
    .mockImplementation(() => Promise.resolve(new Response(csv, { headers: { 'content-type': 'text/csv' } })));
  vi.stubGlobal('fetch', fetcher);
  const request = { database, sheet_link: link, key_property: 'Name' };
  const call = async (args: Record<string, unknown> = {}, agent = 'codex@test') => {
    const reply = await t.action(internal.agentDispatch.dispatch, {
      tokenHash,
      agent,
      action: 'db_import_sheet',
      args: { ...request, ...args },
    });
    return reply as any;
  };
  const rows = async () =>
    (await owner.query(api.databases.view, { databaseId: database, request: { limit: 500 } })).rows;
  return {
    t,
    owner,
    workspaceId,
    database,
    keyId,
    tokenHash,
    key,
    fetcher,
    request,
    call,
    rows,
    source: (text: string) => {
      csv = text;
    },
  };
}
test('agent dispatch maps headers, reports unknown columns and upserts re-imports without changing no-op rows', async () => {
  const f = await fixture();
  const tool = createTools().find((tool) => tool.name === 'db_import_sheet')!;
  expect(tool).toMatchObject({ action: 'db_import_sheet', readOnly: false });
  expect(tool.inputSchema.required).toEqual(['database', 'sheet_link']);
  const first = (await f.call()).result;
  expect(first).toMatchObject({ added: 2, updated: 0, count: 2, unknownColumns: ['Unknown'], cursor: null });
  const original = (await f.rows())[0];
  expect((await f.call()).result).toMatchObject({ added: 0, updated: 0, count: 0 });
  expect((await f.rows())[0].editedAt).toBe(original.editedAt);
  f.source('Name,Amount\nAcme,75\nBee,40');
  expect((await f.call()).result).toMatchObject({ added: 0, updated: 1, count: 1 });
  expect((await f.rows()).map((r: any) => r.values.amount)).toEqual([75, 40]);
  expect((await f.owner.query(api.databases.get, { databaseId: f.database })).database.properties).toHaveLength(2);
  const explicit = (await f.call({ create_properties: true })).result;
  expect(explicit.createdProperties).toEqual([]);
});
test('new properties are inferred only with explicit creation and dry-run never changes schema or rows', async () => {
  const f = await fixture();
  const preview = (await f.call({ create_properties: true, dry_run: true })).result;
  expect(preview).toMatchObject({ dryRun: true, count: 2, createdProperties: ['Unknown'] });
  expect(await f.rows()).toHaveLength(0);
  expect((await f.owner.query(api.databases.get, { databaseId: f.database })).database.properties).toHaveLength(2);
  const result = (await f.call({ create_properties: true, confirmation: preview.confirmation })).result;
  expect(result).toMatchObject({ added: 2, dryRun: false, createdProperties: ['Unknown'] });
  const property = (await f.owner.query(api.databases.get, { databaseId: f.database })).database.properties.find(
    (p: Property) => p.name === 'Unknown',
  )!;
  expect(property.type).toBe('email');
  expect((await f.rows())[0].values[property.id]).toBe('a@example.com');
  expect((await f.call({ create_properties: true })).result).toMatchObject({ count: 0, createdProperties: [] });
});
test('above 50 changed rows previews each 500-row page, keeps an undo batch and rejects source changes between pages', async () => {
  const f = await fixture();
  f.source(`Name,Amount\n${Array.from({ length: 551 }, (_, i) => `Lead ${i},${i}`).join('\n')}`);
  const preview = (await f.call({ batch_id: 'sheet-batch' })).result;
  expect(preview).toMatchObject({ dryRun: true, count: 500, processed: 500, totalMatched: 551 });
  expect(await f.rows()).toHaveLength(0);
  const first = (await f.call({ batch_id: 'sheet-batch', confirmation: preview.confirmation })).result;
  expect(first).toMatchObject({ added: 500, dryRun: false, batchId: 'sheet-batch', cursor: preview.cursor });
  const request = { cursor: first.cursor, batch_id: first.batchId };
  f.source('Name,Amount\nChanged,99');
  expect(await f.call(request)).toMatchObject({ error: { code: 'conflict' } });
  f.source(`Name,Amount\n${Array.from({ length: 551 }, (_, i) => `Lead ${i},${i}`).join('\n')}`);
  const lastPreview = (await f.call(request)).result;
  expect(lastPreview).toMatchObject({ dryRun: true, count: 51, processed: 51, cursor: null });
  expect((await f.call({ ...request, confirmation: lastPreview.confirmation })).result).toMatchObject({
    added: 51,
    cursor: null,
  });
  expect((await f.owner.query(api.databases.get, { databaseId: f.database })).database.rowCount).toBe(551);
  const changes = await f.t.run((ctx) =>
    ctx.db
      .query('databaseChanges')
      .withIndex('by_databaseId_and_batchId', (q) => q.eq('databaseId', f.database).eq('batchId', 'sheet-batch'))
      .take(2000),
  );
  expect(new Set(changes.filter((c) => c.propertyId === '__created').map((c) => c.rowId)).size).toBe(551);
}, 60_000);
test('one import undo batch restores upserts and archives additions', async () => {
  const f = await fixture();
  await f.owner.mutation(api.databases.rowsAdd, { databaseId: f.database, rows: [{ title: 'Acme', amount: 100 }] });
  const imported = (await f.call()).result;
  expect(imported).toMatchObject({ updated: 1, added: 1 });
  const undo = await f.owner.mutation(api.databases.undo, {
    databaseId: f.database,
    batchId: imported.batchId,
    undoId: 'sheet-undo',
  });
  expect(undo.cursor).toBeNull();
  expect((await f.rows()).map((row) => row.values)).toEqual([{ title: 'Acme', amount: 100 }]);
});
test('exactly 50 changed rows apply directly and duplicate keys coalesce consistently', async () => {
  const f = await fixture();
  f.source(`Name,Amount\n${Array.from({ length: 50 }, (_, i) => `Lead ${i},${i}`).join('\n')}\nLead 0,99`);
  expect((await f.call()).result).toMatchObject({ count: 50, added: 50, processed: 51, dryRun: false });
  expect((await f.rows())[0].values.amount).toBe(99);
});
test('malformed CSV and unmatched headers return clear bad requests without writes', async () => {
  const f = await fixture();
  f.source('Name,Amount\n"unterminated');
  expect(await f.call()).toMatchObject({ error: { code: 'bad_request', message: expect.stringContaining('CSV') } });
  f.source('Name,Amount\nAcme,wrong');
  expect(await f.call()).toMatchObject({ error: { code: 'bad_request' } });
  f.source('Unknown\nAcme');
  expect(await f.call()).toMatchObject({
    error: { code: 'bad_request', message: expect.stringContaining('Unknown columns: Unknown') },
  });
  expect(await f.rows()).toHaveLength(0);
});
test('confirmation binds caller, source, schema, target state and expiry, and is consumed only once', async () => {
  const f = await fixture();
  const preview = (await f.call({ dry_run: true })).result;
  expect(await f.call({ confirmation: preview.confirmation }, 'claude-code@test')).toMatchObject({
    error: { code: 'conflict' },
  });
  f.source('Name,Amount\nAcme,26');
  expect(await f.call({ confirmation: preview.confirmation })).toMatchObject({ error: { code: 'conflict' } });
  f.source('Name,Amount,Unknown\nAcme,25,a@example.com\nBee,40,b@example.com');
  await f.owner.mutation(api.databases.properties, {
    databaseId: f.database,
    properties: [...properties, { id: 'notes', name: 'Notes', type: 'text' }],
  });
  expect(await f.call({ confirmation: preview.confirmation })).toMatchObject({ error: { code: 'conflict' } });
  const fresh = (await f.call({ dry_run: true })).result;
  await f.owner.mutation(api.databases.rowsAdd, { databaseId: f.database, rows: [{ title: 'Acme', amount: 100 }] });
  expect(await f.call({ confirmation: fresh.confirmation })).toMatchObject({ error: { code: 'conflict' } });
  const expired = (await f.call({ dry_run: true })).result;
  await f.t.run((ctx) => ctx.db.patch('databaseConfirmations', expired.confirmation, { expiresAt: 0 }));
  expect(await f.call({ confirmation: expired.confirmation })).toMatchObject({ error: { code: 'conflict' } });
  const current = (await f.call({ dry_run: true })).result;
  expect((await f.call({ confirmation: current.confirmation })).result.updated).toBe(1);
  expect(await f.call({ confirmation: current.confirmation })).toMatchObject({ error: { code: 'conflict' } });
});
test('UI fetch requires edit access, agent keys can be denied, and access is checked again after fetch', async () => {
  const f = await fixture();
  const viewer = await signIn(f.t, 'Viewer');
  await f.t.run(async (ctx) => {
    const user = await ctx.db
      .query('users')
      .withIndex('by_tokenIdentifier', (q) => q.eq('tokenIdentifier', 'test|Viewer'))
      .unique();
    const memberId = await ctx.db.insert('members', {
      workspaceId: f.workspaceId,
      userId: user!._id,
      name: 'Viewer',
      kind: 'human',
      role: 'member',
    });
    await ctx.db.insert('grants', {
      workspaceId: f.workspaceId,
      memberId,
      perms: { docs: 'view', chat: 'none', issues: 'none', boards: 'none', agents: 'none' },
    });
  });
  await expect(viewer.action(api.databaseSheets.load, { databaseId: f.database, link })).rejects.toThrow(/edit/);
  expect(f.fetcher).not.toHaveBeenCalled();
  const denied = await f.owner.mutation(api.keys.create, {
    workspaceId: f.workspaceId,
    label: 'Viewer key',
    perms: { docs: 'view', chat: 'none', issues: 'none', boards: 'none', agents: 'none' },
  });
  expect(
    await f.t.action(internal.agentDispatch.dispatch, {
      tokenHash: await sha256(denied.key),
      agent: 'viewer@test',
      action: 'db_import_sheet',
      args: f.request,
    }),
  ).toMatchObject({ error: { code: 'forbidden' } });
  expect(f.fetcher).not.toHaveBeenCalled();
  f.fetcher.mockImplementationOnce(async () => {
    await f.t.run((ctx) => ctx.db.patch('apiKeys', f.keyId, { revoked: true }));
    return new Response('Name,Amount\nAcme,25');
  });
  expect(await f.call()).toMatchObject({ error: { code: 'unauthorized' } });
  expect(await f.rows()).toHaveLength(0);
});
test('per-member fetch budget is persistent and shared across target databases and OAuth/browser calls', async () => {
  const f = await fixture();
  const other = await f.owner.mutation(api.databases.create, { workspaceId: f.workspaceId, name: 'Other' });
  // The budget refills a fetch every three seconds: hold the clock still while it is used up.
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  for (let i = 0; i < 20; i++)
    await f.owner.action(api.databaseSheets.load, { databaseId: i % 2 ? other : f.database, link });
  await expect(f.owner.action(api.databaseSheets.load, { databaseId: f.database, link })).rejects.toThrow(
    /Too many sheet requests/,
  );
  expect(f.fetcher).toHaveBeenCalledTimes(20);
});
test('private-sheet failure reaches agent API and UI with the same clear instructions', async () => {
  const f = await fixture();
  f.fetcher.mockImplementation(() => Promise.resolve(new Response(null, { status: 403 })));
  expect(await f.call()).toMatchObject({ error: { code: 'forbidden', message: PRIVATE_SHEET }, status: 403 });
  await expect(f.owner.action(api.databaseSheets.load, { databaseId: f.database, link })).rejects.toThrow(
    PRIVATE_SHEET,
  );
});
test('private folders and grants are rechecked before a confirmed import', async () => {
  const f = await fixture();
  const projectId = await f.owner.mutation(api.projects.create, { workspaceId: f.workspaceId, name: 'Sales' });
  const folderId = await f.owner.mutation(api.folders.create, { projectId, name: 'Private' });
  const hidden = await f.owner.mutation(api.databases.create, {
    workspaceId: f.workspaceId,
    projectId,
    folderId,
    name: 'Restricted',
    properties,
  });
  const preview = (await f.call({ database: hidden, dry_run: true })).result;
  expect(preview.dryRun).toBe(true);
  await f.owner.mutation(api.folders.setAccess, { folderId, members: [] });
  f.fetcher.mockClear();
  expect(await f.call({ database: hidden, confirmation: preview.confirmation })).toMatchObject({
    error: { code: 'not_found' },
  });
  expect(f.fetcher).not.toHaveBeenCalled();
  expect((await f.owner.query(api.databases.get, { databaseId: hidden })).database.rowCount).toBe(0);
});
test('a confirmation binds resolved relation IDs rather than a mutable row title', async () => {
  const f = await fixture();
  const target = await f.owner.mutation(api.databases.create, { workspaceId: f.workspaceId, name: 'Companies' });
  const original = await f.owner.mutation(api.databases.rowsAdd, { databaseId: target, rows: [{ title: 'Acme' }] });
  await f.owner.mutation(api.databases.properties, {
    databaseId: f.database,
    properties: [
      ...properties,
      {
        id: 'company',
        name: 'Company',
        type: 'relation',
        settings: { relation: { databaseId: target, twoWay: false } },
      },
    ],
  });
  f.source('Name,Amount,Company\nLead,25,Acme');
  const preview = (await f.call({ dry_run: true })).result;
  await f.owner.mutation(api.databases.rowsUpdate, {
    databaseId: target,
    edits: [{ rowId: original.ids[0], values: { title: 'Renamed' } }],
  });
  await f.owner.mutation(api.databases.rowsAdd, { databaseId: target, rows: [{ title: 'Acme' }] });
  expect(await f.call({ confirmation: preview.confirmation })).toMatchObject({ error: { code: 'conflict' } });
  expect(await f.rows()).toHaveLength(0);
});
test('OAuth write scope is required and revoked grants cannot finish a fetched import', async () => {
  vi.stubEnv('ATLAS_PUBLIC_URL', 'https://atlas.test');
  const f = await fixture();
  const remote = await f.t.run(async (ctx) => {
    const member = await ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', f.workspaceId).eq('kind', 'human'))
      .first();
    const grant = await ctx.db.insert('mcpGrants', {
      clientId: 'test-client',
      userId: member!.userId!,
      memberId: member!._id,
      workspaceId: f.workspaceId,
      scope: 'read',
      resource: 'https://atlas.test/api/mcp',
      createdAt: Date.now(),
    });
    const tokenHash = await sha256('test-oauth-token');
    await ctx.db.insert('mcpTokens', {
      tokenHash,
      grantId: grant,
      kind: 'access',
      family: 'test-family',
      expiresAt: Date.now() + 60_000,
    });
    return { tokenHash, grant };
  });
  const call = () => f.t.action(internal.databaseSheets.call, { mcpTokenHash: remote.tokenHash, args: f.request });
  await expect(call()).rejects.toThrow(/write scope/);
  expect(f.fetcher).not.toHaveBeenCalled();
  await f.t.run((ctx) => ctx.db.patch('mcpGrants', remote.grant, { scope: 'write' }));
  expect(await call()).toMatchObject({ added: 2 });
  f.fetcher.mockImplementationOnce(async () => {
    await f.t.run((ctx) => ctx.db.patch('mcpGrants', remote.grant, { revokedAt: Date.now() }));
    return new Response('Name,Amount\nAcme,100');
  });
  await expect(call()).rejects.toThrow(/invalid or expired/);
  expect((await f.rows())[0].values.amount).toBe(25);
});
