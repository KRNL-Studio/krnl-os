/* Stored MCP connection management (mcpOAuth.ts:520-598). There is no native consent/exchange
   endpoint, so positive stored-grant fixtures live in mcp_oauth/tests.rs. These public calls compare
   the empty account, missing-connection refusals, pagination validation and batch bounds without
   creating registrations, credentials, OAuth sessions or runner work. */
import { by, m, missing, q, signIn } from './lib.mjs';

const absent = missing(10106);
const list = (opts) => q('mcpOAuth:list', () => ({ paginationOpts: opts }));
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
];
