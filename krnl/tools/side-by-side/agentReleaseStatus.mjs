/* release_status only, over the real agent HTTP route, on projects and keys made here.
   Native has no provisioning service, so whole-answer equality requires an unconfigured TS fixture.
   Saved legacy/list links are Rust fixtures: the public source link route needs a remote service.
   Runs, folder seals, deleted projects and corrupt stored links are covered by Rust tests, without
   remote/provider calls or a run that would affect later scripts. No enable actions. The feed tools
   (release_feeds, release_feed_set, release_feed_retry) answer here before a product is linked, which
   both unconfigured backends refuse to do; a linked product with a connected repository is in the Rust
   tests (what_changed/agent_tests.rs). */
import { agent, by, m, q, signIn } from './lib.mjs';

const BOT = 'relstat@side';
const PEER = 'relpeer@side';
const call = (args = () => ({}), key = 'rsKey', bot = BOT, keep) =>
  agent('release_status', (s) => ({ key: s[key].key, agent: bot, args: args(s) }), keep, (value) => value.result);
const feeds = (action, args = () => ({})) =>
  agent(action, (s) => ({ key: s.rsKey.key, agent: BOT, args: args(s) }), undefined, (value) => value.result);
const perms = (issues, docs) => ({ chat: 'view', issues, docs, boards: 'none', agents: 'none' });

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Release status' }), 'rsProject'),
  m('projects:update', (s) => ({ projectId: s.rsProject, key: 'RSTAT' }), 'rsProjectKey'),
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Rel status' }), 'rsKey'),
  call((s) => ({ project: s.rsProject }), 'rsKey', BOT, 'rsStatus'),
  call(() => ({ project: 'Release status' })),
  call(() => ({ project: 'RSTAT' })),
  call(),
  ...[null, 3, '', 'x'.repeat(20001)].map((project) => call(() => ({ project }))),
  call(() => ({ project: 'Absent release project' })),
  call((s) => ({ project: s.away })),
  // The feed tools name a project and its linked product first; this one links none.
  ...['release_feeds', 'release_feed_set', 'release_feed_retry'].flatMap((action) => [
    feeds(action),
    feeds(action, () => ({ project: 'Release status' })),
    feeds(action, () => ({ project: 'RSTAT', product: 'elsewhere' })),
    feeds(action, () => ({ project: 'RSTAT', product: 7 })),
    feeds(action, () => ({ project: 'Absent release project' })),
  ]),
  feeds('release_feed_set', () => ({ project: 'Release status', repo: 'studio/arena', mode: 'all' })),
  feeds('release_feed_retry', () => ({ project: 'Release status', repo: 'x'.repeat(201) })),
  q('members:mentionable', (s) => ({ workspaceId: s.ws }), 'rsBot', (value) => value.find((x) => x.name === BOT).id),
  // Keep each setup result so a matching refusal cannot leave both sides testing the old access.
  ...[['edit', 'view'], ['view', 'edit'], ['none', 'edit'], ['edit', 'none']].flatMap(([issues, docs]) => [
    m('members:setAccess', (s) => ({ memberId: s.rsBot, perms: perms(issues, docs) }), `rsBotAccess:${issues}:${docs}`),
    call((s) => ({ project: s.rsProject })),
  ]),
  m('members:setAccess', (s) => ({ memberId: s.rsBot, perms: perms('edit', 'edit') }), 'rsBotAccessRestored'),
  signIn('relpeer'),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws, role: 'admin' }), 'rsInvite'),
  by('relpeer', m('rooms:enter', (s) => ({ code: s.rsInvite.display }), 'rsPeerJoined')),
  by('relpeer', q('workspaces:get', (s) => ({ workspaceId: s.ws }), 'rsPeer', (value) => value.me)),
  by('relpeer', m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Rel peer' }), 'rsPeerKey')),
  // Kept, so each change must succeed on both sides before the status after it is compared.
  m('members:setRole', (s) => ({ memberId: s.rsPeer._id, role: 'member' }), 'rsPeerMember'),
  call((s) => ({ project: s.rsProject }), 'rsPeerKey', PEER),
  m('members:setAccess', (s) => ({ memberId: s.rsPeer._id, perms: perms('none', 'none') }), 'rsPeerNoWork'),
  call((s) => ({ project: s.rsProject }), 'rsPeerKey', PEER),
  m('members:setAccess', (s) => ({ memberId: s.rsPeer._id, perms: { ...perms('none', 'none'), chat: 'none' } }), 'rsPeerNothing'),
  call((s) => ({ project: s.rsProject }), 'rsPeerKey', PEER),
  // A project the agent cannot see (agentApi.ts:453), then a revoked key.
  m('members:setAccess', (s) => ({ memberId: s.rsBot, perms: { ...perms('none', 'none'), chat: 'none' } }), 'rsBotNoAccess'),
  call((s) => ({ project: s.rsProject })),
  m('keys:revoke', (s) => ({ keyId: s.rsKey.id }), 'rsKeyRevoked'),
  call((s) => ({ project: s.rsProject })),
];
