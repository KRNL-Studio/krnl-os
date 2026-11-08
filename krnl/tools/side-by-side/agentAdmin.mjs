/* Agent administration (KOB-185): the run's person owns the device key. Changes to projects use
   two projects made here. Each refusal keeps the same arguments on both sides. */
import { agent, by, m, mayFail, q, signIn, step } from './lib.mjs';

const BOT = 'Admin Bot';
const PEER = 'Admin Peer Bot';
const call = (action, args = () => ({}), key = 'agentKey', bot = BOT) =>
  agent(action, (s) => ({ key: s[key], agent: bot, args: args(s) }));
const kept = (action, args, keep) =>
  agent(action, (s) => ({ key: s.agentKey, agent: BOT, args: args(s) }), keep, (v) => v.result);
const peer = (action, args = () => ({})) => call(action, args, 'adminPeerKey', PEER);

export default [
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Administration parity' }), 'agentKey', (v) => v.key)),
  call('checkin'),
  kept('project_add', () => ({ name: 'Admin notes' }), 'adminProject'),
  call('project_add', () => ({ name: 'Admin notes' })),
  call('project_add', (s) => ({ name: s.adminProject.key })),
  kept('project_add', () => ({ name: 'Admin settings' }), 'adminSettings'),
  call('project_add'),
  call('project_add', () => ({ name: 'n'.repeat(81) })),
  call('project_add', () => ({ name: 3 })),
  call('project_update', (s) => ({ project: s.adminSettings.id, name: 'Admin settings 2027', key: 'g-27', color: '#4f46e5', description: 'A gathering' })),
  call('project_update', () => ({ project: 'G27', status: 'archived' })),
  call('project_update', (s) => ({ project: s.adminSettings.id, status: 'active' })),
  call('project_update', (s) => ({ project: s.adminSettings.id, key: s.adminProject.key })),
  call('project_update', (s) => ({ project: s.adminProject.id, key: 'NOTE' })),
  call('project_update', (s) => ({ project: s.adminSettings.id, key: s.adminProject.key })),
  call('project_update'),
  call('project_update', (s) => ({ project: s.adminSettings.id })),
  call('project_update', (s) => ({ project: s.adminSettings.id, rules: null })),
  ...[
    { name: '' }, { name: null }, { name: 'n'.repeat(81) }, { key: '--' }, { key: 'abcdef' },
    { key: 'k'.repeat(51) }, { key: null }, { color: 'blue' }, { color: 'c'.repeat(21) },
    { color: false }, { description: 'd'.repeat(2001) }, { description: null }, { status: 'gone' },
  ].map((change) => call('project_update', (s) => ({ project: s.adminSettings.id, ...change }))),
  call('project_update', (s) => ({ project: s.away, name: 'Taken' })),
  call('project_update', () => ({ project: 'No such project', name: 'Taken' })),

  // Room code defaults, optional project, partial permissions, and revocation by text and id.
  kept('invite_create', () => ({ max_uses: 4, expires_in_days: 7 }), 'adminInvite'),
  kept('invite_create', (s) => ({ project: s.adminProject.id, role: 'guest', perms: { agents: 'view' } }), 'adminGuestInvite'),
  call('invites'),
  call('invite_revoke', (s) => ({ code: s.adminGuestInvite.code.toLowerCase().replace('-', '') })),
  call('invite_revoke', (s) => ({ code: s.adminGuestInvite.id })),
  call('invite_revoke', () => ({ code: 'NOPE-NOPE' })),
  call('invite_revoke'),
  ...[
    { role: 'owner' }, { role: null }, { perms: null }, { perms: [] }, { perms: { files: 'edit' } },
    { perms: { chat: 'all' } }, { perms: { 10: 'edit', 2: 'view', chat: 'all' } }, { max_uses: 0 }, { max_uses: '2' }, { expires_in_days: 400 },
    { expires_in_days: 1.5 }, { project: null },
  ].map((args) => call('invite_create', () => args)),

  // Two people join. The peer's key is made as an admin, then its owner becomes a member.
  signIn('adminpeer'),
  by('adminpeer', m('rooms:enter', (s) => ({ code: s.adminInvite.code }))),
  by('adminpeer', q('workspaces:get', (s) => ({ workspaceId: s.ws }), 'adminPeer', (v) => v.me)),
  call('member_role', (s) => ({ member: s.adminPeer._id, role: 'admin' })),
  by('adminpeer', mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Administration peer' }), 'adminPeerKey', (v) => v.key))),
  call('member_role', (s) => ({ member: s.adminPeer._id, role: 'member' })),
  peer('checkin'),
  call('member_role', (s) => ({ member: s.adminPeer._id, role: 'boss' })),
  call('member_role', (s) => ({ member: s.adminPeer._id })),
  call('member_role'),
  call('member_role', () => ({ member: PEER, role: 'admin' })),
  call('member_role', () => ({ member: BOT, role: 'member' })),
  call('member_role', (s) => ({ member: s.me, role: 'member' })),
  call('member_access', (s) => ({ member: s.adminPeer._id, project: s.adminProject.id, perms: { docs: 'view', agents: 'view' } })),
  call('member_access', (s) => ({ member: s.adminPeer._id, perms: { docs: 'view' } })),
  call('member_access', (s) => ({ member: s.adminPeer._id, project: s.adminProject.id, perms: null })),
  call('member_access', (s) => ({ member: s.adminPeer._id })),
  call('member_access', () => ({ member: BOT, perms: {} })),
  call('member_remove', (s) => ({ member: s.adminPeer._id, confirm: 'wrong' })),
  call('member_remove', (s) => ({ member: s.adminPeer._id })),
  call('member_remove', (s) => ({ member: s.me, confirm: s.name })),
  peer('workspace_update', () => ({ name: 'Mine now' })),
  peer('invite_create'),
  peer('invites'),
  peer('invite_revoke', (s) => ({ code: s.adminInvite.id })),
  peer('member_role', (s) => ({ member: s.me, role: 'member' })),
  peer('member_access', (s) => ({ member: s.me, perms: {} })),
  peer('member_remove', (s) => ({ member: s.me, confirm: s.name })),

  // An admin's agent cannot make owners or remove one. An agent may not create projects as a guest.
  call('member_role', (s) => ({ member: s.adminPeer._id, role: 'admin' })),
  peer('member_role', (s) => ({ member: s.me, role: 'owner' })),
  peer('member_remove', (s) => ({ member: s.me, confirm: s.name })),
  q('members:mentionable', (s) => ({ workspaceId: s.ws }), 'adminBotId', (v) => v.find((x) => x.name === BOT).id),
  m('members:setRole', (s) => ({ memberId: s.adminBotId, role: 'guest' })),
  call('project_add', () => ({ name: 'Admin forbidden project' })),
  m('members:setRole', (s) => ({ memberId: s.adminBotId, role: 'member' })),
  m('members:setAccess', (s) => ({ memberId: s.adminBotId, perms: { chat: 'edit', issues: 'comment', docs: 'edit', boards: 'edit', agents: 'edit' } })),
  call('project_update', (s) => ({ project: s.adminSettings.id, name: 'Mine now' })),
  m('members:setAccess', (s) => ({ memberId: s.adminBotId, perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' } })),

  // A run's own token cannot make any of these decisions.
  step('action', 'runs:start', (s) => ({ agentId: s.adminBotId, prompt: 'Check administration refusals' }), 'adminRun'),
  agent('run_claim', (s) => ({ key: s.agentKey, agent: BOT, args: { id: s.adminRun, device: 'parity', runner: 'r1', hold: true, levels: true } }), 'adminRunKey', (v) => v.result.token),
  ...[
    ['workspace_update', () => ({ name: 'Run rename' })], ['invite_create', () => ({})], ['invites', () => ({})],
    ['invite_revoke', (s) => ({ code: s.adminInvite.id })],
    ['member_role', (s) => ({ member: s.adminPeer._id, role: 'member' })],
    ['member_access', (s) => ({ member: s.adminPeer._id, perms: {} })],
    ['member_remove', (s) => ({ member: s.adminPeer._id, confirm: s.adminPeer.name })],
  ].map(([action, args]) => call(action, args, 'adminRunKey')),
  call('run_update', (s) => ({ id: s.adminRun, status: 'done' })),

  call('workspace_update', () => ({ name: '  Administration studio  ' })),
  call('workspace_update'),
  call('workspace_update', () => ({ name: null })),
  call('workspace_update', () => ({ name: '   ' })),
  call('workspace_update', () => ({ name: 'n'.repeat(61) })),
  call('workspace_update', () => ({ name: 'Studio' })),
  call('member_remove', (s) => ({ member: s.adminPeer._id, confirm: s.adminPeer.name })),
  call('invite_revoke', (s) => ({ code: s.adminInvite.id })),
  call('invites'),
];
