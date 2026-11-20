import assert from 'node:assert/strict';
import test from 'node:test';
import steps from '../exports.mjs';

test('resumed channel pages carry cursors built from each side\'s own kept rows', () => {
  const state = { ws: 'workspace', exportsWs: 'exports-ws', exportsMe: 'me', exportsProject: 'project', exportsChannel: 'channel' };
  const channels = [
    { _id: 'general', _creationTime: 1.5, workspaceId: 'exports-ws', name: 'general' },
    { _id: 'channel', _creationTime: 2.25, workspaceId: 'exports-ws', projectId: 'project', name: 'exports-only' },
  ];
  const resumed = [];
  for (const [, path, makeArgs, keep, pick] of steps) {
    if (keep === 'exportsChannels') {
      state.exportsChannels = pick({ rows: channels, cursor: null }, state);
      continue;
    }
    if (path !== 'exports:page' || !state.exportsChannels) continue;
    const args = JSON.parse(JSON.stringify(makeArgs(state)));
    if (args.table !== 'channels' || !args.cursor) continue;
    resumed.push(JSON.parse(args.cursor));
  }
  assert.deepEqual(resumed, [
    { v: 1, scope: 'workspace:exports-ws:me:channels', pos: [[null, 1.5, 'general']] },
    { v: 1, scope: 'workspace:exports-ws:me:channels', pos: [['project', 2.25, 'channel']] },
  ]);
});
