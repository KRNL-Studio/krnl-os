import { expect, test } from 'vitest';
import {
  alreadyHere,
  connections,
  fromCloud,
  isFor,
  newlyHere,
  summary,
  whereItWorks,
  worksIn,
  type Grant,
} from '../src/agents/connections';
import type { Id, PermissionGroup, PermissionSetting } from '../shared/api';
import type { CloudAi } from '../shared/spaces';

const group = (group: PermissionGroup, setting: PermissionSetting) => ({
  group,
  setting,
  name: group,
  default: 'allow' as const,
});
test('the sentence covers the groups the core returned and changes with the choice', () => {
  expect(summary('Editor', [group('issues', 'allow'), group('docs', 'allow'), group('delete', 'ask')])).toBe(
    'Editor can change issues and docs. It asks before it deletes things.',
  );
  expect(summary('Editor', [group('docs', 'off')])).toBe('Editor cannot make changes.');
  expect(summary('Editor', [group('agents', 'ask'), group('chat', 'off')])).toBe(
    'Editor asks before it starts other AIs. It cannot change chat.',
  );
});

test('allow joins actions with and, asking and refusing use or', () => {
  const actions = (setting: PermissionSetting) => [group('agents', setting), group('delete', setting)];
  expect(summary('Editor', [group('docs', 'allow'), ...actions('ask')])).toBe(
    'Editor can change docs. It asks before it starts other AIs or deletes things.',
  );
  expect(summary('Editor', [...actions('allow'), group('docs', 'ask'), group('issues', 'ask')])).toBe(
    'Editor can start other AIs and delete things. It asks before it changes docs or issues.',
  );
  expect(summary('Editor', [group('docs', 'allow'), ...actions('off')])).toBe(
    'Editor can change docs. It cannot start other AIs or delete things.',
  );
  expect(summary('Editor', [group('issues', 'ask'), group('docs', 'off'), group('chat', 'off')])).toBe(
    'Editor asks before it changes issues. It cannot change docs or chat.',
  );
  expect(summary('Editor', actions('allow'))).toBe('Editor can make any change its access allows without asking.');
});

test('a live grant replaces its agent entry, a stale check-in is never live and a revoked key offers no edits', () => {
  const me = 'me' as Id<'members'>;
  const members = ['Runner', 'Writer', 'Reader'].map((name, i) => ({
    member: { name, kind: 'agent', _id: name, agent: { createdBy: i === 2 ? 'someone' : me, keyId: name } },
    status: { lastSeen: i ? 1 : 300000, doing: 'Writing' },
  })) as unknown as Parameters<typeof connections>[1];
  const keys = members.map(({ member }) => ({ _id: member._id, revoked: member.name === 'Writer' }));
  const rows = connections(
    me,
    members,
    [
      { agent: 'Runner', id: 'grant', name: 'App', connected: true },
      { id: 'old', revoked: true, connected: false },
      { id: 'agreed', name: 'Not signed in yet', connected: false },
    ] as never,
    keys as never,
    [],
    300000,
  );
  expect(rows.map((r) => r.name)).toEqual(['App', 'Writer', 'Reader']);
  expect(rows.map((r) => r.connectionId)).toEqual(['grant', undefined, undefined]);
  expect(rows.map((r) => r.doing)).toEqual(['Writing', undefined, undefined]);
});

test('a displayed device name never replaces the signed name when matching a grant', () => {
  const raw = 'claude-code@rog';
  const agents = [{ member: { _id: 'agent', name: raw, kind: 'agent', agent: { createdBy: 'me', keyId: 'device' } } }] as never;
  const grants = [{ id: 'grant', name: raw, agent: raw, createdAt: 0, connected: true }] as never;
  const rows = connections('me' as Id<'members'>, agents, grants, [], [], 0);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    name: 'Claude Code on rog',
    kind: 'Agent · Claude Code on rog',
    agent: 'agent',
    connectionId: 'grant',
  });
});

test('an AI is new here once it has signed in, not when it was agreed to, and an older page is never new', () => {
  const grant = (id: string, createdAt: number, connected = true) => ({ id, createdAt, connected, name: id }) as unknown as Grant;
  const open = [grant('waiting', 30, false), grant('here', 20)];
  const before = alreadyHere(open);
  expect(newlyHere(open, before)).toBeUndefined();
  expect(newlyHere([grant('agreed', 40, false), ...open], before)).toBeUndefined();
  expect(newlyHere([grant('agreed', 40), ...open], before)?.id).toBe('agreed');
  // Agreed to before the dialog opened, signed in while it was open.
  expect(newlyHere([grant('waiting', 30), grant('here', 20)], before)?.id).toBe('waiting');
  expect(newlyHere([...open, grant('older', 10)], before)).toBeUndefined();
  expect(newlyHere([grant('first', 5)], alreadyHere([]))?.id).toBe('first');
});

test('an AI for all spaces counts in each, but not where it is switched off or after it has ended', () => {
  const [w1, w2] = ['w1', 'w2'] as Id<'workspaces'>[];
  const ai = (id: string, more: Partial<CloudAi> = {}) =>
    ({ id, name: 'claude-code', scope: 'write', createdAt: 10, usedAt: null, ended: false, off: [], ...more }) as CloudAi;
  const ais = [ai('on'), ai('off', { off: ['here'] }), ai('elsewhere', { off: ['there'] }), ai('gone', { ended: true })];
  const grants = fromCloud({ ais, here: 'here' }, w1);
  expect(grants.map((g) => isFor(g, w1))).toEqual([true, true, true, true]);
  expect(grants.map((g) => worksIn(g, w1))).toEqual([true, false, true, false]);
  const one = { ...grants[0], everywhere: false, workspaceId: w2 } as Grant;
  expect([worksIn(one, w1), worksIn(one, w2)]).toEqual([false, true]);
  const rows = connections('me' as Id<'members'>, [], [...grants, one], [], [], 70_000, w1);
  expect(rows.map((r) => [r.id, !!r.everywhere, !!r.onlyHere, r.seen === 'Switched off here'])).toEqual([
    ['on', true, false, false],
    ['off', true, false, true],
    ['elsewhere', true, false, false],
    ['on', false, true, false],
  ]);
});

test('where an AI works is one sentence, and a count when there are many spaces', () => {
  const places = (...on: boolean[]) => on.map((on, i) => ({ name: 'ABCDEF'[i], on }));
  expect(whereItWorks('Claude', places(true, true))).toBe('Claude works in all your spaces.');
  expect(whereItWorks('Claude', places(false, false))).toBe('Claude is switched off in all your spaces.');
  expect(whereItWorks('Claude', places(true, false, true, false))).toBe('Claude works in A and C, and not in B or D.');
  expect(whereItWorks('Claude', places(true, false, true, true, true))).toBe('Claude works in 4 of your 5 spaces.');
});
