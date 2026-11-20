/* accountDeletion: preview, schedule and cancel, for a person with no account, with none of their own
   workspaces, alone in one, and the only owner of one shared with someone else.

   Every schedule here stops at the recent sign-in check or before it. The right email reaches it, and both
   sides refuse with reauth in the same words: a test person never signed in through WorkOS on today's
   backend, and is never the App's own profile on the core, which takes OS authentication instead
   (krnl/DECISIONS.md, 13 Nov 2026). So neither side can schedule, and the due job cannot be reached here.
   A schedule that succeeds, a pending cancel, the 7 days, the due job's purge and its continuations are
   checked by the core's own tests (account_deletion/tests.rs), which give proof through the real native
   route. A profile with no email, which types DELETE LOCAL PROFILE (krnl/DECISIONS.md, 20 Nov 2026),
   cannot be made here: every test person has one. users:ensure only makes the account. */

import { by, m, q, signIn } from './lib.mjs';

const owner = (step) => by('adlife', step);
const peer = (step) => by('adpeer', step);
// The caller's own email, as the dialog sends it once it matches.
const email = (s) => ({ confirm: s.caller.email });

export default [
  // No account yet.
  owner(q('accountDeletion:preview', () => ({}))),
  owner(q('accountDeletion:preview', () => ({ extra: true }))),
  owner(m('accountDeletion:schedule', () => ({ confirm: 'wrong@example.test' }))),
  owner(m('accountDeletion:cancel', () => ({}))),
  signIn('adlife'),
  // An account with no workspaces.
  owner(q('accountDeletion:preview', () => ({}))),
  owner(m('accountDeletion:schedule', () => ({}))),
  owner(m('accountDeletion:schedule', () => ({ confirm: null }))),
  owner(m('accountDeletion:schedule', () => ({ confirm: '', extra: true }))),
  owner(m('accountDeletion:schedule', () => ({ confirm: 'wrong@example.test' }))),
  owner(m('accountDeletion:schedule', email)),
  // Trimmed and compared ignoring case on both sides.
  owner(m('accountDeletion:schedule', (s) => ({ confirm: ` ${s.caller.email.toUpperCase()}\n` }))),
  owner(m('accountDeletion:cancel', () => ({ extra: true }))),
  owner(m('accountDeletion:cancel', () => ({}))),
  // Alone in a workspace.
  owner(m('workspaces:create', () => ({ name: 'Account lifecycle fixture' }), 'adws')),
  owner(q('accountDeletion:preview', () => ({}))),
  owner(m('accountDeletion:schedule', email)),
  owner(m('accountDeletion:cancel', () => ({}))),
  // The only owner of a workspace someone else is in, and that person's own plan.
  owner(m('rooms:createCode', (s) => ({ workspaceId: s.adws }), 'adcode')),
  signIn('adpeer'),
  peer(m('rooms:enter', (s) => ({ code: s.adcode.display }))),
  owner(q('accountDeletion:preview', () => ({}))),
  peer(q('accountDeletion:preview', () => ({}))),
  owner(m('accountDeletion:schedule', email)),
  owner(m('accountDeletion:cancel', () => ({}))),
  owner(q('accountDeletion:preview', () => ({}))),
  peer(m('accountDeletion:schedule', email)),
  peer(m('accountDeletion:cancel', () => ({}))),
  // Another owner, then the other person leaves.
  owner(q('members:list', (s) => ({ workspaceId: s.adws }), 'adpeople')),
  owner(m('members:setRole', (s) => ({
    memberId: s.adpeople.find((p) => p.member.role !== 'owner').member._id,
    role: 'owner',
  }))),
  owner(q('accountDeletion:preview', () => ({}))),
  peer(q('accountDeletion:preview', () => ({}))),
  owner(m('accountDeletion:schedule', email)),
  peer(m('members:leave', (s) => ({ workspaceId: s.adws }))),
  owner(q('accountDeletion:preview', () => ({}))),
];
