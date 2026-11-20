/* Dev mode sites on a project of their own, the approval popup's calls, and the three agent actions.
   Every kept step is the owner's (or the guest's room entry) with valid arguments on a live parent.
   Then the frame's HTTP routes (convex/http.ts:292-385) as far as they go without a connected browser:
   the frame for a site that is none, the call's refusals before and after its bearer is checked, a
   token that is none, and the paths and methods no route takes, each with the headers that come with it.
   Left out, and covered by the Rust tests in krnl-api's functions/devmode/tests.rs and
   devmode_http/tests.rs instead:
   - a connect that succeeds, which answers a fresh secret token, and so the frame of a real site and
     every call a connected browser makes (pins, screenshots, passes);
   - signing and the key set at /.well-known/devmode-jwks.json, which depend on ATLAS_DEVMODE_KEYS: the
     verify skill's backend sets a test key, and the core run here has none.
   The setup's projects and issue are only read; the guest joins with a code for this project alone. */
import { agent, by, http, m, mayFail, missing, NO_FOLDER, NO_ISSUE, NO_PROJECT, q, signIn } from './lib.mjs';
const BOT = 'Devmode Bot';
const APP = 'https://devmode.example.com';
const NO_SITE = missing(10190);
const VIEW = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' };
const call = (action, args) => agent(action, (s) => ({ key: s.devmodeKey, agent: BOT, args: args(s) }));
const save = (extra) => m('devmode:saveSite', (s) => ({ projectId: s.devmodeProject, name: 'App', origins: [APP], ...extra }));
const guest = (s) => by('dvg', s);
/** What the frame and the call say about themselves (convex/http.ts:296 and :26), and what a path no route
 *  takes answers with (hub/server/handler.ts:78). The site-wide headers today's dev server adds to the call
 *  are not compared: the core does not send them. */
const FRAME = ['content-type', 'cache-control', 'content-security-policy', 'referrer-policy', 'x-content-type-options', 'permissions-policy', 'strict-transport-security', 'retry-after'];
const CALL = ['content-type', 'cache-control', 'retry-after'];
const NO_ROUTE = ['content-type', 'cache-control', 'allow'];
const route = (fn, url, { method = 'GET', headers, body, compare } = {}) =>
  http(fn, () => ({ url, method, ...(headers ? { headers } : {}), ...(body === undefined ? {} : { body }), compare }));
const frame = (url) => route('http:devmodeFrame', url, { compare: FRAME });
/** A call as the frame makes it, with `auth` as its authorization (none when null). */
const devCall = (auth, body, url = '/api/devmode/call') =>
  route('http:devmodeCall', url, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body, compare: CALL });
