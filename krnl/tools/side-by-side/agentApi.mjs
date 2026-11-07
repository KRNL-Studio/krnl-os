/* agentApi: what an agent gets back, from POST /api/agent and from the MCP server, with a device key
   the run's person made. The folder steps cover a nested path, the project filter and a folder only
   the person is let into.

   The verify instance serves http://127.0.0.1, so today's /api/mcp answers 503 "Remote MCP is not
   configured" (hub/server/mcpConfig.ts wants HTTPS) until the instance allows local MCP (KOB-348). */

import { agent, m, mayFail, mcp } from './lib.mjs';

const BOT = 'Side Bot';
/** One agent API call by `name` (or `name(state)`), with the kept key. */
const call = (action, args = () => ({}), name = BOT) =>
  agent(action, (s) => ({ key: s.agentKey, agent: typeof name === 'function' ? name(s) : name, args: args(s) }));
/** One MCP request by BOT, with the kept key. */
const rpc = (method, params = () => ({})) => mcp(method, (s) => ({ key: s.agentKey, agent: BOT, params: params(s) }));
const tool = (name, args = {}) => rpc('tools/call', () => ({ name, arguments: args }));

export default [
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Side by side' }), 'agentKey', (v) => v.key)),

  // The first call makes the agent a member; the rest read as it.
  call('checkin', () => ({ doing: 'Checking the side by side' })),
  call('checkin', () => ({ full: true })),
  call('heartbeat'),
  call('projects'),
  call('projects', () => ({ include_archived: true })),
  call('members'),
  // Folders the agent may see: an open one with a child, one in the other project, and one only the person is let into.
  m('folders:create', (s) => ({ projectId: s.project, name: 'Agent notes' }), 'agentFolder'),
  m('folders:create', (s) => ({ projectId: s.project, parentId: s.agentFolder, name: 'drafts' }), 'agentChild'),
  m('folders:create', (s) => ({ projectId: s.project2, name: 'Party plans' }), 'agentParty'),
  m('folders:create', (s) => ({ projectId: s.project, name: 'Agent private' }), 'agentPrivate'),
  // Kept, so the run stops if either side refuses it rather than comparing an open folder.
  m('folders:setAccess', (s) => ({ folderId: s.agentPrivate, members: [s.me] }), 'agentPrivateShut'),
  call('folders'),
  call('folders', () => ({ project: 'Launch' })),
  call('issues'),
  call('issues', () => ({ project: 'Launch' })),
  call('issues', () => ({ status: 'todo' })),
  call('issue', (s) => ({ id: s.i1 })),
  // An issue in the other workspace is not this key's to read.
  call('issue', (s) => ({ id: s.far })),
  m('messages:send', (s) => ({ channelId: s.general, body: 'Hello from the side by side' }), 'hello'),
  call('messages'),
  call('messages', () => ({ limit: 1 })),
  call('thread', (s) => ({ id: s.hello })),

  // Refusals: a misspelt argument, an action nobody knows.
  call('issues', () => ({ projcet: 'Launch' })),
  call('no_such_action'),
  // A person's name is not an agent's.
  call('checkin', () => ({}), (s) => s.name),
  // A key nobody made, and none.
  agent('checkin', () => ({ key: 'atlas_not-a-key-anyone-made-not-a-key-anyone-mad', agent: BOT, args: {} })),
  agent('checkin', () => ({ agent: BOT, args: {} })),

  // The same agent over MCP.
  rpc('tools/list'),
  tool('checkin', { doing: 'Checking over MCP' }),
  tool('issues', { project: 'Launch' }),
];
