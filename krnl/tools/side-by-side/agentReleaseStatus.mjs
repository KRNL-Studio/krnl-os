/* release_status only, over the real agent HTTP route, on projects and keys made here.
   Native has no provisioning service, so whole-answer equality requires an unconfigured TS fixture.
   Saved legacy/list links are Rust fixtures: the public source link route needs a remote service.
   Runs, folder seals, deleted projects and corrupt stored links are covered by Rust tests, without
   remote/provider calls or a run that would affect later scripts. No feeds or enable actions. */
import { agent, by, m, q, signIn } from './lib.mjs';

const BOT = 'relstat@side';
const PEER = 'relpeer@side';
const call = (args = () => ({}), key = 'rsKey', bot = BOT, keep) =>
  agent('release_status', (s) => ({ key: s[key].key, agent: bot, args: args(s) }), keep, (value) => value.result);
const perms = (issues, docs) => ({ chat: 'view', issues, docs, boards: 'none', agents: 'none' });

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Release status' }), 'rsProject'),
  m('projects:update', (s) => ({ projectId: s.rsProject, key: 'RSTAT' })),
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Rel status' }), 'rsKey'),
  call((s) => ({ project: s.rsProject }), 'rsKey', BOT, 'rsStatus'),
  call(() => ({ project: 'Release status' })),
  call(() => ({ project: 'RSTAT' })),
  call(),
  ...[null, 3, '', 'x'.repeat(20001)].map((project) => call(() => ({ project }))),
  call(() => ({ project: 'Absent release project' })),
  call((s) => ({ project: s.away })),
  q('members:mentionable', (s) => ({ workspaceId: s.ws }), 'rsBot', (value) => value.find((x) => x.name === BOT).id),
  ...[['edit', 'view'], ['view', 'edit'], ['none', 'edit'], ['edit', 'none']].flatMap(([issues, docs]) => [
    m('members:setAccess', (s) => ({ memberId: s.rsBot, perms: perms(issues, docs) })),
    call((s) => ({ project: s.rsProject })),
  ]),
  m('members:setAccess', (s) => ({ memberId: s.rsBot, perms: perms('edit', 'edit') })),
  signIn('relpeer'),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws, role: 'admin' }), 'rsInvite'),
  by('relpeer', m('rooms:enter', (s) => ({ code: s.rsInvite.display }))),
  by('relpeer', q('workspaces:get', (s) => ({ workspaceId: s.ws }), 'rsPeer', (value) => value.me)),
  by('relpeer', m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Rel peer' }), 'rsPeerKey')),
  m('members:setRole', (s) => ({ memberId: s.rsPeer._id, role: 'member' })),
  call((s) => ({ project: s.rsProject }), 'rsPeerKey', PEER),
  m('members:setAccess', (s) => ({ memberId: s.rsPeer._id, perms: perms('none', 'none') })),
  call((s) => ({ project: s.rsProject }), 'rsPeerKey', PEER),
  m('members:setAccess', (s) => ({ memberId: s.rsPeer._id, perms: { ...perms('none', 'none'), chat: 'none' } })),
  call((s) => ({ project: s.rsProject }), 'rsPeerKey', PEER),
  // A project the agent cannot see (agentApi.ts:453), then a revoked key.
  m('members:setAccess', (s) => ({ memberId: s.rsBot, perms: { ...perms('none', 'none'), chat: 'none' } })),
  call((s) => ({ project: s.rsProject })),
  m('keys:revoke', (s) => ({ keyId: s.rsKey.id })),
  call((s) => ({ project: s.rsProject })),
];
