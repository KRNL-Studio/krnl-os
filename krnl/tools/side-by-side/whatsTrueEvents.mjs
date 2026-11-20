/* whatsTrueEvents: what's true?'s events route, POST /api/integration/whats-true/events (hub/convex/http.ts:387-412).
   Run against an unconfigured TS fixture (no WHATS_TRUE_ORIGIN, no WHATS_TRUE_SECRET), as the desktop sets
   neither (krnl/DECISIONS.md), so every request is answered 404 `not_configured` before its body is read: signed
   or not, JSON or not, and with a trailing slash. Other methods and paths under it are no route. Signed events,
   the issues they open and close, and the refusals after the signature are covered by the Rust tests. */
import { http } from './lib.mjs';

const PATH = '/api/integration/whats-true/events';
const event = JSON.stringify({
  id: 'stale.opened:stl_1',
  type: 'stale.opened',
  project: { id: 'nope' },
  product: { id: 'prd_1' },
  record: { id: 'stl_1', url: 'https://true.krnl.studio/app/p/cube-arena/stale/stl_1', title: 'Update Refunds', body: '' },
});
const post = (body, { url = PATH, method = 'POST', headers = {} } = {}) =>
  http('whatsTrue:events', () => ({
    url,
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body,
  }));
const signed = { 'x-whats-true-timestamp': String(Math.floor(Date.now() / 1000)), 'x-whats-true-signature': `sha256=${'0'.repeat(64)}` };

export default [
  post(event),
  post(event, { headers: signed }),
  post('{'),
  post(''),
  post(event, { url: `${PATH}/` }),
  post(event, { url: `${PATH}//` }),
  post(event, { url: `${PATH}/more` }),
  post(undefined, { method: 'GET' }),
  post(event, { method: 'PUT' }),
];
