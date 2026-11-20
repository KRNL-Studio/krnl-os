/* The six docs tools over the real agent HTTP route, on projects and keys made here. No project here has
   docs linked, and the desktop links none (krnl/DECISIONS.md), so every call stops before what's true? is
   asked anything: at the caller, the project named, its knowledge, or the missing link. Reads of a linked
   project and the arguments each tool passes on are covered by the Rust tests, against a route table. */
import { agent, m, q } from './lib.mjs';

const BOT = 'docstools@side';
const TOOLS = ['docs_list', 'docs_get', 'docs_check', 'stale_list', 'facts_get', 'facts_usage'];
const call = (tool, args = () => ({})) =>
  agent(tool, (s) => ({ key: s.dtKey.key, agent: BOT, args: args(s) }), undefined, (value) => value.result);
const perms = (docs) => ({ chat: 'view', issues: 'view', docs, boards: 'none', agents: 'none' });

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Docs tools' }), 'dtProject'),
  m('projects:update', (s) => ({ projectId: s.dtProject, key: 'DTOOL' })),
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Docs tools' }), 'dtKey'),
  // Before the agent has checked in.
  call('docs_list', () => ({ project: 'Docs tools' })),
  agent('checkin', (s) => ({ key: s.dtKey.key, agent: BOT, args: {} })),
  // A project with no docs linked, named by id, name and key.
  ...TOOLS.map((tool) => call(tool, (s) => ({ project: s.dtProject }))),
  call('docs_list', () => ({ project: 'Docs tools' })),
  call('docs_list', () => ({ project: 'DTOOL' })),
  call('docs_get', (s) => ({ project: s.dtProject, docId: 'refunds' })),
  call('docs_check', (s) => ({ project: s.dtProject, text: 'Refunds within 24 hours.', tier: 'support' })),
  // No project, or one that is not a name, and an argument the tool does not take.
  call('docs_list'),
  ...[null, 3, '', ' '].map((project) => call('docs_list', () => ({ project }))),
  call('stale_list', (s) => ({ project: s.dtProject, command: 'review.decide' })),
  call('docs_list', () => ({ project: 'Absent docs project' })),
  // The agent without the project's knowledge.
  q('members:mentionable', (s) => ({ workspaceId: s.ws }), 'dtBot', (value) => value.find((x) => x.name === BOT).id),
  m('members:setAccess', (s) => ({ memberId: s.dtBot, perms: perms('none') })),
  call('docs_list', (s) => ({ project: s.dtProject })),
  m('members:setAccess', (s) => ({ memberId: s.dtBot, perms: perms('view') })),
  // A revoked key.
  m('keys:revoke', (s) => ({ keyId: s.dtKey.id })),
  call('docs_list', (s) => ({ project: s.dtProject })),
];
