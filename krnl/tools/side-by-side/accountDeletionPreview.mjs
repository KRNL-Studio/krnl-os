/* Read-only accountDeletion:preview. Isolated people and workspaces keep other scripts' plans
   unchanged. Scheduling, cancelling and deleting accounts are outside this preview port. */

import { by, m, q, signIn } from './lib.mjs';

const own = (step) => by('delown', step);
const guest = (step) => by('delguest', step);

export default [
  // No account yet, then a provisioned person with no memberships.
  own(q('accountDeletion:preview', () => ({}))),
  own(q('accountDeletion:preview', () => ({ extra: true }))),
  signIn('delown'),
  own(q('accountDeletion:preview', () => ({}))),
  own(m('workspaces:create', () => ({ name: 'Deletion preview' }), 'dshared')),
  own(q('accountDeletion:preview', () => ({}))),
  own(m('rooms:createCode', (s) => ({ workspaceId: s.dshared }), 'dcode')),
  signIn('delguest'),
  guest(m('rooms:enter', (s) => ({ code: s.dcode.display }))),
  own(q('accountDeletion:preview', () => ({}))),
  guest(q('accountDeletion:preview', () => ({}))),
  own(q('members:list', (s) => ({ workspaceId: s.dshared }), 'dpeople')),
  own(m('members:setRole', (s) => ({
    memberId: s.dpeople.find((p) => p.member.role !== 'owner').member._id,
    role: 'owner',
  }))),
  own(q('accountDeletion:preview', () => ({}))),
  guest(q('accountDeletion:preview', () => ({}))),
  guest(m('members:leave', (s) => ({ workspaceId: s.dshared }))),
  own(q('accountDeletion:preview', () => ({}))),
];
