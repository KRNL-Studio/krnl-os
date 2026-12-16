// Full HTTP/OAuth/tool dispatch, with synthetic identities and an isolated Postgres schema.
// Each HTTP request uses the same engine scope as that test’s fixture.
import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from '../convex/_generated/api';
import { setup, signIn } from '../tests/setup';
import { handle } from './handler';
import { MCP_VERSION } from './mcp';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const ORIGIN = 'https://atlas.test';
function fixtureClient(t: ReturnType<typeof setup>) {
  const send = (req: Request) => t.withEngine((root) => handle(req, {
    waitUntil: (work) => { root.background.push(work); },
  }));
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    send(
      new Request(`${ORIGIN}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
    );
  async function rpc(kind: 'query' | 'mutation', path: string, args: unknown) {
    const response = await post('/api/rpc', { calls: [{ kind, path, args }] }, { authorization: 'Bearer dev' });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.results[0].status).toBe('success');
    return body.results[0].value;
  }
  async function mcp(access: string, method: string, params: Record<string, unknown> = {}) {
    return post(
      '/api/mcp',
      {
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MCP_VERSION,
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      },
      {
        'authorization': `Bearer ${access}`,
        'accept': 'application/json, text/event-stream',
        'mcp-protocol-version': MCP_VERSION,
        'mcp-method': method,
        ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
      },
    );
  }
  async function call(access: string, name: string, args: Record<string, unknown>) {
    const response = await mcp(access, 'tools/call', { name, arguments: args });
    expect([200, 403]).toContain(response.status);
    const body = await response.json();
    return body.error
      ? { error: body.error }
      : body.result.isError
        ? { denied: true }
        : JSON.parse(body.result.content[0].text);
  }
  return { send, post, rpc, mcp, call };
}

test('remote HTTP sign-in consent reaches only the live human workspace/folder grants, guards edits and revokes', async () => {
  const db = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(db).hostname))
    throw new Error('MCP integration tests require a disposable loopback database');
  vi.stubEnv('ATLAS_DATABASE_URL', db);
  vi.stubEnv('ATLAS_TOPIC_SECRET', 'mcp-integration-test-only');
  vi.stubEnv('ATLAS_REALTIME', 'off');
  vi.stubEnv('ATLAS_PUBLIC_URL', ORIGIN);
  vi.stubEnv('ATLAS_DEV_AS', 'test|McpGuest');
  vi.stubEnv('VERCEL', undefined);
  const t = setup();
  const { send, post, rpc, mcp, call } = fixtureClient(t);
  expect((await send(new Request(`${ORIGIN}/api/health`))).status).toBe(200);
  const owner = await signIn(t, 'McpOwner');
  const guest = await signIn(t, 'McpGuest');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Allowed workspace' });
  const otherWorkspaceId = await owner.mutation(api.workspaces.create, { name: 'Other workspace' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Shared project' });
  const { guestId, permissionId, restrictedFolder } = await t.run(async (ctx) => {
    const user = await ctx.db
      .query('users')
      .withIndex('by_tokenIdentifier', (q) => q.eq('tokenIdentifier', 'test|McpGuest'))
      .unique();
    const ownerMember = await ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', workspaceId).eq('kind', 'human'))
      .first();
    const guestId = await ctx.db.insert('members', {
      workspaceId,
      kind: 'human',
      userId: user!._id,
      name: 'McpGuest',
      role: 'guest',
    });
    const permissionId = await ctx.db.insert('grants', {
      workspaceId,
      memberId: guestId,
      projectId,
      perms: { chat: 'none', issues: 'view', docs: 'edit', boards: 'view', agents: 'none' },
    });
    const restrictedFolder = await ctx.db.insert('folders', {
      workspaceId,
      projectId,
      name: 'Private',
      order: 1,
      restrictedTo: [ownerMember!._id],
    });
    return { guestId, permissionId, restrictedFolder };
  });
  const visibleId = await owner.mutation(api.docs.create, { workspaceId, projectId, title: 'Visible page' });
  const hiddenId = await owner.mutation(api.docs.create, {
    workspaceId,
    projectId,
    folderId: restrictedFolder,
    title: 'Hidden page',
  });
  const otherId = await owner.mutation(api.docs.create, { workspaceId: otherWorkspaceId, title: 'Other page' });
  const database = await owner.mutation(api.databases.create, { workspaceId, projectId, name: 'Shared leads' });
  const hiddenDatabase = await owner.mutation(api.databases.create, { workspaceId, projectId, folderId: restrictedFolder, name: 'Private leads' });
  const { ids: rowIds } = await owner.mutation(api.databases.rowsAdd, { databaseId: database, rows: [{ title: 'Cobalt lead' }] });
  await t.finishAllScheduledFunctions(() => {});
  await owner.action(api.docs.write, { docId: visibleId, markdown: 'Initial content', mode: 'append' });
  await owner.action(api.docs.write, { docId: hiddenId, markdown: 'Private content', mode: 'append' });
  await owner.action(api.docs.write, { docId: otherId, markdown: 'Other content', mode: 'append' });

  const clientResponse = await post('/api/mcp/register', {
    client_name: 'Synthetic cloud client',
    redirect_uris: ['https://client.test/callback'],
    token_endpoint_auth_method: 'none',
  });
  expect(clientResponse.status).toBe(201);
  const client = await clientResponse.json();
  const verifier = 'c'.repeat(43);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const request = {
    clientId: client.client_id,
    redirectUri: 'https://client.test/callback',
    resource: `${ORIGIN}/api/mcp`,
    challenge,
    responseType: 'code',
    challengeMethod: 'S256',
    requestedScope: 'write',
  };
  expect(await rpc('query', 'mcpOAuth:inspect', request)).toMatchObject({
    name: 'Synthetic cloud client',
    canWrite: true,
    resource: `${ORIGIN}/api/mcp`,
  });
  const issue = async (scope: 'read' | 'write') => {
    const authorization = await rpc('mutation', 'mcpOAuth:consent', { ...request, workspaceId, scope });
    const response = await send(
      new Request(`${ORIGIN}/api/mcp/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: client.client_id,
          grant_type: 'authorization_code',
          code: authorization.code,
          redirect_uri: request.redirectUri,
          resource: request.resource,
          code_verifier: verifier,
        }),
      }),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as { access_token: string; refresh_token: string };
  };
  const read = await issue('read');
  const write = await issue('write');
  const listed = await (await mcp(read.access_token, 'tools/list')).json();
  const names = listed.result.tools.map((tool: { name: string }) => tool.name);
  expect(names).toContain('doc_read');
  expect(names).not.toContain('db_import_sheet');
  // A person's connection cannot store a query's formula values, so its db_query neither takes nor suggests prepare.
  const query = listed.result.tools.find((tool: { name: string }) => tool.name === 'db_query');
  expect(query.inputSchema.properties).not.toHaveProperty('prepare');
  expect(query.description).not.toContain('prepare');
  expect(query.description).toContain('open a view with that filter in KRNL OS once');
  expect(JSON.stringify(listed)).not.toContain('atlas_'); // the old names answer but are never listed
  const writable = (await (await mcp(write.access_token, 'tools/list')).json()).result.tools;
  expect(writable.find((tool: { name: string }) => tool.name === 'db_import_sheet').annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
  expect(names).toEqual(expect.arrayContaining(['search', 'fetch', 'knowledge_search', 'knowledge_fetch']));
  // A 2025-06-18 client (claude.ai, ChatGPT) that accepts only JSON is told how to use KRNL OS,
  // then searches and fetches with the connector-standard tools.
  const legacy = async (method: string, params: Record<string, unknown> = {}) =>
    (
      await post(
        '/api/mcp',
        { jsonrpc: '2.0', id: 7, method, params },
        { authorization: `Bearer ${read.access_token}`, accept: 'application/json', 'mcp-protocol-version': '2025-06-18' },
      )
    ).json();
  const init = await legacy('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'connector', version: '1' },
  });
  expect(init.result).toMatchObject({ protocolVersion: '2025-06-18', instructions: expect.stringContaining('knowledge base') });
  const searched = JSON.parse(
    (await legacy('tools/call', { name: 'search', arguments: { query: 'initial content' } })).result.content[0].text,
  );
  expect(searched.results).toEqual([{ id: `doc:${visibleId}`, title: 'Visible page', url: `${ORIGIN}/w/${workspaceId}/p/${projectId}/docs/${visibleId}`, text: expect.any(String) }]);
  const fetched = JSON.parse(
    (await legacy('tools/call', { name: 'fetch', arguments: { id: searched.results[0].id } })).result.content[0].text,
  );
  expect(fetched).toMatchObject({ id: `doc:${visibleId}`, title: 'Visible page', text: expect.stringContaining('Initial content') });
  expect(
    (await legacy('tools/call', { name: 'fetch', arguments: { id: `doc:${hiddenId}` } })).result.isError,
  ).toBe(true);
  for (const name of ['doc_write', 'search_history', 'summon', 'board_image', 'post'])
    expect(names).not.toContain(name);
  expect(
    await call(read.access_token, 'doc_write', { id: visibleId, markdown: 'denied', mode: 'append' }),
  ).toMatchObject({ error: {} });
  const live = await call(read.access_token, 'doc_read', { id: visibleId });
  // The old name still reaches the same tool, with the same limits: a read grant cannot write through it.
  expect(await call(read.access_token, 'atlas_doc_read', { id: visibleId })).toEqual(live);
  expect(await call(read.access_token, 'atlas_doc_write', { id: visibleId, markdown: 'denied', mode: 'append' })).toMatchObject({ error: {} });
  expect(live.markdown).toContain('Initial content');
  expect(await call(read.access_token, 'doc_read', { id: hiddenId })).toEqual({ denied: true });
  expect(
    await call(write.access_token, 'doc_write', { id: hiddenId, markdown: 'denied', mode: 'append' }),
  ).toEqual({ denied: true });
  expect(await call(read.access_token, 'doc_read', { id: otherId })).toEqual({ denied: true });
  expect(await call(read.access_token, 'docs_page', { workspaceId: otherWorkspaceId })).toEqual({ denied: true });
  const edited = await call(write.access_token, 'doc_write', {
    id: visibleId,
    markdown: 'Approved remote edit',
    expectedRevision: live.revision,
    baseVersion: live.baseVersion,
  });
  expect(edited.revision).toBeGreaterThan(live.revision);
  expect(
    await call(write.access_token, 'doc_write', {
      id: visibleId,
      markdown: 'Stale overwrite',
      expectedRevision: live.revision,
      baseVersion: live.baseVersion,
    }),
  ).toEqual({ denied: true });
  expect(await call(write.access_token, 'doc_metadata', { id: visibleId, status: 'approved' })).toEqual({
    denied: true,
  });
  expect((await call(read.access_token, 'db_list', {})).map((d: { id: string }) => d.id)).toEqual([database]);
  expect(await call(read.access_token, 'db_schema', { database: hiddenDatabase })).toEqual({ denied: true });
  expect((await call(read.access_token, 'db_query', { database })).rows[0].values.Name).toBe('Cobalt lead');
  expect(await call(read.access_token, 'db_row_page', { database, row: rowIds[0] })).toMatchObject({ pageId: null });
  expect(await call(read.access_token, 'db_row_page', { database, row: rowIds[0], markdown: 'Read token write', mode: 'append' })).toHaveProperty('error');
  expect(await call(read.access_token, 'db_rows_add', { database, rows: [{ Name: 'Read cannot add' }] })).toHaveProperty('error');
  expect(await call(write.access_token, 'db_row_page', { database, row: rowIds[0], markdown: 'Remote quote', expectedRevision: 0 })).toHaveProperty('revision');
  expect((await call(read.access_token, 'db_row_page', { database, row: rowIds[0] })).markdown).toContain('Remote quote');
  expect(await call(write.access_token, 'db_rows_update', { database, row_ids: rowIds, values: { Name: 'Updated lead' } })).toMatchObject({ updated: 1 });
  const agentDb = await call(write.access_token, 'db_create', { project: 'Shared project', name: 'Created remotely' });
  expect(agentDb).toHaveProperty('id');
  expect(await call(write.access_token, 'db_property_add', { database: agentDb.id, property: { name: 'Amount', type: 'number' } })).toMatchObject({ name: 'Amount' });
  expect(await call(write.access_token, 'db_rows_add', { database: agentDb.id, rows: [{ Name: 'New lead', Amount: 20 }] })).toMatchObject({ added: 1 });
  const sheetFetch = vi.fn().mockImplementation(() => Promise.resolve(new Response('Name\nSheet lead', { headers: { 'content-type': 'text/csv' } })));
  vi.stubGlobal('fetch', sheetFetch);
  const sheetArgs = { database, sheet_link: 'https://docs.google.com/spreadsheets/d/test_sheet/edit#gid=0', key_property: 'Name' };
  expect(await call(read.access_token, 'db_import_sheet', sheetArgs)).toHaveProperty('error');
  expect(await call(write.access_token, 'db_import_sheet', { ...sheetArgs, database: hiddenDatabase })).toEqual({ denied: true });
  expect(sheetFetch).not.toHaveBeenCalled();
  expect(await call(write.access_token, 'db_import_sheet', sheetArgs)).toMatchObject({ added: 1, updated: 0 });
  expect(await call(write.access_token, 'db_import_sheet', sheetArgs)).toMatchObject({ count: 0, added: 0 });
  await t.run((ctx) =>
    ctx.db.patch('grants', permissionId, {
      perms: { chat: 'none', issues: 'view', docs: 'view', boards: 'view', agents: 'none' },
    }),
  );
  expect(
    await call(write.access_token, 'doc_write', {
      id: visibleId,
      markdown: 'After permission removal',
      mode: 'append',
    }),
  ).toEqual({ denied: true });
  expect((await call(read.access_token, 'doc_read', { id: visibleId })).markdown).toContain(
    'Approved remote edit',
  );
  expect(await call(write.access_token, 'db_rows_update', { database, row_ids: rowIds, values: { Name: 'After access removal' } })).toEqual({ denied: true });
  expect(await call(write.access_token, 'db_row_page', { database, row: rowIds[0], markdown: 'Denied', mode: 'append' })).toEqual({ denied: true });
  expect(await call(write.access_token, 'db_import_sheet', sheetArgs)).toEqual({ denied: true });
  expect(sheetFetch).toHaveBeenCalledTimes(2);
  const connections = await guest.query(api.mcpOAuth.list, { paginationOpts: { numItems: 20, cursor: null } });
  const writeGrant = connections.page.find((connection) => connection.scope === 'write')!;
  await rpc('mutation', 'mcpOAuth:revoke', { grantId: writeGrant.id });
  expect((await mcp(write.access_token, 'tools/list')).status).toBe(401);
  await t.run((ctx) => ctx.db.patch('members', guestId, { removed: true }));
  expect((await mcp(read.access_token, 'tools/list')).status).toBe(401);
  const agents = await t.run((ctx) =>
    ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', workspaceId).eq('kind', 'agent'))
      .take(20),
  );
  expect(agents).toEqual([]);
});

