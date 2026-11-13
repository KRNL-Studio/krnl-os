/* Comparable ordinary pre-proof refusals and idle cancel only. Native uses real OS proof and
   hosted uses recent sign-in; their freshness refusals and success producers are intentionally
   different. No users:ensure, test identity or caller timestamp counts as authentication.
   Rust covers schedule success/14 days, owner notifications, closing access/cancel and internal
   due with batched kept-row/file/byte purge, using a cfg(test) verifier and the actual native route.
   Physical Mac auth, sleep-inclusive clock/sample-after-read fixes and UI are parent acceptance
   gates. This script never seeds proof, invokes destructive due or claims the native OS gate. */

import { by, m, missing, q, signIn } from './lib.mjs';

const owner = (step) => by('wdlife', step);
const peer = (step) => by('wdpeer', step);
const absent = missing(10017);

export default [
  owner(m('workspaceDeletion:schedule', () => ({ workspaceId: absent, confirm: 'Absent' }))),
  owner(m('workspaceDeletion:cancel', () => ({ workspaceId: absent }))),
  signIn('wdlife'),
  owner(m('workspaces:create', () => ({ name: 'Workspace lifecycle fixture' }), 'wdws')),
  owner(m('workspaceDeletion:schedule', (s) => ({ workspaceId: s.wdws, confirm: 'Wrong name' }))),
  owner(m('workspaceDeletion:schedule', (s) => ({ workspaceId: s.wdws }))),
  owner(m('workspaceDeletion:schedule', (s) => ({ workspaceId: s.wdws, confirm: 3 }))),
  owner(m('workspaceDeletion:schedule', () => ({ workspaceId: 'bad', confirm: 'Wrong' }))),
  owner(m('workspaceDeletion:cancel', (s) => ({ workspaceId: s.wdws, extra: true }))),
  owner(m('workspaceDeletion:cancel', (s) => ({ workspaceId: s.wdws }))),
  owner(m('rooms:createCode', (s) => ({ workspaceId: s.wdws }), 'wdcode')),
  signIn('wdpeer'),
  peer(m('workspaceDeletion:schedule', (s) => ({ workspaceId: s.wdws, confirm: 'Workspace lifecycle fixture' }))),
  peer(m('rooms:enter', (s) => ({ code: s.wdcode.display }))),
  peer(m('workspaceDeletion:schedule', (s) => ({ workspaceId: s.wdws, confirm: 'Workspace lifecycle fixture' }))),
  peer(m('workspaceDeletion:cancel', (s) => ({ workspaceId: s.wdws }))),
  owner(q('members:list', (s) => ({ workspaceId: s.wdws }), 'wdmembers')),
  owner(m('members:setRole', (s) => ({ memberId: s.wdmembers.find((p) => p.member.role !== 'owner').member._id, role: 'owner' }))),
  peer(m('workspaceDeletion:cancel', (s) => ({ workspaceId: s.wdws }))),
  owner(q('workspaces:get', (s) => ({ workspaceId: s.wdws }))),
];
