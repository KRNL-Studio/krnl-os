/* github.ts:410-423 and agentApi.ts:2567-2574, then github.ts:373-440 and :615-696 and agentApi.ts:2550-2621 with no
   repository, stray or proposal to act on (G3). Owned project/device keys; no GitHub
   connection, credentials, feed work or kept-row activation. The full forProject projection
   depends on backend configuration, so Rust HTTP controls assert its flag separately.
   One-letter actor aliases fit the runner's default 11-letter prefix. Run/kept/rollback
   controls use the Rust tests, not fabricated outputs or global normalisation. */
import { agent, by, m, missing, NO_PROJECT, q, signIn } from './lib.mjs';

const NO_REPO = missing(10181);
const NO_STRAY = missing(10310);
const NO_PROPOSAL = missing(10320);

const flag = (value) => m('github:setNoRepository', (s) => ({ projectId: s.gmProject, noRepository: value }));
const call = (args, keep, key = 'gmKey') => agent('github_no_repository', (s) => ({
  key: s[key].key, agent: key === 'gmKey' ? 'codex@gm' : 'codex@gmpeer', args: args(s),
}), keep, (value) => value.result);
const tool = (action, args) =>
  agent(action, (s) => ({ key: s.gmKey.key, agent: 'codex@gm', args: args(s) }), undefined, (value) => value.result);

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
  // github.ts:373-440 and :615-696 with no repository, stray or proposal to act on (G3).
  m('github:unlinkRepo', () => ({ id: NO_REPO })),
  m('github:unlinkRepo', (s) => ({ id: s.gmProject })),
  m('github:unlinkRepo', () => ({})),
  m('github:setAutomation', () => ({ id: NO_REPO, automation: false })),
  m('github:setAutomation', () => ({ id: NO_REPO })),
  m('github:setAutomation', () => ({ id: NO_REPO, automation: 'false' })),
  m('github:dismissStray', () => ({ id: NO_STRAY })),
  m('github:dismissStray', (s) => ({ id: s.gmProject })),
  ...['github:acceptProposals', 'github:dismissProposals'].flatMap((path) => [
    m(path, () => ({ ids: [] })),
    m(path, () => ({ ids: [NO_PROPOSAL, NO_PROPOSAL] })),
    m(path, () => ({ ids: Array(51).fill(NO_PROPOSAL) })),
    m(path, (s) => ({ ids: [s.gmProject] })),
    m(path, () => ({ ids: NO_PROPOSAL })),
  ]),
  // agentApi.ts:2550-2621, the agent forms.
  tool('github_unlink', (s) => ({ project: s.gmProject, repo: 'krnl/none' })),
  tool('github_unlink', (s) => ({ project: s.gmProject })),
  tool('github_unlink', (s) => ({ project: s.gmProject, repo: 'x'.repeat(201) })),
  tool('github_unlink', () => ({ repo: 'krnl/none' })),
  tool('github_automation', (s) => ({ project: s.gmProject, repo: 'krnl/none', automation: true })),
  tool('github_automation', (s) => ({ project: s.gmProject, repo: 'krnl/none' })),
  tool('github_dismiss_stray', (s) => ({ project: s.gmProject, stray: NO_STRAY })),
  tool('github_dismiss_stray', (s) => ({ project: s.gmProject, stray: 'nope' })),
  tool('github_dismiss_stray', (s) => ({ project: s.gmProject })),
  tool('github_dismiss_stray', (s) => ({ project: s.gmProject, stray: 'x'.repeat(101) })),
  tool('github_proposals_decide', (s) => ({ project: s.gmProject })),
  tool('github_proposals_decide', (s) => ({ project: s.gmProject, accept: [], dismiss: [] })),
  tool('github_proposals_decide', (s) => ({ project: s.gmProject, accept: NO_PROPOSAL })),
  tool('github_proposals_decide', (s) => ({ project: s.gmProject, accept: [''] })),
  tool('github_proposals_decide', (s) => ({ project: s.gmProject, accept: null })),
  tool('github_proposals_decide', (s) => ({ project: s.gmProject, dismiss: [1] })),
  tool('github_proposals_decide', (s) => ({ project: s.gmProject, accept: Array(51).fill(NO_PROPOSAL) })),
  tool('github_proposals_decide', (s) => ({ project: s.gmProject, accept: ['nope'], dismiss: 3 })),
  tool('github_proposals_decide', (s) => ({ project: s.gmProject, accept: [NO_PROPOSAL], dismiss: [NO_PROPOSAL] })),
  tool('github_proposals_decide', (s) => ({ project: s.gmProject, accept: [NO_PROPOSAL] })),
  tool('github_proposals_decide', () => ({ project: NO_PROJECT, accept: [NO_PROPOSAL] })),
  // A member who is not an admin is refused only once there is something to act on.
  by('g', m('github:unlinkRepo', () => ({ id: NO_REPO }))),
  by('g', m('github:dismissStray', () => ({ id: NO_STRAY }))),
  by('g', m('github:acceptProposals', () => ({ ids: [NO_PROPOSAL] }))),
];