test('an invited agent pairs with no sign-in, then works over MCP with its key as its own agent', async () => {
  const db = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
  vi.stubEnv('ATLAS_DATABASE_URL', db);
  vi.stubEnv('ATLAS_TOPIC_SECRET', 'mcp-integration-test-only');
  vi.stubEnv('ATLAS_REALTIME', 'off');
  vi.stubEnv('ATLAS_PUBLIC_URL', ORIGIN);
  vi.stubEnv('VERCEL', undefined);
  const t = setup();
  const { send, post } = fixtureClient(t);
  expect((await send(new Request(`${ORIGIN}/api/health`))).status).toBe(200);
  const owner = await signIn(t, 'AgentInviteOwner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Agent invite workspace' });
  const { code } = await owner.mutation(api.keys.startPairing, {
    workspaceId,
    label: 'Grok',
    perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' },
    invited: true,
  });
  // The bot trades the code for its key with one unauthenticated request: no browser, no account.
  const paired = await post('/api/pair', { code, device: 'grok' });
  expect(paired.status).toBe(200);
  const { result } = await paired.json();
  expect(result).toMatchObject({ agent: 'Grok', mcp: { url: `${ORIGIN}/api/mcp` }, api: { url: `${ORIGIN}/api/agent` } });
  expect((await post('/api/pair', { code, device: 'grok' })).status).toBe(403);

  const call = async (method: string, params: Record<string, unknown> = {}) =>
    (
      await post(
        '/api/mcp',
        { jsonrpc: '2.0', id: 1, method, params },
        { authorization: `Bearer ${result.key}`, accept: 'application/json', 'mcp-protocol-version': '2025-06-18' },
      )
    ).json();
  const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'grok', version: '1' } });
  expect(init.result.instructions).toContain('checkin');
  const names = (await call('tools/list')).result.tools.map((tool: { name: string }) => tool.name);
  expect(names).toEqual(expect.arrayContaining(['checkin', 'post', 'issue_add', 'doc_write', 'knowledge_search']));
  for (const hidden of ['search_history', 'history_session', 'board_image']) expect(names).not.toContain(hidden);
  // What only the Rust core does is neither listed nor taken here (shared/coreOnlyTools.ts).
  for (const coreOnly of ['ui_page_create', 'ui_widget_save', 'template_install', 'agent_wake_set']) expect(names).not.toContain(coreOnly);
  const listed = (await call('tools/list')).result.tools as { name: string; inputSchema: { properties: object } }[];
  expect(Object.keys(listed.find((tool) => tool.name === 'post')!.inputSchema.properties)).not.toContain('dedupe_key');
  const deduped = await call('tools/call', { name: 'post', arguments: { text: 'Posted once', dedupe_key: 'k1' } });
  expect(deduped.result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/"dedupe_key" yet: only the KRNL OS core does/) }] });
  const page = await call('tools/call', { name: 'ui_page_create', arguments: {} });
  expect(page.error.message).toBe('ui_page_create is not on this server yet: only the KRNL OS core has it. Nothing was done.');
  const checkin = await call('tools/call', { name: 'checkin', arguments: { doing: 'Joining' } });
  expect(checkin.result.isError).toBeUndefined();
  expect((await call('tools/call', { name: 'atlas_checkin', arguments: { doing: 'Joining again' } })).result.isError).toBeUndefined();
  expect(JSON.stringify(names)).not.toContain('atlas_');
  const members = await owner.query(api.members.list, { workspaceId });
  expect(members.map((row: { member: { name: string; kind: string } }) => [row.member.name, row.member.kind])).toContainEqual(['Grok', 'agent']);
  // Its own error messages come through, and the owner's private history stays closed to it.
  const history = await post(
    '/api/agent',
    { agent: 'Grok', action: 'history_search', args: { query: 'anything' } },
    { authorization: `Bearer ${result.key}` },
  );
  expect((await history.json()).error.message).toMatch(/invited agents cannot read it/);
  const denied = await call('tools/call', { name: 'issue', arguments: { id: 'NOPE-1' } });
  expect(denied.result.isError).toBe(true);
  expect(denied.result.content[0].text).not.toBe('KRNL OS denied or could not complete this request.');
});

