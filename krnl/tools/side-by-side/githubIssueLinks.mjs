/* github:issueLinks: public empty reads, missing/foreign/hidden issues, a member who cannot see
   issues, and argument refusals.
   No safe public producer seeds matching GitHub links on both backends. Populated retained-link
   projection, newest-50 ordering, ownership and migration coverage are Rust-only. This script
   claims no webhook, polling, repository connection or remote credential coverage. */

import { by, idOf, m, NO_ISSUE, q, signIn } from './lib.mjs';

const links = (issue) => q('github:issueLinks', (s) => ({ issueId: s[issue] }));

export default [
  links('i1'),
  links('far'),
  q('github:issueLinks', () => ({ issueId: NO_ISSUE })),
  q('github:issueLinks', () => ({})),
  q('github:issueLinks', () => ({ issueId: null })),
  q('github:issueLinks', () => ({ issueId: 3 })),
  q('github:issueLinks', () => ({ issueId: 'invalid' })),
  q('github:issueLinks', (s) => ({ issueId: s.project })),
  q('github:issueLinks', (s) => ({ issueId: s.i1, extra: true })),
  signIn('gl'),
  by('gl', links('i1')),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws }), 'glCode', (v) => v.display),
  by('gl', m('rooms:enter', (s) => ({ code: s.glCode }))),
  by('gl', q('workspaces:get', (s) => ({ workspaceId: s.ws }), 'glMember', (v) => v.me._id)),
  by('gl', links('i1')),
  by('gl', links('far')),
  m('folders:create', (s) => ({ projectId: s.project, name: 'Retained link access' }), 'glFolder'),
  m('issues:create', (s) => ({ projectId: s.project, folderId: s.glFolder, title: 'Retained link reader' }), 'glIssue', idOf),
  m('folders:setAccess', (s) => ({ folderId: s.glFolder, members: [s.me] })),
  by('gl', links('glIssue')),
  links('glIssue'),
  m('folders:setAccess', (s) => ({ folderId: s.glFolder, members: [s.me, s.glMember] })),
  by('gl', links('glIssue')),
  m('members:remove', (s) => ({ memberId: s.glMember })),
  by('gl', links('glIssue')),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws, perms: { chat: 'view', issues: 'none', docs: 'view', boards: 'none', agents: 'none' } }), 'glBlindCode', (v) => v.display),
  signIn('glblind'),
  by('glblind', m('rooms:enter', (s) => ({ code: s.glBlindCode }))),
  by('glblind', links('i1')),
];