const asks = (action) => JSON.stringify({ origin: APP, action, args: {} });
const NO_TOKEN = 'Bearer krnl_dev_side-by-side-token-that-is-none';
export default [
  q('devmode:issuePins', (s) => ({ issueId: s.i1 })),
  q('devmode:issuePins', () => ({ issueId: NO_ISSUE })),
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Devmode side by side' }), 'devmodeKey', (v) => v.key)),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Devmode checks' }), 'devmodeProject'),
  m('devmode:saveSite', (s) => ({ projectId: s.devmodeProject, name: 'App', origins: [`${APP}/`, 'http://app.localhost:5173'] }), 'devmodeSite'),
  save({ origins: ['bad'] }),
  save({ origins: ['http://devmode.example.com'] }),
  save({ origins: Array.from({ length: 21 }, (_, i) => `https://devmode${i}.example.com`) }),
  save({ name: ' ' }),
  save({ origins: [' '] }),
  save({ priority: 5 }),
  save({}), // Its address is already on App.
  save({ origins: ['https://assignee-devmode.example.com'], assigneeId: missing(10009) }),
  save({ origins: ['https://folder-devmode.example.com'], folderId: NO_FOLDER }),
  m('devmode:archiveSite', () => ({ siteId: NO_SITE })),
  m('devmode:saveSite', () => ({ projectId: NO_PROJECT, name: 'App', origins: [APP] })),
  q('devmode:sites', (s) => ({ projectId: s.devmodeProject })),
  q('devmode:sites', () => ({ projectId: NO_PROJECT })),
  m('devmode:saveSite', (s) => ({ projectId: s.devmodeProject, siteId: s.devmodeSite, name: 'Staging', origins: [APP], priority: 2 })),
  q('devmode:connectInfo', (s) => ({ siteId: s.devmodeSite, origin: APP })),
  q('devmode:connectInfo', (s) => ({ siteId: s.devmodeSite, origin: 'https://elsewhere.example.com' })),
  q('devmode:connectInfo', () => ({ siteId: 'nonsense', origin: APP })),
  // Each refused before a token is made, so none is spent from the connection budget.
  m('devmode:connect', (s) => ({ siteId: s.devmodeSite, origin: 'https://elsewhere.example.com' })),
  m('devmode:connect', () => ({ siteId: NO_SITE, origin: APP })),
  call('devmode_sites', () => ({ project: 'Devmode checks' })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', site: 'Staging', name: 'Preview' })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', name: 'Copy', origins: [APP] })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', name: 'Bare' })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', origins: [] })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', name: null })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', name: 'Bad', origins: 'https://bad.example.com' })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', name: 'Many', origins: Array(51).fill('https://many.example.com') })),
  call('devmode_site_remove', () => ({ project: 'Devmode checks', site: 'Missing' })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', name: 'Agent app', origins: ['https://agent-devmode.example.com'] })),
  call('devmode_site_remove', () => ({ project: 'Devmode checks', site: 'Agent app' })),
  // A guest who can only view this project's issues sees its sites, and may neither connect nor manage them.
  signIn('dvg'),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws, projectId: s.devmodeProject, perms: VIEW }), 'devmodeRoom'),
  guest(m('rooms:enter', (s) => ({ code: s.devmodeRoom.display }))),
  guest(q('devmode:sites', (s) => ({ projectId: s.devmodeProject }))),
  guest(q('devmode:connectInfo', (s) => ({ siteId: s.devmodeSite, origin: APP }))),
  guest(m('devmode:connect', (s) => ({ siteId: s.devmodeSite, origin: APP }))),
  guest(m('devmode:saveSite', (s) => ({ projectId: s.devmodeProject, name: 'Mine', origins: ['https://mine-devmode.example.com'] }))),
  guest(m('devmode:archiveSite', (s) => ({ siteId: s.devmodeSite }))),
  guest(q('devmode:issuePins', (s) => ({ issueId: s.i1 }))),
  m('devmode:archiveSite', (s) => ({ siteId: s.devmodeSite })),
  q('devmode:sites', (s) => ({ projectId: s.devmodeProject })),
  q('devmode:connectInfo', (s) => ({ siteId: s.devmodeSite, origin: APP })),
  m('devmode:connect', (s) => ({ siteId: s.devmodeSite, origin: APP })),
  m('devmode:saveSite', (s) => ({ projectId: s.devmodeProject, siteId: s.devmodeSite, name: 'Archived', origins: ['https://new-devmode.example.com'] })),

  // The frame for a site that is none, or none named, the trailing slash dropped.
  frame(`/api/devmode/frame?site=${NO_SITE}`),
  frame('/api/devmode/frame'),
  frame('/api/devmode/frame/?site=nonsense'),
  // The call: the bearer is checked before the body is read, then the body, then the token.
  devCall(null, asks('hello')),
  devCall('Basic krnl_dev_abc', asks('hello')),
  devCall('Bearer krnl_dev_', asks('hello')),
  devCall('Bearer krnl_dev_a b', asks('hello')),
  devCall(NO_TOKEN, '{'),
  devCall(NO_TOKEN, 'null'),
  devCall(NO_TOKEN, JSON.stringify({ origin: APP })),
  ...['hello', 'pins', 'pass', 'file', 'upload', 'launch', 'disconnect'].map((action) => devCall(NO_TOKEN, asks(action))),
  devCall(null, asks('hello'), '/api/devmode/call//'),
  // No route: another method on each path, a path under /api/devmode that is none, and HEAD.
  route('http:devmodeFrame', '/api/devmode/frame', { method: 'POST', compare: NO_ROUTE }),
  route('http:devmodeCall', '/api/devmode/call', { compare: NO_ROUTE }),
  route('http:devmodeJwks', '/.well-known/devmode-jwks.json', { method: 'POST', compare: NO_ROUTE }),
  route('http:devmodeCall', '/api/devmode', { compare: NO_ROUTE }),
  route('http:devmodeCall', '/api/devmode/x', { compare: NO_ROUTE }),
  ...['/api/devmode/frame', '/api/devmode/call', '/.well-known/devmode-jwks.json'].map((url) =>
    route('http:devmodeCall', url, { method: 'HEAD', compare: NO_ROUTE }),
  ),
];
