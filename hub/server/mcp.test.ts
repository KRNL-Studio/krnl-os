import { afterEach, expect, test, vi } from 'vitest';
import { ConvexError } from 'convex/values';
import { handleMcp, MCP_VERSION, type McpDependencies, type McpPrincipal } from './mcp';
import { configuredMcpOrigin, validRedirect } from './mcpConfig';
import { createTools } from '../public/agent/atlas-tools.mjs';

const principal: McpPrincipal = {
  grantId: 'test-grant',
  memberId: 'test-human',
  workspaceId: 'test-workspace',
  scope: 'read',
  tokenHash: 'test-hash',
};
const tool = (action: string, readOnly = true) => ({
  name: action,
  aliases: [`atlas_${action}`],
  description: action,
  inputSchema: { type: 'object' },
  action,
  readOnly,
});
function fixture(overrides: Partial<McpDependencies> = {}) {
  return {
    origin: 'https://atlas.test',
    tools: [
      tool('doc_read'),
      tool('doc_write', false),
      tool('history_search'),
      tool('board_image'),
      tool('summon'),
      tool('issue_add'),
    ],
    authenticate: vi.fn(async () => principal),
    call: vi.fn(async () => ({ markdown: 'Visible knowledge' })),
    oauth: vi.fn(async () => ({})),
    ...overrides,
  };
}
function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://atlas.test/api/mcp', {
    method: 'POST',
    headers: {
      'authorization': 'Bearer local-test-token',
      'accept': 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}
const legacy = (method: string, params: object = {}, id: string | number = 1) => ({
  jsonrpc: '2.0',
  id,
  method,
  params,
});
function modern(method: string, params: Record<string, unknown> = {}, version = MCP_VERSION) {
  return post(
    legacy(method, {
      ...params,
      _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} },
    }),
    {
      'mcp-protocol-version': version,
      'mcp-method': method,
      ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
    },
  );
}
afterEach(() => vi.unstubAllEnvs());

test.each(['$reserved', '__proto__'])('MCP refuses invalid field %s before calling the tool', async (field) => {
  const deps = fixture();
  const response = await handleMcp(post(legacy('tools/call', { name: 'doc_read', arguments: { nested: { [field]: true } } })), deps);
  expect(await response!.json()).toMatchObject({ error: { code: -32602, message: 'Argument field names must use printable ASCII and contain at most 1,024 characters. They cannot start with $ or be __proto__.' } });
  expect(deps.call).not.toHaveBeenCalled();
});

test('MCP refuses a lone surrogate as invalid JSON', async () => {
  const deps = fixture();
  const response = await handleMcp(post(legacy('tools/call', { name: 'doc_read', arguments: { ['\ud800']: 1 } })), deps);
  expect(response!.status).toBe(400);
  expect(await response!.json()).toMatchObject({ error: { code: -32700, message: 'Invalid JSON' } });
  expect(deps.call).not.toHaveBeenCalled();
});

test('discovery uses the canonical issuer and protected resource metadata', async () => {
  const deps = fixture();
  const resource = await handleMcp(
    new Request('https://atlas.test/.well-known/oauth-protected-resource/api/mcp'),
    deps,
  );
  expect(await resource!.json()).toMatchObject({
    resource: 'https://atlas.test/api/mcp',
    authorization_servers: ['https://atlas.test'],
  });
  const server = await handleMcp(new Request('https://atlas.test/.well-known/oauth-authorization-server'), deps);
  expect(await server!.json()).toMatchObject({
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  });
  const denied = await handleMcp(post(legacy('tools/list')), fixture({ authenticate: vi.fn(async () => null) }));
  expect(denied!.status).toBe(401);
  expect(denied!.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/api/mcp');
  // Clients ask for what this names, so both scopes are offered; consent preselects read only.
  expect(denied!.headers.get('www-authenticate')).toContain('scope="read write"');
});

test('every MCP request is authenticated; invalid origins stop before authentication or execution', async () => {
  const deps = fixture();
  const hostile = await handleMcp(
    post(legacy('tools/call', { name: 'doc_read' }), { origin: 'https://other.test' }),
    deps,
  );
  expect(hostile!.status).toBe(403);
  expect(deps.authenticate).not.toHaveBeenCalled();
  expect((await handleMcp(post(legacy('ping'), { origin: '' }), deps))!.status).toBe(403);
  await handleMcp(post(legacy('tools/list')), deps);
  await handleMcp(post(legacy('ping')), deps);
  expect(deps.authenticate).toHaveBeenCalledTimes(2);
  expect(deps.authenticate).toHaveBeenLastCalledWith('local-test-token', expect.any(Request));
  expect(
    (await handleMcp(
      new Request('https://atlas.test/api/mcp', { headers: { authorization: 'Bearer local-test-token' } }),
      deps,
    ))!.status,
  ).toBe(405);
  expect(deps.authenticate).toHaveBeenCalledTimes(3);
});

test('legacy versions initialize and modern clients discover without a handshake', async () => {
  const deps = fixture();
  for (const protocolVersion of ['2025-03-26', '2025-06-18', '2025-11-25']) {
    const response = await handleMcp(
      post(legacy('initialize', { protocolVersion, clientInfo: { name: 'test', version: '1' }, capabilities: {} })),
      deps,
    );
    expect(await response!.json()).toMatchObject({
      result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'krnl-os', title: 'KRNL OS' } },
    });
    expect(response!.headers.get('mcp-session-id')).toBeNull();
  }
  const discovered = await handleMcp(modern('server/discover'), deps);
  expect(await discovered!.json()).toMatchObject({
    result: {
      resultType: 'complete',
      supportedVersions: expect.arrayContaining([MCP_VERSION]),
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'krnl-os', title: 'KRNL OS' } },
    },
  });
});

