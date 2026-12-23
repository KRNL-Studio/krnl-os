// A local app connected as Verify Owner through the real OAuth and MCP routes.
import { createHash, randomBytes } from 'node:crypto';

/** Connects an app with edit access and gives `tool(name, args)`, which calls one of its MCP tools. `agreed` runs before it signs in,
 *  and `asked` while the browser shows what it asks for. */
export async function mcpClient({ url, rpc, state }, name, browser, agreed, asked) {
  const resource = url('/api/mcp');
  const redirectUri = 'http://127.0.0.1:45678/callback';
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const register = await fetch(resource + '/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri] }),
  });
  if (!register.ok) throw Error('Could not register the local client');
  const { client_id: clientId } = await register.json();
  let code;
  if (browser) {
    // A real browser approval. The disposable client owns the loopback callback.
    const params = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, resource, code_challenge: challenge,
      code_challenge_method: 'S256', response_type: 'code', scope: 'read write',
    });
    await browser.route(redirectUri + '**', async (route) => {
      code = new URL(route.request().url()).searchParams.get('code');
      await route.fulfill({ contentType: 'text/plain', body: 'Returned to the app' });
    });
    await browser.goto(url('/connect/mcp?' + params));
    await browser.getByRole('radio', { name: /^Read and edit/ }).click();
    await asked?.();
    await browser.getByRole('button', { name: 'Allow edit access' }).click();
    await browser.getByText('Returned to the app').waitFor();
    if (!code) throw Error('The app did not receive approval');
  } else {
    ({ code } = await rpc('mutation', 'mcpOAuth:consent', {
      workspaceId: state.ids.workspaceId, clientId, resource, redirectUri, challenge, responseType: 'code',
      challengeMethod: 'S256', requestedScope: 'write', scope: 'write',
    }));
  }
  await agreed?.();
  const exchange = await fetch(resource + '/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: redirectUri, resource,
    }),
  });
  if (!exchange.ok) throw Error('The local client could not connect');
  const { access_token: token } = await exchange.json();
  return async (tool, args) => {
    const result = await fetch(resource, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
    });
    const body = await result.json();
    if (!result.ok || body.error || body.result.isError) throw Error(`Could not call ${tool}: ${body.error?.message ?? body.result?.content?.[0]?.text ?? result.status}`);
    const { text } = body.result.content[0];
    return tool === 'brief' ? text : JSON.parse(text); // The brief is Markdown.
  };
}