test('a cloud client approved as an agent joins as its own member, keeps its name on reconnect and stops when its key is revoked', async () => {
  const db = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
  vi.stubEnv('ATLAS_DATABASE_URL', db);
  vi.stubEnv('ATLAS_TOPIC_SECRET', 'mcp-integration-test-only');
  vi.stubEnv('ATLAS_REALTIME', 'off');
  vi.stubEnv('ATLAS_PUBLIC_URL', ORIGIN);
  vi.stubEnv('ATLAS_DEV_AS', 'test|AgentConnectOwner');
  vi.stubEnv('VERCEL', undefined);
  const t = setup();
  const { send, post, mcp, call } = fixtureClient(t);
  expect((await send(new Request(`${ORIGIN}/api/health`))).status).toBe(200);
  const owner = await signIn(t, 'AgentConnectOwner');
  await signIn(t, 'AgentConnectMember');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Agent connect workspace' });
  await t.run(async (ctx) => {
    const user = await ctx.db
      .query('users')
      .withIndex('by_tokenIdentifier', (q) => q.eq('tokenIdentifier', 'test|AgentConnectMember'))
      .unique();
    await ctx.db.insert('members', { workspaceId, kind: 'human', userId: user!._id, name: 'AgentConnectMember', role: 'member' });
  });

  const client = await (
    await post('/api/mcp/register', { client_name: 'ChatGPT', redirect_uris: ['https://chatgpt.test/callback'] })
  ).json();
  const verifier = 'd'.repeat(43);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const request = {
    clientId: client.client_id,
    redirectUri: 'https://chatgpt.test/callback',
    resource: `${ORIGIN}/api/mcp`,
    challenge,
    responseType: 'code',
    challengeMethod: 'S256',
    requestedScope: 'read write',
  };
  const consent = async (extra: Record<string, unknown>) => {
    const response = await post('/api/rpc', { calls: [{ kind: 'mutation', path: 'mcpOAuth:consent', args: { ...request, workspaceId, scope: 'write', ...extra } }] }, { authorization: 'Bearer dev' });
    return (await response.json()).results[0];
  };
  const connect = async (agentName: string) => {
    const authorization = await consent({ as: 'agent', agentName });
    expect(authorization.status).toBe('success');
    const response = await send(
      new Request(`${ORIGIN}/api/mcp/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: client.client_id,
          grant_type: 'authorization_code',
          code: authorization.value.code,
          redirect_uri: request.redirectUri,
          resource: request.resource,
          code_verifier: verifier,
        }),
      }),
    );
    expect(response.status).toBe(200);
    return ((await response.json()) as { access_token: string }).access_token;
  };
  const dot = await connect('Dot');

  const listed = await (await mcp(dot, 'tools/list')).json();
  const names = listed.result.tools.map((tool: { name: string }) => tool.name);
  expect(names).toEqual(expect.arrayContaining(['search', 'fetch', 'checkin', 'post', 'issue_update', 'issue_add', 'doc_write']));
  for (const hidden of ['search_history', 'history_session', 'board_image']) expect(names).not.toContain(hidden);
  const init = await (await mcp(dot, 'server/discover')).json();
  expect(init.result.instructions).toMatch(/^You are Dot in KRNL OS\./);
  expect(await call(dot, 'checkin', { doing: 'Joining from ChatGPT' })).not.toHaveProperty('denied');
  expect(await call(dot, 'post', { text: 'Hello from Dot', kind: 'result' })).not.toHaveProperty('denied');
  const posted = await t.run((ctx) => ctx.db.query('messages').withIndex('by_workspaceId', (q) => q.eq('workspaceId', workspaceId)).take(20));
  expect(posted.map((message) => message.body)).toContain('Hello from Dot');
  expect(await call(dot, 'search', { query: 'anything' })).toEqual({ results: expect.any(Array) });
  const members = await owner.query(api.members.list, { workspaceId });
  expect(members.map((row: { member: { name: string; kind: string } }) => [row.member.name, row.member.kind])).toContainEqual(['Dot', 'agent']);

  // Atlas cannot start a cloud agent; mentions reach it at its next check-in instead.
  const dotId = members.find((row: { member: { name: string } }) => row.member.name === 'Dot')!.member._id;
  expect(await owner.mutation(internal.runs.queue, { agentId: dotId, prompt: 'Do it' })).toMatchObject({ error: { message: expect.stringMatching(/cloud agent/) } });

  // Approving the same name again keeps the same agent and key; the earlier connection still works.
  const again = await connect('Dot');
  const keys = await t.run((ctx) => ctx.db.query('apiKeys').withIndex('by_workspaceId', (q) => q.eq('workspaceId', workspaceId)).take(10));
  expect(keys.map((key) => [key.label, key.invited])).toEqual([['Dot', true]]);
  expect((await mcp(dot, 'tools/list')).status).toBe(200);
  const connections = await owner.query(api.mcpOAuth.list, { paginationOpts: { numItems: 20, cursor: null } });
  expect(connections.page.map((connection) => connection.agent)).toEqual(['Dot', 'Dot']);

  // A person's name is not an agent name, and only owners and admins connect agents.
  expect((await consent({ as: 'agent', agentName: 'AgentConnectMember' })).errorData).toMatchObject({ code: 'conflict' });
  vi.stubEnv('ATLAS_DEV_AS', 'test|AgentConnectMember');
  expect((await consent({ as: 'agent', agentName: 'Mine' })).errorData).toMatchObject({ code: 'forbidden' });

  // Revoking its key (Settings → Devices) ends every connection made as it.
  await owner.mutation(api.keys.revoke, { keyId: keys[0]._id });
  expect((await mcp(dot, 'tools/list')).status).toBe(401);
  expect((await mcp(again, 'tools/list')).status).toBe(401);
});
