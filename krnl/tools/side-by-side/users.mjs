/* users: the account, its Terms and its name. The person's own name comes back at the end, for the
   scripts after this one. */

import { by, m, q, signIn } from './lib.mjs';

export default [
  q('users:me', () => ({})),
  m('users:acceptTerms', () => ({ version: 0 })),
  m('users:acceptTerms', () => ({ version: 1 })),
  q('users:me', () => ({})),
  // Accepting the same version again changes nothing.
  m('users:acceptTerms', () => ({ version: 1 })),
  m('users:acceptTerms', () => ({ version: '1' })),
  m('users:rename', () => ({ name: '   ' })),
  m('users:rename', () => ({ name: `  ${'A long name '.repeat(6)}  ` })),
  q('users:me', () => ({})),
  // The name people see in each workspace changes with it.
  q('members:mentionable', (s) => ({ workspaceId: s.ws })),
  m('users:rename', (s) => ({ name: s.name })),
  q('users:me', () => ({})),
  // Someone in no workspace still has an account of their own.
  signIn('out'),
  by('out', m('users:acceptTerms', () => ({ version: 1 }))),
  by('out', m('users:rename', () => ({ name: 'Out of it' }))),
  by('out', q('users:me', () => ({}))),
];
