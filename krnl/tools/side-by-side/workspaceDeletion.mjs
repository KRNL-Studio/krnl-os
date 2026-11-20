/* workspaceDeletion: schedule and cancel, by an owner, by someone outside the workspace, by a member and by a
   second owner.

   Every schedule here stops at the recent sign-in check or before it. The right name reaches it, and both
   sides refuse with reauth in the same words: a test person never signed in through WorkOS on today's
   backend, and is never the App's own profile on the core, which takes OS authentication instead
   (krnl/DECISIONS.md, 13 Nov 2026). So neither side can schedule, and the due job cannot be reached here.
   The refusals after that check (already being deleted, an unfinished Enable releases, linked releases and
   docs), a schedule that succeeds with its 14 days and owner notices, closing access, a pending cancel and
   the due job's purge, kept rows and files included, are checked by the core's own tests
   (workspace_deletion/tests.rs), which give proof through the real native route. */

import { by, m, missing, q, signIn } from './lib.mjs';

const owner = (step) => by('wdlife', step);
const peer = (step) => by('wdpeer', step);
const absent = missing(10017);
const NAME = 'Workspace lifecycle fixture';

export default [
  owner(m('workspaceDeletion:schedule', () => ({ workspaceId: absent, confirm: 'Absent' }))),
  owner(m('workspaceDeletion:cancel', () => ({ workspaceId: absent }))),
  signIn('wdlife'),
  owner(m('workspaces:create', () => ({ name: NAME }), 'wdws')),
  owner(m('workspaceDeletion:schedule', (s) => ({ workspaceId: s.wdws, confirm: 'Wrong name' }))),
  owner(m('workspaceDeletion:schedule', (s) => ({ workspaceId: s.wdws, confirm: NAME.toLowerCase() }))),
  owner(m('workspaceDeletion:schedule', (s) => ({ workspaceId: s.wdws }))),
  owner(m('workspaceDeletion:schedule', (s) => ({ workspaceId: s.wdws, confirm: 3 }))),
  owner(m('workspaceDeletion:schedule', () => ({ workspaceId: 'bad', confirm: 'Wrong' }))),
  owner(m('workspaceDeletion:schedule', (s) => ({ workspaceId: s.wdws, confirm: NAME }))),
  owner(m('workspaceDeletion:schedule', (s) => ({ workspaceId: s.wdws, confirm: ` ${NAME}\n` }))),
  owner(m('workspaceDeletion:cancel', (s) => ({ workspaceId: s.wdws, extra: true }))),
  owner(m('workspaceDeletion:cancel', (s) => ({ workspaceId: s.wdws }))),
  owner(m('rooms:createCode', (s) => ({ workspaceId: s.wdws }), 'wdcode')),
  signIn('wdpeer'),
  peer(m('workspaceDeletion:schedule', (s) => ({ workspaceId: s.wdws, confirm: NAME }))),
  peer(m('workspaceDeletion:cancel', (s) => ({ workspaceId: s.wdws }))),
  peer(m('rooms:enter', (s) => ({ code: s.wdcode.display }))),
  peer(m('workspaceDeletion:schedule', (s) => ({ workspaceId: s.wdws, confirm: NAME }))),
  peer(m('workspaceDeletion:cancel', (s) => ({ workspaceId: s.wdws }))),
  owner(q('members:list', (s) => ({ workspaceId: s.wdws }), 'wdmembers')),
  owner(m('members:setRole', (s) => ({ memberId: s.wdmembers.find((p) => p.member.role !== 'owner').member._id, role: 'owner' }))),
  peer(m('workspaceDeletion:schedule', (s) => ({ workspaceId: s.wdws, confirm: NAME }))),
  peer(m('workspaceDeletion:cancel', (s) => ({ workspaceId: s.wdws }))),
  owner(q('workspaces:get', (s) => ({ workspaceId: s.wdws }))),
];
