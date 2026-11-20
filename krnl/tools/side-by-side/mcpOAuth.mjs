/* The connect screen's two calls (mcpOAuth.ts:87-112 inspect, 203-257 consent), as far as they go without a
   registered client. Registration is the internal mutation the /api/mcp/register route calls, and that route
   answers 503 on both sides here (mcpConnections.mjs), so no client exists: inspect answers null after its
   sign-in check, and consent refuses "Invalid OAuth request" after its membership checks, before either reads
   the MCP origin. The validators are compared too: a missing field, an unknown one, a scope or join that is
   none, and agent permissions that are not a level in each area.
   A request for a live client, the agent connection and the reconnect writes are covered by the Rust tests in
   krnl-api's functions/mcp_oauth/tests.rs, which cite mcpOAuth.test.ts. */
import { by, m, missing, q, signIn } from './lib.mjs';

/** The S256 challenge for the verifier 'a'.repeat(43), as mcpOAuth.test.ts:27-31 makes it. */
const CHALLENGE = 'ZtNPunH49FD35FWYhT5Tv8I7vRKQJ8uxMaL0_9eHjNA';
const request = {
  clientId: 'atlas_client_side-by-side-none',
  redirectUri: 'http://127.0.0.1:45678/callback',
  resource: 'http://127.0.0.1/api/mcp',
  challenge: CHALLENGE,
  responseType: 'code',
  challengeMethod: 'S256',
  requestedScope: 'read write',
};
const inspect = (extra = {}) => q('mcpOAuth:inspect', () => ({ ...request, ...extra }));
const consent = (extra = {}) => m('mcpOAuth:consent', (s) => ({ ...request, workspaceId: s.ws, scope: 'read', ...extra }));
const { requestedScope: _scope, ...bare } = request;
const VIEW = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'view' };

export default [
  // Someone who has not signed in: the validator first, then requireUser.
  by('oaanon', inspect()),
  by('oaanon', consent()),
  by('oaanon', inspect({ responseType: 1 })),
  // The run's person, with no such client.
  inspect(),
  q('mcpOAuth:inspect', () => bare),
  inspect({ challengeMethod: 'plain', challenge: 'too-short' }),
  inspect({ origin: 'https://other.example' }),
  q('mcpOAuth:inspect', () => ({ ...request, clientId: undefined })),
  inspect({ requestedScope: null }),
  consent(),
  consent({ scope: 'write' }),
  consent({ scope: 'write', as: 'agent', agentName: 'Scout' }),
  consent({ scope: 'write', as: 'agent', agentPerms: VIEW }),
  consent({ as: 'me' }),
  consent({ scope: 'admin' }),
  consent({ as: 'robot' }),
  consent({ scope: 'write', as: 'agent', agentPerms: { ...VIEW, agents: 'owner' } }),
  consent({ scope: 'write', as: 'agent', agentPerms: { chat: 'view' } }),
  consent({ agentName: 7 }),
  consent({ origin: 'https://other.example' }),
  m('mcpOAuth:consent', () => ({ ...request, workspaceId: missing(10017), scope: 'read' })),
  m('mcpOAuth:consent', () => ({ ...request, workspaceId: 'not-an-id', scope: 'read' })),
  m('mcpOAuth:consent', (s) => ({ ...request, workspaceId: s.ws })),
  // Someone signed in who is not in the workspace.
  signIn('oaother'),
  by('oaother', inspect()),
  by('oaother', consent()),
  by('oaother', consent({ scope: 'write', as: 'agent', agentName: 'Scout' })),
];