test('modern metadata and mirrored headers are required and must match', async () => {
  const deps = fixture();
  const missing = await handleMcp(post(legacy('tools/list'), { 'mcp-protocol-version': MCP_VERSION }), deps);
  expect(missing!.status).toBe(400);
  expect(await missing!.json()).toMatchObject({ error: { code: -32602 } });
  const request = modern('tools/call', { name: 'doc_read' });
  request.headers.set('mcp-name', 'doc_write');
  const mismatch = await handleMcp(request, deps);
  expect(mismatch!.status).toBe(400);
  expect(await mismatch!.json()).toMatchObject({ error: { code: -32020 } });
  expect(deps.call).not.toHaveBeenCalled();
  const encoded = modern('tools/call', { name: 'doc_read' });
  encoded.headers.set('mcp-name', `=?base64?${btoa('doc_read')}?=`);
  expect((await handleMcp(encoded, deps))!.status).toBe(200);
  const unsupported = await handleMcp(modern('tools/list', {}, '2099-01-01'), deps);
  expect(unsupported!.status).toBe(400);
  expect(await unsupported!.json()).toMatchObject({
    error: { code: -32022, data: { requested: '2099-01-01', supported: expect.arrayContaining([MCP_VERSION]) } },
  });
});

test('cloud catalog excludes private history, runner and local file image paths, and read grants cannot write', async () => {
  const deps = fixture();
  const response = await handleMcp(modern('tools/list'), deps);
  expect((await response!.json()).result.tools.map((t: { name: string }) => t.name)).toEqual(['doc_read']);
  const forbidden = await handleMcp(
    modern('tools/call', { name: 'doc_write', arguments: { markdown: 'no' } }),
    deps,
  );
  expect(forbidden!.status).toBe(403);
  expect(forbidden!.headers.get('www-authenticate')).toContain('insufficient_scope');
  expect(await forbidden!.json()).toMatchObject({ error: { code: -32602 } });
  expect(deps.call).not.toHaveBeenCalled();
  const write = fixture({ authenticate: vi.fn(async () => ({ ...principal, scope: 'write' as const })) });
  const allowed = await handleMcp(modern('tools/list'), write);
  expect((await allowed!.json()).result.tools.map((t: { name: string }) => t.name)).toEqual([
    'doc_read',
    'doc_write',
  ]);
});

test('old atlas_ names still call their tool but are never listed, and a read grant still cannot write through them', async () => {
  const deps = fixture();
  const listed = (await (await handleMcp(modern('tools/list'), deps))!.json()).result.tools;
  expect(JSON.stringify(listed)).not.toContain('atlas_');
  expect(listed[0]).not.toHaveProperty('aliases');
  const old = modern('tools/call', { name: 'atlas_doc_read', arguments: { id: 'A' } });
  old.headers.set('mcp-name', 'atlas_doc_read');
  expect((await handleMcp(old, deps))!.status).toBe(200);
  expect(deps.call).toHaveBeenCalledWith(expect.anything(), 'doc_read', { id: 'A' });
  vi.mocked(deps.call).mockClear();
  const blocked = await handleMcp(modern('tools/call', { name: 'atlas_doc_write', arguments: { markdown: 'no' } }), deps);
  expect(blocked!.status).toBe(403);
  expect(deps.call).not.toHaveBeenCalled();
  const unknown = await handleMcp(modern('tools/call', { name: 'atlas_nothing' }), deps);
  expect(await unknown!.json()).toMatchObject({ error: { code: -32602 } });
});

