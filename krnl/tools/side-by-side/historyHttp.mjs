/* historyHttp: the CLI's history route, POST /api/history (hub/convex/http.ts:94-162), with device
   keys keys:create makes. No key or no bearer, a body that is not JSON or names no sessions, a key
   that is none and a revoked one, a batch imported and imported again, label operations and ops
   there are none of, what the mutations' validators refuse and the field names no call can carry
   (both as the route words them), the trailing slashes the server strips, and the paths and methods
   that are no route. Each side sends its own key, and the answers name it <agent key>. */

import { http, m, missing } from './lib.mjs';

const AT = 1_760_000_000_000;
const NO_ITEM = missing(10030);
const NO_SESSION = missing(10029);
const session = (id, over = {}) => ({
  source: 'claude',
  id,
  title: 'Invoice rounding',
  startedAt: AT,
  from: 0,
  messages: [
    { role: 'user', at: AT, text: 'The invoice export drops the tax line' },
    { role: 'assistant', at: AT + 1, text: 'The rounding happens before the tax is added.' },
  ],
  ...over,
});

/** A request to the route as the CLI sends it: `body` as JSON unless it is text already, with this
 *  side's key unless `auth(s)` gives another authorization, or none. */
const send = (fn) => (body, { auth = (s) => `Bearer ${s.hk.key}`, url = '/api/history', method = 'POST' } = {}) =>
  http(fn, (s) => ({
    url,
    method,
    headers: { 'content-type': 'application/json', ...(auth(s) ? { authorization: auth(s) } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
const ingest = send('history:ingestWithKey');
const label = send('history:labelOp');

export default [
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'History CLI' }), 'hk'),
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Old laptop' }), 'gone'),
  m('keys:revoke', (s) => ({ keyId: s.gone.id })),

  // Before the body is read: no key, or not one sent as a bearer.
  ingest('{bad', { auth: () => null }),
  ingest('{bad', { auth: () => 'Basic abc' }),
  ingest('{bad', { auth: () => 'Bearer a b' }),
  // A body that is not JSON, or that names no sessions to import.
  ingest('{bad'),
  ingest('null'),
  ingest('[]'),
  ingest({ op: null, sessions: null }),
  // A key that is none, and a revoked one.
  ingest({ sessions: [] }, { auth: () => 'Bearer not-a-key' }),
  ingest({ sessions: [] }, { auth: (s) => `Bearer ${s.gone.key}` }),
  label({ op: 'nope' }, { auth: (s) => `Bearer ${s.gone.key}` }),

  // Imported, and again with nothing new; the bearer in any case.
  ingest({ sessions: [session('s1')] }),
  ingest({ sessions: [session('s1')] }),
  ingest({ sessions: [] }, { auth: (s) => `bEaReR  ${s.hk.key}` }),

  // Label operations: what needs writing, the watcher with only its booleans, and ops there are none of.
  label({ op: 'pending_write', limit: 1, idleMs: 0 }),
  label({ op: 'watching', claude: true, jev: 'yes' }),
  label({ op: 'nope' }),
  label({ op: '' }),
  label({ op: 'reproject' }),

  // What the validators refuse, named with the function they guard, and names no call can carry.
  label({ op: 3 }),
  label({ op: 'nope', limit: null }),
  ingest({ sessions: [[]] }),
  ingest({ sessions: [session('s2', { messages: [{ role: 'assistant', at: AT, text: 'Seen', seen: true }] })] }),
  label({ op: 'written', written: [{ source: 'claude', count: 2 }] }),
  label({ op: 'item_states', states: [{ id: NO_ITEM, state: 'open' }] }),
  label({ op: 'item_states', states: [{ id: NO_SESSION, state: 'resolved' }] }),
  label({ op: 'watching', written: null }),
  ingest({ sessions: [{ $id: 1 }] }),
  label({ op: 'written', written: [{ café: 1 }] }),

  // The server strips trailing slashes; any other path under the route, and any other method, is no route.
  ingest({ sessions: [] }, { url: '/api/history/' }),
  ingest({ sessions: [] }, { url: '/api/history///?owned=1' }),
  ingest({ sessions: [] }, { url: '/api/history/x' }),
  ingest({ sessions: [] }, { url: '/api/history//x/' }),
  ingest('', { method: 'PUT' }),
  http('history:ingestWithKey', () => '/api/history'),
];
