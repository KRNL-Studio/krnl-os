/* Stored MCP connection management (mcpOAuth.ts:520-598), and the sign-in endpoints (handler.ts:307-309,
   mcp.ts:204-245). Positive stored-grant fixtures live in mcp_oauth/tests.rs. These public calls compare
   the empty account, missing-connection refusals, pagination validation and batch bounds without
   creating registrations, credentials, OAuth sessions or runner work.

   The verify instance serves http://127.0.0.1, so its MCP origin is not configured (mcpConfig.ts wants
   HTTPS) and each sign-in endpoint answers 503 "Remote MCP is not configured" before it reads the
   request; the core, started here with no ATLAS_PUBLIC_URL or ATLAS_MCP_DEV_ORIGIN, must refuse the same
   way, whatever Host it is called at (KOB-187 M1, M2). A registration and an exchange that would
   succeed on a configured origin are covered by mcp_oauth/tests.rs. */
import { by, http, m, missing, q, signIn } from './lib.mjs';

const absent = missing(10106);
const list = (opts) => q('mcpOAuth:list', () => ({ paginationOpts: opts }));
/** One request to a sign-in endpoint, with the headers that come with its answer. */
const endpoint = (fn, url, { method = 'GET', headers, body } = {}) =>
  http(fn, () => ({ url, method, ...(headers ? { headers } : {}), ...(body === undefined ? {} : { body }), compare: ['content-type', 'cache-control'] }));
const REDIRECT = 'http://127.0.0.1:45678/callback';
const form = (fields) => new URLSearchParams(fields).toString();
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
export default [
  // Someone who has not signed in yet: requireUser refuses each, after the arguments are checked.
  by('mcanon', list({ numItems: 20, cursor: null })),
  by('mcanon', m('mcpOAuth:revoke', () => ({ grantId: absent }))),
  by('mcanon', m('mcpOAuth:revokeMany', () => ({ grantIds: [] }))),
  list({ numItems: 20, cursor: null }),
  list({ numItems: 1, cursor: '' }),
  list({ numItems: 50, cursor: '_end_cursor' }),
  ...[0, -1, 1.5, 51].map((numItems) => list({ numItems, cursor: 'invalid' })),
  list({ numItems: 1, cursor: null, endCursor: null }),
  list({ numItems: 1, cursor: null, maximumRowsRead: 1 }),
  list({ numItems: 1 }),
  m('mcpOAuth:revoke', () => ({ grantId: absent })),
  m('mcpOAuth:revokeMany', () => ({ grantIds: [] })),
  m('mcpOAuth:revokeMany', () => ({ grantIds: [absent, absent] })),
  m('mcpOAuth:revokeMany', () => ({ grantIds: Array(101).fill(absent) })),
  m('mcpOAuth:revoke', (s) => ({ grantId: s.ws })),
  m('mcpOAuth:revokeMany', (s) => ({ grantIds: [absent, s.ws] })),
  signIn('mcother'),
  by('mcother', list({ numItems: 20, cursor: null })),
  by('mcother', m('mcpOAuth:revoke', () => ({ grantId: absent }))),
  by('mcother', m('mcpOAuth:revokeMany', () => ({ grantIds: [absent] }))),
  // The sign-in endpoints, on an origin that is not configured.
  endpoint('mcpOAuth:metadata', '/.well-known/oauth-authorization-server'),
  endpoint('mcpOAuth:metadata', '/.well-known/oauth-protected-resource'),
  endpoint('mcpOAuth:metadata', '/.well-known/oauth-protected-resource/api/mcp'),
  endpoint('mcpOAuth:register', '/api/mcp/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Side client', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
  }),
  endpoint('mcpOAuth:register', '/api/mcp/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' }),
  endpoint('mcpOAuth:exchange', '/api/mcp/token', {
    method: 'POST',
    headers: FORM,
    body: form({ grant_type: 'authorization_code', client_id: 'atlas_client_none', code: 'atlas_code_none', redirect_uri: REDIRECT, code_verifier: 'a'.repeat(43) }),
  }),
  endpoint('mcpOAuth:exchange', '/api/mcp/token', {
    method: 'POST',
    headers: FORM,
    body: form({ grant_type: 'refresh_token', client_id: 'atlas_client_none', refresh_token: 'atlas_refresh_none' }),
  }),
  endpoint('mcpOAuth:exchange', '/api/mcp/token', { method: 'POST', headers: FORM, body: form({ grant_type: 'password' }) }),
  // Handler normalization and the configuration check for unrecognized paths under both prefixes.
  endpoint('mcpOAuth:exchange', '/api/mcp/token/', { method: 'POST', headers: FORM, body: form({ grant_type: 'password' }) }),
  endpoint('mcpOAuth:metadata', '/.well-known/oauth-protected-resource/api/mcp///'),
  endpoint('mcpOAuth:route', '/api/mcp/other'),
  endpoint('mcpOAuth:route', '/.well-known/oauth-authorization-server/other'),
  endpoint('mcpOAuth:rewrite', '/api/rewritten?__path=mcp%2Ftoken'),
  endpoint('mcpOAuth:rewrite', '/api/rewritten?__path=.well-known/oauth-authorization-server'),
  endpoint('mcpOAuth:rewrite', '/api/mcp?__path=unknown'),
  http('mcpOAuth:head', () => ({
    url: '/.well-known/oauth-authorization-server', method: 'HEAD', compare: ['allow', 'cache-control'],
  })),
  http('api:missingAssetHead', () => ({
    url: '/api/rewritten?__path=missing-asset', method: 'HEAD', compare: ['allow', 'cache-control', 'content-type'],
  })),
  http('keys:pair', () => ({ url: '/api/pair////', method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })),
];
