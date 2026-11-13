/* Native local-profile deletion and hosted account deletion share ordinary pre-proof refusals,
   preview and idle cancel. These calls deliberately stop before freshness: native OS reauth has
   different wording and no hosted sign-in counterpart. users:ensure is provisioning only.
   Schedule success, pending cancel, exact grace periods, internal due/continuations and local
   bytes are covered in Rust with a cfg(test) verifier through the real launch-bearer route.
   Physical Mac auth, sleep-inclusive clock/sample-after-read corrections and matching desktop
   confirmation UI remain parent gates. WorkOS deleteLogin/retry is excluded by the user's native
   separate-host decision. No runtime proof mock or destructive due invocation belongs in G1. */

import { by, m, q, signIn } from './lib.mjs';

const owner = (step) => by('adlife', step);
const peer = (step) => by('adpeer', step);

export default [
  owner(q('accountDeletion:preview', () => ({}))),
  owner(m('accountDeletion:schedule', () => ({ confirm: 'wrong@example.test' }))),
  owner(m('accountDeletion:cancel', () => ({}))),
  signIn('adlife'),
  owner(q('accountDeletion:preview', () => ({}))),
  owner(m('accountDeletion:schedule', () => ({}))),
  owner(m('accountDeletion:schedule', () => ({ confirm: null }))),
  owner(m('accountDeletion:schedule', () => ({ confirm: '', extra: true }))),
  owner(m('accountDeletion:schedule', () => ({ confirm: 'wrong@example.test' }))),
  owner(m('accountDeletion:cancel', () => ({ extra: true }))),
  owner(m('accountDeletion:cancel', () => ({}))),
  owner(m('workspaces:create', () => ({ name: 'Account lifecycle fixture' }), 'adws')),
  owner(m('rooms:createCode', (s) => ({ workspaceId: s.adws }), 'adcode')),
  signIn('adpeer'),
  peer(m('rooms:enter', (s) => ({ code: s.adcode.display }))),
  owner(q('accountDeletion:preview', () => ({}))),
  owner(m('accountDeletion:cancel', () => ({}))),
  owner(q('accountDeletion:preview', () => ({}))),
  peer(m('accountDeletion:cancel', () => ({}))),
];
