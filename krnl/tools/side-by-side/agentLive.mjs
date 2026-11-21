/* agentLive: the live feed by key (hub/convex/agentLive.ts).

   feed and sessionPush take the device key itself. The first steps need no key: a wrong one is
   refused, and the refusal compares. The rest create a device key with keys:create and check in
   before reading the feed. The sessionPush call names a session never seen, so both sides answer
   an empty list. runnerWatch is in runs.mjs, beside the runs it lists. */

import assert from 'node:assert/strict';
import { agent, m, q } from './lib.mjs';

const DEVICE = 'claude-code@sbs';
const feed = (more = () => ({}), keep, pick) =>
  q('agentLive:feed', (s) => ({ token: s.liveKey, agent: DEVICE, since: 0, ...more(s) }), keep, pick);

export default [
  q('agentLive:feed', () => ({ token: 'atlas_wrong', agent: DEVICE, since: 0 })),
  q('agentLive:sessionPush', () => ({ token: 'atlas_wrong', agent: DEVICE, session: 'A', since: 0 })),

  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Live feed' }), 'liveKey', (v) => v.key),
  // Not before the agent has called once.
  feed(),
  agent('checkin', (s) => ({ key: s.liveKey, agent: DEVICE, args: {} })),
  m('messages:send', (s) => ({ channelId: s.general, body: `A long note for the live feed. ${'x'.repeat(300)}` }), 'liveGeneralMessage'),
  m('messages:send', (s) => ({ channelId: s.channel, body: 'In the launch room' }), 'liveLaunchMessage'),
  feed(undefined, 'liveSince', (items, s) => {
    const general = items.findIndex((item) => item.id === s.liveGeneralMessage);
    const launch = items.findIndex((item) => item.id === s.liveLaunchMessage);
    assert.ok(general >= 0 && launch > general, 'the new feed items appear in posting order');
    const at = Date.parse(items[launch].at);
    assert.equal(new Date(at).toISOString(), items[launch].at);
    // The store can stamp fractions of a millisecond. Move past that entire displayed millisecond.
    return at + 1;
  }),
  feed(() => ({ maxText: 10 })),
  feed(() => ({ project: 'Launch' })),
  m('messages:send', (s) => ({ channelId: s.channel, body: 'New since the last feed read' }), 'liveNewMessage'),
  feed((s) => ({ project: 'Launch', since: s.liveSince }), 'liveAfterSince', (items, s) => {
    assert.deepEqual(items.map((item) => item.id), [s.liveNewMessage], 'the feed returns only the newer message');
  }),
  q('agentLive:sessionPush', (s) => ({ token: s.liveKey, agent: DEVICE, session: 'A', since: 0 })),
];
