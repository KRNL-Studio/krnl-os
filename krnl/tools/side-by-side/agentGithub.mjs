/* agentApi.ts:2535-2548 github_status and :2587-2596 github_proposals, over the agent HTTP route, with no repository
   connected and nothing configured on either side (D1). */
import { agent, m, NO_PROJECT, q } from './lib.mjs';

const BOT = 'codex@ghread';
const call = (action, args = () => ({}), keep) =>
  agent(action, (s) => ({ key: s.ghKey.key, agent: BOT, args: args(s) }), keep, (value) => value.result);
const both = (args) => [call('github_status', args), call('github_proposals', args)];
const perms = (issues) => ({ chat: 'view', issues, docs: 'view', boards: 'none', agents: 'none' });

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Github reads' }), 'ghProject'),
  m('projects:update', (s) => ({ projectId: s.ghProject, key: 'GHR' })),
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Github reads' }), 'ghKey'),
  ...both((s) => ({ project: s.ghProject })),
  ...both(() => ({ project: 'Github reads' })),
  ...both(() => ({ project: 'GHR' })),
  ...both(() => ({})),
  ...both(() => ({ project: 3 })),
  ...both(() => ({ project: 'Absent github project' })),
  ...both(() => ({ project: NO_PROJECT })),
  ...both((s) => ({ project: s.away })),
  m('github:setNoRepository', (s) => ({ projectId: s.ghProject, noRepository: true })),
  call('github_status', (s) => ({ project: s.ghProject })),
  q('members:mentionable', (s) => ({ workspaceId: s.ws }), 'ghBot', (value) => value.find((x) => x.name === BOT).id),
  // Viewing issues is enough to read both; not seeing them is refused.
  m('members:setAccess', (s) => ({ memberId: s.ghBot, perms: perms('view') })),
  ...both((s) => ({ project: s.ghProject })),
  m('members:setAccess', (s) => ({ memberId: s.ghBot, perms: perms('none') })),
  ...both((s) => ({ project: s.ghProject })),
  m('keys:revoke', (s) => ({ keyId: s.ghKey.id })),
  ...both((s) => ({ project: s.ghProject })),
];