test('a tool refuses an argument it does not define, naming it, and runs nothing (KOB-69)', async () => {
  const issues = {
    ...tool('issues'),
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, label: { type: 'string' }, status: { type: 'string' } } },
  };
  const deps = fixture({ tools: [issues] });
  const misspelt = await handleMcp(modern('tools/call', { name: 'issues', arguments: { project: 'ResumeGuru', labels: 'admin-simplify' } }), deps);
  expect(await misspelt!.json()).toMatchObject({
    result: { isError: true, content: [{ type: 'text', text: 'issues does not take "labels". It takes: project, label, status.' }] },
  });
  // The old name answers the same way.
  const old = await handleMcp(modern('tools/call', { name: 'atlas_issues', arguments: { label: 'x', folderz: 'y', sort: 'z' } }), deps);
  expect((await old!.json()).result.content[0].text).toBe('issues does not take "folderz", "sort". It takes: project, label, status.');
  expect(deps.call).not.toHaveBeenCalled();
  // What it defines goes through, and `agent`, which prompts written for the device kit still send.
  await handleMcp(modern('tools/call', { name: 'issues', arguments: { project: 'ResumeGuru', label: 'admin-simplify', agent: 'claude' } }), deps);
  expect(deps.call).toHaveBeenCalledWith(expect.anything(), 'issues', { project: 'ResumeGuru', label: 'admin-simplify', agent: 'claude' });
});

test('a person connected with OAuth sees why their input was refused, and nothing more about other errors (KOB-63)', async () => {
  const refused = (data: { code: string; message: string }) =>
    fixture({ call: vi.fn(async () => { throw new ConvexError(data); }) });
  const call = (deps: McpDependencies) => handleMcp(modern('tools/call', { name: 'doc_read', arguments: {} }), deps).then((r) => r!.json());
  const bad = await call(refused({ code: 'bad_request', message: 'title is 301 characters; the limit is 300' }));
  expect(bad.result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'title is 301 characters; the limit is 300' }] });
  for (const code of ['forbidden', 'not_found', 'conflict']) {
    const other = await call(refused({ code, message: 'That doc is in a folder you cannot see' }));
    expect(other.result.content[0].text, code).toBe('KRNL OS denied or could not complete this request.');
  }
  const crash = await call(fixture({ call: vi.fn(async () => { throw new Error('connection reset by db.internal'); }) }));
  expect(crash.result.content[0].text).toBe('KRNL OS denied or could not complete this request.');
});

test('malformed, oversized and unnegotiated media requests execute no tools', async () => {
  const deps = fixture();
  expect((await handleMcp(post([], {}), deps))!.status).toBe(400);
  expect((await handleMcp(post({ jsonrpc: '2.0', id: null, method: 'ping' }), deps))!.status).toBe(400);
  // Replies are JSON only, so a client that does not also list text/event-stream is served.
  expect((await handleMcp(post(legacy('ping'), { accept: 'application/json' }), deps))!.status).toBe(200);
  expect((await handleMcp(post(legacy('ping'), { accept: 'text/html' }), deps))!.status).toBe(406);
  expect(
    (await handleMcp(post(legacy('ping'), { accept: 'application/json;q=0, text/event-stream' }), deps))!.status,
  ).toBe(406);
  expect((await handleMcp(post(legacy('ping'), { 'content-type': 'text/plain' }), deps))!.status).toBe(415);
  expect(
    (await handleMcp(
      post(legacy('tools/call', { name: 'doc_read', arguments: { markdown: 'x'.repeat(270_000) } })),
      deps,
    ))!.status,
  ).toBe(413);
  const notification = await handleMcp(
    post({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'doc_read' } }),
    deps,
  );
  expect(notification!.status).toBe(202);
  expect(await notification!.text()).toBe('');
  expect(deps.call).not.toHaveBeenCalled();
});

test('OAuth registration returns201 and token errors400; duplicate token parameters fail', async () => {
  const deps = fixture({
    oauth: vi.fn(async (operation) =>
      operation === 'register' ? { client_id: 'local-client' } : { error: 'invalid_grant' },
    ),
  });
  const register = await handleMcp(
    new Request('https://atlas.test/api/mcp/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"redirect_uris":["https://client.test/callback"]}',
    }),
    deps,
  );
  expect(register!.status).toBe(201);
  const token = await handleMcp(
    new Request('https://atlas.test/api/mcp/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'client_id=local-client&grant_type=authorization_code',
    }),
    deps,
  );
  expect(token!.status).toBe(400);
  const duplicate = await handleMcp(
    new Request('https://atlas.test/api/mcp/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'client_id=first&client_id=second',
    }),
    deps,
  );
  expect(duplicate!.status).toBe(400);
  expect(deps.oauth).toHaveBeenCalledTimes(2);
});

