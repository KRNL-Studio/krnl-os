/* Dev mode sites on a project of their own, the approval popup's calls, and the three agent actions.
   Every kept step is the owner's (or the guest's room entry) with valid arguments on a live parent.
   Left out, and covered by the Rust tests in krnl-api's functions/devmode/tests.rs instead:
   - a connect that succeeds, which answers a fresh secret token;
   - signing, which says whether ATLAS_DEVMODE_KEYS is set: the verify skill's backend sets a test key,
     and the core run here has none;
   - the frame's calls (frameSite, frameRead, framePass, frameWrite) and so pins and screenshots, whose
     routes are not mounted in the core yet.
   The setup's projects and issue are only read; the guest joins with a code for this project alone. */
import { agent, by, m, mayFail, missing, NO_FOLDER, NO_ISSUE, NO_PROJECT, q, signIn } from './lib.mjs';
const BOT = 'Devmode Bot';
const APP = 'https://devmode.example.com';
const NO_SITE = missing(10190);
const VIEW = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' };
const call = (action, args) => agent(action, (s) => ({ key: s.devmodeKey, agent: BOT, args: args(s) }));
const save = (extra) => m('devmode:saveSite', (s) => ({ projectId: s.devmodeProject, name: 'App', origins: [APP], ...extra }));
const guest = (s) => by('dvg', s);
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
];
