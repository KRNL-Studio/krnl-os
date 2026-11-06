/* agentLive: the live feed by key (hub/convex/agentLive.ts).

   feed and sessionPush take the device key itself. The first steps need no key: a wrong one is
   refused, and the refusal compares. The rest need a device key, which needs keys:create. The core
   has none yet (T1 ports hub/convex/keys.ts), so on the Rust side there is no key and those steps
   differ until it does. Past the key, the core's sessionPush says it is not ported (KOB-237).
   runnerWatch is T4's. */

import { agent, m, mayFail, q } from './lib.mjs';

const DEVICE = 'claude-code@sbs';
const feed = (more = () => ({})) => q('agentLive:feed', (s) => ({ token: s.liveKey, agent: DEVICE, since: 0, ...more(s) }));

export default [
  q('agentLive:feed', () => ({ token: 'atlas_wrong', agent: DEVICE, since: 0 })),
  q('agentLive:sessionPush', () => ({ token: 'atlas_wrong', agent: DEVICE, session: 'A', since: 0 })),

  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Live feed' }), 'liveKey', (v) => v.key)),
  // Not before the agent has called once.
  feed(),
  agent('checkin', (s) => ({ key: s.liveKey, agent: DEVICE, args: {} })),
  m('messages:send', (s) => ({ channelId: s.general, body: `A long note for the live feed. ${'x'.repeat(300)}` })),
  m('messages:send', (s) => ({ channelId: s.channel, body: 'In the launch room' })),
  feed(),
  feed(() => ({ maxText: 10 })),
  feed(() => ({ project: 'Launch' })),
  q('agentLive:sessionPush', (s) => ({ token: s.liveKey, agent: DEVICE, session: 'A', since: 0 })),
];
