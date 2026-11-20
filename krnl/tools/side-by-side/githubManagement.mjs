/* github.ts:410-423 and agentApi.ts:2567-2574 only. Owned project/device keys; no GitHub
   connection, credentials, feed work or kept-row activation. The full forProject projection
   depends on backend configuration, so Rust HTTP controls assert its flag separately.
   One-letter actor aliases fit the runner's default 11-letter prefix. Run/kept/rollback
   controls use the Rust tests, not fabricated outputs or global normalisation. */
import { agent, by, m, NO_PROJECT, q, signIn } from './lib.mjs';

const flag = (value) => m('github:setNoRepository', (s) => ({ projectId: s.gmProject, noRepository: value }));
const call = (args, keep, key = 'gmKey') => agent('github_no_repository', (s) => ({
  key: s[key].key, agent: key === 'gmKey' ? 'codex@gm' : 'codex@gmpeer', args: args(s),
}), keep, (value) => value.result);

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Github management' }), 'gmProject'),
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Github management' }), 'gmKey'),
  flag(true), flag(true), flag(false), flag(false),
  call((s) => ({ project: s.gmProject, no_repository: true }), 'gmTrue'),
  call((s) => ({ project: s.gmProject, no_repository: false }), 'gmFalse'),
  call(() => ({})),
  call((s) => ({ project: s.gmProject })),
  call((s) => ({ project: s.gmProject, no_repository: null })),
  call((s) => ({ project: s.gmProject, no_repository: 'true' })),
  call(() => ({ project: NO_PROJECT, no_repository: true })),
  call((s) => ({ project: s.away, no_repository: true })),
  m('github:setNoRepository', () => ({ projectId: NO_PROJECT, noRepository: true })),
  m('github:setNoRepository', (s) => ({ projectId: s.ws, noRepository: true })),
  m('github:setNoRepository', (s) => ({ projectId: s.gmProject, noRepository: null })),
  m('github:setNoRepository', (s) => ({ projectId: s.gmProject, noRepository: true, extra: 1 })),
  signIn('g'),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws, projectId: s.gmProject }), 'gmRoom'),
  by('g', m('rooms:enter', (s) => ({ code: s.gmRoom.display }))),
  by('g', q('workspaces:get', (s) => ({ workspaceId: s.ws }), 'gmMember', (v) => v.me._id)),
  by('g', flag(true)),
  m('members:setRole', (s) => ({ memberId: s.gmMember, role: 'admin' })),
  by('g', flag(true)),
  by('g', m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Github member device' }), 'gmMemberKey')),
  call((s) => ({ project: s.gmProject, no_repository: false }), 'gmAdmin', 'gmMemberKey'),
  m('members:setRole', (s) => ({ memberId: s.gmMember, role: 'member' })),
  call((s) => ({ project: s.gmProject, no_repository: true }), undefined, 'gmMemberKey'),
  m('keys:revoke', (s) => ({ keyId: s.gmMemberKey.id })),
  call((s) => ({ project: s.gmProject, no_repository: true }), undefined, 'gmMemberKey'),
  signIn('o'),
  by('o', flag(true)),
  flag(false),
];
