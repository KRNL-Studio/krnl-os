/* liveSessions: the caller's own devices' sessions, registered through the agent API. */

import assert from 'node:assert/strict';
import { agent, m, q } from './lib.mjs';

export default [
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Live sessions' }), 'sessionsKey'),
  agent('checkin', (s) => ({
    key: s.sessionsKey.key,
    agent: 'codex@sessions',
    args: {},
    session: { cli: 'codex', id: 'cafe0001-sbs', cwd: '/local/session-list-fixture' },
  }), 'sessionCheckin'),
  q('liveSessions:mine', (s) => ({ workspaceId: s.ws }), 'sessionList', (sessions) => {
    const session = sessions.find((row) => row.cwd === 'session-list-fixture');
    assert.ok(session, 'the registered session is listed for its device owner');
    assert.equal(session.handle, 'cafe');
    assert.equal(session.cli, 'codex');
    assert.ok(session.startedAt > 0 && session.lastSeenAt >= session.startedAt);
  }),
  q('liveSessions:mine', (s) => ({ workspaceId: s.ws2 })),
  q('liveSessions:mine', (s) => ({ workspaceId: s.ws, extra: 1 })),
];
