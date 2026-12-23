import { expect, test } from 'vitest';
import { connectedAIs } from './useConnectedAIs';
import { ONLINE_MS, type Availability, type Member } from './model';

test('only connected runners a person can start or request are offered', () => {
  const members = ['ready', 'offline', 'blocked', 'request', 'human', 'no-runner', 'disconnected'].map((id) => ({
    member: { _id: id, kind: id === 'human' ? 'human' : 'agent' },
    status: { runner: id !== 'no-runner', lastSeen: id === 'offline' ? 0 : ONLINE_MS },
  })) as unknown as Member[];
  const access = members.map(({ member: { _id } }) => ({
    agentId: _id,
    runner: String(_id) !== 'disconnected',
    access: { allowed: !['blocked', 'request'].includes(_id), canRequest: String(_id) === 'request' },
  })) as Availability;
  expect(connectedAIs(members, [], ONLINE_MS)).toEqual([]);
  expect(connectedAIs(members, access, ONLINE_MS)).toEqual(['ready', 'request']);
  expect(connectedAIs(members, access, ONLINE_MS * 2)).toEqual([]);
});
