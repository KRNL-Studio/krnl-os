/* Dev mode sites on a project of their own, and the three agent actions.
   connect is omitted because it returns a fresh secret token. Frame calls belong to the HTTP unit.
   signing may differ if ATLAS_DEVMODE_KEYS is configured on only one server.
   Kept steps are traced against devmode.ts and agentApi.ts; no runs or shared project changes. */
import { agent, m, mayFail, q, missing, NO_FOLDER, NO_PROJECT } from './lib.mjs';
const BOT = 'Devmode Bot';
const call = (action, args) => agent(action, (s) => ({ key: s.devmodeKey, agent: BOT, args: args(s) }));
const save = (extra) => m('devmode:saveSite', (s) => ({ projectId: s.devmodeProject, name: 'App', origins: ['https://devmode.example.com'], ...extra }));
export default [
  q('devmode:issuePins', (s) => ({ issueId: s.i1 })),
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Devmode side by side' }), 'devmodeKey', (v) => v.key)),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Devmode checks' }), 'devmodeProject'),
  m('devmode:saveSite', (s) => ({ projectId: s.devmodeProject, name: 'App', origins: ['https://devmode.example.com/', 'http://app.localhost:5173'] }), 'devmodeSite'),
  save({ origins: ['bad'] }),
  save({ origins: ['http://devmode.example.com'] }),
  save({ origins: Array.from({ length: 21 }, (_, i) => `https://devmode${i}.example.com`) }),
  save({ name: ' ' }),
  save({ origins: [' '] }),
  save({ priority: 5 }),
  save({}), // Duplicate origin.
  save({ origins: ['https://assignee-devmode.example.com'], assigneeId: missing(10009) }),
  save({ origins: ['https://folder-devmode.example.com'], folderId: NO_FOLDER }),
  m('devmode:archiveSite', () => ({ siteId: missing(10190) })),
  m('devmode:saveSite', () => ({ projectId: NO_PROJECT, name: 'App', origins: ['https://devmode.example.com'] })),
  q('devmode:sites', (s) => ({ projectId: s.devmodeProject })),
  q('devmode:signing', () => ({})),
  m('devmode:saveSite', (s) => ({ projectId: s.devmodeProject, siteId: s.devmodeSite, name: 'Staging', origins: ['https://devmode.example.com'], priority: 2 })),
  q('devmode:connectInfo', (s) => ({ siteId: s.devmodeSite, origin: 'https://devmode.example.com' })),
  q('devmode:connectInfo', (s) => ({ siteId: s.devmodeSite, origin: 'https://elsewhere.example.com' })),
  q('devmode:connectInfo', () => ({ siteId: 'nonsense', origin: 'https://devmode.example.com' })),
  call('devmode_sites', () => ({ project: 'Devmode checks' })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', site: 'Staging', name: 'Preview' })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', name: 'Copy', origins: ['https://devmode.example.com'] })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', name: 'Bare' })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', origins: [] })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', name: null })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', name: 'Bad', origins: 'https://bad.example.com' })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', name: 'Many', origins: Array(51).fill('https://many.example.com') })),
  call('devmode_site_remove', () => ({ project: 'Devmode checks', site: 'Missing' })),
  call('devmode_site_save', () => ({ project: 'Devmode checks', name: 'Agent app', origins: ['https://agent-devmode.example.com'] })),
  call('devmode_site_remove', () => ({ project: 'Devmode checks', site: 'Agent app' })),
  m('devmode:archiveSite', (s) => ({ siteId: s.devmodeSite })),
  q('devmode:sites', (s) => ({ projectId: s.devmodeProject })),
  q('devmode:connectInfo', (s) => ({ siteId: s.devmodeSite, origin: 'https://devmode.example.com' })),
  m('devmode:saveSite', (s) => ({ projectId: s.devmodeProject, siteId: s.devmodeSite, name: 'Archived', origins: ['https://new-devmode.example.com'] })),
];
