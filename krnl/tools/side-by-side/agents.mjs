/* agents: the Agents page's functions (hub/convex/agents.ts).

   The first steps need no device: the archived lists, and the refusals for a host, a name or a
   member that is not an agent. The rest need a device agent, which needs a device key. The core
   has no keys:create yet (T1 ports hub/convex/keys.ts), so on the Rust side there is no key, no
   device agent and no named agent, and those steps differ until it does. `archivedAt` is among
   lib.mjs's TIME_FIELDS, so agents:archived compares once both sides archive. */

import { agent, m, mayFail, q } from './lib.mjs';

const DEVICE = 'claude-code@sbs';
const ws = (s) => ({ workspaceId: s.ws });

export default [
  q('agents:archived', ws),
  q('agents:archivedNames', ws),
  // A person is not a device agent, and a name may not mention.
  m('agents:createAgent', (s) => ({ workspaceId: s.ws, name: 'Scout', hostId: s.me })),
  m('agents:createAgent', (s) => ({ workspaceId: s.ws, name: ' @scout ', hostId: s.me })),
  // Nor may it start with "-", which a device's command line would read as an option.
  m('agents:createAgent', (s) => ({ workspaceId: s.ws, name: ' --scout', hostId: s.me })),
  m('agents:createAgent', (s) => ({ workspaceId: s.ws, name: s.name, hostId: s.me })),
  // A person is not an agent, nor a named one, nor a device.
  m('agents:archiveAgent', (s) => ({ memberId: s.me })),
  m('agents:restoreAgent', (s) => ({ memberId: s.me })),
  m('agents:updateAgent', (s) => ({ memberId: s.me, instructions: 'Be brief.' })),
  m('agents:requestKitUpdate', (s) => ({ memberId: s.me })),

  // A device: its key, its agent checking in, and Scout running as it.
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Side by side' }), 'agentKey', (v) => v.key)),
  agent('checkin', (s) => ({ key: s.agentKey, agent: DEVICE, args: {} })),
  mayFail(q('members:mentionable', ws, 'host', (v) => v.find((x) => x.name === DEVICE)?.id)),
  mayFail(m('agents:createAgent', (s) => ({ workspaceId: s.ws, name: 'Scout', hostId: s.host }), 'scout')),
  m('agents:updateAgent', (s) => ({ memberId: s.scout, instructions: '  Be brief.  ' })),
  m('agents:requestKitUpdate', (s) => ({ memberId: s.host })),
  // The device agent goes only after the agents that run as it.
  m('agents:archiveAgent', (s) => ({ memberId: s.host })),
  m('agents:archiveAgent', (s) => ({ memberId: s.scout })),
  q('agents:archived', ws),
  q('agents:archivedNames', ws),
  m('agents:createAgent', (s) => ({ workspaceId: s.ws, name: 'Scout', hostId: s.host })),
  agent('checkin', (s) => ({ key: s.agentKey, agent: 'Scout', args: {} })),
  m('agents:restoreAgent', (s) => ({ memberId: s.scout })),
  q('agents:archived', ws),
];
