/* The Releases tools that ask what changed? (release_products, release_enable, release_unlink,
   release_drafts, release_capture), over the real agent HTTP route, on a project and keys made here.
   Both backends must run unconfigured: no provisioning (D4) and no sealing key (D5), so nothing is
   linked and every answer comes before what changed? would be asked. A linked product needs a
   stand-in service, so drafts, captures and unlinking through a link are Rust tests
   (what_changed/agent_tests.rs). A capture is called only where it refuses before reading
   ATLAS_PUBLIC_URL, which today's backend in the verify instance has and the core has not (KOB-325).
   Runs are left out, as in agentReleaseStatus.mjs. release_status is agentReleaseStatus.mjs's. */
import { agent, by, m, q, signIn } from './lib.mjs';

const BOT = 'relwc@side';
const PEER = 'relwcpeer@side';
const call = (action, args = () => ({}), key = 'wcKey', bot = BOT) =>
  agent(action, (s) => ({ key: s[key].key, agent: bot, args: args(s) }), undefined, (value) => value.result);
const TOOLS = ['release_products', 'release_enable', 'release_unlink', 'release_drafts', 'release_capture'];

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Agent releases' }), 'wcAgentProject'),
  m('projects:update', (s) => ({ projectId: s.wcAgentProject, key: 'AREL' })),
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Rel tools' }), 'wcKey'),
  // Each tool asks first for what it is about, and refuses text it would have to cut.
  ...TOOLS.map((action) => call(action)),
  ...[null, 3, '', ' ', 'x'.repeat(201)].map((project) => call('release_drafts', () => ({ project }))),
  call('release_unlink', () => ({ project: 'Agent releases', product: 7 })),
  call('release_products', () => ({ project: 'Absent release project' })),
  // Enable releases is off (D4) and the sealing key is unset (D5).
  call('release_products', () => ({ project: 'Agent releases' })),
  call('release_enable', () => ({ project: 'AREL' })),
  call('release_enable', () => ({ project: 'AREL', workspace: 'personal', slug: 'agent-releases' })),
  call('release_enable', () => ({ project: 'AREL', workspace: 'personal', slug: 'Agent' })),
  call('release_enable', () => ({ project: 'AREL', workspace: 'personal', name: 'x'.repeat(201) })),
  // Nothing is linked: nothing to unlink, and nothing to read drafts from.
  call('release_unlink', (s) => ({ project: s.wcAgentProject })),
  call('release_drafts', () => ({ project: 'Agent releases' })),
  call('release_drafts', () => ({ project: 'Agent releases', product: 'elsewhere' })),
  // A capture of an issue that is not finished, of one that is not there, and in another project.
  m('issues:create', (s) => ({ projectId: s.wcAgentProject, title: 'Still open' }), 'wcAgentOpen'),
  call('release_capture', (s) => ({ issue: s.wcAgentOpen.key })),
  call('release_capture', (s) => ({ issue: s.wcAgentOpen.id, project: 'Agent releases' })),
  call('release_capture', () => ({ issue: 'AREL-999' })),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Agent releases other' }), 'wcAgentOther'),
  call('release_capture', (s) => ({ issue: s.wcAgentOpen.key, project: 'Agent releases other' })),
  // An agent whose device belongs to a member, who may not link products.
  signIn('relwcpeer'),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws, role: 'member' }), 'wcInvite'),
  by('relwcpeer', m('rooms:enter', (s) => ({ code: s.wcInvite.display }))),
  // Only an owner or admin can make a key, so the key is made as an admin and its owner then becomes a member.
  by('relwcpeer', q('workspaces:get', (s) => ({ workspaceId: s.ws }), 'wcPeer', (v) => v.me)),
  m('members:setRole', (s) => ({ memberId: s.wcPeer._id, role: 'admin' })),
  by('relwcpeer', m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Rel tools peer' }), 'wcPeerKey')),
  m('members:setRole', (s) => ({ memberId: s.wcPeer._id, role: 'member' })),
  ...['release_products', 'release_unlink'].map((action) => call(action, () => ({ project: 'Agent releases' }), 'wcPeerKey', PEER)),
  call('release_enable', () => ({ project: 'Agent releases', workspace: 'personal' }), 'wcPeerKey', PEER),
  call('release_drafts', () => ({ project: 'Agent releases' }), 'wcPeerKey', PEER),
  call('release_capture', (s) => ({ issue: s.wcAgentOpen.key }), 'wcPeerKey', PEER),
];
