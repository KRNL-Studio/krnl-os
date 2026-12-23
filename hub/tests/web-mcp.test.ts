import { expect, test, vi } from 'vitest';
import { registerKnowledgeWebMcp, type KnowledgePageActions, type ModelContext } from '../src/knowledge/webMcp';
import { mcpCallback, parseMcpAuthorizationRequest } from '../src/agents/mcpRequest';

test('WebMCP only exposes active-page search/open/read/propose and a proposal never executes a write', async () => {
  const registered: Parameters<ModelContext['registerTool']>[0][] = [];
  const actions: KnowledgePageActions = {
    search: vi.fn(async () => ({ page: [] })),
    open: vi.fn(async () => ({})),
    read: vi.fn(async () => ({ markdown: 'visible' })),
    proposeEdit: vi.fn(async () => ({ status: 'awaiting_confirmation' })),
  };
  const context: ModelContext = {
    registerTool: (tool, options) => {
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      registered.push(tool);
    },
  };
  const cleanup = registerKnowledgeWebMcp(actions, context);
  expect(registered.map((tool) => tool.name)).toEqual([
    'page_search',
    'page_open',
    'page_read',
    'page_propose_edit',
  ]);
  const proposal = registered[3];
  expect(await proposal.execute({ id: 'doc', markdown: 'replacement' })).toMatchObject({
    content: [{ text: '{"status":"awaiting_confirmation"}' }],
  });
  expect(actions.proposeEdit).toHaveBeenCalledWith('doc', 'replacement');
  cleanup();
  expect(await proposal.execute({ id: 'doc', markdown: 'stale' })).toMatchObject({ isError: true });
  expect(actions.proposeEdit).toHaveBeenCalledTimes(1);
});

test('page input caps and lifecycle cleanup prevent invalid or stale tool results', async () => {
  const registered: Parameters<ModelContext['registerTool']>[0][] = [];
  let resolve!: (value: unknown) => void;
  const actions: KnowledgePageActions = {
    search: vi.fn(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    ),
    open: vi.fn(async () => null),
    read: vi.fn(async () => null),
    proposeEdit: vi.fn(async () => null),
  };
  const cleanup = registerKnowledgeWebMcp(actions, {
    registerTool: (tool) => {
      registered.push(tool);
    },
  });
  expect(await registered[2].execute({ id: 'x'.repeat(101) })).toMatchObject({ isError: true });
  expect(actions.read).not.toHaveBeenCalled();
  const pending = registered[0].execute({ query: 'valid' });
  cleanup();
  resolve({ secret: 'no stale output' });
  const result = await pending;
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain('no stale output');
});

test('browser connection parser rejects duplicate parameters and unsafe callbacks; state is URL encoded', () => {
  const params = new URLSearchParams({
    client_id: `atlas_client_${'a'.repeat(43)}`,
    redirect_uri: 'https://client.test/callback?existing=1',
    resource: 'https://atlas.test/api/mcp',
    response_type: 'code',
    code_challenge_method: 'S256',
    code_challenge: 'b'.repeat(43),
    scope: 'read write',
    state: '<script>payload & state</script>',
  });
  const request = parseMcpAuthorizationRequest(`?${params}`)!;
  expect(request).not.toBeNull();
  const callback = new URL(mcpCallback(request.redirectUri, request.state, { code: 'test-code' }));
  expect(callback.searchParams.get('state')).toBe('<script>payload & state</script>');
  expect(callback.searchParams.get('existing')).toBe('1');
  expect(parseMcpAuthorizationRequest(`?${params}&client_id=second`)).toBeNull();
  params.set('redirect_uri', 'javascript:alert(1)');
  expect(parseMcpAuthorizationRequest(`?${params}`)).toBeNull();
});

// The core's own list has the same cases (mcp_config.rs).
test("Cursor's own address is let in as it is written, and nothing like it", () => {
  const cursor = 'cursor://anysphere.cursor-mcp/oauth/callback';
  const params = new URLSearchParams({
    client_id: `atlas_client_${'a'.repeat(43)}`,
    response_type: 'code',
    code_challenge_method: 'S256',
    code_challenge: 'b'.repeat(43),
  });
  const parse = (change: Record<string, string>) =>
    parseMcpAuthorizationRequest(`?${new URLSearchParams({ ...Object.fromEntries(params), ...change })}`);
  expect(parse({ redirect_uri: cursor })?.redirectUri).toBe(cursor);
  expect(mcpCallback(cursor, 'a b', { code: 'the-code' }, 'https://atlas.test')).toBe(
    `${cursor}?code=the-code&state=a+b&iss=https%3A%2F%2Fatlas.test`,
  );
  expect(parse({ redirect_uri: cursor, code_challenge_method: 'plain' })).toBeNull();
  expect(parse({ redirect_uri: 'https://client.test/cb', resource: cursor })).toBeNull();
  for (const other of [
    'cursor://anysphere.cursor-mcp/oauth/other',
    'cursor://anysphere.cursor-mcp/oauth/callback/',
    'cursor://anysphere.cursor-deeplink/oauth/callback',
    'cursor://anysphere.cursor-mcp/oauth/Callback',
    'Cursor://anysphere.cursor-mcp/oauth/callback',
    'cursor://anysphere.cursor-mcp/oauth/callback?to=x',
    'cursor://anysphere.cursor-mcp/oauth/callback#x',
    'vscode://anysphere.cursor-mcp/oauth/callback',
  ])
    expect(parse({ redirect_uri: other }), other).toBeNull();
});