test('canonical audience requires HTTPS configuration and dev override is loopback-only and disabled on Vercel', () => {
  vi.stubEnv('ATLAS_PUBLIC_URL', 'https://atlas.test/');
  expect(configuredMcpOrigin()).toBe('https://atlas.test');
  vi.stubEnv('ATLAS_PUBLIC_URL', 'http://remote.test');
  expect(() => configuredMcpOrigin()).toThrow(/HTTPS/);
  vi.stubEnv('ATLAS_PUBLIC_URL', '');
  vi.stubEnv('ATLAS_MCP_DEV_ORIGIN', 'http://127.0.0.1:5173');
  vi.stubEnv('VERCEL', '');
  expect(() => configuredMcpOrigin()).toThrow(); // empty canonical value is invalid, never a fallback
  vi.stubEnv('ATLAS_PUBLIC_URL', undefined);
  expect(configuredMcpOrigin()).toBe('http://127.0.0.1:5173');
  vi.stubEnv('VERCEL', '1');
  expect(() => configuredMcpOrigin()).toThrow();
});

test('registered callbacks are exact HTTPS or explicit loopback HTTP URLs', () => {
  for (const value of [
    'https://client.test/cb',
    'http://localhost:1234/cb',
    'http://127.0.0.1:1234/cb',
    'http://[::1]:1234/cb',
  ])
    expect(validRedirect(value)).toBe(true);
  for (const value of [
    'javascript:alert(1)',
    'https://user:pass@client.test/cb',
    'https://client.test/cb#fragment',
    'http://localhost.other.test/cb',
    'http://127.1/cb',
    'http://2130706433/cb',
    'https://client.test\\@other.test/cb',
    ' https://client.test/cb',
  ])
    expect(validRedirect(value)).toBe(false);
});

test('a write grant gets the board tools a person can use; a read grant only reads boards', async () => {
  const create = { ...tool('board_create', false), inputSchema: { type: 'object', properties: { name: { type: 'string' } } }, quiet: ['theme'] };
  const tools = [tool('boards'), tool('board_read'), create, tool('board_add', false), tool('board_edit', false), tool('board_image', false)];
  const names = async (scope: 'read' | 'write') => {
    const listed = (await (await handleMcp(modern('tools/list'), fixture({ tools, authenticate: vi.fn(async () => ({ ...principal, scope })) })))!.json()).result.tools;
    // An argument kept only for older prompts is accepted but never listed.
    expect(JSON.stringify(listed)).not.toContain('quiet');
    return listed.map((t: { name: string }) => t.name);
  };
  expect(await names('read')).toEqual(['boards', 'board_read']);
  // board_image reads a local file, so it stays on the device kit.
  expect(await names('write')).toEqual(['boards', 'board_read', 'board_create', 'board_add', 'board_edit']);
  const deps = fixture({ tools, authenticate: vi.fn(async () => ({ ...principal, scope: 'write' as const })) });
  const old = await handleMcp(modern('tools/call', { name: 'board_create', arguments: { name: 'Plan', theme: 'marker' } }), deps);
  expect((await old!.json()).result.isError).toBeUndefined();
  expect(deps.call).toHaveBeenCalledWith(expect.anything(), 'board_create', { name: 'Plan', theme: 'marker' });
});

test('an agent’s tools that write never say they only add, and a read that some calls make write is not read-only', async () => {
  const agentTools = [tool('issues'), tool('db_property_remove', false)];
  const deps = fixture({ agentTools, authenticate: vi.fn(async () => ({ kind: 'agent' as const, tokenHash: 'key-hash', agent: 'codex@test', scope: 'write' as const })) });
  const listed = (await (await handleMcp(modern('tools/list'), deps))!.json()).result.tools;
  expect(listed.map((t: { name: string; annotations: Record<string, boolean> }) => [t.name, t.annotations.readOnlyHint, t.annotations.destructiveHint])).toEqual([
    ['issues', true, false],
    ['db_property_remove', false, true],
  ]);
  // db_query stores formula values first when asked to prepare, and a row page takes a new body.
  const catalogue = createTools();
  expect(['db_query', 'db_row_page', 'db_schema'].map((action) => catalogue.find((t) => t.action === action)!.readOnly)).toEqual([false, false, true]);
});
